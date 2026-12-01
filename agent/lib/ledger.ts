// The ledger: `runs.jsonl` in the state directory, append-only, one line each time a run reaches
// an outcome. A run can get a later line (a fix pushed, then its CI result; an error, then a
// successful retry). The last line for a run is its outcome. README numbers are generated from it.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { stateDir } from "./config.ts";
import { MAX_FIX_ATTEMPTS } from "./filter.ts";
import { costUsdFor } from "./prices.ts";
import { updateState, type RunRecord, type Tokens } from "./state.ts";

export const OUTCOMES = ["fix-green", "fix-red", "unverified-macos", "no-fix", "flake", "agent-error"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface LedgerLine {
  at: string;
  repo: string;
  runId: number;
  attempt: number;
  outcome: Outcome;
  /** For agent-error: the error code. */
  code?: string;
  /** Seconds from the moment radoub saw the red run to its first pushed fix. */
  secondsDetectToPush?: number;
  /** Seconds from the moment radoub saw the red run to green CI on its fix. */
  secondsToGreen?: number;
  turns: number;
  /** Turns restarted after a model failure or after ending early. */
  resumes: number;
  /** `input` includes cache reads and writes. */
  tokens: Tokens;
  fixes: number;
  /** The model that handled the run, as configured when the line was written. */
  model?: string;
  /** What the run's tokens cost at list prices, from `model`; absent when radoub has no price for the model. */
  costUsd?: number;
  /** Settled on the host without a model session (lib/triage.ts). */
  hostTriaged?: true;
  /** radoub reran the failed jobs (cancelled or no log): the attempt it started and GitHub's conclusion. */
  rerun?: { attempt: number; conclusion: string };
}

/** Adds one model call's usage, as eve reports it, to a run's running total. */
export function addUsage(
  total: Tokens | undefined,
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; costUsd?: number },
): Tokens {
  const out: Tokens = { input: (total?.input ?? 0) + usage.inputTokens, output: (total?.output ?? 0) + usage.outputTokens };
  // Present (zero or not) once a call reported them, so the README knows which runs could cache.
  if (total?.cacheRead !== undefined || usage.cacheReadTokens !== undefined) out.cacheRead = (total?.cacheRead ?? 0) + (usage.cacheReadTokens ?? 0);
  if (total?.cacheWrite !== undefined || usage.cacheWriteTokens !== undefined) out.cacheWrite = (total?.cacheWrite ?? 0) + (usage.cacheWriteTokens ?? 0);
  const costUsd = (total?.costUsd ?? 0) + (usage.costUsd ?? 0);
  if (costUsd) out.costUsd = Math.round(costUsd * 1e6) / 1e6;
  return out;
}

function seconds(from: string, to: string): number {
  return Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
}

/** Pure: the ledger line for a run reaching `outcome` at `now`. */
export function ledgerLine(run: RunRecord, outcome: Outcome, now: Date, code?: string): LedgerLine {
  const at = now.toISOString();
  return {
    at,
    repo: run.repo,
    runId: run.runId,
    attempt: run.attempt,
    outcome,
    ...(code ? { code } : {}),
    ...(run.firstPushAt ? { secondsDetectToPush: seconds(run.createdAt, run.firstPushAt) } : {}),
    ...(outcome === "fix-green" ? { secondsToGreen: seconds(run.createdAt, at) } : {}),
    turns: run.turns ?? 0,
    resumes: run.restarts ?? 0,
    tokens: { input: 0, output: 0, ...run.tokens },
    fixes: run.fixShas.length,
    ...(run.model ? { model: run.model } : {}),
    ...(run.hostTriaged ? { hostTriaged: true as const } : {}),
    ...(run.rerun?.conclusion ? { rerun: { attempt: run.rerun.attempt, conclusion: run.rerun.conclusion } } : {}),
  };
}

export function ledgerPath(): string {
  return join(stateDir(), "runs.jsonl");
}

export function appendLedger(line: LedgerLine): void {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  // A run the host settled had no model; the configured one is not its model.
  const model = line.hostTriaged ? line.model : (line.model ?? process.env.RADOUB_MODEL?.trim());
  const costUsd = lineCostUsd({ ...line, ...(model ? { model } : {}) });
  const out = { ...line, ...(model ? { model } : {}), ...(costUsd !== undefined ? { costUsd } : {}) };
  appendFileSync(ledgerPath(), `${JSON.stringify(out)}\n`, { mode: 0o600 });
}

const validCost = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Pure: a line's cost in dollars: the recorded one, else computed from its tokens and model, else
 * the price the provider reported (the AI Gateway does, for models radoub has no price for).
 * Undefined when none of those exist.
 */
export function lineCostUsd(line: LedgerLine): number | undefined {
  if (validCost(line.costUsd)) return line.costUsd;
  const computed = costUsdFor(line.tokens, line.model);
  if (computed !== undefined) return computed;
  return validCost(line.tokens?.costUsd) && line.tokens.costUsd > 0 ? line.tokens.costUsd : undefined;
}

/** Pure: the last line per run, in first-seen order. Bad lines are skipped and counted. */
export function latestPerRun(text: string): { lines: LedgerLine[]; skipped: number } {
  const byRun = new Map<string, LedgerLine>();
  let skipped = 0;
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      const line = JSON.parse(raw) as LedgerLine;
      if (typeof line.repo !== "string" || !Number.isSafeInteger(line.runId) || !OUTCOMES.includes(line.outcome)) {
        skipped += 1;
        continue;
      }
      byRun.set(`${line.repo}#${line.runId}.${line.attempt}`, line);
    } catch {
      skipped += 1;
    }
  }
  return { lines: [...byRun.values()], skipped };
}

/**
 * Pure: the outcome a run has reached, or undefined while it is still open (a fix is pushed and
 * its CI result is not in yet, or CI was red and another attempt is allowed).
 */
export function deriveOutcome(run: RunRecord): Outcome | undefined {
  if (!run.reported) return run.outcome;
  if (run.fixShas.length === 0) return run.flake ? "flake" : "no-fix";
  const latest = run.fixShas.at(-1);
  const ci = run.ci;
  if (ci && ci.sha === latest) {
    if (ci.conclusion === "success") return "fix-green";
    if (run.fixShas.length >= MAX_FIX_ATTEMPTS || run.reportedAfterRedCi) return "fix-red";
    return undefined;
  }
  return run.verification === "unverified-macos" ? "unverified-macos" : undefined;
}

/** Recomputes the run's outcome and appends a ledger line when it changed. */
export function settleOutcome(address: string): Promise<Outcome | undefined> {
  return updateState((s) => {
    const run = s.runs[address];
    if (!run || run.dryRun) return undefined;
    const outcome = deriveOutcome(run);
    if (!outcome || outcome === run.outcome) return run.outcome;
    run.outcome = outcome;
    delete run.error;
    delete run.requeue;
    appendLedger(ledgerLine(run, outcome, new Date()));
    return outcome;
  });
}
