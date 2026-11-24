// Turns a workflow_run event into at most one agent message, recording it so duplicates are dropped.
import { randomUUID } from "node:crypto";

import { github, owner } from "./config.ts";
import { decide, MAX_FIX_ATTEMPTS, runAddress, type WorkflowRunEvent } from "./filter.ts";
import { loadState, updateState } from "./state.ts";

export interface Dispatch {
  address: string;
  message: string;
}

export async function intake(ev: WorkflowRunEvent, botLogin: string): Promise<Dispatch | { ignored: string }> {
  const decision = decide(ev, { owner: owner(), botLogin, fixes: loadState().fixes });
  if (decision.kind === "ignore") return { ignored: decision.reason };
  const wr = ev.workflow_run!;

  if (decision.kind === "investigate") {
    const address = runAddress(decision.repo, decision.runId, decision.attempt);
    const fresh = await updateState((s) => {
      if (s.runs[address]) return false;
      s.runs[address] = {
        address,
        repo: decision.repo,
        runId: decision.runId,
        attempt: decision.attempt,
        branch: decision.branch,
        sha: decision.sha,
        reportOnly: decision.reportOnly,
        createdAt: new Date().toISOString(),
        fixShas: [],
      };
      return true;
    });
    if (!fresh) return { ignored: "duplicate delivery" };
    return {
      address,
      message: [
        `A CI run failed. Investigate it, fix it if you can, and write the report.`,
        `run: ${address}`,
        `repo: ${decision.repo}`,
        `workflow: ${wr.name ?? "?"} (${wr.event})`,
        `branch: ${decision.branch}`,
        `commit: ${decision.sha}`,
        decision.reportOnly ? `This is the default branch: diagnose and report only, do not push.` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }

  const { fix } = decision;
  const key = `${decision.repo}#${decision.runId}.${wr.run_attempt ?? 1}`;
  const outcome = await updateState((s) => {
    if (s.followups[key]) return null;
    s.followups[key] = true;
    const run = s.runs[fix.address];
    if (!run) return null;
    if (decision.conclusion === "failure") run.ciRun = { runId: decision.runId, attempt: wr.run_attempt ?? 1 };
    return { attemptsLeft: MAX_FIX_ATTEMPTS - run.fixShas.length };
  });
  if (!outcome) return { ignored: "duplicate or unknown follow-up" };
  const url = `${github().webUrl}/${decision.repo}/actions/runs/${decision.runId}`;
  const lines = [
    `CI finished on your fix commit.`,
    `run: ${fix.address}`,
    `commit: ${decision.sha}`,
    `conclusion: ${decision.conclusion}`,
    `ci run: ${url}`,
    `Record it with record_ci_result.`,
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

/** Drops a run that never reached the agent, so the reconcile sweep picks it up again. */
export function forget(address: string): Promise<void> {
  return updateState((s) => {
    const run = s.runs[address];
    if (run && !run.issueNumber && run.fixShas.length === 0) delete s.runs[address];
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
  await updateState((s) => {
    s.runs[address] = {
      address,
      repo: decision.repo,
      runId: decision.runId,
      attempt: decision.attempt,
      branch: decision.branch,
      sha: decision.sha,
      reportOnly: false,
      createdAt: new Date().toISOString(),
      fixShas: [],
      dryRun: true,
    };
  });
  const wr = ev.workflow_run!;
  return {
    address,
    message: [
      `DRY RUN. A past CI run failed. Investigate it and fix it exactly as you would for real, then write the report.`,
      `push_fix saves the patch on the agent host instead of pushing, and write_report saves the report there instead of opening an issue. Call push_fix even on the default branch.`,
      `Work only from get_failure, the checkout and the sandbox. Do not fetch, clone or download this repository or its later history, and do not call the GitHub API.`,
      `run: ${address}`,
      `repo: ${decision.repo}`,
      `workflow: ${wr.name ?? "?"} (${wr.event})`,
      `branch: ${decision.branch}`,
      `commit: ${decision.sha}`,
    ].join("\n"),
  };
}

export const MAX_MODEL_RETRIES = 3;
export const MAX_FINISH_NUDGES = 2;
export const NUDGES = {
  resume:
    "The previous model call failed upstream (a provider error, not a problem with your work). Continue the task from where you stopped.",
  finish:
    "Your turn ended before the report was written. Continue the task: finish the investigation, call push_fix if you have a fix you understand, and always end with write_report (use no-fix if you have none).",
} as const;

export function rememberSession(address: string, sessionId: string): Promise<void> {
  return updateState((s) => {
    const run = s.runs[address];
    if (run) run.sessionId = sessionId;
  });
}

/** Queues a resume for the run behind a session whose turn hit a model error; false once retries run out. */
export function markModelFailure(sessionId: string): Promise<{ address: string; queued: boolean } | null> {
  return updateState((s) => {
    const run = Object.values(s.runs).find((r) => r.sessionId === sessionId);
    if (!run) return null;
    if ((run.modelRetries ?? 0) >= MAX_MODEL_RETRIES) return { address: run.address, queued: false };
    run.modelRetries = (run.modelRetries ?? 0) + 1;
    run.nudge = "resume";
    return { address: run.address, queued: true };
  });
}

/** After a completed turn: queues a "finish" nudge when the run still has no report. */
export function markTurnCompleted(sessionId: string): Promise<{ address: string; queued: boolean } | null> {
  return updateState((s) => {
    const run = Object.values(s.runs).find((r) => r.sessionId === sessionId);
    if (!run || run.issueNumber || run.dryReport || run.nudge) return null;
    if ((run.finishNudges ?? 0) >= MAX_FINISH_NUDGES) return { address: run.address, queued: false };
    run.finishNudges = (run.finishNudges ?? 0) + 1;
    run.nudge = "finish";
    return { address: run.address, queued: true };
  });
}

/** Claims every queued nudge, so each is sent once. */
export function takePendingNudges(): Promise<{ address: string; message: string }[]> {
  return updateState((s) => {
    const due = Object.values(s.runs).filter((r) => r.nudge);
    const out = due.map((r) => ({ address: r.address, message: NUDGES[r.nudge!] }));
    for (const run of due) delete run.nudge;
    return out;
  });
}
