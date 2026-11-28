// Rerunning the failed jobs of a run whose failure is not about code: every failed job was
// cancelled (a runner timeout, a lost runner, a manual cancel) or left no log. Off by default
// (RADOUB_RERUN_CANCELLED=1): it needs the GitHub App permission actions:write. The checks are the
// host's, not the model's: the model only asks, through the rerun_failed_jobs tool.
import { github, rerunCancelledEnabled } from "./config.ts";
import { gh, jobLog } from "./github.ts";
import { selectFailedJobs } from "./logs.ts";
import { getRun, loadState, updateState, type RerunRecord, type RunRecord } from "./state.ts";

export interface JobInfo {
  id: number;
  name: string;
  conclusion: string | null;
}

const PASSED = new Set(["success", "skipped", "neutral"]);

export type Eligibility = { ok: true; jobs: string[] } | { ok: false; reason: string };

/** Pure: whether this run's failed jobs may be rerun. `logless` holds the ids of jobs with no log. */
export function rerunEligibility(
  run: Pick<RunRecord, "dryRun" | "reportOnly" | "ciRun" | "rerun" | "fixShas" | "proposal">,
  jobs: JobInfo[],
  logless: ReadonlySet<number>,
  opts: { enabled: boolean; stopped: boolean },
): Eligibility {
  if (!opts.enabled) return { ok: false, reason: "Rerunning is off on this install (RADOUB_RERUN_CANCELLED is not 1). Suggest a rerun in the report." };
  if (opts.stopped) return { ok: false, reason: "The stop file is present: radoub changes nothing." };
  if (run.dryRun) return { ok: false, reason: "Dry run: radoub never reruns a past run. Say in the report that a live run would rerun it." };
  // A rerun on the default branch, a tag or a deleted branch can deploy or publish: never there.
  if (run.reportOnly) return { ok: false, reason: "This run is report-only (default branch, tag, or not a branch): radoub does not rerun it." };
  if (run.ciRun) return { ok: false, reason: "This is CI on radoub's own fix: only the run radoub was started for can be rerun." };
  if (run.rerun) return { ok: false, reason: `Already rerun once (attempt ${run.rerun.attempt}${run.rerun.error ? ", refused" : ""}): at most one rerun per run attempt.` };
  if (run.fixShas.length || run.proposal) return { ok: false, reason: "A fix was already proposed or pushed for this run: a rerun is only for a failure that is not about code." };
  const { failed } = selectFailedJobs(jobs);
  if (failed.length === 0) return { ok: false, reason: "No failed job to rerun." };
  const real = failed.filter((job) => job.conclusion !== "cancelled" && !logless.has(job.id));
  if (real.length) {
    return { ok: false, reason: `Job(s) ${real.map((j) => j.name).join(", ")} failed with a log (conclusion ${real.map((j) => j.conclusion).join(", ")}): diagnose those instead.` };
  }
  // GitHub's rerun-failed-jobs reruns every job that did not pass, cancelled ones included.
  return { ok: true, jobs: jobs.filter((job) => !PASSED.has(job.conclusion ?? "")).map((job) => job.name) };
}

export type RerunVerdict = { kind: "wait" } | { kind: "done"; conclusion: string; url?: string };

/** Pure: what GitHub's answer for the rerun attempt means. `attempt` is undefined while it does not exist. */
export function rerunVerdict(
  rerun: Pick<RerunRecord, "at">,
  attempt: { status?: string; conclusion?: string | null; html_url?: string } | undefined,
  now: Date,
  deadlineMs: number,
): RerunVerdict {
  if (attempt?.status === "completed" && attempt.conclusion) return { kind: "done", conclusion: attempt.conclusion, ...(attempt.html_url ? { url: attempt.html_url } : {}) };
  if (now.getTime() - Date.parse(rerun.at) >= deadlineMs) return { kind: "done", conclusion: "no-result", ...(attempt?.html_url ? { url: attempt.html_url } : {}) };
  return { kind: "wait" };
}

/** Pure: the run reran by radoub whose attempt this is, if any. Its result belongs on that run's report. */
export function ownRerun(state: { runs: Record<string, RunRecord> }, repo: string, runId: number, attempt: number): RunRecord | undefined {
  return Object.values(state.runs).find((r) => r.repo === repo && r.runId === runId && r.rerun && !r.rerun.error && r.rerun.attempt === attempt);
}

export { rerunLabel, rerunLine } from "./report.ts";

const MAX_JOB_PAGES = 3;

