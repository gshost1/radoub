// Turns a workflow_run event into at most one agent message, recording it so duplicates are dropped.
import { randomUUID } from "node:crypto";

import { github, owner } from "./config.ts";
import { gh } from "./github.ts";
import { decide, MAX_FIX_ATTEMPTS, runAddress, type Decision, type WorkflowRunEvent } from "./filter.ts";
import { MAX_PROBES_PER_RUN } from "./lifecycle.ts";
import { ownRerun } from "./rerun.ts";
import { loadState, updateState, type RunRecord, type State } from "./state.ts";

export interface Dispatch {
  address: string;
  message: string;
}

type Investigate = Extract<Decision, { kind: "investigate" }>;
type Followup = Extract<Decision, { kind: "followup" }>;

/** A run the poll could dispatch. Nothing is recorded until `accept`. */
export type Candidate =
  | { kind: "investigate"; decision: Investigate; address: string; ev: WorkflowRunEvent }
  | { kind: "followup"; decision: Followup; key: string; ev: WorkflowRunEvent };

function taskLines(run: Pick<RunRecord, "address" | "repo" | "branch" | "sha" | "reportOnly" | "workflow" | "notABranch" | "dryRun">): string[] {
  return [
    `run: ${run.address}`,
    `repo: ${run.repo}`,
    `workflow: ${run.workflow ?? "?"}`,
    `branch: ${run.branch}`,
    `commit: ${run.sha}`,
    run.notABranch && run.dryRun
      ? `"${run.branch}" is a tag, not a branch: a live run would be report-only. In this dry run, still call push_fix if you have a fix, so the patch is saved.`
      : run.notABranch
        ? `"${run.branch}" is not a branch on the remote (a tag, or a branch deleted since): diagnose and report only, there is nothing to push to.`
        : run.reportOnly
        ? `This is the default branch: diagnose and report only, do not push.`
        : "",
  ].filter(Boolean);
}

/** Whether `ref` (e.g. `heads/fix/a`) exists on the remote: true, false on a 404 for it, null when undecided. */
async function refExists(repo: string, ref: string): Promise<boolean | null> {
  const path = `/repos/${repo}/git/ref/${ref.split("/").map(encodeURIComponent).join("/")}`;
  try {
    await gh(repo, "GET", path);
    return true;
  } catch (error) {
    // Only a 404 for this very path says no; a 404 elsewhere (the App's installation) does not.
    return String((error as Error).message).endsWith(`GET ${path} failed: 404`) ? false : null;
  }
}

/**
 * Whether `branch` is a branch on the remote. A run on a tag push carries the tag's name as its
 * head branch, and a branch can be deleted after its run: either way there is nothing to push to.
 * Undecided counts as a branch; push_fix checks the tip again anyway.
 */
export async function isBranch(repo: string, branch: string): Promise<boolean> {
  return (await refExists(repo, `heads/${branch}`)) !== false;
}

/** Whether `name` is a tag on the remote. Undecided counts as not a tag. */
export async function isTag(repo: string, name: string): Promise<boolean> {
  return (await refExists(repo, `tags/${name}`)) === true;
}

/** Pure: what this event would be, given what is already recorded. */
export function consider(ev: WorkflowRunEvent, botLogin: string, state: State, ownerLogin: string): Candidate | { ignored: string } {
  const decision = decide(ev, { owner: ownerLogin, botLogin, fixes: state.fixes });
  if (decision.kind === "ignore") return { ignored: decision.reason };
  if (decision.kind === "investigate") {
    const address = runAddress(decision.repo, decision.runId, decision.attempt);
    if (state.runs[address]) return { ignored: "duplicate delivery" };
    // The attempt radoub's own rerun started: its result goes on the earlier attempt's report.
    if (ownRerun(state, decision.repo, decision.runId, decision.attempt)) return { ignored: "radoub's own rerun" };
    return { kind: "investigate", decision, address, ev };
  }
  const key = `${decision.repo}#${decision.runId}.${ev.workflow_run!.run_attempt ?? 1}`;
  const fixed = state.runs[decision.fix.address];
  if (state.followups[key] || !fixed) return { ignored: "duplicate or unknown follow-up" };
  // Only the workflow that failed says whether the fix worked: a quick lint going green does not.
  const workflowId = ev.workflow_run!.workflow_id;
  if (fixed.workflowId !== undefined && workflowId !== undefined && fixed.workflowId !== workflowId) {
    return { ignored: "another workflow on the fix commit" };
  }
  return { kind: "followup", decision, key, ev };
}

