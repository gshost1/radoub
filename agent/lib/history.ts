// CI history around a failed run: the last green run of the same workflow before it, and earlier
// runs on the same commit (a failure that passed on the same code points at a flake). Only runs
// created before the failure count, so a dry run on a past failure never sees its later fix.
import { gh } from "./github.ts";
import { getRun, updateState } from "./state.ts";

export interface PastRun {
  id: number;
  sha: string;
  branch: string;
  conclusion: string | null;
  createdAt: string;
}

export interface History {
  lastGreen: PastRun | null;
  recentRuns: PastRun[];
  sameCommitEarlierRuns: PastRun[];
}

interface ApiRun {
  id: number;
  head_sha: string;
  head_branch: string | null;
  conclusion: string | null;
  created_at: string;
}

function toPast(r: ApiRun): PastRun {
  return { id: r.id, sha: r.head_sha, branch: r.head_branch ?? "", conclusion: r.conclusion, createdAt: r.created_at };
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

/** Fetches and caches the history for a recorded run. */
export async function ensureHistory(address: string): Promise<History> {
  const run = getRun(address);
  if (run.history) return run.history;
  const repo = run.repo;
  const [current, repository] = await Promise.all([
    gh<ApiRun & { workflow_id: number }>(repo, "GET", `/repos/${repo}/actions/runs/${run.runId}`),
    gh<{ default_branch: string }>(repo, "GET", `/repos/${repo}`),
  ]);
  const base = `/repos/${repo}/actions/workflows/${current.workflow_id}/runs?status=completed&per_page=30&created=%3C${encodeURIComponent(current.created_at)}`;
  const list = async (query: string) =>
    (await gh<{ workflow_runs: ApiRun[] }>(repo, "GET", `${base}&${query}`)).workflow_runs.map(toPast);
  const [branchRuns, defaultBranchRuns, sameCommitRuns] = await Promise.all([
    list(`branch=${encodeURIComponent(run.branch)}`),
    run.branch === repository.default_branch ? Promise.resolve([]) : list(`branch=${encodeURIComponent(repository.default_branch)}`),
    list(`head_sha=${run.sha}`),
  ]);
  const history = pickHistory(
    { id: run.runId, sha: run.sha, createdAt: current.created_at },
    branchRuns,
    defaultBranchRuns,
    sameCommitRuns,
  );
  await updateState((s) => {
    const r = s.runs[address];
    if (r) r.history = history;
  });
  return history;
}
