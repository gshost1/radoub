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

/**
 * Pure: whether the host can settle this run without the model. `logs` holds each failed job's log:
 * a string, null when GitHub has none, undefined when it could not be read (then the model looks).
 */
export function triage(jobs: TriageJob[], logs: ReadonlyMap<number, string | null | undefined>): Triage {
  const { failed } = selectFailedJobs(jobs);
  if (failed.length === 0) return { kind: "model", reason: "no failed job" };
  const quiet: QuietJob[] = [];
  for (const job of failed) {
    const log = logs.get(job.id);
    if (log === undefined) return { kind: "model", reason: `the log of ${job.name} could not be read` };
    if (log === null || !log.trim()) {
      quiet.push({ name: job.name, conclusion: job.conclusion, why: "no log" });
      continue;
    }
    if (job.conclusion !== "cancelled") return { kind: "model", reason: `${job.name} failed with a log (${job.conclusion})` };
    if (/exceeded the maximum execution time/i.test(log)) return { kind: "model", reason: `${job.name} hit its time limit` };
    const errors = codeErrors(log);
    if (errors.length) return { kind: "model", reason: `${job.name} was cancelled, but its log shows errors` };
    quiet.push({ name: job.name, conclusion: job.conclusion, why: "cancelled, no error in its log" });
  }
  return { kind: "host", jobs: quiet };
}

const MAX_JOB_PAGES = 3;

/** Reads the run's jobs and the logs of its failed jobs, and decides. Any doubt: the model. */
export async function triageRun(address: string): Promise<Triage> {
  const run = getRun(address);
  // CI on radoub's own fix is a follow-up in a session that exists already; it is not triaged.
  if (run.ciRun) return { kind: "model", reason: "CI on a fix" };
  const jobs: TriageJob[] = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const { jobs: batch } = await gh<{ jobs: TriageJob[] }>(run.repo, "GET", `/repos/${run.repo}/actions/runs/${run.runId}/attempts/${run.attempt}/jobs?per_page=100&page=${page}`);
    jobs.push(...batch);
    if (batch.length < 100) break;
  }
  const logs = new Map<number, string | null | undefined>();
  for (const job of selectFailedJobs(jobs).failed) {
    try {
      logs.set(job.id, await jobLog(run.repo, job.id));
    } catch (error) {
      // Only GitHub saying there is no log counts as none; a failed download is a doubt.
      logs.set(job.id, /: (404|410)$/.test(String((error as Error).message)) ? null : undefined);
    }
  }
  return triage(jobs, logs);
}

/** Pure: the report's diagnosis for a run the host settled. */
export function hostDiagnosis(jobs: QuietJob[], rerun: { requested: true; attempt: number } | { requested: false; reason: string }): string {
  return [
    "Every failed job was cancelled or left no log, so there is no code or test error to diagnose. radoub settled this run on the host, without a model session (0 tokens).",
    "",
    ...jobs.map((job) => `- \`${job.name.replace(/`/g, "'")}\` (${job.conclusion ?? "no conclusion"}): ${job.why}`),
    "",
    rerun.requested ? `radoub reran the failed jobs as attempt ${rerun.attempt}; the result is added below.` : `A rerun is suggested. radoub did not start one: ${rerun.reason}`,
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
  if (!run.dryRun) notifyRun(address, { kind: "report", summary });
  return where;
}
