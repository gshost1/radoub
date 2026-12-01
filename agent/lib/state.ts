// Small durable JSON store for dedupe, run bookkeeping, the outage breaker and the heartbeat.
// Single process, atomic writes.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { stateDir } from "./config.ts";
import type { FixRecord } from "./filter.ts";
import type { History } from "./history.ts";
import type { Outcome } from "./ledger.ts";
import type { Failure, Health, Outage } from "./outage.ts";
import type { Witness } from "./witness.ts";

export interface RerunRecord {
  at: string;
  /** The attempt the rerun started. */
  attempt: number;
  /** The failed jobs that were rerun, by name. */
  jobs: string[];
  /** The request was refused (no permission, or GitHub said no). Not tried again. */
  error?: string;
  /** GitHub's conclusion of the rerun attempt, or `no-result` past the deadline. */
  conclusion?: string;
  settledAt?: string;
  url?: string;
  reported?: boolean;
}

export interface RunRecord {
  address: string;
  repo: string;
  runId: number;
  attempt: number;
  branch: string;
  sha: string;
  reportOnly: boolean;
  /** The head "branch" is not a branch on the remote (a tag push, or deleted since): report only. */
  notABranch?: boolean;
  /** Workflow name and trigger, for the task message. */
  workflow?: string;
  /** The workflow that failed. Only its result on a fix commit counts as the fix's CI result. */
  workflowId?: number;
  /** When radoub first saw the run. */
  createdAt: string;
  /** When the CI run itself finished, from GitHub. */
  failedAt?: string;
  issueNumber?: number;
  /** Set before the report issue is created, so a crash in between cannot create a second one. */
  reportStartedAt?: string;
  fixShas: string[];
  /** Remote tip we expect before the next push: the run's sha, then our last fix. */
  lastPushedSha?: string;
  firstPushAt?: string;
  /** When the latest fix was pushed: the CI-result deadline counts from here. */
  lastPushAt?: string;
  /** The latest fix's CI result never arrived. Written by the host; `reported` once on the report and in the ledger. */
  ciMissing?: { sha: string; at: string; message: string; reported?: boolean };
  /**
   * radoub reran the failed jobs (only cancelled or log-less jobs; see lib/rerun.ts), at most once
   * per run attempt. `attempt` is the new attempt GitHub started. `conclusion` comes from GitHub,
   * read by the host; `reported` once it is on the report and in the ledger.
   */
  rerun?: RerunRecord;
  /** Set when a fix commit's own CI failed: the run whose logs to read next. */
  ciRun?: { runId: number; attempt: number };
  /** Evaluation run: push_fix and write_report save files under dryRunDir() instead. */
  dryRun?: boolean;
  /** Where a dry run's push_fix saved its patch. */
  dryPatch?: string;
  /** eve session handling this run, so a failed turn can be traced back to it. */
  sessionId?: string;
  /** Where a dry run's write_report saved the report. */
  dryReport?: string;
  /** Turns that ended on an upstream model error, and turns that ended before the report. */
  modelRetries?: number;
  finishNudges?: number;
  /** A message the poll sends to the session on its next tick. */
  nudge?: "resume" | "finish";
  /** Cached CI history before this run (see lib/history.ts). */
  history?: History;
  /** The model wrote its report (as opposed to a host-written error report). */
  reported?: boolean;
  verification?: string;
  /** The host settled the run without a model session: its failed jobs had nothing to diagnose (lib/triage.ts). */
  hostTriaged?: boolean;
  /** The model reported the failure as a flake, with evidence. */
  flake?: boolean;
  /** The latest CI result on one of our fix commits. Written by the host from GitHub's answer, never from the model. */
  ci?: { sha: string; conclusion: "success" | "failure"; at: string; url?: string };
  /** The CI follow-up being handled, so a failed delivery can be delivered again (bounded). */
  followup?: { key: string; tries: number };
  /** The model reported again after a red CI result on its fix. */
  reportedAfterRedCi?: boolean;
  /** The latest outcome written to the ledger. */
  outcome?: Outcome;
  /** The fix the model proposed: captured on the host by propose_fix, pushed by push_fix. */
  proposal?: {
    message: string;
    verification: string;
    files: string[];
    /** Why a person must approve the push; empty when it may go out by itself. */
    reasons: string[];
    patchPath: string;
    patchSha256: string;
    /** The patch as the host's git shows it, for the report a person reads. */
    shown?: string;
    at: string;
    /** The host's own rerun of the test command (lib/witness.ts). `verification` above already accounts for it. */
    witness?: Witness;
  };
  /** The latest pushed fix as the host recorded it: its verification, and the host's rerun of it. */
  pushedFix?: { verification: string; witness?: Witness };
  /** When push_fix last ran to an end (pushed, saved, refused or failed), or a person decided. */
  pushTriedAt?: string;
  /** The open approval request for the proposed fix, while the turn waits on a person. */
  approval?: { interactionId: string; at: string; reported?: boolean; patchSha256?: string; decidedBy?: string; claimedAt?: string; answeredAt?: string };
  /** The run's Slack thread, and the held-push card in it while it waits for a decision. */
  slack?: { channel: string; ts: string; heldTs?: string; heldText?: string; heldBlocks?: unknown[] };
  /** The run's thread on Vercel Board. */
  board?: { channel: string; id: string };
  /** The patch a person approved. push_fix pushes a held fix only when it is exactly this one. */
  approvedSha256?: string;
  /** Patches a person denied. They cannot be proposed again. */
  deniedSha256?: string[];
  /** A fix of this run was held once: from then on every push of the run needs a person. */
  guarded?: boolean;
  /** A host-side failure whose error report still has to be written. */
  pendingError?: Failure;
  /** The failure behind an agent-error outcome. */
  error?: Failure;
  /** The run failed on the model, not on its own merits: dispatch it again once the model is back. */
  requeue?: boolean;
  requeues?: number;
  /** Not before this time: a run that failed on the model waits before it is tried again. */
  requeueAfter?: string;
  /** Times this run went out as the outage probe. */
  probes?: number;
  /** Every restart of this run, of any kind. Never reset. */
  restarts?: number;
  turns?: number;
  tokens?: Tokens;
  /** The model that answered this run's calls (the configured one when they were made). */
  model?: string;
  /** Set by the sandbox when the run's commands ran in a macOS guest (see lib/sandbox-router.ts). */
  sandbox?: "xnu";
  /** Why a run that needed macOS got the Linux sandbox instead. */
  sandboxFallback?: string;
}

