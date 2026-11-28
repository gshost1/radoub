// Rerunning cancelled or log-less jobs: the host's checks, the result, the report and the ledger.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.RADOUB_STATE_DIR = mkdtempSync(join(tmpdir(), "radoub-rerun-"));
process.env.RADOUB_GITHUB_URL = "https://github.com";

const { rerunCancelledEnabled } = await import("../agent/lib/config.ts");
const { consider } = await import("../agent/lib/intake.ts");
const { ledgerLine } = await import("../agent/lib/ledger.ts");
const { reportBody, reportLabels, rerunSection, ciSection } = await import("../agent/lib/report.ts");
const { ownRerun, rerunEligibility, rerunLabel, rerunLine, rerunVerdict } = await import("../agent/lib/rerun.ts");
const { checkRerunPermission } = await import("../scripts/doctor.ts");
import type { RunRecord, State } from "../agent/lib/state.ts";
import type { WorkflowRunEvent } from "../agent/lib/filter.ts";

const on = { enabled: true, stopped: false };
const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  address: "acme/widgets#42.1",
  repo: "acme/widgets",
  runId: 42,
  attempt: 1,
  branch: "feature",
  sha: "a".repeat(40),
  reportOnly: false,
  createdAt: "2026-01-10T00:00:00.000Z",
  fixShas: [],
  ...over,
});
const cancelled = { id: 1, name: "macos-test", conclusion: "cancelled" };
const failed = { id: 2, name: "lint", conclusion: "failure" };
const passed = { id: 3, name: "build", conclusion: "success" };

test("RADOUB_RERUN_CANCELLED is off unless it is 1", () => {
  assert.equal(rerunCancelledEnabled({}), false);
  assert.equal(rerunCancelledEnabled({ RADOUB_RERUN_CANCELLED: "0" }), false);
  assert.equal(rerunCancelledEnabled({ RADOUB_RERUN_CANCELLED: "1" }), true);
  assert.throws(() => rerunCancelledEnabled({ RADOUB_RERUN_CANCELLED: "yes" }), /RADOUB_RERUN_CANCELLED/);
});

test("only cancelled or log-less failed jobs may be rerun", () => {
  assert.deepEqual(rerunEligibility(run(), [cancelled, passed], new Set(), on), { ok: true, jobs: ["macos-test"] });
  // A job that failed with a log is a real failure: diagnose it.
  const mixed = rerunEligibility(run(), [cancelled, failed], new Set(), on);
  assert.equal(mixed.ok, false);
  assert.match(!mixed.ok ? mixed.reason : "", /lint/);
  // The same failed job with no log (a lost runner) may be rerun.
  assert.deepEqual(rerunEligibility(run(), [cancelled, failed], new Set([2]), on), { ok: true, jobs: ["macos-test", "lint"] });
  assert.equal(rerunEligibility(run(), [passed], new Set(), on).ok, false, "nothing failed");
});

test("never when off, stopped, in a dry run, on a report-only run, on CI of a fix, or a second time", () => {
  const jobs = [cancelled];
  const refused = (over: Partial<RunRecord>, opts = on) => {
    const verdict = rerunEligibility(run(over), jobs, new Set(), opts);
    return verdict.ok ? "" : verdict.reason;
  };
  assert.match(refused({}, { enabled: false, stopped: false }), /off/);
  assert.match(refused({}, { enabled: true, stopped: true }), /stop file/);
  assert.match(refused({ dryRun: true }), /Dry run/);
  assert.match(refused({ reportOnly: true }), /report-only/);
  assert.match(refused({ ciRun: { runId: 43, attempt: 1 } }), /own fix/);
  assert.match(refused({ rerun: { at: "x", attempt: 2, jobs: ["t"] } }), /once/);
  assert.match(refused({ rerun: { at: "x", attempt: 2, jobs: ["t"], error: "403" } }), /refused/);
});

test("the rerun's result comes from GitHub, or is no-result past the deadline", () => {
  const rerun = { at: "2026-01-10T00:00:00.000Z" };
  const at = (min: number) => new Date(Date.parse(rerun.at) + min * 60_000);
  assert.deepEqual(rerunVerdict(rerun, undefined, at(5), 180 * 60_000), { kind: "wait" });
  assert.deepEqual(rerunVerdict(rerun, { status: "in_progress", conclusion: null }, at(5), 180 * 60_000), { kind: "wait" });
  assert.deepEqual(rerunVerdict(rerun, { status: "completed", conclusion: "success", html_url: "u" }, at(5), 180 * 60_000), { kind: "done", conclusion: "success", url: "u" });
  assert.deepEqual(rerunVerdict(rerun, { status: "queued" }, at(181), 180 * 60_000), { kind: "done", conclusion: "no-result" });
});

test("the attempt radoub's own rerun started is not investigated as a new failure", () => {
  const state: State = {
    runs: { "acme/widgets#42.1": run({ rerun: { at: "x", attempt: 2, jobs: ["t"] } }) },
    fixes: {},
    followups: {},
    health: { consecutiveFailures: 0 },
  };
  const ev = (attempt: number, id = 42): WorkflowRunEvent => ({
    action: "completed",
    repository: { full_name: "acme/widgets", default_branch: "main", owner: { login: "acme" } },
    workflow_run: {
      id,
      run_attempt: attempt,
      event: "push",
      conclusion: "failure",
      head_branch: "feature",
      head_sha: "a".repeat(40),
      actor: { login: "acme" },
      triggering_actor: { login: "acme" },
      head_repository: { full_name: "acme/widgets" },
    },
  });
  assert.ok(ownRerun(state, "acme/widgets", 42, 2));
  assert.deepEqual(consider(ev(2), "bot[bot]", state, "acme"), { ignored: "radoub's own rerun" });
  // A later attempt someone else started, or another run, is investigated as usual.
  assert.equal("kind" in consider(ev(3), "bot[bot]", state, "acme"), true);
  assert.equal("kind" in consider(ev(2, 99), "bot[bot]", state, "acme"), true);
  // A refused rerun started no attempt.
  state.runs["acme/widgets#42.1"]!.rerun!.error = "403";
  assert.equal(ownRerun(state, "acme/widgets", 42, 2), undefined);
});

