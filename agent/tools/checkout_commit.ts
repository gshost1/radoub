import { defineTool } from "eve/tools";
import { z } from "zod";

import { botIdentity } from "../lib/config.ts";
import { fetchCommit } from "../lib/git.ts";
import { ensureHistory } from "../lib/history.ts";
import { getRun, getRunFor } from "../lib/state.ts";

export default defineTool({
  description:
    "Check out the failing commit into the sandbox, in the `repo` directory of the workspace (with git history, no credentials). Returns its absolute path. Run this before reading code or rerunning tests.",
  inputSchema: z.object({ run: z.string().describe("The run id from the task message") }),
  async execute({ run: address }, ctx) {
    const run = getRunFor(address, ctx.session.id);
    const { lastGreen } = await ensureHistory(address).catch(() => ({ lastGreen: null }));
    const tarball = await fetchCommit(address, run.repo, run.sha, run.branch, lastGreen ? [lastGreen.sha] : []);
    const bot = botIdentity();
    const sandbox = await ctx.getSandbox();
    await sandbox.writeBinaryFile({ path: ".radoub/repo.tgz", content: new Uint8Array(tarball) });
    const path = sandbox.resolvePath("repo");
    const result = await sandbox.run({
      command: [
        "rm -rf repo && mkdir -p repo",
        "tar -xzf .radoub/repo.tgz -C repo && rm .radoub/repo.tgz",
        // The tarball keeps the host's file owner, which git would otherwise refuse to trust.
        `git config --global --add safe.directory '${path}'`,
        "cd repo",
        `git config user.name '${bot.name}' && git config user.email '${bot.email}'`,
        "git remote remove origin",
        "git log --oneline -3",
      ].join(" && "),
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.slice(-2000));
    // The sandbox opened above; it records on the run when it is a macOS guest.
    const where = getRun(address);
    return {
      path,
      ...(where.sandbox === "xnu"
        ? { sandbox: "macOS 27.2 guest (hosted on xnulinux, not GitHub's macOS runner) with git, Swift and Xcode: rerun the failing macOS test here before and after the fix, and use verification verified-macos-hosted when it fails before and passes after." }
        : where.sandboxFallback
          ? { sandbox: `Linux: no macOS guest could be had (${where.sandboxFallback}). Swift and Xcode tests cannot run here.` }
          : {}),
      branch: run.branch,
      sha: run.sha,
      recentCommits: result.stdout.trim(),
      lastGreenSha: lastGreen?.sha ?? null,
      ...(lastGreen ? { changedSinceGreen: `git log --oneline ${lastGreen.sha}..HEAD; git diff --stat ${lastGreen.sha} HEAD` } : {}),
    };
  },
});
