// Log trimming and runner classification. Pure, so it is unit-tested.

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z /;
/** Terminal colour and cursor codes: CI tools force colour on GitHub Actions. */
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

function cleanLines(log: string): string[] {
  const all = log.replace(/\r/g, "").replace(ANSI, "").split("\n").map((l) => l.replace(TIMESTAMP, ""));
  while (all.length && all[all.length - 1] === "") all.pop();
  return all;
}
const MAX_LINE = 400;

/** Keeps the end of a job log (where errors are), without timestamps or overlong lines. */
export function tailLog(log: string, lines: number): string {
  const all = cleanLines(log);
  const kept = all.slice(-lines).map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)} …` : l));
  const dropped = all.length - kept.length;
  return (dropped > 0 ? `… ${dropped} earlier lines omitted\n` : "") + kept.join("\n");
}

export type RunnerKind = "linux" | "macos" | "windows";

export function runnerKind(labels: string[]): RunnerKind {
  const l = labels.map((x) => x.toLowerCase());
  if (l.some((x) => x.includes("macos") || x === "macos" || x.includes("xcode"))) return "macos";
  if (l.some((x) => x.includes("windows"))) return "windows";
  return "linux";
}

const PRIMARY_FAILURES = new Set(["failure", "timed_out", "startup_failure"]);
const PASSING_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/**
 * Picks the jobs responsible for a failed workflow run.
 * GitHub Actions marks a timed-out or runner-lost job as `cancelled` even when the workflow run's
 * own conclusion is `failure`, so when no job has a primary failure conclusion we fall back to any
 * non-passing job rather than returning an empty list.
 */
export function selectFailedJobs<T extends { conclusion: string | null }>(jobs: T[]): { failed: T[]; fallback: boolean } {
  const primary = jobs.filter((j) => j.conclusion !== null && PRIMARY_FAILURES.has(j.conclusion));
  if (primary.length > 0) return { failed: primary, fallback: false };
  const nonPassing = jobs.filter((j) => j.conclusion === null || !PASSING_CONCLUSIONS.has(j.conclusion));
  return { failed: nonPassing, fallback: nonPassing.length > 0 };
}

/** Counts jobs by their conclusion (or `"in_progress"` when null) for quick diagnosis. */
export function summarizeJobConclusions(jobs: { conclusion: string | null }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const job of jobs) {
    const key = job.conclusion ?? "in_progress";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** Returns failing step names; falls back to cancelled steps when no step recorded `failure`/`timed_out`. */
export function failedStepNames(steps?: { name: string; conclusion: string | null }[]): string[] {
  const list = steps ?? [];
  const primary = list.filter((s) => s.conclusion === "failure" || s.conclusion === "timed_out").map((s) => s.name);
  if (primary.length > 0) return primary;
  return list.filter((s) => s.conclusion === "cancelled").map((s) => s.name);
}

/** What a failing line looks like across the toolchains radoub meets. */
const ERROR_LINE =
  /(##\[error\]|\bnpm (error|ERR!)|WARNING: \w*Sanitizer|SUMMARY: \w*Sanitizer|\bdata race\b|\berror(\[E\d+\])?:|\bError:|\bERROR\b|\bFAIL(ED|URE)?\b|\bfailed\b|panicked at|AssertionError|Traceback \(most recent call last\)|\bException\b|XCTAssert\w*\s+failed|\berror TS\d+|✗|✘|×\s)/;
/** Lines that match the pattern but say nothing went wrong. */
const NOT_AN_ERROR = /\b0 (failed|failures|errors?)\b|\bno errors?\b|--fail\b|continue-on-error|ignore-errors|errors?=0\b/i;

/**
 * The lines that look like failures in the part of the log the tail leaves out, with their line
 * numbers: a long log's real error (a failed test's name, a compiler error) is often far above the
 * summary at its end. At most `max`, the last ones kept, repeats dropped.
 */
export function errorLines(log: string, tailLines: number, max = 40): string[] {
  const all = cleanLines(log);
  const before = all.length - tailLines;
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < before; i++) {
    const line = all[i]!;
    if (!ERROR_LINE.test(line) || NOT_AN_ERROR.test(line)) continue;
    const key = line.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`${i + 1}: ${line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)} …` : line}`);
  }
  return out.length > max ? [`… ${out.length - max} earlier matching lines omitted`, ...out.slice(-max)] : out;
}
