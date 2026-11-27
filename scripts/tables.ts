// Renders the README tables from data. Pure functions, unit-tested; scripts/readme.ts does the I/O.
// Every number in the README comes from here: the run ledger and the fault kit results.
import { latestPerRun, OUTCOMES, type LedgerLine, type Outcome } from "../agent/lib/ledger.ts";

export interface FaultKitResults {
  generatedAt?: string;
  date?: string;
  /** False when only some scenarios were run. */
  complete?: boolean;
  eveVersion?: string;
  /** What the scenarios ran against instead of the real thing. */
  stubs?: Record<string, string> | string[] | string;
  scenarios: {
    name: string;
    title?: string;
    fault?: string;
    ok: boolean;
    checks?: { name: string; ok: boolean; detail?: string }[];
    durationMs?: number;
  }[];
}

const OUTCOME_MEANING: Record<Outcome, string> = {
  "fix-green": "Fix pushed, CI green on it",
  "fix-red": "Fix pushed, CI still red after the allowed attempts",
  "unverified-macos": "Fix for a macOS job, written from the log, not rerun",
  "no-fix": "Diagnosed and reported, nothing pushed",
  flake: "Reported as a flake, with evidence, nothing pushed",
  "agent-error": "The agent could not finish; the host wrote the report",
};

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function duration(seconds: number | undefined): string {
  if (seconds === undefined) return "n/a";
  if (seconds < 90) return `${seconds} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

/** The live record: outcomes per run, from the ledger text. */
export function ledgerSection(ledgerText: string): string {
  const { lines, skipped } = latestPerRun(ledgerText);
  if (lines.length === 0) {
    return "No live runs yet. This table is generated from `runs.jsonl` and stays empty until the agent has handled real CI failures.";
  }
  const count = (outcome: Outcome) => lines.filter((l) => l.outcome === outcome).length;
  const first = lines.map((l) => l.at).sort()[0]!;
  const last = lines.map((l) => l.at).sort().at(-1)!;
  const repos = new Set(lines.map((l) => l.repo)).size;
  const pushes = lines.map((l: LedgerLine) => l.secondsDetectToPush).filter((v): v is number => v !== undefined);
  const greens = lines.map((l: LedgerLine) => l.secondsToGreen).filter((v): v is number => v !== undefined);
  const tokens = lines.reduce((sum, l) => sum + (l.tokens?.input ?? 0) + (l.tokens?.output ?? 0), 0);
  const out = [
    `${lines.length} run${lines.length === 1 ? "" : "s"} in ${repos} repositor${repos === 1 ? "y" : "ies"}, ${first.slice(0, 10)} to ${last.slice(0, 10)}.`,
    "",
    "| Outcome | Runs | Meaning |",
    "|---|---:|---|",
    ...OUTCOMES.map((outcome) => `| \`${outcome}\` | ${count(outcome)} | ${OUTCOME_MEANING[outcome]} |`),
    "",
    "| Measure | Value |",
    "|---|---:|",
    `| Median time from seeing the red run to the first pushed fix | ${duration(median(pushes))} |`,
    `| Median time from seeing the red run to green CI | ${duration(median(greens))} |`,
    `| Median turns per run | ${median(lines.map((l) => l.turns)) ?? "n/a"} |`,
    `| Runs that needed a restart after a model failure | ${lines.filter((l) => l.resumes > 0).length} |`,
    `| Tokens, all runs | ${tokens.toLocaleString("en-US")} |`,
  ];
  // Only lines that recorded cache reads at all: older lines (before radoub counted them) say nothing.
  const counted = lines.filter((l) => l.tokens?.cacheRead !== undefined);
  const input = counted.reduce((sum, l) => sum + (l.tokens?.input ?? 0), 0);
  const cacheRead = counted.reduce((sum, l) => sum + (l.tokens?.cacheRead ?? 0), 0);
  if (counted.length > 0 && input > 0) {
    out.push(`| Input tokens served from the prompt cache (${counted.length} run${counted.length === 1 ? "" : "s"} that counted it) | ${Math.round((100 * cacheRead) / input)} % |`);
  }
  const cost = lines.reduce((sum, l) => sum + (l.tokens?.costUsd ?? 0), 0);
  if (cost > 0) out.push(`| Model cost reported by the provider | $${cost.toFixed(2)} |`);
  const models = [...new Set(lines.map((l) => l.model).filter((m): m is string => Boolean(m)))];
  if (models.length) out.push("", `Models named in the ledger: ${models.map((m) => `\`${cell(m)}\``).join(", ")}.`);
  if (skipped > 0) out.push("", `${skipped} ledger line${skipped === 1 ? " was" : "s were"} unreadable and left out.`);
  return out.join("\n");
}

/** The fault kit record: one row per scenario. */
export function faultKitSection(results: FaultKitResults | undefined): string {
  if (!results || results.scenarios.length === 0) return "Not run yet.";
  const passed = results.scenarios.filter((s) => s.ok).length;
  const stubs =
    typeof results.stubs === "string"
      ? results.stubs
      : Array.isArray(results.stubs)
        ? results.stubs.join("; ")
        : results.stubs
          ? Object.entries(results.stubs)
              .filter(([what, how]) => what !== "note" && typeof how === "string")
              .map(([what, how]) => `${what}: ${how}`)
              .join("; ")
          : "";
  const when = results.generatedAt ?? results.date;
  const rows = results.scenarios.map((s) => {
    const checks = s.checks ?? [];
    const failed = checks.filter((c) => !c.ok).map((c) => c.name);
    const verdict = s.ok ? "pass" : `**FAIL**${failed.length ? ` (${failed.join(", ")})` : ""}`;
    return `| \`${cell(s.name)}\` | ${cell(s.fault ?? s.title ?? "")} | ${verdict} | ${checks.filter((c) => c.ok).length}/${checks.length} |`;
  });
  return [
    `${passed} of ${results.scenarios.length} scenarios pass${when ? `, run ${when.slice(0, 10)}` : ""}${results.eveVersion ? ` on eve ${results.eveVersion}` : ""}.`,
    "",
    "| Scenario | Fault injected | Result | Checks passed |",
    "|---|---|---|---:|",
    ...rows,
    ...(results.complete === false ? ["", "This was a partial run: not every scenario is listed."] : []),
    ...(stubs ? ["", `Every scenario ran against stand-ins, not the real services. ${stubs}.`.replace(/\.\.$/, ".")] : []),
  ].join("\n");
}

