import assert from "node:assert/strict";
import { test } from "node:test";

import { holdReasons, isTestPath, weakenedTests } from "../agent/lib/guards.ts";

const diff = (path: string, body: string, header = "") => `diff --git a/${path} b/${path}\n${header}--- a/${path}\n+++ b/${path}\n@@ -1,3 +1,3 @@\n${body}\n`;

test("test files are recognised across languages", () => {
  for (const path of ["tests/sum.test.ts", "src/__tests__/a.js", "pkg/sum_test.go", "tests/test_sum.py", "test_sum.py", "Tests/KeyTests.swift", "spec/sum_spec.rb", "app/SumTest.java", "e2e/login.ts", "src/a.spec.tsx", "test.sh", "tests.py", "conftest.py", "scripts/test-all.sh", "test_helper.rb"]) {
    assert.ok(isTestPath(path), path);
  }
  for (const path of ["src/sum.ts", "docs/testing.md", "src/contest.py", "latest/run.sh", "src/protest.go"]) assert.ok(!isTestPath(path), path);
});

test("removing an assertion without replacing it is flagged", () => {
  const reasons = weakenedTests(diff("tests/sum.test.ts", " const out = sum(2, 3);\n-expect(out).toBe(5);\n+// expect removed"));
  assert.deepEqual(reasons, ["tests/sum.test.ts: 1 checking line removed, 0 added"]);
});

test("changing an assertion one for one is not flagged; fixing the waiting is not flagged", () => {
  assert.deepEqual(weakenedTests(diff("tests/sum.test.ts", "-expect(out).toBe(5);\n+expect(out).toBe(6);")), []);
  assert.deepEqual(weakenedTests(diff("tests/ui.test.ts", "-await sleep(100);\n+await page.waitForSelector('#done');\n expect(await page.title()).toBe('x');")), []);
  assert.deepEqual(weakenedTests(diff("tests/sum.test.ts", "+expect(sum(1, 1)).toBe(2);")), []);
});

test("skip and always-pass markers are flagged in any of the usual spellings", () => {
  const cases: [string, string][] = [
    ["tests/a.test.ts", "+it.skip('adds', () => {"],
    ["tests/a.test.ts", "+xit('adds', () => {"],
    ["tests/a.test.ts", "+describe.skip('sum', () => {"],
    ["tests/test_a.py", "+@pytest.mark.skip(reason='flaky')"],
    ["tests/test_a.py", "+@unittest.skip('later')"],
    ["tests/test_a.py", "+@pytest.mark.xfail"],
    ["Tests/ATests.swift", "+        throw XCTSkip(\"later\")"],
    ["pkg/a_test.go", "+\tt.Skip(\"flaky\")"],
    ["tests/run.test.sh", "+bash check.sh || true"],
    ["src/ATest.java", "+    @Disabled"],
  ];
  for (const [path, body] of cases) assert.deepEqual(weakenedTests(diff(path, body)), [`${path}: adds a skip or always-pass marker`], body);
});

test("a shell test whose failing exit is replaced is flagged, wherever the file lives", () => {
  const body = '-if [ "$out" != "5" ]; then echo "FAIL"; exit 1; fi\n+if [ "$out" != "5" ]; then echo "FAIL"; true; fi';
  assert.deepEqual(weakenedTests(diff("test.sh", body)), ["test.sh: 1 checking line removed, 0 added"]);
  assert.deepEqual(weakenedTests(diff("scripts/test-all.sh", "-set -euo pipefail\n+set -uo pipefail")), ["scripts/test-all.sh: 1 checking line removed, 0 added"]);
  assert.deepEqual(weakenedTests(diff("tests/test_a.py", "-        raise AssertionError('bad')\n+        pass")), ["tests/test_a.py: 1 checking line removed, 0 added"]);
});

test("deleting a test file is flagged", () => {
  const patch = diff("tests/sum.test.ts", "-expect(sum(2, 3)).toBe(5);", "deleted file mode 100644\n");
  assert.deepEqual(weakenedTests(patch), ["tests/sum.test.ts: test file deleted"]);
});

test("the same edits outside test files are not this guard's business", () => {
  assert.deepEqual(weakenedTests(diff("src/sum.ts", "-assert(a > 0);\n+// it.skip")), []);
});

