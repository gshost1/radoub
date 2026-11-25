// Log trimming and runner classification. Pure, so it is unit-tested.

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z /;
const MAX_LINE = 400;

/** Keeps the end of a job log (where errors are), without timestamps or overlong lines. */
export function tailLog(log: string, lines: number): string {
  const all = log.replace(/\r/g, "").split("\n").map((l) => l.replace(TIMESTAMP, ""));
  while (all.length && all[all.length - 1] === "") all.pop();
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