/** Replaces the text between `<!-- generated:<name>:start -->` and `<!-- generated:<name>:end -->`. */
export function replaceSection(readme: string, name: string, content: string): string {
  const start = `<!-- generated:${name}:start -->`;
  const end = `<!-- generated:${name}:end -->`;
  const from = readme.indexOf(start);
  const to = readme.indexOf(end);
  if (from === -1 || to === -1 || to < from) throw new Error(`README has no generated section "${name}".`);
  return `${readme.slice(0, from + start.length)}\n${content}\n${readme.slice(to)}`;
}

export interface History {
  eval: { source: string; cases: number; correct: number; half: number; wrong: number; what: string; model: string; liveModel: string; eve: string };
  incident: {
    source: string;
    activeSince: string;
    dispatchedFrom: string;
    dispatchedTo: string;
    runsDispatched: number;
    sessionsFailed: number;
    reportsWritten: number;
    lookbackHours: number;
    errors: { count?: number; status: number; message: string }[];
  };
}

/** The one evaluation that exists, with what it does and does not show. */
export function evalSection(history: History): string {
  const e = history.eval;
  return [
    "| Cases | Correct | Half right | Wrong |",
    "|---:|---:|---:|---:|",
    `| ${e.cases} | ${e.correct} | ${e.half} | ${e.wrong} |`,
    "",
    `What was measured: ${e.what}. Source: ${e.source}.`,
    "",
    `This was the prototype on eve ${e.eve}, and it ran on \`${e.model}\`, not on \`${e.liveModel}\`, the model chosen for the live service. It says nothing certain about that model or about the code in this repository. It has not been repeated here.`,
  ].join("\n");
}

/** The figures of the silent failure, from the prototype's journal. */
export function incidentSection(history: History): string {
  const i = history.incident;
  return [
    "| What | Value |",
    "|---|---:|",
    `| Service reported "active" since | ${i.activeSince} |`,
    `| Red runs dispatched (${i.dispatchedFrom} to ${i.dispatchedTo}) | ${i.runsDispatched} |`,
    `| Sessions that failed on a model call | ${i.sessionsFailed} |`,
    `| Reports written for those runs | ${i.reportsWritten} |`,
    `| How far back the poll looked for missed runs | ${i.lookbackHours} h |`,
    "",
    "Errors from the model provider:",
    "",
    ...i.errors.map((error) => `- ${error.count ? `${error.count} × ` : ""}\`${error.status} ${cell(error.message).replace(/\`/g, "'")}\``),
    "",
    `Source: ${i.source}.`,
  ].join("\n");
}
