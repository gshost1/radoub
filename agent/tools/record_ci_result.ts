import { defineTool } from "eve/tools";
import { z } from "zod";

import { github, reportRepo } from "../lib/config.ts";
import { gh } from "../lib/github.ts";
import { settleOutcome } from "../lib/ledger.ts";
import { ciSection } from "../lib/report.ts";
import { getRunFor, updateState } from "../lib/state.ts";

export default defineTool({
  description:
    "Record the CI result for a pushed fix commit on the run's report issue. Closes the issue when CI is green.",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message"),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    conclusion: z.enum(["success", "failure"]),
    ciRunUrl: z.string().url(),
  }),
  async execute({ run: address, commit, conclusion, ciRunUrl }, ctx) {
    const REPORT_REPO = reportRepo();
    const run = getRunFor(address, ctx.session.id);
    if (!run.issueNumber) throw new Error("No report issue yet; call write_report first.");
    if (!run.fixShas.includes(commit)) throw new Error("That commit is not a fix pushed for this run.");
    const path = `/repos/${REPORT_REPO}/issues/${run.issueNumber}`;
    const issue = await gh<{ body: string | null; labels: { name: string }[] }>(REPORT_REPO, "GET", path);
    const line = `- \`${commit.slice(0, 7)}\`: ${conclusion === "success" ? "green" : "red"} (${ciRunUrl})`;
    const labels = issue.labels.map((l) => l.name).filter((n) => n !== "fix-green" && n !== "fix-red");
    labels.push(conclusion === "success" ? "fix-green" : "fix-red");
    // Recording the same result twice must not add a second line.
    const body = (issue.body ?? "").includes(line) ? (issue.body ?? "") : ciSection(issue.body ?? "", line);
    await gh(REPORT_REPO, "PATCH", path, {
      body,
      labels,
      ...(conclusion === "success" ? { state: "closed", state_reason: "completed" } : {}),
    });
    await updateState((s) => {
      s.runs[address]!.ci = { sha: commit, conclusion, at: new Date().toISOString() };
    });
    await settleOutcome(address);
    return { issue: `${github().webUrl}/${REPORT_REPO}/issues/${run.issueNumber}`, conclusion };
  },
});
