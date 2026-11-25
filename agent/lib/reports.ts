// Writes report issues. Used by the write_report tool and by the host when a run cannot finish.
// One issue per run: a later report for the same run replaces the earlier one.
import { reportRepo } from "./config.ts";
import { gh } from "./github.ts";
import { OUTAGE_MARKER } from "./report.ts";
import { getRun, saveDryRunFile, updateState } from "./state.ts";

export interface IssueContent {
  title: string;
  body: string;
  labels: string[];
}

interface ApiIssue {
  number: number;
  html_url: string;
  body: string | null;
}

/** Finds an issue by a marker in its body, among the most recent ones. */
async function findByMarker(marker: string, label: string): Promise<ApiIssue | undefined> {
  const repo = reportRepo();
  const issues = await gh<ApiIssue[]>(repo, "GET", `/repos/${repo}/issues?state=all&labels=${encodeURIComponent(label)}&per_page=100`);
  return issues.find((issue) => issue.body?.includes(marker));
}

export function runMarker(address: string): string {
  return `<!-- radoub run=${address} -->`;
}

const LOCKS = Symbol.for("radoub.report.locks");
const shared = globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>;

/**
 * Creates the run's report issue, or replaces it. Returns where it is. One writer at a time per
 * run: the model's report, a host error report and a held-for-approval report can come at the same
 * moment, and two of them finding "no issue yet" would create two.
 */
export function upsertRunReport(address: string, content: IssueContent): Promise<{ where: string; updated: boolean }> {
  const locks = (shared[LOCKS] ??= new Map());
  const work = () => upsertLocked(address, content);
  const next = (locks.get(address) ?? Promise.resolve()).then(work, work);
  locks.set(
    address,
    next.catch(() => {}),
  );
  return next;
}

async function upsertLocked(address: string, content: IssueContent): Promise<{ where: string; updated: boolean }> {
  const run = getRun(address);
  if (run.dryRun) {
    const saved = saveDryRunFile(address, ".md", `# ${content.title}\n\nlabels: ${content.labels.join(", ")}\n\n${content.body}\n`);
    await updateState((s) => {
      s.runs[address]!.dryReport = saved;
    });
    return { where: saved, updated: false };
  }
  const repo = reportRepo();
  let number = run.issueNumber;
  // An earlier attempt may have created the issue and died before recording its number.
  if (!number && run.reportStartedAt) number = (await findByMarker(runMarker(address), "ci-failure"))?.number;
  if (number) {
    const issue = await gh<ApiIssue>(repo, "PATCH", `/repos/${repo}/issues/${number}`, content);
    if (!run.issueNumber) {
      await updateState((s) => {
        s.runs[address]!.issueNumber = number;
      });
    }
    return { where: issue.html_url, updated: true };
  }
  await updateState((s) => {
    s.runs[address]!.reportStartedAt = new Date().toISOString();
  });
  const issue = await gh<ApiIssue>(repo, "POST", `/repos/${repo}/issues`, content);
  await updateState((s) => {
    s.runs[address]!.issueNumber = issue.number;
  });
  return { where: issue.html_url, updated: false };
}

/** Creates or updates the single outage alert. `close` also closes it. Returns its number. */
export async function upsertOutageAlert(known: number | undefined, content: IssueContent, close: boolean): Promise<number> {
  const repo = reportRepo();
  const number = known ?? (close ? undefined : (await findOpenOutageAlert())?.number);
  const patch = { ...content, ...(close ? { state: "closed", state_reason: "completed" } : {}) };
  if (number) {
    await gh(repo, "PATCH", `/repos/${repo}/issues/${number}`, patch);
    return number;
  }
  const issue = await gh<ApiIssue>(repo, "POST", `/repos/${repo}/issues`, content);
  if (close) await gh(repo, "PATCH", `/repos/${repo}/issues/${issue.number}`, patch);
  return issue.number;
}

async function findOpenOutageAlert(): Promise<ApiIssue | undefined> {
  const repo = reportRepo();
  const issues = await gh<ApiIssue[]>(repo, "GET", `/repos/${repo}/issues?state=open&labels=outage&per_page=20`);
  return issues.find((issue) => issue.body?.includes(OUTAGE_MARKER));
}
