import { defineTool } from "eve/tools";
import { z } from "zod";

import { github, reportRepo } from "../lib/config.ts";
import { gh } from "../lib/github.ts";
import { reportBody, reportTitle, VERIFICATION, type Verification } from "../lib/report.ts";
import { getRunFor, saveDryRunFile, updateState } from "../lib/state.ts";

export default defineTool({
  description:
    "Write the report for this run as an issue in the report repository (creates it, or replaces the body if it exists). Call once you have pushed a fix or decided not to. This is the only place you write text.",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message"),
    summary: z.string().min(5).max(120).describe("One-line cause, used in the issue title"),
    diagnosis: z.string().min(20).max(20_000).describe("Markdown: the failing step, the cause with evidence, and what the fix changes"),
    verification: z.enum(Object.keys(VERIFICATION) as [Verification, ...Verification[]]),
    verificationNotes: z.string().max(5000).optional().describe("Commands run and their outcome"),
  }),
  async execute({ run: address, summary, diagnosis, verification, verificationNotes }, ctx) {
    const REPORT_REPO = reportRepo();
    const run = getRunFor(address, ctx.session.id);
    const title = reportTitle(run, summary);
    const body = reportBody(run, { diagnosis, verification, verificationNotes });
    const labels = ["ci-failure", verification];
    if (run.dryRun) {
      const saved = saveDryRunFile(address, ".md", `# ${title}\n\nlabels: ${labels.join(", ")}\n\n${body}\n`);
      await updateState((s) => {
        s.runs[address]!.dryReport = saved;
      });
      return { dryRun: true, saved };
    }
    if (run.issueNumber) {
      await gh(REPORT_REPO, "PATCH", `/repos/${REPORT_REPO}/issues/${run.issueNumber}`, { title, body, labels });
      return { issue: `${github().webUrl}/${REPORT_REPO}/issues/${run.issueNumber}`, updated: true };
    }
    const issue = await gh<{ number: number; html_url: string }>(REPORT_REPO, "POST", `/repos/${REPORT_REPO}/issues`, {
      title,
      body,
      labels,
    });
    await updateState((s) => {
      s.runs[address]!.issueNumber = issue.number;
    });
    return { issue: issue.html_url, updated: false };
  },
});
