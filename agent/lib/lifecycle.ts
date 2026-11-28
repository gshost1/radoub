// What the host does when a turn or session ends, with no model involved. The rule it enforces:
// every dispatched run ends in a report. The `apply*` functions are pure state transitions
// (unit-tested); the `on*` and `flush` functions add the GitHub writes around them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { probeTiming, stateDir } from "./config.ts";
import { appendLedger, ledgerLine } from "./ledger.ts";
import { classify, DEFAULT_TIMING, MODEL_PROBE_ADDRESS, probeDelayMs, recordCompletedTurn, recordFailure, type Failure, type Outage, type ProbeTiming } from "./outage.ts";
import type { ModelProbeOutcome } from "./probe.ts";
import { agentErrorReport, heldReport, outageReport, quoteUpstream, rerunLabel, rerunLine } from "./report.ts";
import { addCiLine, addRerunLine, upsertOutageAlert, upsertRunReport } from "./reports.ts";
import { notifyOutage, notifyRun } from "./notify.ts";
import { findRunBySession, loadState, updateState, type RunRecord, type State } from "./state.ts";

/** Turns of one run restarted after a model failure, before the run is given up. */
export const MAX_MODEL_RETRIES = 3;
/** Times a run is asked to finish after ending a turn without a report. */
export const MAX_FINISH_NUDGES = 2;
/** Times a run that failed on the model is dispatched again after the model is back. */
export const MAX_REQUEUES = 2;
/** Times one run may be the outage probe before another run is tried. */
export const MAX_PROBES_PER_RUN = 2;
/** Times a CI result is delivered again after the turn that handled it failed. */
export const MAX_FOLLOWUP_TRIES = 3;

/** A file whose presence stops all dispatching and pushing. Remove it to resume. */
export function killSwitchPath(): string {
  return join(stateDir(), "STOP");
}

export function killSwitchOn(): boolean {
  return existsSync(killSwitchPath());
}

function hasReport(run: RunRecord): boolean {
  return run.reported === true || run.dryReport !== undefined;
}

export interface FailedResult {
  address?: string;
  /** This failure opened an outage. */
  opened: boolean;
  /** The poll will restart the turn. */
  resumeQueued: boolean;
}

/**
 * A turn failed, or the whole session did (`sessionEnded`). Either the turn is restarted (a
 * bounded number of times, and only for failures that may pass), or the run gets an error report.
 */
export function applyFailed(
  state: State,
  sessionId: string,
  failure: Failure,
  sessionEnded: boolean,
  now: Date,
  timing: ProbeTiming = DEFAULT_TIMING,
): FailedResult {
  const run = findRunBySession(state, sessionId);
  const kind = classify(failure);
  const wasOpen = state.outage !== undefined;
  const opened = recordFailure(state, failure, now, timing, sessionId);
  if (!run) return { opened, resumeQueued: false };
  delete run.nudge;
  // The run has its report. A failure in a later turn (handling a CI result) must not replace the
  // diagnosis with an error. The CI result is released so the next poll delivers it again.
  if (hasReport(run)) {
    const followup = run.followup;
    if (followup && followup.tries < MAX_FOLLOWUP_TRIES) delete state.followups[followup.key];
    return { address: run.address, opened, resumeQueued: false };
  }

  const retriesLeft = (run.modelRetries ?? 0) < MAX_MODEL_RETRIES;
  if (kind === "model" && !sessionEnded && !wasOpen && !opened && retriesLeft) {
    run.modelRetries = (run.modelRetries ?? 0) + 1;
    run.restarts = (run.restarts ?? 0) + 1;
    run.nudge = "resume";
    return { address: run.address, opened, resumeQueued: true };
  }
  run.pendingError = failure;
  // A model-side failure says nothing about the run: keep it for when the model is back.
  run.requeue = kind !== "other" && !run.dryRun && (run.requeues ?? 0) < MAX_REQUEUES;
  // Not at once: the provider gets time to recover, longer after each try.
  if (run.requeue) run.requeueAfter = new Date(now.getTime() + probeDelayMs(run.requeues ?? 0, timing)).toISOString();
  return { address: run.address, opened, resumeQueued: false };
}

export interface CompletedResult {
  address?: string;
  closed?: Outage;
  finish?: "queued" | "exhausted";
}

/** A turn completed. Closes an open outage; asks a run with no report to finish, a bounded number of times. */
export function applyCompleted(state: State, sessionId: string, now: Date): CompletedResult {
  const closed = recordCompletedTurn(state, now);
  if (closed) state.health.alertToClose = { outage: closed, until: now.toISOString() };
  const run = findRunBySession(state, sessionId);
  if (!run) return { closed };
  if (hasReport(run) || run.nudge) return { address: run.address, closed };
  if ((run.finishNudges ?? 0) >= MAX_FINISH_NUDGES) {
    run.pendingError = {
      code: "NO_REPORT",
      message: `The model ended ${run.turns ?? 0} turns without calling write_report.`,
      at: now.toISOString(),
    };
    run.requeue = false;
    return { address: run.address, closed, finish: "exhausted" };
  }
  run.finishNudges = (run.finishNudges ?? 0) + 1;
  run.restarts = (run.restarts ?? 0) + 1;
  run.nudge = "finish";
  return { address: run.address, closed, finish: "queued" };
}

