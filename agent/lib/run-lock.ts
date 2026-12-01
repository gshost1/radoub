import type { RunRecord } from "./state.ts";
import { WITNESS_TIMEOUT_MS } from "./witness.ts";

// One state-changing tool at a time per run, in the order the calls came in. A model may send
// propose_fix, push_fix and write_report in one step (parallel tool use), and eve runs them at
// once: push_fix then found no proposal yet, and the report could describe a push not made yet.
// Shared across module instances in the process, like the other per-run locks.
const LOCKS = Symbol.for("radoub.run.locks");
const shared = globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>;

export function inRunOrder<T>(address: string, work: () => Promise<T>): Promise<T> {
  const locks = (shared[LOCKS] ??= new Map());
  const next = (locks.get(address) ?? Promise.resolve()).then(work, work);
  const settled = next.catch(() => {});
  locks.set(address, settled);
  // Drop the entry once nothing is queued behind it, so the map does not grow with every run.
  void settled.then(() => {
    if (locks.get(address) === settled) locks.delete(address);
  });
  return next;
}

const POLL_MS = 250;
const PROPOSING = Symbol.for("radoub.run.proposing");
const proposing = () => ((globalThis as unknown as Record<symbol, Map<string, number> | undefined>)[PROPOSING] ??= new Map());

/** Marks a propose_fix of `address` as running; call the returned function when it ends. */
export function markProposing(address: string): () => void {
  const all = proposing();
  all.set(address, (all.get(address) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (all.get(address) ?? 1) - 1;
    if (left > 0) all.set(address, left);
    else all.delete(address);
  };
}

/**
 * Whether a push_fix may still be on its way for the latest proposal: one recorded in the last two
 * minutes, not tried yet, and not waiting for a person. eve runs push_fix's approval check before
 * the tool itself, so a write_report sent in the same step would otherwise get the lock first and
 * describe a push that has not happened.
 */
export function pushPending(run: Pick<RunRecord, "proposal" | "approval" | "pushTriedAt" | "dryRun" | "approvedSha256">, now = Date.now()): boolean {
  const p = run.proposal;
  if (!p || run.approval) return false;
  // A held patch nobody approved yet: the push waits for a person or refuses, it pushes nothing now.
  if (!run.dryRun && p.reasons.length > 0 && run.approvedSha256 !== p.patchSha256) return false;
  if (run.pushTriedAt && run.pushTriedAt >= p.at) return false;
  return now - Date.parse(p.at) < 120_000;
}

/** A propose_fix runs the host's rerun of the test up to three times (lib/witness.ts). */
const PROPOSING_MAX_MS = 3 * WITNESS_TIMEOUT_MS + 5 * 60_000;

/**
 * Waits until no propose_fix is running (at most PROPOSING_MAX_MS) and no push_fix is pending for
 * the run (at most `maxMs`).
 */
export async function afterPendingPush(address: string, read: () => Parameters<typeof pushPending>[0], maxMs = 60_000, proposingMaxMs = PROPOSING_MAX_MS): Promise<void> {
  const start = Date.now();
  const waiting = () => {
    const elapsed = Date.now() - start;
    return (elapsed < proposingMaxMs && proposing().has(address)) || (elapsed < maxMs && pushPending(read()));
  };
  while (waiting()) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
}
