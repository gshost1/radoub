// CI history around a failed run: the last green run of the same workflow before it, earlier runs
// on the same commit (a failure that passed on the same code points at a flake), and per job how
// often that job failed before and then passed with no code change. Only runs created before the
// failure count, so a dry run on a past failure never sees its later fix.
import { gh } from "./github.ts";
import { getRun, updateState } from "./state.ts";

export interface PastRun {
  id: number;
  sha: string;
  branch: string;
  conclusion: string | null;
  createdAt: string;
  /** The run's latest attempt (1 when it was never rerun). */
  attempt?: number;
  /** When the latest attempt started: a rerun can start after the run was created. */
  startedAt?: string;
  /** A pull_request run from a fork: its branch name says nothing about this repository's branches. */
  fork?: boolean;
}

/** What happened after one earlier failure of a job. */
export interface JobFailureAfter {
  runId: number;
  sha: string;
  attempt: number;
  then:
    | "passed-on-rerun" // a rerun of the same commit passed: no code change at all
    | "passed-next-commit-no-code" // the next run passed, and the commits between changed only docs
    | "passed-next-commit" // the next run passed after code changes (see changedFiles)
    | "stayed-red" // the next run failed this job again
    | "unknown"; // no later run of the branch before this failure, or the change was not fetched
  nextRunId?: number;
  nextSha?: string;
  /** Files changed from `sha` to `nextSha`, at most MAX_FILES_SHOWN. */
  changedFiles?: string[];
  changedFilesTotal?: number;
}

/** Flake evidence for one job name, across recent runs of the same workflow on any branch. */
export interface JobFlake {
  job: string;
  /** Earlier runs (or attempts) where this job failed. */
  earlierFailures: number;
  /** Of those: passed again with no code change (a rerun, or a docs-only next commit). */
  passedWithoutCodeChange: number;
  /** Of those: passed on the next commit, which changed code. Read `changedFiles` to judge if related. */
  passedAfterCodeChange: number;
  stayedRed: number;
  history: JobFailureAfter[];
}

export interface FlakeEvidence {
  /** Runs of this workflow (any branch) looked at, all created before the failure. */
  runsLookedAt: number;
  /** Failed runs or attempts whose jobs were fetched (bounded). */
  failuresInspected: number;
  jobs: JobFlake[];
}

export interface History {
  lastGreen: PastRun | null;
  recentRuns: PastRun[];
  sameCommitEarlierRuns: PastRun[];
  flake?: FlakeEvidence | { unavailable: string };
  /** The jobs get_failure last saw failing; write_report asks for failingTests when there are several. */
  failedJobs?: string[];
}

interface ApiRun {
  id: number;
  head_sha: string;
  head_branch: string | null;
  conclusion: string | null;
  created_at: string;
  run_attempt?: number;
  run_started_at?: string;
  head_repository?: { full_name?: string } | null;
}

function toPast(r: ApiRun, repo?: string): PastRun {
  return {
    id: r.id,
    sha: r.head_sha,
    branch: r.head_branch ?? "",
    conclusion: r.conclusion,
    createdAt: r.created_at,
    attempt: r.run_attempt ?? 1,
    ...(r.run_started_at ? { startedAt: r.run_started_at } : {}),
    ...(repo && r.head_repository?.full_name && r.head_repository.full_name !== repo ? { fork: true } : {}),
  };
}

/** Pure: picks the history from run lists already fetched (newest first). */
export function pickHistory(
  failure: { id: number; sha: string; createdAt: string },
  branchRuns: PastRun[],
  defaultBranchRuns: PastRun[],
  sameCommitRuns: PastRun[],
): History {
  const before = (r: PastRun) => r.id !== failure.id && r.createdAt < failure.createdAt;
  const branch = branchRuns.filter(before);
  const green = (runs: PastRun[]) => runs.find((r) => r.conclusion === "success" && r.sha !== failure.sha) ?? null;
  return {
    lastGreen: green(branch) ?? green(defaultBranchRuns.filter(before)),
    recentRuns: branch.slice(0, 8),
    sameCommitEarlierRuns: sameCommitRuns.filter(before).slice(0, 5),
  };
}

/** The most earlier failed runs or attempts whose jobs are fetched. */
export const MAX_JOB_FETCHES = 8;
/** The most compares (changed files between a failure and the next green run). */
export const MAX_COMPARES = 4;
export const MAX_FILES_SHOWN = 15;

/** Files whose change cannot make a test pass: docs and prose. Workflow files are not in here. */
export function isDocsOnly(file: string): boolean {
  return /\.(md|mdx|markdown|rst|txt|adoc)$/i.test(file) || /^(docs?|documentation)\//i.test(file) || /(^|\/)(LICEN[CS]E|NOTICE|AUTHORS|CODEOWNERS)$/i.test(file);
}

/** A failed attempt to look into: the run's latest attempt failed, or an earlier attempt of a run that a rerun turned green. */
export interface FlakeProbe {
  run: PastRun;
  attempt: number;
  /** A later attempt of this same run passed. */
  rerunPassed: boolean;
}

