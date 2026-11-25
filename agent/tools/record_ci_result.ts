import { defineTool } from "eve/tools";
import { z } from "zod";

import { github, reportRepo } from "../lib/config.ts";
import { gh } from "../lib/github.ts";
import { settleOutcome } from "../lib/ledger.ts";
import { ciSection } from "../lib/report.ts";
import { getRunFor } from "../lib/state.ts";

export default defineTool({
  description:
    "Write the CI result of a pushed fix commit onto the run's report issue. The result itself comes from GitHub, as the host recorded it; you only name the commit. Closes the issue when CI is green.",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message"),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
  }),
  async execute({ run: address, commit }, ctx) {
    const REPORT_REPO = reportRepo();
    const run = getRunFor(address, ctx.session.id);
    if (!run.issueNumber) throw new Error("No report issue yet; call write_report first.");
    if (!run.fixShas.includes(commit)) throw new Error("That commit is not a fix pushed for this run.");
    // The conclusion is what GitHub reported for the workflow that failed, never what the model says.
    const ci = run.ci;
    if (!ci || ci.sha !== commit) throw new Error("No CI result has arrived for that commit yet.");
    const { conclusion } = ci;
    const path = `/repos/${REPORT_REPO}/issues/${run.issueNumber}`;
    const issue = await gh<{ body: string | null; labels: { name: string }[] }>(REPORT_REPO, "GET", path);
    const line = `- \`${commit.slice(0, 7)}\`: ${conclusion === "success" ? "green" : "red"}${ci.url ? ` (${ci.url})` : ""}`;
    const labels = issue.labels.map((l) => l.name).filter((n) => n !== "fix-green" && n !== "fix-red");
    labels.push(conclusion === "success" ? "fix-green" : "fix-red");
    // Recording the same result twice must not add a second line.
    const body = (issue.body ?? "").includes(line) ? (issue.body ?? "") : ciSection(issue.body ?? "", line);
    await gh(REPORT_REPO, "PATCH", path, {
      body,
      labels,
      ...(conclusion === "success" ? { state: "closed", state_reason: "completed" } : {}),
    });
    await settleOutcome(address);
    return { issue: `${github().webUrl}/${REPORT_REPO}/issues/${run.issueNumber}`, conclusion };
  },
});
