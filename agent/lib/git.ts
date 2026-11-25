// Host-side git: fetch the failing commit and push fix commits. The sandbox never sees a token.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { botIdentity, github, stateDir } from "./config.ts";
import { gitAuthEnv } from "./github.ts";
import { checkFixPaths } from "./guards.ts";

const exec = promisify(execFile);

export function workDir(address: string): string {
  return join(stateDir(), "work", address.replace(/[^A-Za-z0-9._-]/g, "_"));
}

export async function git(
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string>; input?: string } = {},
): Promise<string> {
  const child = exec("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env },
    maxBuffer: 256 * 1024 * 1024,
    encoding: "buffer",
  });
  if (opts.input !== undefined) {
    child.child.stdin?.end(opts.input);
  }
  const { stdout } = await child;
  return stdout.toString("utf8").trim();
}

/**
 * Shallow-fetches `sha` (plus `alsoFetch`, e.g. the last green commit, so the sandbox can diff
 * against it) into a fresh work dir and returns a tar.gz of the tree with its .git.
 */
export async function fetchCommit(
  address: string,
  repo: string,
  sha: string,
  branch: string,
  alsoFetch: string[] = [],
): Promise<Buffer> {
  const dir = workDir(address);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await git(dir, ["init", "-q"]);
  await git(dir, ["remote", "add", "origin", `${github().webUrl}/${repo}.git`]);
  await git(dir, ["fetch", "-q", "--depth=50", "origin", sha, ...alsoFetch], { env: await gitAuthEnv(repo) });
  await git(dir, ["checkout", "-q", "-B", branch, sha]);
  const { stdout } = await exec("tar", ["-czf", "-", "-C", dir, "."], {
    encoding: "buffer",
    maxBuffer: 1024 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Applies `patch` to `base` in the host work tree and returns what it changes, as the host's own
 * git sees it: the file list and a diff in a fixed format. The sandbox produced the patch, and
 * the sandbox is not trusted to describe it. Needs no network: `base` was fetched for the run.
 */
export async function inspectPatch(address: string, base: string, patch: string): Promise<{ files: string[]; diff: string }> {
  const dir = workDir(address);
  await git(dir, ["checkout", "-q", "-f", "--detach", base]);
  await git(dir, ["clean", "-qfdx"]);
  await git(dir, ["apply", "--index", "--whitespace=nowarn", "-"], { input: patch });
  // Fixed settings, and --text below: the patch itself can add .gitattributes or a NUL byte to
  // make git call a file binary and print no lines for it. Every file is shown as text.
  const fixed = ["-c", "diff.mnemonicPrefix=false", "-c", "diff.noprefix=false", "-c", "core.quotePath=true", "-c", "color.ui=false", "-c", "core.attributesFile=/dev/null"];
  const names = await git(dir, [...fixed, "diff", "--cached", "--name-only", "-z", "--no-renames", base]);
  const diff = await git(dir, [...fixed, "diff", "--cached", "--no-renames", "--text", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", base]);
  await git(dir, ["reset", "-q", "--hard", base]);
  return { files: names.split("\0").filter(Boolean), diff };
}

export async function remoteTip(dir: string, repo: string, branch: string): Promise<string | null> {
  const out = await git(dir, ["ls-remote", "origin", `refs/heads/${branch}`], { env: await gitAuthEnv(repo) });
  return out ? out.split(/\s+/)[0]! : null;
}

/**
 * Looks for a fix that is already on the remote: the branch tip is a commit that carries `marker`
 * and sits directly on `expectedTip`. That is what a push looks like that was made and then not
 * recorded, because the process died right after it. Returns that commit's sha, or null, and the
 * tip it saw.
 */
export async function findPushedFix(opts: {
  address: string;
  repo: string;
  branch: string;
  expectedTip: string;
  marker: string;
}): Promise<{ sha: string | null; tip: string | null }> {
  const dir = workDir(opts.address);
  // No checkout yet: nothing of ours can have been pushed.
  if (!existsSync(dir)) return { sha: null, tip: null };
  const auth = await gitAuthEnv(opts.repo);
  const tip = await remoteTip(dir, opts.repo, opts.branch);
  if (!tip || tip === opts.expectedTip) return { sha: null, tip };
  await git(dir, ["fetch", "-q", "--depth=2", "origin", tip], { env: auth });
  const message = await git(dir, ["log", "-1", "--format=%B", tip]);
  const parent = await git(dir, ["rev-parse", `${tip}^`]).catch(() => "");
  return { sha: parent === opts.expectedTip && message.split("\n").includes(opts.marker) ? tip : null, tip };
}

/**
 * Applies `patch` on top of `expectedTip` and pushes it as a new commit. Never forces.
 *
 * `marker` is a line unique to this fix attempt; it goes into the commit message. If the branch tip
 * is already a commit with that marker on top of `expectedTip`, an earlier call pushed this fix and
 * died before recording it: that commit is returned instead of pushing a second one.
 */
export async function commitAndPush(opts: {
  address: string;
  repo: string;
  branch: string;
  expectedTip: string;
  patch: string;
  message: string;
  marker: string;
}): Promise<{ sha: string; adopted: boolean }> {
  const dir = workDir(opts.address);
  const auth = await gitAuthEnv(opts.repo);
  const { sha: pushed, tip } = await findPushedFix(opts);
  if (pushed) return { sha: pushed, adopted: true };
  if (tip !== opts.expectedTip) {
    throw new Error(
      `Branch ${opts.branch} moved (expected ${opts.expectedTip.slice(0, 7)}, found ${tip?.slice(0, 7) ?? "none"}). Not pushing; report instead.`,
    );
  }
  await git(dir, ["fetch", "-q", "--depth=50", "origin", opts.expectedTip], { env: auth });
  await git(dir, ["checkout", "-q", "-f", "-B", opts.branch, opts.expectedTip]);
  await git(dir, ["clean", "-qfdx"]);
  await git(dir, ["apply", "--index", "--whitespace=nowarn", "-"], { input: opts.patch });
  // The authoritative path check: on the host, from the index the commit is made of. NUL-separated
  // and without rename detection, so a quoted or renamed path cannot slip past it.
  const staged = await git(dir, ["diff", "--cached", "--name-only", "-z", "--no-renames", opts.expectedTip]);
  checkFixPaths(staged.split("\0").filter(Boolean));
  const bot = botIdentity();
  const identity = ["-c", `user.name=${bot.name}`, "-c", `user.email=${bot.email}`];
  await git(dir, [...identity, "commit", "-q", "-F", "-"], { input: `${opts.message.trimEnd()}\n${opts.marker}\n` });
  const sha = await git(dir, ["rev-parse", "HEAD"]);
  // A plain refspec push: the server rejects anything that is not a fast-forward.
  await git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${opts.branch}`], { env: auth });
  return { sha, adopted: false };
}