/** Records the candidate and returns the message to send. Dropped if another delivery got there first. */
export async function accept(candidate: Candidate): Promise<Dispatch | { ignored: string }> {
  const wr = candidate.ev.workflow_run!;
  if (candidate.kind === "investigate") {
    const { decision, address } = candidate;
    const notABranch = !decision.reportOnly && !(await isBranch(decision.repo, decision.branch));
    const record: RunRecord = {
      address,
      repo: decision.repo,
      runId: decision.runId,
      attempt: decision.attempt,
      branch: decision.branch,
      sha: decision.sha,
      reportOnly: decision.reportOnly || notABranch,
      ...(notABranch ? { notABranch: true } : {}),
      workflow: `${wr.name ?? "?"} (${wr.event})`,
      ...(wr.workflow_id !== undefined ? { workflowId: wr.workflow_id } : {}),
      createdAt: new Date().toISOString(),
      ...(wr.updated_at ? { failedAt: wr.updated_at } : {}),
      fixShas: [],
    };
    const fresh = await updateState((s) => {
      if (s.runs[address]) return false;
      s.runs[address] = record;
      return true;
    });
    if (!fresh) return { ignored: "duplicate delivery" };
    return {
      address,
      message: [`A CI run failed. Investigate it, fix it if you can, and write the report.`, ...taskLines(record)].join("\n"),
    };
  }

  const { decision, key } = candidate;
  const { fix } = decision;
  const url = `${github().webUrl}/${decision.repo}/actions/runs/${decision.runId}`;
  const outcome = await updateState((s) => {
    if (s.followups[key]) return null;
    s.followups[key] = true;
    const run = s.runs[fix.address];
    if (!run) return null;
    // The CI result is recorded here, by the host, from GitHub's own answer.
    run.ci = { sha: decision.sha, conclusion: decision.conclusion as "success" | "failure", at: new Date().toISOString(), url };
    run.followup = { key, tries: run.followup?.key === key ? run.followup.tries + 1 : 1 };
    if (decision.conclusion === "failure") run.ciRun = { runId: decision.runId, attempt: wr.run_attempt ?? 1 };
    return { attemptsLeft: MAX_FIX_ATTEMPTS - run.fixShas.length };
  });
  if (!outcome) return { ignored: "duplicate or unknown follow-up" };
  const lines = [
    `CI finished on your fix commit.`,
    `run: ${fix.address}`,
    `commit: ${decision.sha}`,
    `conclusion: ${decision.conclusion}`,
    `ci run: ${url}`,
    `Record it with record_ci_result (run and commit).`,
  ];
  if (decision.conclusion === "failure") {
    lines.push(
      outcome.attemptsLeft > 0
        ? `It is still red. get_failure now returns this run's logs. Fix it if you can (${outcome.attemptsLeft} attempt left), then update the report with write_report.`
        : `It is still red and no fix attempts are left. Update the report with write_report explaining what remains.`,
    );
  }
  return { address: fix.address, message: lines.join("\n") };
}

export async function intake(ev: WorkflowRunEvent, botLogin: string): Promise<Dispatch | { ignored: string }> {
  const candidate = consider(ev, botLogin, loadState(), owner());
  return "ignored" in candidate ? candidate : accept(candidate);
}

/** Drops a run that never reached the agent, so the next poll picks it up again. */
export function forget(address: string): Promise<void> {
  return updateState((s) => {
    const run = s.runs[address];
    // A run with a rerun (the host's triage asked for one) keeps its record: the rerun is radoub's own.
    if (run && !run.issueNumber && run.fixShas.length === 0 && !run.sessionId && !run.rerun) delete s.runs[address];
  });
}

/**
 * Starts an evaluation run on a past failure. The same scope rules apply as for live runs, but it
 * never dedupes, never pushes and never writes an issue (see RunRecord.dryRun).
 */
