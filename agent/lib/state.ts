// Small durable JSON store for dedupe and run bookkeeping. Single process, atomic writes.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { stateDir } from "./config.ts";
import type { FixRecord } from "./filter.ts";
import type { History } from "./history.ts";

export interface RunRecord {
  address: string;
  repo: string;
  runId: number;
  attempt: number;
  branch: string;
  sha: string;
  reportOnly: boolean;
  createdAt: string;
  issueNumber?: number;
  fixShas: string[];
  /** Remote tip we expect before the next push: the run's sha, then our last fix. */
  lastPushedSha?: string;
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
}

export interface State {
  runs: Record<string, RunRecord>;
  fixes: Record<string, FixRecord>;
  followups: Record<string, true>;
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

export function loadState(): State {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), "utf8")) as Partial<State>;
    return { runs: parsed.runs ?? {}, fixes: parsed.fixes ?? {}, followups: parsed.followups ?? {} };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { runs: {}, fixes: {}, followups: {} };
    throw error;
  }
}

let queue: Promise<unknown> = Promise.resolve();

/** Serializes read-modify-write cycles so concurrent sessions cannot lose updates. */
export function updateState<T>(fn: (state: State) => T): Promise<T> {
  const next = queue.then(() => {
    const state = loadState();
    const result = fn(state);
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    const tmp = `${statePath()}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, statePath());
    return result;
  });
  queue = next.catch(() => {});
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
