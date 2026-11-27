import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkFixPaths } from "../agent/lib/guards.ts";
import { pickHistory, type PastRun } from "../agent/lib/history.ts";
import { errorLines, failedStepNames, runnerKind, selectFailedJobs, summarizeJobConclusions, tailLog } from "../agent/lib/logs.ts";
import { ciSection, defang, reportBody, reportLabels } from "../agent/lib/report.ts";
import type { RunRecord } from "../agent/lib/state.ts";

process.env.RADOUB_STATE_DIR = mkdtempSync(join(tmpdir(), "radoub-"));
process.env.RADOUB_OWNER = "acme";
process.env.RADOUB_REPORT_REPO = "acme/reports";
const { dryRunIntake, intake } = await import(
  "../agent/lib/intake.ts"
);
const { loadState } = await import("../agent/lib/state.ts");

test("tailLog keeps the end and strips timestamps", () => {
  const log = Array.from({ length: 10 }, (_, i) => `2026-10-30T01:02:03.4567890Z line ${i}`).join("\n") + "\n";
  assert.equal(tailLog(log, 3), "… 7 earlier lines omitted\nline 7\nline 8\nline 9");
});

test("runnerKind", () => {
  assert.equal(runnerKind(["macos-latest"]), "macos");
  assert.equal(runnerKind(["self-hosted", "linux", "x64"]), "linux");
  assert.equal(runnerKind(["ubuntu-latest"]), "linux");
});

test("selectFailedJobs prefers real failures and falls back to cancelled/non-passing jobs", () => {
  const mixed = [
    { name: "lint", conclusion: "success" },
    { name: "test", conclusion: "failure" },
    { name: "deploy", conclusion: "cancelled" },
  ];
  assert.deepEqual(selectFailedJobs(mixed), { failed: [{ name: "test", conclusion: "failure" }], fallback: false });

  const timedOut = [
    { name: "lint", conclusion: "success" },
    { name: "e2e", conclusion: "timed_out" },
    { name: "other", conclusion: "cancelled" },
  ];
  assert.deepEqual(selectFailedJobs(timedOut), { failed: [{ name: "e2e", conclusion: "timed_out" }], fallback: false });

  const cancelledOnly = [
    { name: "format", conclusion: "success" },
    { name: "skipped", conclusion: "skipped" },
    { name: "macos-e2e", conclusion: "cancelled" },
  ];
  assert.deepEqual(selectFailedJobs(cancelledOnly), { failed: [{ name: "macos-e2e", conclusion: "cancelled" }], fallback: true });

  const allGreen = [
    { name: "format", conclusion: "success" },
    { name: "optional", conclusion: "neutral" },
  ];
  assert.deepEqual(selectFailedJobs(allGreen), { failed: [], fallback: false });
  assert.deepEqual(summarizeJobConclusions([...cancelledOnly, { conclusion: null }]), {
    success: 1,
    skipped: 1,
    cancelled: 1,
    in_progress: 1,
  });
});

test("failedStepNames prefers failure/timed_out and falls back to cancelled", () => {
  assert.deepEqual(
    failedStepNames([
      { name: "checkout", conclusion: "success" },
      { name: "test", conclusion: "failure" },
      { name: "cleanup", conclusion: "cancelled" },
    ]),
    ["test"],
  );
  assert.deepEqual(
    failedStepNames([
      { name: "checkout", conclusion: "success" },
      { name: "e2e", conclusion: "cancelled" },
    ]),
    ["e2e"],
  );
  assert.deepEqual(failedStepNames(undefined), []);
});

test("checkFixPaths blocks workflows and empty fixes", () => {
  assert.throws(() => checkFixPaths([]));
  assert.throws(() => checkFixPaths([".github/workflows/test.yml"]));
  checkFixPaths(["src/a.ts"]);
});

test("checkFixPaths blocks build output", () => {
  assert.throws(() => checkFixPaths(["scripts/tests/__pycache__/t.cpython-311.pyc"]), /build output/);
  assert.throws(() => checkFixPaths(["a.pyc"]), /build output/);
  assert.throws(() => checkFixPaths(["web/node_modules/x/index.js"]), /build output/);
  assert.throws(() => checkFixPaths([".build/debug/keys"]), /build output/);
  checkFixPaths(["scripts/build/release.sh", "docs/node_modules.md"]);
});

const run: RunRecord = {
  address: "acme/x#1.1",
  repo: "acme/x",
  runId: 1,
  attempt: 1,
  branch: "feat",
  sha: "c".repeat(40),
  reportOnly: false,
  createdAt: "",
  fixShas: ["d".repeat(40)],
};