test("several files are judged one by one", () => {
  const patch = diff("src/sum.ts", "-return a - b;\n+return a + b;") + diff("tests/a.test.ts", "-expect(x).toBe(1);") + diff("tests/b.test.ts", "-expect(y).toBe(1);\n+expect(y).toBe(2);");
  assert.deepEqual(weakenedTests(patch), ["tests/a.test.ts: 1 checking line removed, 0 added"]);
});

test("a verified fix that leaves the tests alone needs nobody; anything unverified waits", () => {
  const fix = diff("src/sum.ts", "-return a - b;\n+return a + b;");
  assert.deepEqual(holdReasons(fix, "verified-locally"), []);
  assert.deepEqual(holdReasons(fix, "unverified-macos"), ["unverified: the failing job needs macOS, so the fix was not rerun"]);
  assert.deepEqual(holdReasons(fix, "unverified"), ["unverified: the failing test was not rerun against this fix"]);
  assert.equal(holdReasons(diff("tests/a.test.ts", "-expect(x).toBe(1);"), "unverified").length, 2);
});

// --- sandbox limits, loop guard, held report ---
const { limitCommands, sandboxLimits } = await import("../agent/lib/sandbox-limits.ts");
const { fixesOnBranch } = await import("../agent/lib/filter.ts");
const { heldReport } = await import("../agent/lib/report.ts");

test("sandbox limits: defaults, validation, and the docker commands they become", () => {
  assert.throws(() => sandboxLimits({}), /RADOUB_SANDBOX_NETWORK/, "the open bridge is never the silent default");
  assert.deepEqual(sandboxLimits({ RADOUB_SANDBOX_OPEN_NETWORK: "1" }), { cpus: 2, memoryMb: 4096, pids: 1024 });
  assert.deepEqual(sandboxLimits({ RADOUB_SANDBOX_CPUS: "1.5", RADOUB_SANDBOX_MEMORY_MB: "2048", RADOUB_SANDBOX_PIDS: "256", RADOUB_SANDBOX_NETWORK: "radoub-sandbox" }), {
    cpus: 1.5,
    memoryMb: 2048,
    pids: 256,
    network: "radoub-sandbox",
  });
  assert.throws(() => sandboxLimits({ RADOUB_SANDBOX_OPEN_NETWORK: "1", RADOUB_SANDBOX_CPUS: "0" }), /RADOUB_SANDBOX_CPUS/);
  assert.throws(() => sandboxLimits({ RADOUB_SANDBOX_OPEN_NETWORK: "1", RADOUB_SANDBOX_MEMORY_MB: "lots" }), /RADOUB_SANDBOX_MEMORY_MB/);
  assert.throws(() => sandboxLimits({ RADOUB_SANDBOX_NETWORK: "x; rm -rf /" }), /RADOUB_SANDBOX_NETWORK/);
  const id = "0123456789ab";
  assert.deepEqual(limitCommands(id, { cpus: 2, memoryMb: 4096, pids: 1024 }), [
    ["update", "--cpus", "2", "--memory", "4096m", "--memory-swap", "4096m", "--pids-limit", "1024", id],
  ]);
  assert.deepEqual(limitCommands(id, { cpus: 2, memoryMb: 4096, pids: 1024, network: "radoub-sandbox" }).slice(1), [
    ["network", "connect", "radoub-sandbox", id],
    ["network", "disconnect", "bridge", id],
  ]);
  assert.throws(() => limitCommands("--privileged", { cpus: 1, memoryMb: 256, pids: 64 }), /container id/);
  assert.throws(() => limitCommands("", { cpus: 1, memoryMb: 256, pids: 64 }), /container id/);
});

test("the loop guard counts the agent's fixes on one branch within the window", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  const fix = (repo: string, branch: string, hoursAgo: number) => ({ address: "a", repo, branch, attempt: 1, at: new Date(now - hoursAgo * 3_600_000).toISOString() });
  const fixes = { a: fix("acme/x", "feat", 1), b: fix("acme/x", "feat", 5), c: fix("acme/x", "feat", 30), d: fix("acme/x", "other", 1), e: fix("acme/y", "feat", 1), f: { address: "a", repo: "acme/x", branch: "feat", attempt: 1 } };
  assert.equal(fixesOnBranch(fixes, "acme/x", "feat", new Date(now - 24 * 3_600_000)), 2);
  assert.equal(fixesOnBranch(fixes, "acme/x", "none", new Date(now - 24 * 3_600_000)), 0);
});

