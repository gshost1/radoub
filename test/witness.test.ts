import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { judgeWitness, patchSections, runWitness, testsOnlyPatch, unquotePath, witnessLines, type Witness } from "../agent/lib/witness.ts";

const section = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`;
const step = (exitCode: number | null) => ({ exitCode, tail: "" });
const witness = (before: number | null, after: number | null, testsOnly?: number | null): Witness => ({
  command: "bash test.sh",
  before: step(before),
  after: step(after),
  ...(testsOnly === undefined ? {} : { testsOnly: step(testsOnly) }),
  at: "2026-12-01T00:00:00.000Z",
});

test("a patch splits into its file sections", () => {
  const sections = patchSections(section("src/sum.sh") + section("tests/sum.test.ts"));
  assert.deepEqual(sections.map((s) => s.path), ["src/sum.sh", "tests/sum.test.ts"]);
  assert.equal(sections[1]!.text, section("tests/sum.test.ts"));
});

test("paths come from the +++ and --- lines, quoted or not", () => {
  const quoted = 'diff --git "a/tests/t\\303\\251st.py" "b/tests/t\\303\\251st.py"\n--- "a/tests/t\\303\\251st.py"\n+++ "b/tests/t\\303\\251st.py"\n@@ -1 +1 @@\n-a\n+b\n';
  assert.equal(unquotePath('"b/tests/t\\303\\251st.py"'), "b/tests/tést.py");
  assert.deepEqual(patchSections(quoted).map((s) => s.path), ["tests/tést.py"]);
  const spaced = "diff --git a/x b/c b/x b/c\n--- a/x b/c\t\n+++ b/x b/c\t\n@@ -1 +1 @@\n-a\n+b\n";
  assert.deepEqual(patchSections(spaced).map((s) => s.path), ["x b/c"]);
  const created = "diff --git a/tests/test_new.py b/tests/test_new.py\nnew file mode 100644\n--- /dev/null\n+++ b/tests/test_new.py\n@@ -0,0 +1 @@\n++++ b/not/a/header\n";
  assert.deepEqual(patchSections(created).map((s) => [s.path, s.created]), [["tests/test_new.py", true]]);
  const deleted = "diff --git a/tests/old.py b/tests/old.py\ndeleted file mode 100644\n--- a/tests/old.py\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n";
  assert.deepEqual(patchSections(deleted).map((s) => s.path), ["tests/old.py"]);
});

test("a quoted test path still counts as a test for the tests-only run", () => {
  const quoted = 'diff --git "a/tests/t\\303\\251st.py" "b/tests/t\\303\\251st.py"\n--- "a/tests/t\\303\\251st.py"\n+++ "b/tests/t\\303\\251st.py"\n@@ -1 +1 @@\n-a\n+b\n';
  assert.equal(testsOnlyPatch(section("src/sum.py") + quoted), quoted);
});

test("the tests-only patch exists only when a fix changes tests and other files", () => {
  assert.equal(testsOnlyPatch(section("src/sum.sh") + section("tests/sum.test.ts")), section("tests/sum.test.ts"));
  assert.equal(testsOnlyPatch(section("tests/sum.test.ts")), null);
  assert.equal(testsOnlyPatch(section("src/sum.sh")), null);
});

test("fail before and pass after is verified", () => {
  assert.deepEqual(judgeWitness(witness(1, 0), ""), { verified: true, reasons: [] });
  assert.deepEqual(judgeWitness(witness(1, 0, 1), ""), { verified: true, reasons: [] });
});

test("a command that passes without the fix, or fails with it, is not verification", () => {
  assert.equal(judgeWitness(witness(0, 0), "").verified, false);
  assert.match(judgeWitness(witness(0, 0), "").reasons[0]!, /passed without the fix/);
  assert.match(judgeWitness(witness(1, 2), "").reasons[0]!, /still fails with the fix \(exit 2\)/);
  assert.match(judgeWitness(witness(null, 0), "").reasons[0]!, /did not finish within 10 minutes without the fix/);
  // The shell could not run it: that is not the CI failure.
  assert.match(judgeWitness(witness(127, 0), "").reasons[0]!, /could not run its test without the fix/);
});

test("failing without the fix proves nothing when the command could not run its test", () => {
  const pytest = { ...witness(4, 0), command: "pytest tests/test_x.py" };
  assert.match(judgeWitness(pytest, "").reasons[0]!, /could not run its test/);
  // Exit 4 from something that is not pytest is an ordinary failure.
  assert.equal(judgeWitness({ ...witness(4, 0), command: "make check" }, "").verified, true);
});

test("a command that runs a file the fix creates does not verify it", () => {
  const patch = "diff --git a/tests/test_new.py b/tests/test_new.py\nnew file mode 100644\n--- /dev/null\n+++ b/tests/test_new.py\n@@ -0,0 +1 @@\n+def test_x(): pass\n";
  const judged = judgeWitness({ ...witness(1, 0), command: "python -m unittest tests/test_new.py" }, patch);
  assert.equal(judged.verified, false);
  assert.match(judged.reasons[0]!, /runs tests\/test_new.py, which the fix creates/);
});

test("test changes that pass on their own hold the fix, but leave it verified", () => {
  const judged = judgeWitness(witness(1, 0, 0), "");
  assert.equal(judged.verified, true);
  assert.deepEqual(judged.reasons, ["host rerun: the test changes alone make the test pass, without the code change"]);
});

test("the report shows the command and what each rerun did", () => {
  assert.deepEqual(witnessLines(witness(1, 0, 1)), [
    "Host rerun of `bash test.sh`: without the fix it failed (exit 1); with the fix it passed.",
    "With only the fix's test changes it failed (exit 1).",
  ]);
  assert.deepEqual(witnessLines(undefined), []);
});

// A sandbox that runs commands in a temporary directory, as the stub sandbox does.
function dirSandbox(root: string) {
  return {
    run({ command, signal }: { command: string; signal?: AbortSignal }) {
      return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
        execFile("bash", ["-c", command], { cwd: root, signal }, (error, stdout, stderr) => {
          const code = (error as { code?: unknown } | null)?.code;
          resolve({ exitCode: error ? (typeof code === "number" ? code : 137) : 0, stdout, stderr });
        });
      });
    },
    async writeBinaryFile({ path, content }: { path: string; content: Uint8Array }) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    },
  };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function repo(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "radoub-witness-"));
  const sandbox = dirSandbox(root);
  mkdirSync(join(root, "repo"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, "repo", path)), { recursive: true });
    writeFileSync(join(root, "repo", path), content);
  }
  const git = "git -c user.name=t -c user.email=t@example.com";
  const init = await sandbox.run({ command: `cd repo && git init -q && git add -A && ${git} commit -qm base` });
  assert.equal(init.exitCode, 0, init.stderr);
  return { root, sandbox };
}

async function staged(sandbox: ReturnType<typeof dirSandbox>) {
  const diff = await sandbox.run({ command: "cd repo && git add -A && git diff --cached --binary HEAD" });
  return diff.stdout.endsWith("\n") ? diff.stdout : `${diff.stdout}\n`;
}

const SUM = { "sum.sh": "echo $(( $1 - $2 ))\n", "test.sh": 'set -e\n[ "$(bash sum.sh 2 3)" = 5 ] || { echo FAIL; exit 1; }\n' };

test("the host reruns the test without and with the fix, and puts the fix back", async (t) => {
  const { root, sandbox } = await repo(SUM);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "repo/sum.sh"), "echo $(( $1 + $2 ))\n");
  const patch = await staged(sandbox);
  const seen = await runWitness(sandbox, { patch, patchSha256: sha(patch), command: "bash test.sh", hash: sha });
  assert.equal(seen.before.exitCode, 1);
  assert.match(seen.before.tail, /FAIL/);
  assert.equal(seen.after.exitCode, 0);
  assert.equal(seen.testsOnly, undefined);
  assert.equal(readFileSync(join(root, "repo/sum.sh"), "utf8"), "echo $(( $1 + $2 ))\n");
  assert.equal(sha(await staged(sandbox)), sha(patch));
});

test("a weakened test next to a code change is caught by running the test change alone", async (t) => {
  const { root, sandbox } = await repo({ ...SUM, "tests/check.sh": "bash sum.sh 2 3 | grep -qx 5\n" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A harmless code change, and the test turned into one that always passes.
  writeFileSync(join(root, "repo/sum.sh"), "# sums\necho $(( $1 - $2 ))\n");
  writeFileSync(join(root, "repo/tests/check.sh"), "bash sum.sh 2 3 >/dev/null; true\n");
  const patch = await staged(sandbox);
  const seen = await runWitness(sandbox, { patch, patchSha256: sha(patch), command: "bash tests/check.sh", hash: sha });
  assert.deepEqual([seen.before.exitCode, seen.after.exitCode, seen.testsOnly?.exitCode], [1, 0, 0]);
  assert.deepEqual(judgeWitness(seen, patch).reasons, ["host rerun: the test changes alone make the test pass, without the code change"]);
  assert.equal(sha(await staged(sandbox)), sha(patch));
});

test("a command that does not finish in time counts as not finished, and the fix still goes back", async (t) => {
  const { root, sandbox } = await repo(SUM);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "repo/sum.sh"), "echo $(( $1 + $2 ))\n");
  const patch = await staged(sandbox);
  const seen = await runWitness(sandbox, { patch, patchSha256: sha(patch), command: "sleep 5", hash: sha, timeoutMs: 200 });
  assert.equal(seen.before.exitCode, null);
  assert.equal(judgeWitness(seen, patch).verified, false);
  assert.equal(sha(await staged(sandbox)), sha(patch));
});

test("a test command ending in a pipe fails when the test does", async (t) => {
  const { root, sandbox } = await repo(SUM);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "repo/sum.sh"), "echo $(( $1 + $2 ))\n");
  const patch = await staged(sandbox);
  const seen = await runWitness(sandbox, { patch, patchSha256: sha(patch), command: "bash test.sh 2>&1 | tail -5", hash: sha });
  assert.deepEqual([seen.before.exitCode, seen.after.exitCode], [1, 0]);
});

test("a test that leaves a process holding its output open still ends at the deadline", async (t) => {
  const { root, sandbox } = await repo(SUM);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "repo/sum.sh"), "echo $(( $1 + $2 ))\n");
  const patch = await staged(sandbox);
  // A sandbox whose run() ignores the abort, as one waiting for its pipes to close would.
  const deaf = { ...sandbox, run: ({ command }: { command: string }) => (command.includes("test.sh") ? new Promise<never>(() => {}) : sandbox.run({ command })) };
  const seen = await runWitness(deaf, { patch, patchSha256: sha(patch), command: "bash test.sh", hash: sha, timeoutMs: 100 });
  assert.deepEqual([seen.before.exitCode, seen.after.exitCode], [null, null]);
  assert.equal(sha(await staged(sandbox)), sha(patch));
});

test("a fix that does not apply cleanly is never reset away", async (t) => {
  const { root, sandbox } = await repo(SUM);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "repo/sum.sh"), "echo $(( $1 + $2 ))\n");
  await staged(sandbox);
  // A patch for some other tree: the check fails before the repo is touched.
  const other = section("nope.txt");
  await assert.rejects(runWitness(sandbox, { patch: other, patchSha256: sha(other), command: "bash test.sh", hash: sha }), /does not apply cleanly/);
  assert.equal(readFileSync(join(root, "repo/sum.sh"), "utf8"), "echo $(( $1 + $2 ))\n");
});

test("a fix that cannot be put back is an error, not a silent change", async (t) => {
  const { root, sandbox } = await repo(SUM);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "repo/sum.sh"), "echo $(( $1 + $2 ))\n");
  const patch = await staged(sandbox);
  await assert.rejects(runWitness(sandbox, { patch, patchSha256: "0".repeat(64), command: "bash test.sh", hash: sha }), /does not hold the proposed fix/);
});