/** Asks GitHub to rerun the failed jobs of `address`, after the host's own checks. */
export async function requestRerun(address: string, stopped: boolean): Promise<{ requested: true; attempt: number; jobs: string[] } | { requested: false; reason: string }> {
  const run = getRun(address);
  // Cheap checks first: nothing is fetched for a run that may not be rerun anyway.
  const early = rerunEligibility(run, [{ id: 0, name: "?", conclusion: "cancelled" }], new Set(), { enabled: rerunCancelledEnabled(), stopped });
  if (!early.ok) return { requested: false, reason: early.reason };

  const jobs: JobInfo[] = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const { jobs: batch } = await gh<{ jobs: JobInfo[] }>(run.repo, "GET", `/repos/${run.repo}/actions/runs/${run.runId}/attempts/${run.attempt}/jobs?per_page=100&page=${page}`);
    jobs.push(...batch);
    if (batch.length < 100) break;
  }
  const logless = new Set<number>();
  for (const job of selectFailedJobs(jobs).failed) {
    if (job.conclusion === "cancelled") continue;
    try {
      if (!(await jobLog(run.repo, job.id)).trim()) logless.add(job.id);
    } catch (error) {
      // Only GitHub saying there is no log counts; a log that failed to download is still a log.
      if (/: (404|410)$/.test(String((error as Error).message))) logless.add(job.id);
      else return { requested: false, reason: `Could not read the log of job ${job.name} (${String((error as Error).message).slice(0, 120)}): diagnose it, or suggest a rerun.` };
    }
  }
  const verdict = rerunEligibility(run, jobs, logless, { enabled: rerunCancelledEnabled(), stopped });
  if (!verdict.ok) return { requested: false, reason: verdict.reason };

  // Someone (the owner, or another tool) may have rerun it already.
  const current = await gh<{ run_attempt?: number; status?: string }>(run.repo, "GET", `/repos/${run.repo}/actions/runs/${run.runId}`);
  if ((current.run_attempt ?? 1) !== run.attempt) return { requested: false, reason: `GitHub already has attempt ${current.run_attempt} of this run: someone reran it.` };
  if (current.status !== "completed") return { requested: false, reason: `The run is ${current.status}, not completed.` };

  const attempt = run.attempt + 1;
  // Claimed before the request, so two calls at once send one.
  const claimed = await updateState((s) => {
    const r = s.runs[address];
    if (!r || r.rerun) return false;
    r.rerun = { at: new Date().toISOString(), attempt, jobs: verdict.jobs, url: `${github().webUrl}/${run.repo}/actions/runs/${run.runId}/attempts/${attempt}` };
    return true;
  });
  if (!claimed) return { requested: false, reason: "Already rerun once: at most one rerun per run attempt." };
  try {
    await gh(run.repo, "POST", `/repos/${run.repo}/actions/runs/${run.runId}/rerun-failed-jobs`, {});
  } catch (error) {
    const message = String((error as Error).message ?? error).slice(0, 300);
    // No HTTP answer (a timeout, a dropped connection): GitHub may have started the attempt anyway.
    // The claim stays, so that attempt is still known as radoub's own; the poll reads its result,
    // or records no-result at the deadline.
    if (!/ failed: \d{3}$/.test(message)) {
      const started = await gh<{ run_attempt?: number }>(run.repo, "GET", `/repos/${run.repo}/actions/runs/${run.runId}`).then(
        (r) => (r.run_attempt ?? 1) >= attempt,
        () => undefined,
      );
      if (started !== false) {
        console.error("rerun request: no answer; kept as requested", address, message);
        return { requested: true, attempt, jobs: verdict.jobs };
      }
    }
    await updateState((s) => {
      const r = s.runs[address];
      if (r?.rerun) r.rerun.error = message;
    });
    const hint = /: 403$/.test(message) ? " The GitHub App likely lacks actions:write (run npm run doctor)." : "";
    return { requested: false, reason: `GitHub refused the rerun: ${message}.${hint} Suggest a rerun in the report.` };
  }
  console.log("rerun requested", address, `attempt ${attempt}`, verdict.jobs.join(", "));
  return { requested: true, attempt, jobs: verdict.jobs };
}

/** Reruns in `repo` still waiting for their result, for the poll. */
export function waitingReruns(repo: string): RunRecord[] {
  return Object.values(loadState().runs).filter((r) => r.repo === repo && !r.dryRun && r.rerun && !r.rerun.error && !r.rerun.conclusion);
}

/** Records a settled rerun. flush() then writes it to the report and the ledger. */
export function settleRerun(address: string, attempt: number, verdict: Extract<RerunVerdict, { kind: "done" }>, now: Date): Promise<boolean> {
  return updateState((s) => {
    const rerun = s.runs[address]?.rerun;
    if (!rerun || rerun.attempt !== attempt || rerun.conclusion) return false;
    rerun.conclusion = verdict.conclusion;
    rerun.settledAt = now.toISOString();
    if (verdict.url) rerun.url = verdict.url;
    return true;
  });
}
