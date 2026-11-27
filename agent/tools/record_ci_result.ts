import { defineTool } from "eve/tools";
import { z } from "zod";

import { settleOutcome } from "../lib/ledger.ts";
import { addCiLine } from "../lib/reports.ts";
import { getRunFor } from "../lib/state.ts";
import { inRunOrder } from "../lib/run-lock.ts";
import { notifyRun } from "../lib/notify.ts";

export default defineTool({
  description:
    "Write the CI result of a pushed fix commit onto the run's report issue. The result itself comes from GitHub, as the host recorded it; you only name the commit. Closes the issue when CI is green.",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message"),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
  }),
  async execute({ run: address, commit }, ctx) {
    return inRunOrder(address, async () => {
      const run = getRunFor(address, ctx.session.id);
      if (!run.issueNumber) throw new Error("No report issue yet; call write_report first.");
      if (!run.fixShas.includes(commit)) throw new Error("That commit is not a fix pushed for this run.");
      // The conclusion is what GitHub reported for the workflow that failed, never what the model says.
      const ci = run.ci;
      if (!ci || ci.sha !== commit) throw new Error("No CI result has arrived for that commit yet.");
      const { conclusion } = ci;
      const line = `- \`${commit.slice(0, 7)}\`: ${conclusion === "success" ? "green" : "red"}${ci.url ? ` (${ci.url})` : ""}`;
      const issue = await addCiLine(address, line, conclusion === "success" ? "fix-green" : "fix-red", conclusion === "success");
      await settleOutcome(address);
      if (issue) notifyRun(address, { kind: "ci", sha: commit, conclusion, ...(ci.url ? { url: ci.url } : {}) });
      return { issue: issue ?? undefined, conclusion };
    });
  },
});