/**
 * Pure: the runs flake evidence may use, deduplicated, newest first. A run whose latest attempt
 * started at or after the failure is left out (its conclusion is later than the failure), and so
 * is a run from a fork.
 */
export function mergeRuns(failure: { id: number; createdAt: string }, lists: PastRun[][]): PastRun[] {
  const byId = new Map<number, PastRun>();
  const usable = (r: PastRun) => r.id !== failure.id && !r.fork && r.createdAt < failure.createdAt && (r.startedAt ?? r.createdAt) < failure.createdAt;
  for (const list of lists) for (const r of list) if (usable(r) && !byId.has(r.id)) byId.set(r.id, r);
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id);
}

/** Pure: which failed attempts to fetch jobs for, newest first, at most MAX_JOB_FETCHES. */
export function flakeProbes(runs: PastRun[]): FlakeProbe[] {
  const probes: FlakeProbe[] = [];
  for (const run of runs) {
    const attempt = run.attempt ?? 1;
    if (run.conclusion === "failure" || run.conclusion === "timed_out") probes.push({ run, attempt, rerunPassed: false });
    // The list shows only the latest attempt; a green rerun hides a failed attempt before it.
    else if (run.conclusion === "success" && attempt > 1) probes.push({ run, attempt: attempt - 1, rerunPassed: true });
    if (probes.length >= MAX_JOB_FETCHES) break;
  }
  return probes;
}

/** Pure: the next run on the same branch after `run`, among runs created before the failure. */
export function nextRunOnBranch(run: PastRun, runs: PastRun[]): PastRun | null {
  const later = runs.filter((r) => r.branch === run.branch && r.id !== run.id && r.createdAt > run.createdAt);
  later.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  return later[0] ?? null;
}

/** Pure: which (sha, nextSha) pairs need a compare, newest first, at most MAX_COMPARES. */
export function comparesNeeded(probes: FlakeProbe[], runs: PastRun[]): { base: string; head: string }[] {
  const out: { base: string; head: string }[] = [];
  for (const p of probes) {
    if (p.rerunPassed) continue;
    const next = nextRunOnBranch(p.run, runs);
    if (!next || next.conclusion !== "success" || next.sha === p.run.sha) continue;
    if (!out.some((c) => c.base === p.run.sha && c.head === next.sha)) out.push({ base: p.run.sha, head: next.sha });
    if (out.length >= MAX_COMPARES) break;
  }
  return out;
}

export interface JobConclusion {
  name: string;
  conclusion: string | null;
}

const FAILED = new Set(["failure", "timed_out"]);

/**
 * Pure: per job name, what happened after each earlier failure. `jobs` holds the fetched jobs per
 * probe (`${runId}.${attempt}`), `changes` the changed files per `${base}...${head}`.
 */
export function flakeEvidence(
  runs: PastRun[],
  probes: FlakeProbe[],
  jobs: Map<string, JobConclusion[]>,
  changes: Map<string, string[]>,
): FlakeEvidence {
  const byJob = new Map<string, JobFailureAfter[]>();
  let inspected = 0;
  for (const p of probes) {
    const list = jobs.get(`${p.run.id}.${p.attempt}`);
    if (!list) continue;
    inspected++;
    const next = p.rerunPassed ? null : nextRunOnBranch(p.run, runs);
    const nextJobs = next ? jobs.get(`${next.id}.${next.attempt ?? 1}`) : undefined;
    for (const job of list) {
      if (!FAILED.has(job.conclusion ?? "")) continue;
      const entry: JobFailureAfter = { runId: p.run.id, sha: p.run.sha, attempt: p.attempt, then: "unknown" };
      if (p.rerunPassed) entry.then = "passed-on-rerun";
      else if (next) {
        entry.nextRunId = next.id;
        entry.nextSha = next.sha;
        if (next.conclusion === "success") {
          if (next.sha === p.run.sha) entry.then = "passed-on-rerun";
          else {
            const files = changes.get(`${p.run.sha}...${next.sha}`);
            // No files (a branch reset to an older commit, a compare that lists none) proves nothing.
            if (files?.length) {
              entry.changedFiles = files.slice(0, MAX_FILES_SHOWN);
              entry.changedFilesTotal = files.length;
              entry.then = files.every(isDocsOnly) ? "passed-next-commit-no-code" : "passed-next-commit";
            }
          }
        } else if (nextJobs) {
          const again = nextJobs.find((j) => j.name === job.name);
          if (again && FAILED.has(again.conclusion ?? "")) entry.then = "stayed-red";
        }
      }
      const seen = byJob.get(job.name) ?? [];
      seen.push(entry);
      byJob.set(job.name, seen);
    }
  }
  const result: JobFlake[] = [...byJob.entries()].map(([job, history]) => ({
    job,
    earlierFailures: history.length,
    passedWithoutCodeChange: history.filter((h) => h.then === "passed-on-rerun" || h.then === "passed-next-commit-no-code").length,
    passedAfterCodeChange: history.filter((h) => h.then === "passed-next-commit").length,
    stayedRed: history.filter((h) => h.then === "stayed-red").length,
    history,
  }));
  return { runsLookedAt: runs.length, failuresInspected: inspected, jobs: result };
}