/** Token use of one run. `input` includes cache reads and writes, as eve counts it. */
export interface Tokens {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Only when the provider reports a price (the AI Gateway does). */
  costUsd?: number;
}

export interface State {
  runs: Record<string, RunRecord>;
  fixes: Record<string, FixRecord>;
  followups: Record<string, true>;
  health: Health;
  outage?: Outage;
}

export function dryRunDir(): string {
  return join(stateDir(), "dry-runs");
}

/** Writes one dry-run output (`.patch`, `.md`) named after the run address; returns its path. */
export function saveDryRunFile(address: string, ext: string, content: string): string {
  mkdirSync(dryRunDir(), { recursive: true, mode: 0o700 });
  const path = join(dryRunDir(), `${address.replace(/[^A-Za-z0-9._-]/g, "_")}${ext}`);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}

function statePath(): string {
  return join(stateDir(), "state.json");
}

function empty(): State {
  return { runs: {}, fixes: {}, followups: {}, health: { consecutiveFailures: 0 } };
}

export function loadState(): State {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), "utf8")) as Partial<State>;
    return {
      runs: parsed.runs ?? {},
      fixes: parsed.fixes ?? {},
      followups: parsed.followups ?? {},
      health: { ...parsed.health, consecutiveFailures: parsed.health?.consecutiveFailures ?? 0 },
      ...(parsed.outage ? { outage: parsed.outage } : {}),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
    throw error;
  }
}

// The build may load this module more than once (server and workflow bundles). One queue per
// process, whatever the number of module instances, keeps read-modify-write cycles in order.
const QUEUE = Symbol.for("radoub.state.queue");
const shared = globalThis as unknown as Record<symbol, Promise<unknown> | undefined>;

/** Serializes read-modify-write cycles so concurrent sessions cannot lose updates. */
export function updateState<T>(fn: (state: State) => T): Promise<T> {
  const next = (shared[QUEUE] ?? Promise.resolve()).then(() => {
    const state = loadState();
    const result = fn(state);
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    const tmp = `${statePath()}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, statePath());
    return result;
  });
  shared[QUEUE] = next.catch(() => {});
  return next;
}

/**
 * The run a tool call may act on: the one this session was started for. The address comes from the
 * model, so text injected into a log must not be able to point a tool at another run.
 */
export function getRunFor(address: string, sessionId: string): RunRecord {
  const run = getRun(address);
  if (run.sessionId !== sessionId) throw new Error(`Run ${address} does not belong to this session. Use the run id given in the task message.`);
  return run;
}

export function getRun(address: string): RunRecord {
  const run = loadState().runs[address];
  if (!run) throw new Error(`Unknown run ${address}. Use the run id given in the task message.`);
  return run;
}

export function findRunBySession(state: State, sessionId: string): RunRecord | undefined {
  return Object.values(state.runs).find((r) => r.sessionId === sessionId);
}

/**
 * The fix a report describes, as the host recorded it: the latest pushed one, or else the latest
 * proposal (held, denied, or saved by a dry run). Its verification is the most a report may claim.
 */
export function recordedFix(run: RunRecord): { verification: string; witness?: Witness } | undefined {
  return run.fixShas.length ? run.pushedFix : run.proposal;
}
