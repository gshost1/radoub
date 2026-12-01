import { defineTool } from "eve/tools";
import { z } from "zod";

import { effectiveVerification, VERIFIED } from "../lib/guards.ts";
import { settleOutcome } from "../lib/ledger.ts";
import { reportBody, reportLabels, reportTitle, VERIFICATION, type Verification } from "../lib/report.ts";
import { upsertRunReport } from "../lib/reports.ts";
import { getRun, getRunFor, recordedFix, updateState } from "../lib/state.ts";
import { afterPendingPush, inRunOrder } from "../lib/run-lock.ts";
import { notifyRun } from "../lib/notify.ts";

export default defineTool({
  description:
    "Write the report for this run as an issue in the report repository (creates it, or replaces the body if it exists). Call once you have pushed a fix or decided not to. This is the only place you write text.",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message"),
    summary: z.string().min(5).max(120).describe("One-line cause, used in the issue title"),
    diagnosis: z.string().min(20).max(20_000).describe("Markdown: the failing step, the cause with evidence, and what the fix changes"),
    verification: z.enum(Object.keys(VERIFICATION) as [Verification, ...Verification[]]),
    verificationNotes: z.string().max(5000).optional().describe("Commands run and their outcome"),
    flake: z
      .boolean()
      .optional()
      .describe(
        "Only with no-fix: true when the failure is a flake and you have the evidence (get_failure's flakeEvidence, a pass on the same commit, or the same failure on unrelated commits)",
      ),
    failingTests: z
      .array(
        z.object({
          name: z.string().min(1).max(300).describe("The failing test, or the job when the log names no test"),
          addressed: z.boolean().describe("true when your fix addresses this failure"),
          note: z.string().max(500).optional().describe("One line: the cause, or why it is left (flake, needs macOS, unclear)"),
        }),
      )
      .max(50)
      .optional()
      .describe(
        "Every failing test of the run, in every failed job, and whether the fix addresses it. Required when more than one test or job failed. A fix that leaves any of them is labelled partial.",
      ),
  }),
  async execute({ run: address, summary, diagnosis, verification: claimed, verificationNotes, flake, failingTests }, ctx) {
    // A push_fix sent in the same step goes first: the report must describe what was pushed.
    getRunFor(address, ctx.session.id);
    await afterPendingPush(address, () => getRun(address));
    return inRunOrder(address, async () => {
      const run = getRunFor(address, ctx.session.id);
      if (run.approval) throw new Error("A fix of this run is waiting for a person's decision. Write the report after push_fix returns.");
      const failedJobs = run.history?.failedJobs ?? [];
      if (failedJobs.length > 1 && !failingTests?.length) {
        throw new Error(
          `${failedJobs.length} jobs failed (${failedJobs.join(", ")}). Pass failingTests: every failing test in them, each with addressed true or false.`,
        );
      }
      // The report says where a rerun happened: a macOS guest's is verified-macos-hosted.
      let verification = effectiveVerification(claimed, run.sandbox) as Verification;
      // A report cannot claim more than the host recorded for the fix it describes: a rerun that did
      // not show fail-before, pass-after keeps the fix at what the host recorded, whatever the model writes.
      const recorded = recordedFix(run)?.verification;
      if (VERIFIED.has(verification) && recorded && !VERIFIED.has(recorded) && recorded in VERIFICATION) verification = recorded as Verification;
      const title = reportTitle(run, summary);
      const body = reportBody(run, { diagnosis, verification, verificationNotes, failingTests });
      const labels = reportLabels(run, verification, flake, failingTests);
      const { where, updated } = await upsertRunReport(address, { title, body, labels });
      await updateState((s) => {
        const r = s.runs[address]!;
        r.reported = true;
        r.verification = verification;
        r.flake = flake === true && r.fixShas.length === 0;
        if (r.ci?.conclusion === "failure" && r.ci.sha === r.fixShas.at(-1)) r.reportedAfterRedCi = true;
        // The model's report replaces any error the host recorded for this run.
        delete r.pendingError;
        delete r.nudge;
      });
      await settleOutcome(address);
      if (!run.dryRun) notifyRun(address, { kind: "report", summary });
      return run.dryRun ? { dryRun: true, saved: where } : { issue: where, updated };
    });
  },
});
