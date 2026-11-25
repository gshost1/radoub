import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { defineTool } from "eve/tools";
import { z } from "zod";

import { workDir } from "../lib/git.ts";
import { checkFixPaths, holdReasons } from "../lib/guards.ts";
import { getRunFor, updateState } from "../lib/state.ts";

const MAX_PATCH_BYTES = 2 * 1024 * 1024;

export default defineTool({
  description:
    "Record the current changes in the checked-out repo as the proposed fix, with its commit message. Call this before push_fix. The host keeps the exact patch: later edits in the sandbox are not part of it unless you call propose_fix again. Returns whether the push will need a person's approval and why.",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message"),
    message: z
      .string()
      .min(10)
      .max(2000)
      .describe("Commit message: a short subject line, a blank line, then what was wrong and what changed"),
    verification: z
      .enum(["verified-locally", "unverified-macos", "unverified"])
      .describe("verified-locally only if the real failing test failed before this fix and passes after it, in the sandbox"),
  }),
  async execute({ run: address, message, verification }, ctx) {
    const run = getRunFor(address, ctx.session.id);
    const sandbox = await ctx.getSandbox();
    const names = await sandbox.run({ command: "cd repo && git add -A && git diff --cached --name-only -z --no-renames HEAD" });
    if (names.exitCode !== 0) throw new Error(names.stderr.slice(-2000));
    const files = names.stdout.split("\0").filter(Boolean);
    checkFixPaths(files);

    const diff = await sandbox.run({ command: "cd repo && git diff --cached --binary HEAD" });
    if (diff.exitCode !== 0) throw new Error(diff.stderr.slice(-2000));
    if (Buffer.byteLength(diff.stdout) > MAX_PATCH_BYTES) throw new Error("Patch is over 2 MB; keep the fix minimal.");
    const patch = diff.stdout.endsWith("\n") ? diff.stdout : `${diff.stdout}\n`;

    const reasons = holdReasons(patch, verification);
    const patchPath = `${workDir(address)}.proposal.patch`;
    mkdirSync(dirname(patchPath), { recursive: true, mode: 0o700 });
    writeFileSync(patchPath, patch, { mode: 0o600 });
    await updateState((s) => {
      s.runs[address]!.proposal = {
        message: message.trim(),
        verification,
        files,
        reasons,
        patchPath,
        patchSha256: createHash("sha256").update(patch).digest("hex"),
        at: new Date().toISOString(),
      };
    });
    return {
      files,
      needsApproval: reasons.length > 0 && !run.dryRun,
      reasons,
      next: reasons.length > 0 && !run.dryRun ? "Call push_fix. It will wait until a person approves or denies the push." : "Call push_fix.",
    };
  },
});
