import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { defineTool } from "eve/tools";
import { z } from "zod";

import { git, inspectPatch, workDir } from "../lib/git.ts";
import { checkFixPaths, effectiveVerification, holdReasons, VERIFIED } from "../lib/guards.ts";
import { MAX_SHOWN_PATCH } from "../lib/report.ts";
import { getRunFor, updateState } from "../lib/state.ts";
import { inRunOrder, markProposing } from "../lib/run-lock.ts";
import { failedForReal, judgeWitness, runWitness, type Witness } from "../lib/witness.ts";

const MAX_PATCH_BYTES = 2 * 1024 * 1024;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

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
      .enum(["verified-locally", "verified-macos-hosted", "unverified-macos", "unverified"])
      .describe(
        "verified-locally only if the real failing test failed before this fix and passes after it, in the sandbox. verified-macos-hosted: the same, in this run's macOS guest (checkout_commit says when the sandbox is one).",
      ),
    testCommand: z
      .string()
      .min(1)
      .max(2000)
      .optional()
      .describe(
        "Required with a verified-* claim: the one shell command you used to rerun only the real failing test. The host reruns it itself, from the repo directory in a fresh shell, without your fix (it must fail) and with it (it must pass), so include any setup it needs (e.g. `. /tmp/venv/bin/activate && pytest tests/test_x.py::test_y`).",
      ),
  }),
  async execute({ run: address, message, verification: claimed, testCommand }, ctx) {
    // Marked before anything is awaited: a write_report of the same step must see it.
    const done = markProposing(address);
    return inRunOrder(address, async () => {
      const run = getRunFor(address, ctx.session.id);
      // The patch a person is looking at must stay the patch that gets pushed.
      if (run.approval) throw new Error("A fix of this run is waiting for a person's decision. Wait for push_fix to return.");
      let verification = effectiveVerification(claimed, run.sandbox);
      if (VERIFIED.has(verification) && !testCommand?.trim()) {
        throw new Error(`${verification} needs testCommand: the command that reruns the failing test. The host reruns it before and after the fix. Without one, use unverified.`);
      }

      const sandbox = await ctx.getSandbox();
      const diff = await sandbox.run({ command: "cd repo && git add -A && git diff --cached --binary HEAD" });
      if (diff.exitCode !== 0) throw new Error(diff.stderr.slice(-2000));
      if (Buffer.byteLength(diff.stdout) > MAX_PATCH_BYTES) throw new Error("Patch is over 2 MB; keep the fix minimal.");
      const patch = diff.stdout.endsWith("\n") ? diff.stdout : `${diff.stdout}\n`;
      const patchSha256 = sha256(patch);
      if (run.deniedSha256?.includes(patchSha256)) throw new Error("A person denied exactly this fix. Do not propose it again; write the report.");

      // What the patch changes is read on the host, from the patch applied to the commit it will go
      // on. The sandbox made the patch; it does not get to describe it.
      const seen = await inspectPatch(address, run.lastPushedSha ?? run.sha, patch);
      checkFixPaths(seen.files);

      // The model's "verified" is checked by running its test command on the host's terms.
      let witness: Witness | undefined;
      let witnessReasons: string[] = [];
      let lowered = false;
      if (testCommand?.trim()) {
        // "Without the fix" must mean the commit the fix goes on, not wherever the model moved HEAD.
        const base = await git(workDir(address), ["rev-parse", `${run.lastPushedSha ?? run.sha}^{tree}`]);
        const head = await sandbox.run({ command: "cd repo && git rev-parse 'HEAD^{tree}'" });
        if (head.exitCode !== 0 || head.stdout.trim() !== base) {
          witnessReasons = ["host rerun: skipped, the sandbox's HEAD is not the commit the fix goes on"];
        } else {
          witness = await runWitness(sandbox, { patch, patchSha256, command: testCommand.trim(), hash: sha256 });
          const judged = judgeWitness(witness, patch);
          witnessReasons = judged.reasons;
          lowered = !judged.verified;
        }
        if (!witness) lowered = true;
        // Only ever lowered: a model that says unverified knows something the rerun cannot.
        if (lowered && VERIFIED.has(verification)) verification = "unverified";
      }

      // Judged twice: on the host's rendering, and on the raw patch, so neither can hide from the other.
      const judged = [...holdReasons(seen.diff, verification, seen.files), ...holdReasons(patch, verification, seen.files)];
      // A host rerun that lowered the claim says why; the general "unverified" line would only repeat it.
      const reasons = [...new Set([...witnessReasons, ...(lowered ? judged.filter((r) => !r.startsWith("unverified:")) : judged)])];
      // Once a fix of this run was held, the model's own "verified" is not enough any more.
      if (run.guarded && reasons.length === 0) reasons.push("an earlier fix of this run was held for a person");
      const held = reasons.length > 0 && !run.dryRun;
      if (held && seen.diff.length > MAX_SHOWN_PATCH) {
        throw new Error(`This fix needs a person's approval (${reasons[0]}) and is too large to review in a report. Make it smaller, or write the report without pushing.`);
      }

      const patchPath = `${workDir(address)}.proposal.patch`;
      mkdirSync(dirname(patchPath), { recursive: true, mode: 0o700 });
      writeFileSync(patchPath, patch, { mode: 0o600 });
      await updateState((s) => {
        const r = s.runs[address]!;
        r.proposal = { message: message.trim(), verification, files: seen.files, reasons, patchPath, patchSha256, shown: seen.diff, at: new Date().toISOString(), ...(witness ? { witness } : {}) };
      });
      return {
        files: seen.files,
        verification,
        ...(witness ? { hostRerun: hostRerun(witness) } : {}),
        needsApproval: held,
        reasons,
        next: held ? "Call push_fix. It will wait until a person approves or denies the push." : "Call push_fix.",
      };
    }).finally(done);
  },
});

/** What the model hears about the host's rerun: exit codes, and the output where it went wrong. */
function hostRerun(witness: Witness) {
  const show = (step: Witness["before"], expected: "fail" | "pass") => {
    const ok = expected === "fail" ? failedForReal(witness.command, step) : step.exitCode === 0;
    return { exitCode: step.exitCode, ...(ok ? {} : { outputTail: step.tail }) };
  };
  return {
    withoutFix: show(witness.before, "fail"),
    withFix: show(witness.after, "pass"),
    ...(witness.testsOnly ? { testChangesOnly: { exitCode: witness.testsOnly.exitCode } } : {}),
  };
}
