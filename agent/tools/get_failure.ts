import { defineTool } from "eve/tools";
import { z } from "zod";

import { github } from "../lib/config.ts";
import { gh, jobLog } from "../lib/github.ts";
import { ensureHistory } from "../lib/history.ts";
import { getRunFor } from "../lib/state.ts";
import { tailLog, runnerKind } from "../lib/logs.ts";

interface Job {
  id: number;
  name: string;
  conclusion: string | null;
  labels: string[];
  html_url: string;
  steps?: { name: string; number: number; conclusion: string | null }[];
}

export default defineTool({
  description:
    "Fetch the failed workflow run: its jobs, which step failed, the runner kind (linux or macos), the last lines of each failed job's log, and CI history: the last green run of this workflow before the failure (diff against it to see what changed), recent runs, and earlier runs on the same commit (a pass there points at a flake).",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message, e.g. owner/repo#123.1"),
    lines: z.number().int().min(50).max(800).default(200).describe("Log lines to keep from the end of each failed job"),
  }),
  async execute({ run: address, lines }, ctx) {
    const run = getRunFor(address, ctx.session.id);
    const ci = run.ciRun ?? { runId: run.runId, attempt: run.attempt };
    const { jobs } = await gh<{ jobs: Job[] }>(
      run.repo,
      "GET",
      `/repos/${run.repo}/actions/runs/${ci.runId}/attempts/${ci.attempt}/jobs?per_page=100`,
    );
    const failed = jobs.filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out");
    const out = [];
    for (const job of failed.slice(0, 5)) {
      let log: string;
      try {
        log = tailLog(await jobLog(run.repo, job.id), lines);
      } catch (error) {
        log = `(log unavailable: ${(error as Error).message})`;
      }
      out.push({
        job: job.name,
        url: job.html_url,
        runner: runnerKind(job.labels),
        labels: job.labels,
        failedSteps: (job.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name),
        logTail: log,
      });
    }
    const history = await ensureHistory(address).catch((error: Error) => ({ unavailable: error.message }));
    return {
      repo: run.repo,
      branch: run.branch,
      sha: run.lastPushedSha ?? run.sha,
      reportOnly: run.reportOnly,
      runUrl: `${github().webUrl}/${run.repo}/actions/runs/${ci.runId}`,
      failedJobs: out,
      otherFailedJobs: failed.slice(5).map((j) => j.name),
      history,
    };
  },
});