export async function dryRunIntake(ev: WorkflowRunEvent, botLogin: string): Promise<Dispatch | { ignored: string }> {
  const decision = decide(ev, { owner: owner(), botLogin, fixes: {} });
  if (decision.kind !== "investigate") return { ignored: decision.kind === "ignore" ? decision.reason : "not a failure" };
  const address = `${runAddress(decision.repo, decision.runId, decision.attempt)}.dry-${randomUUID().slice(0, 8)}`;
  const wr = ev.workflow_run!;
  // A dry run replays the past: a branch deleted since existed then, but a tag never was a branch.
  const notABranch = !decision.reportOnly && (await isTag(decision.repo, decision.branch)) && !(await isBranch(decision.repo, decision.branch));
  const record: RunRecord = {
    address,
    ...(notABranch ? { notABranch: true } : {}),
    repo: decision.repo,
    runId: decision.runId,
    attempt: decision.attempt,
    branch: decision.branch,
    sha: decision.sha,
    reportOnly: false,
    workflow: `${wr.name ?? "?"} (${wr.event})`,
    createdAt: new Date().toISOString(),
    fixShas: [],
    dryRun: true,
  };
  await updateState((s) => {
    s.runs[address] = record;
  });
  return {
    address,
    message: [
      `DRY RUN. A past CI run failed. Investigate it and fix it exactly as you would for real, then write the report.`,
      `push_fix saves the patch on the agent host instead of pushing, and write_report saves the report there instead of opening an issue. Call push_fix even on the default branch.`,
      `Work only from get_failure, the checkout and the sandbox. Do not fetch, clone or download this repository or its later history, and do not call the GitHub API.`,
      ...taskLines(record),
    ].join("\n"),
  };
}

export const NUDGES = {
  resume:
    "The previous model call failed upstream (a provider error, not a problem with your work). Continue the task from where you stopped.",
  finish:
    "Your turn ended before the report was written. Continue the task: finish the investigation, call push_fix if you have a fix you understand, and always end with write_report (use no-fix if you have none).",
} as const;

/** Called when a turn starts: binds the session to its run and counts the turn. */
export function rememberSession(address: string, sessionId: string): Promise<void> {
  return updateState((s) => {
    const run = s.runs[address];
    if (!run) return;
    run.sessionId = sessionId;
    run.turns = (run.turns ?? 0) + 1;
  });
}

/** Claims every queued nudge, so each is sent once. */
export function takePendingNudges(): Promise<Dispatch[]> {
  return updateState((s) => {
    const due = Object.values(s.runs).filter((r) => r.nudge);
    const out = due.map((r) => ({ address: r.address, message: NUDGES[r.nudge!] }));
    for (const run of due) delete run.nudge;
    return out;
  });
}

/**
 * Claims runs that failed on the model and are waiting for it to come back, oldest first.
 * `asProbe` claims one and does not count it against the run's retry budget: a probe that fails
 * during an outage must leave the run as retryable as before.
 */
export function takeRequeues(asProbe: boolean): Promise<Dispatch[]> {
  return updateState((s) => {
    const now = new Date().toISOString();
    const waiting = Object.values(s.runs)
      .filter((r) => r.requeue && !r.dryRun)
      // One run must not be the probe forever: after a few tries a fresh run gets the turn.
      .filter((r) => (asProbe ? (r.probes ?? 0) < MAX_PROBES_PER_RUN : (r.requeueAfter ?? "") <= now))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const taken = asProbe ? waiting.slice(0, 1) : waiting;
    return taken.map((run) => {
      run.requeue = false;
      if (asProbe) run.probes = (run.probes ?? 0) + 1;
      else run.requeues = (run.requeues ?? 0) + 1;
      run.restarts = (run.restarts ?? 0) + 1;
      run.modelRetries = 0;
      run.finishNudges = 0;
      delete run.nudge;
      return {
        address: run.address,
        message: [
          `An earlier attempt on this CI failure stopped because the model provider failed, not because of the work. Investigate it again and write the report.`,
          ...taskLines(run),
        ].join("\n"),
      };
    });
  });
}

/** Puts a claimed requeue back after its dispatch failed. */
export function restoreRequeue(address: string, wasProbe: boolean): Promise<void> {
  return updateState((s) => {
    const run = s.runs[address];
    if (!run) return;
    run.requeue = true;
    if (wasProbe) run.probes = Math.max(0, (run.probes ?? 1) - 1);
    else run.requeues = Math.max(0, (run.requeues ?? 1) - 1);
  });
}

/** Releases a CI result whose delivery failed, so the next poll sends it again. */
export function releaseFollowup(address: string): Promise<void> {
  return updateState((s) => {
    const followup = s.runs[address]?.followup;
    if (followup) delete s.followups[followup.key];
  });
}