test("the held-for-approval report shows the reasons, the patch and how to decide", () => {
  const run = { address: "acme/x#7.1", repo: "acme/x", runId: 7, attempt: 1, branch: "feat", sha: "a".repeat(40), reportOnly: false, createdAt: "t", fixShas: [] };
  const patch = "diff --git a/tests/a.test.ts b/tests/a.test.ts\n-expect(x).toBe(1);\n~~~~\n@someone ```";
  const report = heldReport(run, { message: "Drop a check\n\nIt was wrong.", verification: "unverified", files: ["tests/a.test.ts"], reasons: ["tests/a.test.ts: 1 checking line removed, 0 added"], patchSha256: "ab12cd34ef56" + "0".repeat(52) }, patch);
  assert.deepEqual(report.labels, ["ci-failure", "needs-approval"]);
  assert.match(report.title, /fix held for approval/);
  assert.match(report.body, /did not push it/);
  assert.match(report.body, /1 checking line removed/);
  assert.match(report.body, /deploy\/approve\.sh 'acme\/x#7\.1' approve ab12cd34ef56\n/);
  assert.ok(!report.body.includes("<details>"), "the whole patch is in view");
  assert.match(report.body, /<!-- radoub run=acme\/x#7\.1 -->/);
  assert.equal(report.body.split("~~~~").length, 5, "neither the message nor the patch can close its fence");
  assert.ok(!report.body.includes("@someone"));
});

test("forms the first version of the check missed", () => {
  assert.deepEqual(weakenedTests(diff("tests/test_a.py", "-    assert total == 5\n+    pass")), ["tests/test_a.py: 1 checking line removed, 0 added"]);
  assert.deepEqual(weakenedTests(diff("tests/a_test.rs", "-    assert_eq!(sum(2, 3), 5);")), ["tests/a_test.rs: 1 checking line removed, 0 added"]);
  assert.deepEqual(weakenedTests(diff("tests/a.test.ts", "-expect(x).toBe(1);\n+// expect(x).toBe(1);")), ["tests/a.test.ts: 1 checking line removed, 0 added"], "a commented-out check is not a check");
  assert.deepEqual(weakenedTests(diff("tests/test_a.py", "-    assert total == 5\n+    # assert total == 5")), ["tests/test_a.py: 1 checking line removed, 0 added"]);
  const rename = "diff --git a/tests/test_a.py b/notes.txt\nsimilarity index 100%\nrename from tests/test_a.py\nrename to notes.txt\n";
  assert.deepEqual(weakenedTests(rename), [], "the renamed-to path is not a test");
  // The host diff is made without rename detection, so a rename arrives as a deletion:
  assert.deepEqual(weakenedTests(diff("tests/test_a.py", "-assert x", "deleted file mode 100644\n")), ["tests/test_a.py: test file deleted"]);
  assert.deepEqual(weakenedTests("diff --git c/tests/a.test.ts i/tests/a.test.ts\n-expect(x).toBe(1);\n"), ["a file header in the patch could not be read"], "an unreadable header is a reason to look, not a pass");
});

test("a patch cannot hide a test change by making git call the file binary", () => {
  const binary = "diff --git a/tests/test_auth.py b/tests/test_auth.py\nindex 1111111..2222222 100644\nBinary files a/tests/test_auth.py and b/tests/test_auth.py differ\n";
  assert.deepEqual(weakenedTests(binary), ["tests/test_auth.py: changed as a binary file, its content is not shown"]);
  const gitBinary = "diff --git a/tests/a.test.ts b/tests/a.test.ts\nindex 1111111..2222222 100644\nGIT binary patch\nliteral 5\n";
  assert.equal(weakenedTests(gitBinary).length, 1);
  assert.deepEqual(weakenedTests("diff --git a/assets/logo.png b/assets/logo.png\nBinary files a/assets/logo.png and b/assets/logo.png differ\n"), [], "a binary that is not a test is fine");
  const fix = diff("src/sum.ts", "-return a - b;\n+return a + b;");
  assert.deepEqual(holdReasons(fix, "verified-locally", ["src/sum.ts", ".gitattributes"]), [".gitattributes: changes how git treats files"]);
  assert.deepEqual(holdReasons(fix, "verified-locally", ["sub/.gitmodules"]), ["sub/.gitmodules: changes how git treats files"]);
  assert.deepEqual(holdReasons(fix, "verified-locally", ["src/sum.ts", "docs/gitattributes.md"]), []);
});
