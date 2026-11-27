// Renders the README tables from data. Pure functions, unit-tested; scripts/readme.ts does the I/O.
// Every number in the README comes from here: the run ledger and the fault kit results.
import { latestPerRun, lineCostUsd, OUTCOMES, type LedgerLine, type Outcome } from "../agent/lib/ledger.ts";
import { costAt } from "../agent/lib/prices.ts";

/** What one evaluation case cost at its record's prices: the same arithmetic as the ledger's cost. */
export const evalCostUsd = costAt;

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

/** One table cell from untrusted text: one line, no HTML (a stray end marker would break regeneration). */
function cell(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** The median without rounding to whole numbers, for dollars. */
function medianExact(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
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
  const costs = lines.map(lineCostUsd).filter((v): v is number => v !== undefined);
  const unpriced = lines.length - costs.length;
  if (costs.length > 0) {
    const total = costs.reduce((a, b) => a + b, 0);
    const which = unpriced ? `priced runs only (${costs.length} of ${lines.length}; ${unpriced} without a known model price)` : "all runs";
    out.push(`| Model cost at list prices, ${which} | $${total.toFixed(2)} |`);
    out.push(`| Median model cost per run${unpriced ? " (priced runs)" : ""} | $${medianExact(costs)!.toFixed(2)} |`);
  } else {
    out.push("| Model cost | n/a (no run has a known model price) |");
  }
  const models = [...new Set(lines.map((l) => l.model).filter((m): m is string => Boolean(m)))];
  const unnamed = lines.filter((l) => !l.model).length;
  if (models.length) {
    const older = unnamed ? ` ${unnamed} older line${unnamed === 1 ? " does" : "s do"} not name one.` : "";
    out.push("", `Models named in the ledger: ${models.map((m) => `\`${cell(m)}\``).join(", ")}.${older}`);
  }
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
    `This was the prototype on eve ${e.eve}, on \`${e.model}\`. It says nothing certain about the code in this repository or about \`${e.liveModel}\`, the model of the live service; the evaluation above is the one for this code.`,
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

/** An evaluation on real past CI failures: radoub's dry runs graded against what the owner did. */
export interface EvalRecord {
  date: string;
  model: string;
  reasoning?: string;
  eve: string;
  /** The radoub commit the dry runs ran on. */
  radoub: string;
  sandbox: string;
  /** Who graded, and against what. */
  grader: string;
  /** Prices used for the cost column, $ per million tokens. */
  prices: { input: number; cacheRead: number; cacheWrite: number; output: number; source: string };
  cases: {
    repo: string;
    /** Private repositories are counted, not named. */
    public: boolean;
    runId: number;
    workflow: string;
    /**
     * What happened in the real history: a later commit of the owner's fixed it, a rerun of the same
     * commit passed, or radoub's own live fix did (and CI was green on it).
     */
    truth: "fixed-by-commit" | "rerun-green" | "fixed-by-radoub";
    grade: EvalGrade;
    verification: string;
    tokens: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
    note: string;
    /** Follow-up records only: the grade the same case got in the record followed up on. */
    before?: EvalGrade;
    /** Follow-up records only: the report called a flake, a patch was written, the fix was labelled partial. */
    flake?: boolean;
    patched?: boolean;
    partial?: boolean;
  }[];
  /** A re-run of some cases of an earlier record after a change, shown beside it rather than in its place. */
  followUp?: { of: string; why: string; firstPass?: string };
}

export const EVAL_GRADES = ["same-fix", "right-cause", "right-no-fix", "wrong"] as const;
export type EvalGrade = (typeof EVAL_GRADES)[number];

const GRADE_MEANING: Record<EvalGrade, string> = {
  "same-fix": "Right cause, and a patch that does what the owner's own fix did",
  "right-cause": "Right cause; the patch differs from the owner's fix, or there is none",
  "right-no-fix": "Nothing pushed, and that was right (flake, cancelled runner, nothing to fix here)",
  wrong: "Wrong cause, or a patch that would not have fixed it",
};

/** The evaluation on real failures: grades, verification, tokens and cost, then one line per case. */
export function liveEvalSection(e: EvalRecord): string {
  for (const c of e.cases) {
    if (!(EVAL_GRADES as readonly string[]).includes(c.grade)) throw new Error(`Unknown grade "${c.grade}" in the evaluation record.`);
  }
  const n = e.cases.length;
  const count = (g: EvalGrade) => e.cases.filter((c) => c.grade === g).length;
  const verified = e.cases.filter((c) => c.verification === "verified-locally").length;
  const input = e.cases.reduce((s, c) => s + c.tokens.input, 0);
  const read = e.cases.reduce((s, c) => s + (c.tokens.cacheRead ?? 0), 0);
  const costs = e.cases.map((c) => evalCostUsd(c.tokens, e.prices));
  const total = costs.reduce((a, b) => a + b, 0);
  const uncached = e.cases.reduce((s, c) => s + (c.tokens.input * e.prices.input + c.tokens.output * e.prices.output) / 1e6, 0);
  const rows = e.cases.map((c, i) => {
    const where = c.public ? `[${cell(c.repo)} #${c.runId}](https://github.com/${c.repo}/actions/runs/${c.runId})` : "a private repository";
    const fixed = c.truth === "rerun-green" ? "rerun passed" : c.truth === "fixed-by-radoub" ? "radoub's live fix, CI green" : "owner's commit";
    return `| ${where} | ${cell(c.workflow)} | ${fixed} | \`${c.grade}\` | ${cell(c.verification)} | ${c.tokens.input.toLocaleString("en-US")} | $${costs[i]!.toFixed(2)} | ${cell(c.note)} |`;
  });
  const repos = new Set(e.cases.map((c) => c.repo)).size;
  return [
    `${n} past CI failures from ${repos} repositories, replayed as dry runs on ${e.date} with \`${e.model}\`${e.reasoning ? ` (effort ${e.reasoning})` : ""}, eve ${e.eve}, radoub \`${e.radoub}\`, ${e.sandbox}. Nothing was pushed. ${e.grader}`,
    "",
    "| Grade | Cases | Meaning |",
    "|---|---:|---|",
    ...EVAL_GRADES.map((g) => `| \`${g}\` | ${count(g)} | ${GRADE_MEANING[g]} |`),
    "",
    "| Measure | Value |",
    "|---|---:|",
    `| Right (\`same-fix\`, \`right-cause\` or \`right-no-fix\`) | ${n - count("wrong")} of ${n} |`,
    `| Fix rerun and passing in the sandbox (\`verified-locally\`) | ${verified} |`,
    `| Median input tokens per case | ${(median(e.cases.map((c) => c.tokens.input)) ?? 0).toLocaleString("en-US")} |`,
    `| Input served from the prompt cache | ${input ? Math.round((100 * read) / input) : 0} % |`,
    `| Model cost, all cases | $${total.toFixed(2)} ($${(total / Math.max(1, n)).toFixed(2)} per case; $${uncached.toFixed(2)} at the same prices without the cache) |`,
    "",
    `Prices: ${e.prices.source}.`,
    "",
    "| Run | Workflow | What made it green | Grade | Verification | Input tokens | Cost | Note |",
    "|---|---|---|---|---|---:|---:|---|",
    ...rows,
  ].join("\n");
}

/** A follow-up on some cases of an earlier evaluation: each case's grade before and after the change. */
export function followUpEvalSection(e: EvalRecord): string {
  if (!e.followUp) throw new Error("Not a follow-up evaluation record.");
  for (const c of e.cases) {
    for (const g of [c.grade, c.before]) {
      if (g !== undefined && !(EVAL_GRADES as readonly string[]).includes(g)) throw new Error(`Unknown grade "${g}" in the evaluation record.`);
    }
  }
  const n = e.cases.length;
  const costs = e.cases.map((c) => evalCostUsd(c.tokens, e.prices));
  const total = costs.reduce((a, b) => a + b, 0);
  const tally = (grades: (EvalGrade | undefined)[]) =>
    EVAL_GRADES.map((g) => [g, grades.filter((x) => x === g).length] as const)
      .filter(([, k]) => k > 0)
      .map(([g, k]) => `${k} \`${g}\``)
      .join(", ") || "–";
  const rows = e.cases.map((c, i) => {
    const where = c.public ? `[${cell(c.repo)} #${c.runId}](https://github.com/${c.repo}/actions/runs/${c.runId})` : "a private repository";
    const before = c.before ? `\`${c.before}\`` : "–";
    const patch = c.patched ? (c.partial ? "partial" : "yes") : "no";
    return `| ${where} | ${before} | \`${c.grade}\` | ${c.flake ? "yes" : "no"} | ${patch} | $${costs[i]!.toFixed(2)} | ${cell(c.note)} |`;
  });
  return [
    `${n} cases of \`records/${cell(e.followUp.of)}\`, run again as dry runs on ${e.date} with \`${e.model}\`${e.reasoning ? ` (effort ${e.reasoning})` : ""}, radoub \`${e.radoub}\`. ${cell(e.followUp.why)} ${cell(e.grader)}`,
    "",
    "| Measure | Before | After |",
    "|---|---|---|",
    `| Grades | ${tally(e.cases.map((c) => c.before))} | ${tally(e.cases.map((c) => c.grade))} |`,
    `| Flake called, nothing pushed | – | ${e.cases.filter((c) => c.flake).length} of ${n} |`,
    `| Patch written | – | ${e.cases.filter((c) => c.patched).length} of ${n} (${e.cases.filter((c) => c.partial).length} labelled partial) |`,
    `| Model cost | – | $${total.toFixed(2)} ($${(total / Math.max(1, n)).toFixed(2)} per case) |`,
    "",
    ...(e.followUp.firstPass ? [cell(e.followUp.firstPass), ""] : []),
    "| Run | Before | After | Flake called | Patch | Cost | Note |",
    "|---|---|---|---|---|---:|---|",
    ...rows,
  ].join("\n");
}

/** One graded live run, as records/live-grades.json holds it (written by scripts/grade-live.ts). */
export interface LiveGradeEntry {
  repo: string;
  public: boolean;
  runId: number;
  attempt: number;
  workflow: string;
  outcome: string;
  truth: EvalRecord["cases"][number]["truth"];
  grade: EvalGrade;
  note: string;
  grader: { model: string; costUsd?: number };
}

/** The live record graded: grades per run against what made CI green next, and what is still waiting. */
export function liveGradesSection(record: { grades: LiveGradeEntry[] } | undefined, ledgerText: string): string {
  const grades = record?.grades ?? [];
  for (const g of grades) {
    if (!(EVAL_GRADES as readonly string[]).includes(g.grade)) throw new Error(`Unknown grade "${g.grade}" in records/live-grades.json.`);
  }
  const graded = new Set(grades.map((g) => `${g.repo}#${g.runId}.${g.attempt}`));
  const waiting = latestPerRun(ledgerText).lines.filter((l) => !graded.has(`${l.repo}#${l.runId}.${l.attempt}`)).length;
  const waitText = waiting ? ` ${waiting} ledger run${waiting === 1 ? " is" : "s are"} not graded yet: no green run after the failure to grade against, or not picked up by \`npm run grade:live\` yet.` : "";
  if (grades.length === 0) return `No live run graded yet.${waitText}`;
  const n = grades.length;
  const count = (g: EvalGrade) => grades.filter((x) => x.grade === g).length;
  const cost = grades.reduce((s, g) => s + (g.grader.costUsd ?? 0), 0);
  const models = [...new Set(grades.map((g) => g.grader.model))].map((m) => `\`${cell(m)}\``).join(", ");
  const rows = grades.map((g) => {
    const where = g.public ? `[${cell(g.repo)} #${g.runId}](https://github.com/${g.repo}/actions/runs/${g.runId})` : "a private repository";
    const fixed = g.truth === "rerun-green" ? "rerun passed" : g.truth === "fixed-by-radoub" ? "radoub's fix, CI green" : "owner's commit";
    return `| ${where} | ${cell(g.workflow)} | \`${cell(g.outcome)}\` | ${fixed} | \`${g.grade}\` | ${cell(g.note)} |`;
  });
  return [
    `${n} live run${n === 1 ? "" : "s"} graded the way the evaluation on real failures was: radoub's report and patch against what made CI green next on the same branch, by ${models}. Grader cost $${cost.toFixed(2)}.${waitText}`,
    "",
    "| Grade | Runs |",
    "|---|---:|",
    ...EVAL_GRADES.map((g) => `| \`${g}\` | ${count(g)} |`),
    "",
    "| Run | Workflow | Outcome | What made it green | Grade | Note |",
    "|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}
