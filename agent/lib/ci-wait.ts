// A pushed fix waits for the CI result of the workflow that failed. The poll lists runs by the time
// they were created, inside its lookback window, so a long CI run that started before the window
// is never seen; and some pushes start no run at all (a workflow that filters branches or paths,
// or one that is disabled). So the poll also asks GitHub about each fix still waiting, by commit,
// and once a deadline has passed, the host says the result is missing instead of waiting forever.
// Pure, so it is unit-tested; lib/poll.ts does the GitHub calls.
import type { WorkflowRunEvent } from "./filter.ts";
import type { State } from "./state.ts";

type Run = NonNullable<WorkflowRunEvent["workflow_run"]>;

/** A fix is looked up by commit only after this long: before that the poll's listing finds it. */
export const LOOKUP_AFTER_MS = 20 * 60_000;
/** No fix is looked up longer than this after its push, reported missing or not. */
export const LOOKUP_UNTIL_MS = 72 * 3_600_000;

export interface Waiting {
  address: string;
  repo: string;
  sha: string;
  workflowId?: number;
  workflow?: string;
  pushedAt: string;
  /** Already reported missing: only a finished result is news now. */
  noted: boolean;
}

/**
 * Pushed fixes whose latest commit has no CI result yet, on runs the model has finished with (it
 * wrote its report and nothing is queued for it): a run still at work is the run watchdog's. One
 * already reported missing stays on the list, so a result that comes late still counts; none stays
 * longer than LOOKUP_UNTIL_MS after its push.
 */
export function waitingForCi(state: State, now: Date): Waiting[] {
  const out: Waiting[] = [];
  for (const run of Object.values(state.runs)) {
    const sha = run.fixShas.at(-1);
    if (run.dryRun || !sha || run.ci?.sha === sha) continue;
    if (!run.reported || run.requeue || run.nudge || run.pendingError || run.approval) continue;
    // These outcomes are final without a CI result on the latest fix.
    if (run.outcome === "fix-green" || run.outcome === "fix-red" || run.outcome === "unverified-macos") continue;
    // Another error already ended the run; its code stays the outcome.
    if (run.outcome === "agent-error" && run.error?.code !== "CI_RESULT_MISSING") continue;
    const pushedAt = run.lastPushAt ?? run.firstPushAt;
    if (!pushedAt) continue;
    const noted = run.ciMissing?.sha === sha;
    if (now.getTime() - Date.parse(pushedAt) > LOOKUP_UNTIL_MS) continue;
    out.push({
      address: run.address,
      repo: run.repo,
      sha,
      ...(run.workflowId !== undefined ? { workflowId: run.workflowId } : {}),
      ...(run.workflow ? { workflow: run.workflow } : {}),
      pushedAt,
      noted,
    });
  }
  return out;
}

export type CiVerdict =
  /** GitHub has a finished result: hand these runs to the normal follow-up path. */
  | { kind: "completed"; runs: Run[] }
  | { kind: "wait" }
  | { kind: "missing"; message: string };

/**
 * What GitHub's runs for the fix commit say at `now`. A run still queued or in progress gets up to
 * twice the deadline (a busy runner pool is not a missing result); no run at all gets the deadline.
 */
export function ciVerdict(waiting: Waiting, runs: Run[], now: Date, deadlineMs: number, botLogin: string): CiVerdict {
  // What counts as the fix's CI is what lib/filter.ts decide() takes as a follow-up: the failed
  // workflow, on the fix commit, started by the bot's push. A run someone started by hand is not it.
  const relevant = runs.filter(
    (r) =>
      r.head_sha === waiting.sha &&
      (waiting.workflowId === undefined || r.workflow_id === waiting.workflowId) &&
      r.actor?.login === botLogin &&
      (r.event === "push" || r.event === "pull_request"),
  );
  const done = relevant.filter((r) => r.status === "completed" && (r.conclusion === "success" || r.conclusion === "failure"));
  if (done.length) return { kind: "completed", runs: done };

  const elapsed = now.getTime() - Date.parse(waiting.pushedAt);
  if (elapsed < deadlineMs) return { kind: "wait" };
  const minutes = Math.round(elapsed / 60_000);
  const name = waiting.workflow ? `"${waiting.workflow}"` : "the workflow that failed";
  const short = waiting.sha.slice(0, 7);
  const running = relevant.find((r) => r.status !== "completed");
  if (running) {
    if (elapsed < 2 * deadlineMs) return { kind: "wait" };
    return { kind: "missing", message: `The run of ${name} on ${short} is still ${running.status ?? "not finished"} after ${minutes} min${running.html_url ? `: ${running.html_url}` : ""}.` };
  }
  const other = relevant.find((r) => r.status === "completed");
  if (other) {
    return { kind: "missing", message: `The run of ${name} on ${short} ended "${other.conclusion ?? "unknown"}", which says nothing about the fix${other.html_url ? `: ${other.html_url}` : ""}.` };
  }
  return {
    kind: "missing",
    message: `No run of ${name} started on ${short} in ${minutes} min. A workflow that filters branches or paths, or one that is disabled, would explain it.`,
  };
}

/** Records the missing result, if the fix is still the one waiting. Returns whether it did. */
export function markCiMissing(state: State, address: string, sha: string, message: string, now: Date): boolean {
  const run = state.runs[address];
  if (!run || run.fixShas.at(-1) !== sha || run.ci?.sha === sha || run.ciMissing?.sha === sha) return false;
  run.ciMissing = { sha, at: now.toISOString(), message };
  return true;
}