/**
 * A model probe came back, sent for the outage that started at `outageSince`. An answer closes the
 * outage exactly as a completed turn does (the poll then looks back to its start, capped). A
 * failure counts like a failed probe run: the next probe goes after the backoff already scheduled.
 */
export function applyModelProbe(state: State, outageSince: string, outcome: ModelProbeOutcome, now: Date, timing: ProbeTiming = DEFAULT_TIMING): { closed?: Outage } {
  state.health.lastModelProbe = {
    at: now.toISOString(),
    ok: outcome.ok,
    ...(outcome.status !== undefined ? { status: outcome.status } : {}),
    ...(outcome.inputTokens !== undefined ? { inputTokens: outcome.inputTokens } : {}),
    ...(outcome.outputTokens !== undefined ? { outputTokens: outcome.outputTokens } : {}),
  };
  // The outage it was sent for is over already (a turn completed meanwhile): nothing to decide.
  if (state.outage?.since !== outageSince) return {};
  if (state.outage.probeAddress === MODEL_PROBE_ADDRESS) delete state.outage.probeAddress;
  if (outcome.ok) {
    const closed = recordCompletedTurn(state, now);
    if (closed) state.health.alertToClose = { outage: closed, until: now.toISOString() };
    return { closed };
  }
  const failure = toFailure({ code: "MODEL_PROBE_FAILED", message: outcome.message }, outcome.status, now);
  recordFailure(state, failure, now, timing);
  // A refusal about the request (a retired model id, a 400) still shows on the heartbeat.
  state.health.lastModelError = failure;
  return {};
}

/** Runs dispatched long ago that still have no report and nothing queued: the catch-all. */
export function applyWatchdog(state: State, now: Date, deadlineMs: number): string[] {
  const late: string[] = [];
  for (const run of Object.values(state.runs)) {
    if (run.dryRun || hasReport(run) || run.outcome || run.pendingError || run.nudge || run.requeue) continue;
    // A fix waiting for a person is not a silent run: its report says so.
    if (run.approval) continue;
    if (now.getTime() - Date.parse(run.createdAt) < deadlineMs) continue;
    run.pendingError = {
      code: "RUN_TIMED_OUT",
      message: `No report ${Math.round(deadlineMs / 60_000)} minutes after the run was dispatched.`,
      at: now.toISOString(),
    };
    late.push(run.address);
  }
  return late;
}

/** Trims an eve error and the status radoub saw into a Failure. */
export function toFailure(error: { code?: string; message?: string } | undefined, status: number | undefined, now: Date): Failure {
  return {
    code: error?.code ?? "UNKNOWN",
    ...(status !== undefined ? { status } : {}),
    message: (error?.message ?? "no message").slice(0, 1000),
    at: now.toISOString(),
  };
}

// --- with I/O ---

export async function onFailed(sessionId: string, failure: Failure, sessionEnded: boolean): Promise<FailedResult> {
  const timing = probeTiming();
  const result = await updateState((s) => applyFailed(s, sessionId, failure, sessionEnded, new Date(), timing));
  await flush();
  return result;
}

export async function onCompleted(sessionId: string): Promise<CompletedResult> {
  const result = await updateState((s) => applyCompleted(s, sessionId, new Date()));
  if (result.closed || result.finish === "exhausted") await flush();
  return result;
}

const FLUSHING = Symbol.for("radoub.lifecycle.flushing");
const shared = globalThis as unknown as Record<symbol, Promise<void> | undefined>;

/**
 * Writes everything the state says is owed: error reports for runs that cannot finish, and the
 * outage alert (opened, updated after a probe, closed on recovery). Safe to call often and from
 * anywhere; a write that fails stays owed and is tried again on the next poll tick.
 */
export function flush(): Promise<void> {
  const next = (shared[FLUSHING] ?? Promise.resolve()).then(flushOnce).catch((error) => {
    console.error("flush failed; will retry on the next poll", error);
  });
  shared[FLUSHING] = next;
  return next;
}