/** Pure: the evidence for the jobs that failed now; a job never seen failing before gets zeros. */
export function flakeFor(evidence: History["flake"], failedJobs: string[]): (FlakeEvidence & { note: string }) | { unavailable: string } | undefined {
  if (!evidence) return undefined;
  if ("unavailable" in evidence) return evidence;
  const jobs = failedJobs.map(
    (name) => evidence.jobs.find((j) => j.job === name) ?? { job: name, earlierFailures: 0, passedWithoutCodeChange: 0, passedAfterCodeChange: 0, stayedRed: 0, history: [] },
  );
  return {
    ...evidence,
    jobs,
    note:
      "Per failing job, over recent runs of this workflow on any branch, all before this failure: how often it failed and then passed with no code change (a rerun, or a docs-only next commit). Repeated passes without a code change are flake evidence. For passed-next-commit, read changedFiles: a change unrelated to the failing test is also flake evidence.",
  };
}

/** Fetches and caches the history for a recorded run. */
export async function ensureHistory(address: string): Promise<History> {
  const run = getRun(address);
  // A history cached before flake evidence existed, or whose flake fetch failed, is fetched again.
  if (run.history?.flake && !("unavailable" in run.history.flake)) return run.history;
  const repo = run.repo;
  const [current, repository] = await Promise.all([
    gh<ApiRun & { workflow_id: number }>(repo, "GET", `/repos/${repo}/actions/runs/${run.runId}`),
    gh<{ default_branch: string }>(repo, "GET", `/repos/${repo}`),
  ]);
  const base = `/repos/${repo}/actions/workflows/${current.workflow_id}/runs?status=completed&per_page=30&created=%3C${encodeURIComponent(current.created_at)}`;
  const list = async (query: string) =>
    (await gh<{ workflow_runs: ApiRun[] }>(repo, "GET", query ? `${base}&${query}` : base)).workflow_runs.map((r) => toPast(r, repo));
  const [branchRuns, defaultBranchRuns, sameCommitRuns, anyBranchRuns] = await Promise.all([
    list(`branch=${encodeURIComponent(run.branch)}`),
    run.branch === repository.default_branch ? Promise.resolve([]) : list(`branch=${encodeURIComponent(repository.default_branch)}`),
    list(`head_sha=${run.sha}`),
    list(""),
  ]);
  const failure = { id: run.runId, sha: run.sha, createdAt: current.created_at };
  const history = pickHistory(failure, branchRuns, defaultBranchRuns, sameCommitRuns);
  history.flake = await fetchFlakeEvidence(repo, mergeRuns(failure, [anyBranchRuns, branchRuns, defaultBranchRuns, sameCommitRuns])).catch(
    (error: Error) => ({ unavailable: error.message }),
  );
  if (run.history?.failedJobs) history.failedJobs = run.history.failedJobs;
  await updateState((s) => {
    const r = s.runs[address];
    if (r) r.history = history;
  });
  return history;
}

/** Remembers which jobs get_failure saw failing, so write_report can ask for every one of them. */
export async function recordFailedJobs(address: string, names: string[]): Promise<void> {
  await updateState((s) => {
    const r = s.runs[address];
    if (r?.history) r.history.failedJobs = names;
  });
}

/** At most MAX_JOB_FETCHES job lists and MAX_COMPARES compares. */
async function fetchFlakeEvidence(repo: string, runs: PastRun[]): Promise<FlakeEvidence> {
  const probes = flakeProbes(runs);
  const jobs = new Map<string, JobConclusion[]>();
  const fetched = await Promise.allSettled(
    probes.map(async (p) => {
      const { jobs: list } = await gh<{ jobs: JobConclusion[] }>(
        repo,
        "GET",
        `/repos/${repo}/actions/runs/${p.run.id}/attempts/${p.attempt}/jobs?per_page=100`,
      );
      jobs.set(`${p.run.id}.${p.attempt}`, list.map((j) => ({ name: j.name, conclusion: j.conclusion })));
    }),
  );
  // One failed job list leaves that probe out; all failing is "unavailable" (and fetched again later).
  const rejected = fetched.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (probes.length && jobs.size === 0 && rejected) throw rejected.reason;
  const changes = new Map<string, string[]>();
  await Promise.all(
    comparesNeeded(probes, runs).map(async ({ base, head }) => {
      try {
        const { status, files } = await gh<{ status?: string; files?: { filename: string }[] }>(repo, "GET", `/repos/${repo}/compare/${base}...${head}`);
        // Only a next commit that builds on the failed one says what changed between them.
        if (status === "ahead") changes.set(`${base}...${head}`, (files ?? []).map((f) => f.filename));
      } catch {
        // A compare that fails (force-pushed branch, a commit gone) leaves that entry "unknown".
      }
    }),
  );
  return flakeEvidence(runs, probes, jobs, changes);
}
