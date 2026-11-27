import { defineTool } from "eve/tools";
import { z } from "zod";

import { github } from "../lib/config.ts";
import { gh, jobLog } from "../lib/github.ts";
import { ensureHistory, flakeFor, recordFailedJobs } from "../lib/history.ts";
import { errorLines, failedStepNames, runnerKind, selectFailedJobs, summarizeJobConclusions, tailLog } from "../lib/logs.ts";
import { getRunFor } from "../lib/state.ts";

interface Job {
  id: number;
  name: string;
  conclusion: string | null;
  labels: string[];
  html_url: string;
  steps?: { name: string; number: number; conclusion: string | null }[];
}

const MAX_JOB_PAGES = 3;

export default defineTool({
  description:
    "Fetch the failed workflow run: its jobs, which step failed, the runner kind (linux or macos), the last lines of each failed job's log plus the failure-looking lines above them (with line numbers), and CI history: the last green run of this workflow before the failure (diff against it to see what changed), recent runs, and earlier runs on the same commit (a pass there points at a flake). `flakeEvidence` says, per failing job, how often it failed before in recent runs of this workflow and then passed on a rerun or a next commit with no code change.",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message, e.g. owner/repo#123.1"),
    lines: z.number().int().min(50).max(800).default(200).describe("Log lines to keep from the end of each failed job"),
  }),
  async execute({ run: address, lines }, ctx) {
    const run = getRunFor(address, ctx.session.id);
    const ci = run.ciRun ?? { runId: run.runId, attempt: run.attempt };
    const jobs: Job[] = [];
    for (let page = 1; page <= MAX_JOB_PAGES; page++) {
      const { jobs: batch } = await gh<{ jobs: Job[] }>(
        run.repo,
        "GET",
        `/repos/${run.repo}/actions/runs/${ci.runId}/attempts/${ci.attempt}/jobs?per_page=100&page=${page}`,
      );
      jobs.push(...batch);
      if (batch.length < 100) break;
    }
    const { failed, fallback } = selectFailedJobs(jobs);
    const out = [];
    for (const job of failed.slice(0, 5)) {
      let log: string;
      let earlier: string[] = [];
      try {
        const full = await jobLog(run.repo, job.id);
        log = tailLog(full, lines);
        earlier = errorLines(full, lines);
      } catch (error) {
        log = `(log unavailable: ${(error as Error).message})`;
      }
      out.push({
        job: job.name,
        conclusion: job.conclusion,
        url: job.html_url,
        runner: runnerKind(job.labels),
        labels: job.labels,
        failedSteps: failedStepNames(job.steps),
        // Failure-looking lines from above the tail, with line numbers: the real error of a long
        // log (the failing test's name, a compiler error) is often far from its summary.
        ...(earlier.length ? { errorLinesAboveTail: earlier } : {}),
        logTail: log,
      });
    }
    const fetched = await ensureHistory(address).catch((error: Error) => ({ unavailable: error.message }));
    // Flake evidence only for the jobs that failed now, so the output stays short.
    const { flake, failedJobs: _seen, ...history } = "unavailable" in fetched ? { flake: undefined, failedJobs: undefined, ...fetched } : fetched;
    const flakeEvidence = flakeFor(flake, failed.map((j) => j.name));
    if (!("unavailable" in fetched)) await recordFailedJobs(address, failed.map((j) => j.name));
    return {
      repo: run.repo,
      branch: run.branch,
      sha: run.lastPushedSha ?? run.sha,
      reportOnly: run.reportOnly,
      runUrl: `${github().webUrl}/${run.repo}/actions/runs/${ci.runId}`,
      jobsSummary: summarizeJobConclusions(jobs),
      ...(fallback ? { note: "No job had conclusion failure/timed_out; showing non-passing (e.g. cancelled) jobs." } : {}),
      failedJobs: out,
      otherFailedJobs: failed.slice(5).map((j) => j.name),
      history,
      ...(flakeEvidence ? { flakeEvidence } : {}),
    };
  },
});