async function flushOnce(): Promise<void> {
  const state = loadState();

  for (const run of Object.values(state.runs)) {
    const failure = run.pendingError;
    if (!failure) continue;
    try {
      await upsertRunReport(run.address, agentErrorReport(run, failure, { willRetry: run.requeue === true }));
    } catch (error) {
      console.error("agent-error report failed; will retry", run.address, error);
      continue;
    }
    await updateState((s) => {
      const r = s.runs[run.address];
      if (!r || r.pendingError?.at !== failure.at) return;
      delete r.pendingError;
      const repeat = r.outcome === "agent-error" && r.error?.code === failure.code;
      r.error = failure;
      r.outcome = "agent-error";
      if (!r.dryRun && !repeat) appendLedger(ledgerLine(r, "agent-error", new Date(), failure.code));
    });
    console.error("agent-error report written", run.address, failure.code, failure.status ?? "");
    // Only the last word: a run that will be restarted gets its Slack line when it ends.
    if (!run.dryRun && !run.requeue) notifyRun(run.address, { kind: "error", code: failure.code });
  }

  // A pushed fix whose CI result never came: say so on the report, and give the run an outcome.
  for (const run of Object.values(state.runs)) {
    const missing = run.ciMissing;
    if (!missing || missing.reported || run.dryRun) continue;
    const failure: Failure = { code: "CI_RESULT_MISSING", message: missing.message, at: missing.at };
    try {
      const line = `- \`${missing.sha.slice(0, 7)}\`: no CI result. ${quoteUpstream(missing.message, 400)}`;
      if (!run.issueNumber) throw new Error("no report issue to note it on");
      // Skipped when the real result came in after the note was owed.
      await addCiLine(run.address, line, "ci-missing", false, (r) => r.ci?.sha !== missing.sha);
    } catch (error) {
      console.error("CI-missing note failed; will retry", run.address, error);
      continue;
    }
    await updateState((s) => {
      const r = s.runs[run.address];
      if (!r?.ciMissing || r.ciMissing.at !== missing.at || r.ciMissing.reported) return;
      r.ciMissing.reported = true;
      // A result that arrives later still counts: record_ci_result then writes the newer line.
      if (r.ci?.sha === missing.sha) return;
      r.error = failure;
      r.outcome = "agent-error";
      appendLedger(ledgerLine(r, "agent-error", new Date(), failure.code));
    });
    console.error("CI-missing noted", run.address, missing.sha.slice(0, 7));
    notifyRun(run.address, { kind: "ci-missing", sha: missing.sha, message: missing.message });
  }

  // A rerun radoub started has its result: on the report (once the model wrote it) and in the ledger.
  for (const run of Object.values(state.runs)) {
    const rerun = run.rerun;
    if (!rerun?.conclusion || rerun.reported || rerun.error || run.dryRun || !run.reported || !run.issueNumber) continue;
    try {
      // A green rerun closes the report, unless a fix of the run still waits for its own CI.
      await addRerunLine(run.address, rerunLine(rerun), rerunLabel(rerun.conclusion), rerun.conclusion === "success" && run.fixShas.length === 0);
    } catch (error) {
      console.error("rerun result note failed; will retry", run.address, error);
      continue;
    }
    await updateState((s) => {
      const r = s.runs[run.address];
      if (!r?.rerun || r.rerun.attempt !== rerun.attempt || r.rerun.reported) return;
      r.rerun.reported = true;
      // A run with no outcome yet gets the rerun on the line it gets when it settles.
      if (r.outcome && !r.dryRun) appendLedger(ledgerLine(r, r.outcome, new Date(), r.outcome === "agent-error" ? r.error?.code : undefined));
    });
    console.error("rerun result noted", run.address, `attempt ${rerun.attempt}`, rerun.conclusion);
  }

  for (const run of Object.values(state.runs)) {
    const { approval, proposal } = run;
    if (!approval || approval.reported || !proposal || run.dryRun) continue;
    try {
      const patch = proposal.shown ?? readFileSync(proposal.patchPath, "utf8");
      await upsertRunReport(run.address, heldReport(run, proposal, patch));
    } catch (error) {
      console.error("held-for-approval report failed; will retry", run.address, error);
      continue;
    }
    const marked = await updateState((s) => {
      const r = s.runs[run.address];
      if (!r?.approval || r.approval.interactionId !== approval.interactionId) return false;
      // No ledger line yet: nothing has been pushed. The outcome is written when a person decides.
      r.approval.reported = true;
      return true;
    });
    console.error("fix held for approval", run.address, proposal.reasons.join("; "));
    // The Slack card only once the report with the diff exists: nobody approves a patch they can't read.
    if (marked) notifyRun(run.address, { kind: "held" });
  }

  const outage = state.outage;
  if (outage && (outage.alertIssue === undefined || outage.alertedProbes !== outage.probes)) {
    try {
      const number = await upsertOutageAlert(outage.alertIssue, outageReport(outage), false);
      if (outage.alertIssue === undefined) notifyOutage(outage);
      await updateState((s) => {
        if (!s.outage || s.outage.since !== outage.since) return;
        s.outage.alertIssue = number;
        s.outage.alertedProbes = outage.probes;
      });
      console.error("outage alert written", outage.kind, `probes=${outage.probes}`);
    } catch (error) {
      console.error("outage alert failed; will retry", error);
    }
  }

  const closing = state.health.alertToClose;
  if (closing) {
    try {
      await upsertOutageAlert(closing.outage.alertIssue, outageReport(closing.outage, closing.until), true);
      await updateState((s) => {
        if (s.health.alertToClose?.until === closing.until) delete s.health.alertToClose;
      });
      console.error("outage closed", `down since ${closing.outage.since}`);
      notifyOutage(closing.outage, closing.until);
    } catch (error) {
      console.error("closing the outage alert failed; will retry", error);
    }
  }
}
