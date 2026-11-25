// findPushedFix against a real bare repository on disk (no network): the check that keeps a fix
// from being lost or pushed twice when the process dies between the push and its bookkeeping.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "radoub-git-"));
process.env.RADOUB_TEST_MODE = "1";
process.env.RADOUB_STATE_DIR = join(root, "state");
process.env.RADOUB_GITHUB_URL = `file://${join(root, "remote")}`;
const { findPushedFix, workDir } = await import("../agent/lib/git.ts");

const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: root,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

const REPO = "acme/widgets";
const ADDRESS = "acme/widgets#7.1";
const MARKER = "Radoub-Fix: acme/widgets#7.1/1";
const bare = join(root, "remote", "acme", "widgets.git");
const seed = join(root, "seed");
mkdirSync(bare, { recursive: true });
mkdirSync(seed, { recursive: true });
git(bare, "init", "-q", "--bare", "-b", "main");
git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
git(seed, "init", "-q", "-b", "feature");
git(seed, "remote", "add", "origin", bare);

function commit(message: string): string {
  writeFileSync(join(seed, "file.txt"), `${message}\n`);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", message);
  git(seed, "push", "-q", "origin", "feature");
  return git(seed, "rev-parse", "HEAD");
}

const failing = commit("Break it");
const args = { address: ADDRESS, repo: REPO, branch: "feature", expectedTip: failing, marker: MARKER };

test("no checkout yet: nothing was pushed", async () => {
  assert.deepEqual(await findPushedFix(args), { sha: null, tip: null });
});

test("the branch is where the run left it: nothing was pushed", async () => {
  const dir = workDir(ADDRESS);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "remote", "add", "origin", `${process.env.RADOUB_GITHUB_URL}/${REPO}.git`);
  assert.deepEqual(await findPushedFix(args), { sha: null, tip: failing });
});

test("a commit with this attempt's marker on top of the failing commit is our unrecorded push", async () => {
  const fix = commit(`Fix it\n\nDiagnosed from somewhere\n${MARKER}`);
  assert.deepEqual(await findPushedFix(args), { sha: fix, tip: fix });
  // Another attempt's marker does not match.
  assert.deepEqual(await findPushedFix({ ...args, marker: "Radoub-Fix: acme/widgets#7.1/2" }), { sha: null, tip: fix });
});

test("someone else's commit on the branch is not adopted, with or without the marker further down", async () => {
  const other = commit("Unrelated work by the owner");
  assert.deepEqual(await findPushedFix(args), { sha: null, tip: other });
});
