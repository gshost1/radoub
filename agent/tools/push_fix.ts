import { defineTool } from "eve/tools";
import { z } from "zod";

import { github } from "../lib/config.ts";
import { MAX_FIX_ATTEMPTS } from "../lib/filter.ts";
import { commitAndPush } from "../lib/git.ts";
import { checkFixPaths } from "../lib/guards.ts";
import { getRunFor, saveDryRunFile, updateState } from "../lib/state.ts";

const MAX_PATCH_BYTES = 2 * 1024 * 1024;

export default defineTool({
  description:
    "Commit the current changes in the checked-out repo as one fix commit and push it to the failing branch. Fast-forward only; refuses the default branch, files under .github/, and more than two fix attempts per run.",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message"),
    message: z
      .string()
      .min(10)
      .max(2000)
      .describe("Commit message: a short subject line, a blank line, then what was wrong and what changed"),
  }),
  async execute({ run: address, message }, ctx) {
    const run = getRunFor(address, ctx.session.id);
    if (run.reportOnly && !run.dryRun) throw new Error(`${run.branch} is the default branch; diagnose and report only.`);
    if (run.fixShas.length >= MAX_FIX_ATTEMPTS) {
      throw new Error(`Already pushed ${run.fixShas.length} fixes for this run; report instead.`);
    }

    const sandbox = await ctx.getSandbox();
    const names = await sandbox.run({ command: "cd repo && git add -A && git diff --cached --name-only -z --no-renames HEAD" });
    if (names.exitCode !== 0) throw new Error(names.stderr.slice(-2000));
    const files = names.stdout.split("\0").filter(Boolean);
    checkFixPaths(files);

    const diff = await sandbox.run({ command: "cd repo && git diff --cached --binary HEAD" });
    if (diff.exitCode !== 0) throw new Error(diff.stderr.slice(-2000));
    if (Buffer.byteLength(diff.stdout) > MAX_PATCH_BYTES) throw new Error("Patch is over 2 MB; keep the fix minimal.");

    const subject = message.trim();
    if (run.dryRun) {
      const saved = saveDryRunFile(address, ".patch", `${subject}\n\n${diff.stdout}`);
      await updateState((s) => {
        s.runs[address]!.dryPatch = saved;
      });
      return { dryRun: true, saved, files };
    }
    const sha = await commitAndPush({
      address,
      repo: run.repo,
      branch: run.branch,
      expectedTip: run.lastPushedSha ?? run.sha,
      patch: diff.stdout.endsWith("\n") ? diff.stdout : `${diff.stdout}\n`,
      message: `${subject}\n\nDiagnosed from ${github().webUrl}/${run.repo}/actions/runs/${run.runId}\n`,
    });

    // Keep the sandbox in step with the remote so a second attempt diffs against this fix.
    await sandbox.run({ command: "cd repo && git commit -qm 'pushed fix' --no-verify" });

    await updateState((s) => {
      const r = s.runs[address]!;
      r.fixShas.push(sha);
      r.lastPushedSha = sha;
      s.fixes[sha] = { address, repo: run.repo, branch: run.branch, attempt: r.fixShas.length };
    });
    return { commit: sha, url: `${github().webUrl}/${run.repo}/commit/${sha}`, files };
  },
});
