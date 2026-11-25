import { defineTool } from "eve/tools";
import { z } from "zod";

import { settleOutcome } from "../lib/ledger.ts";
import { reportBody, reportTitle, VERIFICATION, type Verification } from "../lib/report.ts";
import { upsertRunReport } from "../lib/reports.ts";
import { getRunFor, updateState } from "../lib/state.ts";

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
      .describe("Only with no-fix: true when the failure is a flake and you have the evidence (a pass on the same commit, or the same failure on unrelated commits)"),
  }),
  async execute({ run: address, summary, diagnosis, verification, verificationNotes, flake }, ctx) {
    const run = getRunFor(address, ctx.session.id);
    if (run.approval) throw new Error("A fix of this run is waiting for a person's decision. Write the report after push_fix returns.");
    const title = reportTitle(run, summary);
    const body = reportBody(run, { diagnosis, verification, verificationNotes });
    const labels = ["ci-failure", verification, ...(flake && run.fixShas.length === 0 ? ["flake"] : [])];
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
    return run.dryRun ? { dryRun: true, saved: where } : { issue: where, updated };
  },
});
