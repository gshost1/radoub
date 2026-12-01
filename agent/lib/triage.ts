// Host triage: a red run whose failed jobs all have nothing to diagnose never reaches the model.
//
// Every failed job was cancelled (a lost runner, a manual cancel, a newer run in the same
// concurrency group) with no error in its log apart from GitHub's own cancel lines, or left no log
// at all. A model session there only reads an empty log and answers no-fix: on the eval it spent
// about 34k tokens a run to do it. The host does the same work itself: it asks for the rerun (when
// that is allowed), writes the no-fix report and records the outcome, with no tokens spent.
// Anything else, including a job that hit its time limit (a hang can be a bug), goes to the model.
import { gh, jobLog } from "./github.ts";
import { settleOutcome } from "./ledger.ts";
import { errorLines, selectFailedJobs } from "./logs.ts";
import { killSwitchOn } from "./lifecycle.ts";
import { notifyRun } from "./notify.ts";
import { reportBody, reportLabels, reportTitle } from "./report.ts";
import { upsertRunReport } from "./reports.ts";
import { requestRerun } from "./rerun.ts";
import { getRun, updateState } from "./state.ts";

export interface TriageJob {
  id: number;
  name: string;
  conclusion: string | null;
}

/** A failed job the host has nothing to diagnose in, and why. */
export interface QuietJob {
  name: string;
  conclusion: string | null;
  why: "no log" | "cancelled, no error in its log";
}

export type Triage = { kind: "host"; jobs: QuietJob[] } | { kind: "model"; reason: string };

/** GitHub's own lines when a job is cancelled or its runner goes away: not an error in the code. */
const CANCEL_LINE =
  /operation was cancell?ed|runner has received a shutdown signal|lost communication with the server|Canceling since a higher priority waiting request|The job was canceled|Process completed with exit code 143\b/i;

/** The error-looking lines of a log that are not GitHub's cancel lines. Pure. */
export function codeErrors(log: string): string[] {
  return errorLines(log, 0, 1000).filter((line) => !CANCEL_LINE.test(line));
}

/** A failed job's log: the text, null when GitHub has none, undefined when it could not be read. */
export type ReadLog = (jobId: number) => Promise<string | null | undefined>;

/** More failed jobs than this: the model looks, rather than the host reading every log. */
const MAX_JOBS = 20;

/**
 * Whether the host can settle this run without the model. Every failed job must be cancelled, with
 * no log or with only GitHub's cancel lines in it. Logs are read one at a time, and the first job
 * that needs the model decides. A failed (not cancelled) job always goes to the model, even with no
 * log: GitHub can answer 404 before a fresh log is ready.
 */
export async function triage(jobs: TriageJob[], readLog: ReadLog): Promise<Triage> {
  const { failed } = selectFailedJobs(jobs);
  if (failed.length === 0) return { kind: "model", reason: "no failed job" };
  const real = failed.find((job) => job.conclusion !== "cancelled");
  if (real) return { kind: "model", reason: `${real.name} failed (${real.conclusion})` };
  if (failed.length > MAX_JOBS) return { kind: "model", reason: `${failed.length} failed jobs` };
  const quiet: QuietJob[] = [];
  for (const job of failed) {
    const log = await readLog(job.id);
    if (log === undefined) return { kind: "model", reason: `the log of ${job.name} could not be read` };
    if (log === null || !log.trim()) {
      quiet.push({ name: job.name, conclusion: job.conclusion, why: "no log" });
      continue;
    }
    if (/exceeded the maximum execution time/i.test(log)) return { kind: "model", reason: `${job.name} hit its time limit` };
    if (codeErrors(log).length) return { kind: "model", reason: `${job.name} was cancelled, but its log shows errors` };
    quiet.push({ name: job.name, conclusion: job.conclusion, why: "cancelled, no error in its log" });
  }
  return { kind: "host", jobs: quiet };
}

const MAX_JOB_PAGES = 3;

/** The run a red-run candidate is about, before anything is recorded for it. */
export interface TriageTarget {
  repo: string;
  runId: number;
  attempt: number;
}

/** Reads the run's jobs and, as needed, the logs of its failed jobs, and decides. Any doubt: the model. */
export async function triageRun(target: TriageTarget): Promise<Triage> {
  const { repo, runId, attempt } = target;
  const jobs: TriageJob[] = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const { jobs: batch } = await gh<{ jobs: TriageJob[] }>(repo, "GET", `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`);
    jobs.push(...batch);
    if (batch.length < 100) break;
  }
  return triage(jobs, async (id) => {
    try {
      return await jobLog(repo, id);
    } catch (error) {
      // Only a 404 says there is no log. A 410 (past retention) or a failed download is a doubt.
      return /: 404$/.test(String((error as Error).message)) ? null : undefined;
    }
  });
}

/**
 * Pure: a rerun refusal, as people read it. requestRerun words its reasons for the model ("Suggest
 * a rerun in the report."); the report keeps only what happened.
 */
export function refusalForPeople(reason: string): string {
  return reason
    .replace(/: diagnose (it|those)( instead)?(, or suggest a rerun)?\./i, ".")
    .split(/(?<=\.)\s+/)
    .filter((sentence) => !/^(Suggest|Say in the report|Push nothing|Diagnose)/i.test(sentence.trim()))
    .join(" ")
    .trim();
}

/** Pure: the report's diagnosis for a run the host settled. */
export function hostDiagnosis(jobs: QuietJob[], rerun: { requested: true; attempt: number } | { requested: false; reason: string }): string {
  return [
    "Every failed job was cancelled or left no log, so there is no code or test error to diagnose. radoub settled this run on the host, without a model session (0 tokens).",
    "",
    ...jobs.map((job) => `- \`${job.name.replace(/`/g, "'")}\` (${job.conclusion ?? "no conclusion"}): ${job.why}`),
    "",
    rerun.requested ? `radoub reran the failed jobs as attempt ${rerun.attempt}; the result is added below.` : `A rerun is suggested. radoub did not start one: ${refusalForPeople(rerun.reason)}`,
  ].join("\n");
}

/**
 * Settles a triaged run the way the model would have: rerun (when allowed), a no-fix report, the
 * outcome in the ledger. Returns the report's location.
 */
export async function settleByHost(address: string, jobs: QuietJob[]): Promise<string> {
  const rerun = await requestRerun(address, killSwitchOn());
  const run = getRun(address);
  const summary = "every failed job was cancelled or left no log";
  const body = reportBody(run, {
    diagnosis: hostDiagnosis(jobs, rerun),
    verification: "no-fix",
    verificationNotes: "Nothing was rerun in a sandbox: there is no failing test to rerun.",
  });
  const { where } = await upsertRunReport(address, { title: reportTitle(run, summary), body, labels: [...reportLabels(run, "no-fix"), "host-triaged"] });
  await updateState((s) => {
    const r = s.runs[address]!;
    r.reported = true;
    r.verification = "no-fix";
    r.flake = false;
    r.hostTriaged = true;
  });
  await settleOutcome(address);
  // Only once settled: a run that falls back to the model gets its own notices.
  if (!run.dryRun) notifyRun(address, { kind: "report", summary });
  return where;
}
