// Writes report issues. Used by the write_report tool and by the host when a run cannot finish.
// One issue per run: a later report for the same run replaces the earlier one.
import { github, reportRepo } from "./config.ts";
import { gh } from "./github.ts";
import { ciSection, OUTAGE_MARKER, rerunSection } from "./report.ts";
import { getRun, saveDryRunFile, updateState, type RunRecord } from "./state.ts";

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
  return locked(address, () => upsertLocked(address, content));
}

/** One writer at a time per run's report issue. */
function locked<T>(address: string, work: () => Promise<T>): Promise<T> {
  const locks = (shared[LOCKS] ??= new Map());
  const next = (locks.get(address) ?? Promise.resolve()).then(work, work);
  locks.set(
    address,
    next.catch(() => {}),
  );
  return next;
}

/** The CI labels a report carries; a newer CI line replaces the older label. */
export const CI_LABELS = ["fix-green", "fix-red", "ci-missing"] as const;

/**
 * Adds one line to the report's "CI on the fix" section and sets its CI label. The same line twice
 * is written once. `close` closes the issue (CI is green). Returns the issue's URL.
 */
export function addCiLine(
  address: string,
  line: string,
  label: (typeof CI_LABELS)[number],
  close: boolean,
  still: (run: RunRecord) => boolean = () => true,
): Promise<string | null> {
  return locked(address, async () => {
    const run = getRun(address);
    // Checked under the lock, against the state as it is now: a newer CI line may have landed.
    if (!still(run)) return null;
    if (!run.issueNumber) throw new Error("No report issue yet.");
    const repo = reportRepo();
    const path = `/repos/${repo}/issues/${run.issueNumber}`;
    const issue = await gh<{ body: string | null; labels: { name: string }[] }>(repo, "GET", path);
    const labels = issue.labels.map((l) => l.name).filter((n) => !(CI_LABELS as readonly string[]).includes(n));
    labels.push(label);
    const body = (issue.body ?? "").includes(line) ? (issue.body ?? "") : ciSection(issue.body ?? "", line);
    await gh(repo, "PATCH", path, { body, labels, ...(close ? { state: "closed", state_reason: "completed" } : {}) });
    return `${github().webUrl}/${repo}/issues/${run.issueNumber}`;
  });
}

/** The labels a settled rerun gives its report. */
export const RERUN_LABELS = ["rerun-green", "rerun-red", "rerun-missing"] as const;

/** Writes a settled rerun's line on the report and sets its label; a green rerun closes the issue. */
export function addRerunLine(address: string, line: string, label: (typeof RERUN_LABELS)[number], close: boolean): Promise<string> {
  return locked(address, async () => {
    const run = getRun(address);
    if (!run.issueNumber) throw new Error("No report issue yet.");
    const repo = reportRepo();
    const path = `/repos/${repo}/issues/${run.issueNumber}`;
    const issue = await gh<{ body: string | null; labels: { name: string }[] }>(repo, "GET", path);
    const labels = issue.labels.map((l) => l.name).filter((n) => !(RERUN_LABELS as readonly string[]).includes(n));
    labels.push(label);
    const body = (issue.body ?? "").includes(line) ? (issue.body ?? "") : rerunSection(issue.body ?? "", line);
    await gh(repo, "PATCH", path, { body, labels, ...(close ? { state: "closed", state_reason: "completed" } : {}) });
    return `${github().webUrl}/${repo}/issues/${run.issueNumber}`;
  });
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
