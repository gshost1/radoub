import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { defineTool } from "eve/tools";
import { z } from "zod";

import { github, maxFixesPerBranchPerDay } from "../lib/config.ts";
import { fixesOnBranch, MAX_FIX_ATTEMPTS } from "../lib/filter.ts";
import { commitAndPush } from "../lib/git.ts";
import { killSwitchOn } from "../lib/lifecycle.ts";
import { getRunFor, loadState, saveDryRunFile, updateState } from "../lib/state.ts";
import { inRunOrder } from "../lib/run-lock.ts";

/** The identity POST /ci/approve answers with. Only it may approve or deny a push. */
export const OPERATOR_AUTH = {
  authenticator: "operator-token",
  principalType: "service",
  principalId: "operator",
  attributes: {},
} as const;

/** Runs `work` and records that push_fix ran to an end, whatever the end (see pushPending). */
async function tried<T>(address: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } finally {
    await updateState((s) => {
      const r = s.runs[address];
      if (r) r.pushTriedAt = new Date().toISOString();
    }).catch(() => undefined);
  }
}

export default defineTool({
  description:
    "Push the fix recorded by propose_fix as one commit to the failing branch. Fast-forward only; refuses the default branch, files under .github/, and more than two fix attempts per run. A fix that weakens a test or was not verified waits here for a person's approval.",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message"),
  }),
  approval: {
    // Held for a person: a diff that weakens a test, and any fix that was not verified. The
    // reasons were computed on the host by propose_fix, from the patch that will be pushed.
    request: ({ session, toolInput }) => {
      const address = typeof toolInput?.run === "string" ? toolInput.run : "";
      const run = loadState().runs[address];
      // Anything that is not a real, proposed push is refused by execute with a clear message.
      if (!run || run.sessionId !== session.id || run.dryRun || !run.proposal) return "not-applicable";
      if (run.proposal.reasons.length === 0) return "not-applicable";
      // Asked once per patch: a person's yes covers exactly the patch it was given for.
      return run.approvedSha256 === run.proposal.patchSha256 ? "not-applicable" : "user-approval";
    },
    prompt: ({ input }) => {
      const run = loadState().runs[input.run];
      const reasons = run?.proposal?.reasons ?? [];
      return `Push the proposed fix for ${input.run} to ${run?.repo ?? "?"}@${run?.branch ?? "?"}? Held because: ${reasons.join("; ") || "unknown"}`.slice(0, 1500);
    },
    response: ({ response }) =>
      response.principal.authenticator === OPERATOR_AUTH.authenticator && response.principal.principalId === OPERATOR_AUTH.principalId
        ? { status: "allowed" }
        : { status: "rejected", reason: "Only the operator can approve a push." },
  },
  execute({ run: address }, ctx) {
    // After a propose_fix sent in the same step. The approval check below is made against the
    // proposal as it is now, so waiting can never push a patch nobody approved.
    return inRunOrder(address, () => tried(address, async () => {
      const run = getRunFor(address, ctx.session.id);
      if (killSwitchOn()) throw new Error("The operator has stopped the agent. Push nothing; write the report with what you found.");
      if (run.reportOnly && !run.dryRun) {
        throw new Error(run.notABranch ? `${run.branch} is not a branch (a tag, or deleted); diagnose and report only.` : `${run.branch} is the default branch; diagnose and report only.`);
      }
      const proposal = run.proposal;
      if (!proposal) throw new Error("No proposed fix. Call propose_fix first.");
      if (run.rerun && !run.rerun.error) throw new Error("The failed jobs of this run were rerun: the failure was not about code. Push nothing; write the report.");
      if (run.fixShas.length >= MAX_FIX_ATTEMPTS) {
        throw new Error(`Already pushed ${run.fixShas.length} fixes for this run; report instead.`);
      }
      const patch = readFileSync(proposal.patchPath, "utf8");
      if (createHash("sha256").update(patch).digest("hex") !== proposal.patchSha256) {
        throw new Error("The recorded patch changed on disk. Call propose_fix again.");
      }
      // The approval policy asked a person, but what they approved is checked here, at the push:
      // the proposal may have changed since the request went out.
      if (proposal.reasons.length > 0 && !run.dryRun && run.approvedSha256 !== proposal.patchSha256) {
        throw new Error("This fix needs a person's approval and this exact patch does not have it. Call push_fix again to ask.");
      }

      if (run.dryRun) {
        const saved = saveDryRunFile(address, ".patch", `${proposal.message}\n\n${patch}`);
        await updateState((s) => {
          s.runs[address]!.dryPatch = saved;
        });
        return { dryRun: true, saved, files: proposal.files };
      }

      // Loop guard: a branch gets a bounded number of fixes a day, whatever run they come from.
      const cap = maxFixesPerBranchPerDay();
      const recent = fixesOnBranch(loadState().fixes, run.repo, run.branch, new Date(Date.now() - 24 * 60 * 60 * 1000));
      if (recent >= cap) {
        throw new Error(`This branch already got ${recent} fixes from the agent in the last 24 hours (cap ${cap}). Push nothing; write the report.`);
      }

      const { sha, adopted } = await commitAndPush({
        address,
        repo: run.repo,
        branch: run.branch,
        expectedTip: run.lastPushedSha ?? run.sha,
        patch,
        message: `${proposal.message}\n\nDiagnosed from ${github().webUrl}/${run.repo}/actions/runs/${run.runId}\n`,
        // Identifies this attempt, so a push that was made but not recorded is found, not repeated.
        marker: `Radoub-Fix: ${run.repo}#${run.runId}.${run.attempt}/${run.fixShas.length + 1}`,
      });

      // Keep the sandbox in step with the remote so a second attempt diffs against this fix.
      const sandbox = await ctx.getSandbox();
      await sandbox.run({ command: "cd repo && git add -A && git commit -qm 'pushed fix' --no-verify" });

      await updateState((s) => {
        const r = s.runs[address]!;
        if (!r.fixShas.includes(sha)) r.fixShas.push(sha);
        r.lastPushedSha = sha;
        r.firstPushAt ??= new Date().toISOString();
        r.lastPushAt = new Date().toISOString();
        r.pushedFix = { verification: proposal.verification, ...(proposal.witness ? { witness: proposal.witness } : {}) };
        delete r.ciMissing;
        delete r.proposal;
        delete r.approval;
        delete r.approvedSha256;
        s.fixes[sha] = { address, repo: run.repo, branch: run.branch, attempt: r.fixShas.length, at: new Date().toISOString() };
      });
      return {
        commit: sha,
        url: `${github().webUrl}/${run.repo}/commit/${sha}`,
        files: proposal.files,
        ...(adopted ? { note: "This fix was already pushed by an earlier call." } : {}),
      };
    }));
  },
});