test("the report says the jobs were rerun, and the result replaces Pending", () => {
  const r = run({ rerun: { at: "x", attempt: 2, jobs: ["macos-test"] } });
  const body = reportBody(r, { diagnosis: "The runner was lost; no code error.", verification: "no-fix" });
  assert.match(body, /## Rerun\nradoub reran the failed jobs \(`macos-test`\) as attempt 2\.\nPending\./);
  const line = rerunLine({ at: "x", attempt: 2, jobs: ["macos-test"], conclusion: "success", url: "https://github.com/acme/widgets/actions/runs/42/attempts/2" });
  const after = rerunSection(body, line);
  assert.match(after, /as attempt 2\.\n- Attempt 2 passed \(https:\/\/github\.com\/acme\/widgets\/actions\/runs\/42\/attempts\/2\)\./);
  assert.doesNotMatch(after, /Pending\./);
  assert.ok(after.includes("<!-- radoub run=acme/widgets#42.1 -->"), "the marker stays");
  // The CI section is untouched by it.
  assert.equal(ciSection(after, "- x"), after.replace("## CI on the fix\nn/a", "## CI on the fix\nn/a\n- x"));
  // No section for a refused rerun or a run with none.
  assert.doesNotMatch(reportBody(run(), { diagnosis: "x".repeat(20), verification: "no-fix" }), /## Rerun/);
  assert.doesNotMatch(reportBody(run({ rerun: { at: "x", attempt: 2, jobs: ["t"], error: "403" } }), { diagnosis: "x".repeat(20), verification: "no-fix" }), /## Rerun/);
  assert.equal(rerunLabel("success"), "rerun-green");
  assert.equal(rerunLabel("failure"), "rerun-red");
  assert.equal(rerunLabel("cancelled"), "rerun-red");
  assert.equal(rerunLabel("no-result"), "rerun-missing");
  assert.match(rerunLine({ at: "x", attempt: 2, jobs: [], conclusion: "fail`ure" }), /ended `failure`/);
});

test("the ledger line carries the rerun's attempt and conclusion", () => {
  const line = ledgerLine(run({ rerun: { at: "x", attempt: 2, jobs: ["t"], conclusion: "success" } }), "no-fix", new Date("2026-01-10T01:00:00Z"));
  assert.deepEqual(line.rerun, { attempt: 2, conclusion: "success" });
  assert.equal(ledgerLine(run({ rerun: { at: "x", attempt: 2, jobs: ["t"] } }), "no-fix", new Date()).rerun, undefined);
});

test("doctor: says whether each installation has actions:write, and writes nothing", () => {
  const read = [{ account: { login: "acme" }, permissions: { actions: "read", contents: "write" } }];
  const write = [{ account: { login: "acme" }, permissions: { actions: "write", contents: "write" } }];
  assert.equal(checkRerunPermission({}, read).level, "PASS");
  assert.equal(checkRerunPermission({}, write).level, "WARN", "a write permission nobody uses");
  const missing = checkRerunPermission({ RADOUB_RERUN_CANCELLED: "1" }, read);
  assert.equal(missing.level, "FAIL");
  assert.match(missing.detail, /acme \(actions:read\)/);
  assert.equal(checkRerunPermission({ RADOUB_RERUN_CANCELLED: "1" }, write).level, "PASS");
  assert.equal(checkRerunPermission({ RADOUB_RERUN_CANCELLED: "1" }, []).level, "FAIL");
  assert.equal(checkRerunPermission({ RADOUB_RERUN_CANCELLED: "maybe" }, write).level, "FAIL");
});

test("never after a fix was proposed or pushed, and the job list names every job GitHub reruns", () => {
  const pushed = rerunEligibility(run({ fixShas: ["b".repeat(40)] }), [cancelled], new Set(), on);
  assert.match(!pushed.ok ? pushed.reason : "", /fix was already/);
  // A lost-runner failure next to a cancelled job: GitHub reruns both, so both are named.
  assert.deepEqual(rerunEligibility(run(), [failed, cancelled, passed], new Set([2]), on), { ok: true, jobs: ["lint", "macos-test"] });
});

test("a report rewritten after the rerun settled keeps its result and label", () => {
  const r = run({ rerun: { at: "x", attempt: 2, jobs: ["t"], conclusion: "success", reported: true } });
  const body = reportBody(r, { diagnosis: "The runner was lost; no code error.", verification: "no-fix" });
  assert.match(body, /## Rerun\n[^\n]+\n- Attempt 2 passed/);
  assert.doesNotMatch(body, /Pending\./);
  assert.ok(reportLabels(r, "no-fix").includes("rerun-green"));
  assert.ok(!reportLabels(run({ rerun: { at: "x", attempt: 2, jobs: ["t"] } }), "no-fix").some((l) => l.startsWith("rerun-")));
});

test("a rerun line for a report with no rerun section goes before the run marker", () => {
  const body = reportBody(run(), { diagnosis: "x".repeat(20), verification: "no-fix" });
  const after = rerunSection(body, "- Attempt 2 passed.");
  assert.ok(after.endsWith("<!-- radoub run=acme/widgets#42.1 -->"));
  assert.match(after, /## Rerun\n- Attempt 2 passed\.\n\n<!-- radoub run=/);
});
