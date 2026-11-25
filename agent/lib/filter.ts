// Decides what to do with a GitHub `workflow_run` event. Pure, so it is unit-tested.

export const MAX_FIX_ATTEMPTS = 2;

export interface WorkflowRunEvent {
  action?: string;
  workflow_run?: {
    id: number;
    run_attempt?: number;
    name?: string;
    event: string;
    status?: string;
    conclusion: string | null;
    head_branch: string | null;
    head_sha: string;
    html_url?: string;
    workflow_id?: number;
    created_at?: string;
    updated_at?: string;
    actor?: { login: string } | null;
    triggering_actor?: { login: string } | null;
    head_repository?: { full_name: string } | null;
  };
  repository?: { full_name: string; default_branch?: string; owner?: { login: string } };
}

export interface FixRecord {
  address: string;
  repo: string;
  branch: string;
  attempt: number;
  /** When it was pushed. */
  at?: string;
}

export type Decision =
  | { kind: "ignore"; reason: string }
  | { kind: "investigate"; repo: string; runId: number; attempt: number; branch: string; sha: string; reportOnly: boolean }
  | { kind: "followup"; fix: FixRecord; repo: string; runId: number; sha: string; conclusion: string };

const TRIGGER_EVENTS = new Set(["push", "pull_request"]);

export function decide(
  ev: WorkflowRunEvent,
  opts: { owner: string; botLogin: string; fixes: Record<string, FixRecord> },
): Decision {
  const run = ev.workflow_run;
  const repo = ev.repository;
  if (ev.action !== "completed" || !run || !repo) return { kind: "ignore", reason: "not a completed workflow_run" };

  const OWNER = opts.owner;
  const repoName = repo.full_name;
  if (repo.owner?.login !== OWNER || !repoName.startsWith(`${OWNER}/`)) return { kind: "ignore", reason: "not an owned repo" };
  // Forks: the head commit must live in the same repository.
  if (run.head_repository?.full_name !== repoName) return { kind: "ignore", reason: "head is in another repository" };
  if (!TRIGGER_EVENTS.has(run.event)) return { kind: "ignore", reason: `event ${run.event}` };
  if (!run.head_branch) return { kind: "ignore", reason: "no head branch" };

  const actor = run.actor?.login;
  const triggering = run.triggering_actor?.login ?? actor;
  const fix = opts.fixes[run.head_sha];

  if (fix && fix.repo === repoName && actor === opts.botLogin) {
    if (run.conclusion !== "success" && run.conclusion !== "failure") {
      return { kind: "ignore", reason: `fix run concluded ${run.conclusion}` };
    }
    return { kind: "followup", fix, repo: repoName, runId: run.id, sha: run.head_sha, conclusion: run.conclusion };
  }

  if (run.conclusion !== "failure") return { kind: "ignore", reason: `conclusion ${run.conclusion}` };
  if (actor !== OWNER || triggering !== OWNER) return { kind: "ignore", reason: `actor ${actor}/${triggering}` };

  const defaultBranch = repo.default_branch ?? "main";
  return {
    kind: "investigate",
    repo: repoName,
    runId: run.id,
    attempt: run.run_attempt ?? 1,
    branch: run.head_branch,
    sha: run.head_sha,
    reportOnly: run.head_branch === defaultBranch || isProtectedName(run.head_branch),
  };
}

export function isProtectedName(branch: string): boolean {
  return branch === "main" || branch === "master";
}

export function runAddress(repo: string, runId: number, attempt: number): string {
  return `${repo}#${runId}.${attempt}`;
}

/**
 * Runs that a newer completed run of the same workflow on the same branch has replaced. A red run
 * with a newer run after it is history: investigating it would chase a state the branch has left.
 * Matters after an outage, when the poll looks back over days.
 */
export function supersededRuns(runs: NonNullable<WorkflowRunEvent["workflow_run"]>[]): Set<number> {
  const newestFirst = [...runs].sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") || b.id - a.id);
  // The newest run id per workflow and branch. A listing can hold one run twice (a run that moves
  // to the next page between two page requests): a run is never replaced by its own duplicate.
  const newest = new Map<string, number>();
  const old = new Set<number>();
  for (const run of newestFirst) {
    const key = `${run.workflow_id ?? run.name ?? ""}|${run.head_branch ?? ""}`;
    const first = newest.get(key);
    if (first === undefined) newest.set(key, run.id);
    else if (first !== run.id) old.add(run.id);
  }
  return old;
}

/** Fix commits the agent pushed to this branch since `since`: the loop guard counts these. */
export function fixesOnBranch(fixes: Record<string, FixRecord>, repo: string, branch: string, since: Date): number {
  const from = since.toISOString();
  return Object.values(fixes).filter((f) => f.repo === repo && f.branch === branch && (f.at ?? "") >= from).length;
}
