import { defineTool } from "eve/tools";
import { z } from "zod";

import { github } from "../lib/config.ts";
import { MAX_FIX_ATTEMPTS } from "../lib/filter.ts";
import { commitAndPush, findPushedFix } from "../lib/git.ts";
import { checkFixPaths } from "../lib/guards.ts";
import { killSwitchOn } from "../lib/lifecycle.ts";
import { getRunFor, saveDryRunFile, updateState } from "../lib/state.ts";

const MAX_PATCH_BYTES = 2 * 1024 * 1024;

// One push at a time per run, whatever the number of module instances in the process.
const LOCKS = Symbol.for("radoub.push.locks");
const shared = globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>;

function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const locks = (shared[LOCKS] ??= new Map());
  const next = (locks.get(key) ?? Promise.resolve()).then(work, work);
  locks.set(
    key,
    next.catch(() => {}),
  );
  return next;
}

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
  execute({ run: address, message }, ctx) {
    return serialized(address, async () => {
      const run = getRunFor(address, ctx.session.id);
      if (killSwitchOn()) throw new Error("The operator has stopped the agent. Push nothing; write the report with what you found.");
      if (run.reportOnly && !run.dryRun) throw new Error(`${run.branch} is the default branch; diagnose and report only.`);
      if (run.fixShas.length >= MAX_FIX_ATTEMPTS) {
        throw new Error(`Already pushed ${run.fixShas.length} fixes for this run; report instead.`);
      }

      const sandbox = await ctx.getSandbox();
      // Identifies this attempt, so a push that was made but not recorded is found, not repeated.
      const marker = `Radoub-Fix: ${run.repo}#${run.runId}.${run.attempt}/${run.fixShas.length + 1}`;
      const expectedTip = run.lastPushedSha ?? run.sha;
      const record = (sha: string) =>
        updateState((s) => {
          const r = s.runs[address]!;
          if (!r.fixShas.includes(sha)) r.fixShas.push(sha);
          r.lastPushedSha = sha;
          r.firstPushAt ??= new Date().toISOString();
          s.fixes[sha] = { address, repo: run.repo, branch: run.branch, attempt: r.fixShas.length };
        });
      // Keeps the sandbox in step with the remote so a second attempt diffs against this fix.
      const syncSandbox = () => sandbox.run({ command: "cd repo && git add -A && git commit -qm 'pushed fix' --no-verify" });

      // This call may be a repeat: the process died after the push reached the remote and before
      // it was recorded, and eve runs the step again. By then the sandbox may hold no changes any
      // more, so look at the remote first, before asking the sandbox for a diff.
      if (!run.dryRun) {
        const { sha: already } = await findPushedFix({ address, repo: run.repo, branch: run.branch, expectedTip, marker });
        if (already) {
          await syncSandbox();
          await record(already);
          return { commit: already, url: `${github().webUrl}/${run.repo}/commit/${already}`, note: "This fix was already pushed by an earlier call." };
        }
      }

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
      const { sha, adopted } = await commitAndPush({
        address,
        repo: run.repo,
        branch: run.branch,
        expectedTip,
        patch: diff.stdout.endsWith("\n") ? diff.stdout : `${diff.stdout}\n`,
        message: `${subject}\n\nDiagnosed from ${github().webUrl}/${run.repo}/actions/runs/${run.runId}\n`,
        marker,
      });

      await syncSandbox();
      await record(sha);
      return { commit: sha, url: `${github().webUrl}/${run.repo}/commit/${sha}`, files, ...(adopted ? { note: "This fix was already pushed by an earlier call." } : {}) };
    });
  },
});