test("report body links the fix and defangs mentions", () => {
  const body = reportBody(run, { diagnosis: "cc @someone, broke", verification: "verified-locally" });
  assert.match(body, /commit\/d{40}/);
  assert.doesNotMatch(body, /@someone/);
  assert.equal(defang("a@b"), "a@​b");
  const updated = ciSection(body, "- `ddddddd`: green");
  assert.match(updated, /## CI on the fix\n- `ddddddd`: green\n\n/);
  assert.doesNotMatch(updated, /Pending\./);
  assert.match(ciSection(updated, "- second"), /green\n- second/);
});

test("reportLabels labels live runs with no pushed fix as no-fix", () => {
  assert.deepEqual(reportLabels({ dryRun: false, fixShas: [] }, "verified-locally"), ["ci-failure", "no-fix"]);
  assert.deepEqual(reportLabels({ dryRun: false, fixShas: [] }, "no-fix", true), ["ci-failure", "no-fix", "flake"]);
  assert.deepEqual(reportLabels({ dryRun: false, fixShas: ["a".repeat(40)] }, "verified-locally", true), ["ci-failure", "verified-locally"]);
  assert.deepEqual(reportLabels({ dryRun: true, fixShas: [] }, "unverified"), ["ci-failure", "unverified"]);
});

test("a fix that leaves failures is labelled partial and the report lists every failing test", () => {
  const failing = [
    { name: "RelayTests.testOff", addressed: true, note: "socket closed before connect" },
    { name: "TSan: data race in `Fake`", addressed: false, note: "needs macOS" },
  ];
  assert.deepEqual(reportLabels(run, "unverified-macos", false, failing), ["ci-failure", "unverified-macos", "partial"]);
  assert.deepEqual(reportLabels(run, "unverified-macos", false, [failing[0]!]), ["ci-failure", "unverified-macos"]);
  // Nothing pushed is not a partial fix.
  assert.deepEqual(reportLabels({ dryRun: false, fixShas: [] }, "no-fix", true, failing), ["ci-failure", "no-fix", "flake"]);
  assert.deepEqual(reportLabels({ dryRun: true, fixShas: [], dryPatch: "/p" }, "unverified", false, failing), ["ci-failure", "unverified", "partial"]);
  const body = reportBody(run, { diagnosis: "two failures, one fixed", verification: "unverified-macos", failingTests: failing });
  assert.match(body, /## Failing tests\n\*\*Partial fix:\*\* 1 of 2 failures are not addressed/);
  assert.match(reportBody({ ...run, dryRun: true }, { diagnosis: "two failures, one fixed", verification: "unverified-macos", failingTests: failing }), /would stay red/);
  assert.match(body, /- addressed: `RelayTests.testOff` — socket closed/);
  assert.match(body, /- \*\*not addressed\*\*: `TSan: data race in 'Fake'`/);
  assert.doesNotMatch(reportBody(run, { diagnosis: "one failure only", verification: "unverified" }), /Failing tests/);
});

test("intake dedupes and routes follow-ups", async () => {
  const ev = {
    action: "completed",
    repository: { full_name: "acme/x", default_branch: "main", owner: { login: "acme" } },
    workflow_run: {
      id: 7,
      run_attempt: 1,
      event: "push",
      conclusion: "failure",
      head_branch: "feat",
      head_sha: "e".repeat(40),
      actor: { login: "acme" },
      triggering_actor: { login: "acme" },
      head_repository: { full_name: "acme/x" },
    },
  };
  const first = await intake(ev, "bot[bot]");
  assert.ok("address" in first && first.address === "acme/x#7.1");
  assert.ok("ignored" in (await intake(ev, "bot[bot]")));
  assert.ok(loadState().runs["acme/x#7.1"]);
});

test("dry runs keep the scope rules, never dedupe, and propose fixes on main", async () => {
  const ev = {
    action: "completed",
    repository: { full_name: "acme/x", default_branch: "main", owner: { login: "acme" } },
    workflow_run: {
      id: 8,
      run_attempt: 1,
      event: "push",
      conclusion: "failure",
      head_branch: "main",
      head_sha: "f".repeat(40),
      actor: { login: "acme" },
      triggering_actor: { login: "acme" },
      head_repository: { full_name: "acme/x" },
    },
  };
  const a = await dryRunIntake(ev, "bot[bot]");
  const b = await dryRunIntake(ev, "bot[bot]");
  assert.ok("address" in a && "address" in b && a.address !== b.address);
  const record = loadState().runs[a.address]!;
  assert.equal(record.dryRun, true);
  assert.equal(record.reportOnly, false);
  assert.match(a.message, /DRY RUN/);
  const stranger = { ...ev, workflow_run: { ...ev.workflow_run, actor: { login: "someone" } } };
  assert.ok("ignored" in (await dryRunIntake(stranger, "bot[bot]")));
  const fork = { ...ev, workflow_run: { ...ev.workflow_run, head_repository: { full_name: "someone/x" } } };
  assert.ok("ignored" in (await dryRunIntake(fork, "bot[bot]")));
});

test("pickHistory never looks past the failure and falls back to the default branch", () => {
  const r = (id: number, sha: string, conclusion: string, createdAt: string, branch = "feat"): PastRun => ({
    id, sha, branch, conclusion, createdAt,
  });
  const failure = { id: 10, sha: "bad", createdAt: "2026-10-29T12:00:00Z" };
  const later = r(11, "fix", "success", "2026-10-29T13:00:00Z");
  const branch = [later, r(10, "bad", "failure", "2026-10-29T12:00:00Z"), r(9, "bad", "success", "2026-10-29T11:00:00Z"), r(8, "old", "failure", "2026-10-29T10:00:00Z")];
  const main = [r(5, "m2", "success", "2026-10-28T00:00:00Z", "main")];
  const h = pickHistory(failure, branch, main, [r(9, "bad", "success", "2026-10-29T11:00:00Z")]);
  // The pass on the same commit is a flake hint, not a last green; the later fix never shows.
  assert.equal(h.lastGreen?.sha, "m2");
  assert.deepEqual(h.recentRuns.map((x) => x.id), [9, 8]);
  assert.deepEqual(h.sameCommitEarlierRuns.map((x) => x.id), [9]);
  assert.equal(pickHistory(failure, [later], [], []).lastGreen, null);
});


test("errorLines finds the real failure far above the tail, with line numbers, and skips noise", () => {
  const log = [
    "2026-01-10T00:00:00.0000000Z Test Suite 'All tests' started",
    "Test Case '-[RelayHostTests testOff]' started.",
    "/src/RelayHostTests.swift:407: error: -[RelayHostTests testOff] : XCTAssertTrue failed",
    "Test Case '-[RelayHostTests testOff]' failed (0.2 seconds).",
    "Executed 12 tests, with 0 failures",
    "warning: unused variable",
    "Test Case '-[RelayHostTests testOff]' failed (0.2 seconds).",
    ...Array.from({ length: 50 }, (_, i) => `noise ${i}`),
    "Executed 357 tests, with 1 failure (0 unexpected)",
  ].join("\n");
  const lines = errorLines(log, 10);
  assert.deepEqual(lines, [
    "3: /src/RelayHostTests.swift:407: error: -[RelayHostTests testOff] : XCTAssertTrue failed",
    "4: Test Case '-[RelayHostTests testOff]' failed (0.2 seconds).",
  ]);
  assert.deepEqual(errorLines(log, 1000), [], "nothing above a tail that holds the whole log");
  assert.match(errorLines(Array.from({ length: 100 }, (_, i) => `error: e${i}`).join("\n"), 1, 5)[0]!, /^… 94 earlier matching lines omitted$/);
  // Colour codes, as cargo, pytest and vitest print them on GitHub Actions, do not hide an error.
  for (const line of ["\x1b[38;5;9merror[E0425]\x1b[0m: cannot find value `x`", "\x1b[31mFAILED\x1b[0m tests/a.py::t", "\x1b[31m×\x1b[39m src/a.test.ts > adds", "npm error code 1"]) {
    const found = errorLines(`${line}\nend`, 1);
    assert.equal(found.length, 1, JSON.stringify(line));
    assert.doesNotMatch(found[0]!, /\x1b/, "and the code is stripped from what the model reads");
  }
  assert.doesNotMatch(tailLog("\x1b[32mok\x1b[0m", 10), /\x1b/);
  for (const line of ["WARNING: ThreadSanitizer: data race (pid=4242)", "SUMMARY: ThreadSanitizer: data race RelayDoorbell.swift:41", "thread 'x' panicked at src/a.rs:3:5:", "error[E0425]: cannot find value", "FAILED tests/test_a.py::test_b - AssertionError", "##[error]Process completed with exit code 1.", "src/a.ts(3,1): error TS2304: x"]) {
    assert.equal(errorLines(`${line}\nend`, 1).length, 1, line);
  }
});
