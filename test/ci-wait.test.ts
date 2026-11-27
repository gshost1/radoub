// A pushed fix whose CI result never comes: found by commit, waited for within limits, then
// reported missing instead of waiting forever.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ciVerdict, markCiMissing, waitingForCi, type Waiting } from "../agent/lib/ci-wait.ts";
import { addUsage, deriveOutcome } from "../agent/lib/ledger.ts";
import type { RunRecord, State } from "../agent/lib/state.ts";

const t0 = Date.parse("2026-01-10T00:00:00Z");
const at = (min: number) => new Date(t0 + min * 60_000);
const FIX = "f".repeat(40);
const DEADLINE = 180 * 60_000;

function run(over: Partial<RunRecord> = {}): RunRecord {
  return {
    address: "acme/x#7.1",
    repo: "acme/x",
    runId: 7,
    attempt: 1,
    branch: "feat",
    sha: "a".repeat(40),
    reportOnly: false,
    createdAt: at(-10).toISOString(),
    fixShas: [FIX],
    workflowId: 11,
    workflow: "CI (pull_request)",
    lastPushAt: at(0).toISOString(),
    reported: true,
    issueNumber: 3,
    ...over,
  };
}
const state = (...runs: RunRecord[]): State => ({ runs: Object.fromEntries(runs.map((r) => [r.address, r])), fixes: {}, followups: {}, health: { consecutiveFailures: 0 } });
const ghRun = (over: Record<string, unknown> = {}) => ({ id: 99, event: "pull_request", head_sha: FIX, head_branch: "feat", workflow_id: 11, status: "completed", conclusion: "success", html_url: "https://gh/run/99", ...over });
const waiting = (): Waiting => waitingForCi(state(run()), at(30))[0]!;

test("a pushed fix with no CI result is waiting; one with a result, a dry run or a final outcome is not", () => {
  assert.equal(waitingForCi(state(run()), at(30)).length, 1);
  assert.equal(waitingForCi(state(run({ ci: { sha: FIX, conclusion: "success", at: at(5).toISOString() } })), at(30)).length, 0);
  assert.equal(waitingForCi(state(run({ dryRun: true })), at(30)).length, 0);
  assert.equal(waitingForCi(state(run({ fixShas: [] })), at(30)).length, 0);
  assert.equal(waitingForCi(state(run({ outcome: "unverified-macos" })), at(30)).length, 0);
  // Reported missing: still looked up for a late result, for three days after the push.
  const noted = run({ ciMissing: { sha: FIX, at: at(200).toISOString(), message: "m" } });
  assert.equal(waitingForCi(state(noted), at(300))[0]?.noted, true);
  assert.equal(waitingForCi(state(noted), at(73 * 60)).length, 0);
  assert.equal(waiting().noted, false);
  // A red result on the first fix, then a second fix: the second one waits.
  const second = "e".repeat(40);
  assert.equal(waitingForCi(state(run({ fixShas: [FIX, second], ci: { sha: FIX, conclusion: "failure", at: at(5).toISOString() } })), at(30))[0]?.sha, second);
});

test("a finished run of the failed workflow is handed on, however long after the push", () => {
  const verdict = ciVerdict(waiting(), [ghRun()], at(400), DEADLINE);
  assert.equal(verdict.kind, "completed");
  assert.equal(verdict.kind === "completed" && verdict.runs[0]!.id, 99);
});

test("only the workflow that failed counts, and only on the fix commit", () => {
  const lint = ghRun({ workflow_id: 12 });
  const other = ghRun({ head_sha: "b".repeat(40) });
  assert.equal(ciVerdict(waiting(), [lint, other], at(30), DEADLINE).kind, "wait");
  const verdict = ciVerdict(waiting(), [lint, other], at(181), DEADLINE);
  assert.equal(verdict.kind, "missing");
  assert.match(verdict.kind === "missing" ? verdict.message : "", /No run of "CI \(pull_request\)" started on fffffff in 181 min/);
});

test("a run still going gets up to twice the deadline, then is named in the message", () => {
  const running = ghRun({ status: "queued", conclusion: null });
  assert.equal(ciVerdict(waiting(), [running], at(200), DEADLINE).kind, "wait");
  const verdict = ciVerdict(waiting(), [running], at(361), DEADLINE);
  assert.equal(verdict.kind, "missing");
  assert.match(verdict.kind === "missing" ? verdict.message : "", /still queued after 361 min: https:\/\/gh\/run\/99/);
});

test("a cancelled run says nothing about the fix: reported missing at the deadline, with its conclusion", () => {
  const cancelled = ghRun({ conclusion: "cancelled" });
  assert.equal(ciVerdict(waiting(), [cancelled], at(100), DEADLINE).kind, "wait");
  const verdict = ciVerdict(waiting(), [cancelled], at(180), DEADLINE);
  assert.match(verdict.kind === "missing" ? verdict.message : "", /ended "cancelled"/);
});

test("marking missing happens once, and not when the fix moved on or a result came in", () => {
  const s = state(run());
  assert.equal(markCiMissing(s, "acme/x#7.1", FIX, "gone", at(181)), true);
  assert.equal(markCiMissing(s, "acme/x#7.1", FIX, "gone", at(182)), false);
  assert.equal(markCiMissing(state(run()), "acme/x#7.1", "e".repeat(40), "m", at(181)), false);
  assert.equal(markCiMissing(state(run({ ci: { sha: FIX, conclusion: "success", at: at(9).toISOString() } })), "acme/x#7.1", FIX, "m", at(181)), false);
});

test("a result that arrives after the missing note still settles the run green", () => {
  const late = run({ outcome: "agent-error", ciMissing: { sha: FIX, at: at(181).toISOString(), message: "m", reported: true }, ci: { sha: FIX, conclusion: "success", at: at(300).toISOString() } });
  assert.equal(deriveOutcome(late), "fix-green");
});

test("usage adds up, cache reads and writes included, and stays compact when there are none", () => {
  let total = addUsage(undefined, { inputTokens: 10_000, outputTokens: 200 });
  assert.deepEqual(total, { input: 10_000, output: 200 });
  total = addUsage(total, { inputTokens: 12_000, outputTokens: 300, cacheReadTokens: 9_500, cacheWriteTokens: 2_000 });
  total = addUsage(total, { inputTokens: 13_000, outputTokens: 100, cacheReadTokens: 11_000, cacheWriteTokens: 1_500, costUsd: 0.0123 });
  assert.deepEqual(total, { input: 35_000, output: 600, cacheRead: 20_500, cacheWrite: 3_500, costUsd: 0.0123 });
});
