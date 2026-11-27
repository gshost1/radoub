// Grades the live record the way the evaluation on real failures was graded: each run in the
// ledger against what made CI green next on its branch, by an independent grader model.
//   npm run grade:live -- --env ~/.config/radoub/radoub.env [--max-usd 1] [--ledger runs.jsonl] [--dry]
//
// The answer key for a run is, in this order:
//   - a later attempt of the same run that passed (rerun-green: nothing needed fixing);
//   - the first green run of the same workflow on the same branch after the failure. If it ran on
//     one of radoub's own fix commits, the answer key is radoub's fix (fixed-by-radoub); else it is
//     the diff from the failing commit to the green one (fixed-by-commit).
// A run with no such green yet is not settled: it is skipped and listed, and graded on a later run.
//
// records/live-grades.json is append-only: one entry per run id and attempt, never rewritten.
// GitHub is read with the `gh` CLI as the person running this; the grader key comes from the
// service's own model settings (RADOUB_MODEL_API_KEY_PATH) and is never printed.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { latestPerRun, type LedgerLine, type Outcome } from "../agent/lib/ledger.ts";
import { parseModelConfig } from "../agent/lib/model.ts";
import { costUsdFor, type TokenCounts } from "../agent/lib/prices.ts";
import { parseEnvFile } from "./doctor.ts";
import { EVAL_GRADES, type EvalGrade } from "./tables.ts";

export const GRADER_MODEL = "claude-sonnet-5-5";
/** Characters of each input the grader sees; longer ones are cut, and the grader is told. */
export const MAX_REPORT_CHARS = 40_000;
export const MAX_PATCH_CHARS = 40_000;
export const MAX_ANSWER_CHARS = 80_000;

export type Truth = "fixed-by-commit" | "rerun-green" | "fixed-by-radoub";

export interface LiveGrade {
  repo: string;
  /** Private repositories are counted, not named, in the README. */
  public: boolean;
  runId: number;
  attempt: number;
  workflow: string;
  /** The ledger outcome when the run was graded. */
  outcome: Outcome;
  gradedAt: string;
  failingSha: string;
  truth: Truth;
  /** The green run the answer key comes from. */
  answer: { runId: number; attempt: number; sha: string };
  /** What radoub's side of the grading held: a pushed fix, a proposed one it did not push, or none. */
  patch: "pushed" | "proposed" | "none";
  grade: EvalGrade;
  note: string;
  grader: { model: string; tokens: TokenCounts; costUsd?: number };
}

export interface LiveGrades {
  about: string;
  grades: LiveGrade[];
}

export const ABOUT =
  "Live runs graded by grade-live.ts: radoub's report and patch, against what made CI green next on the same branch (the diff from the failing commit to the first green run of the same workflow, a rerun that passed on the same commit, or radoub's own fix when CI was green on it), by an independent grader model. Append-only; one entry per run and attempt.";

/** What GitHub says about the failed run. */
export interface RunFacts {
  headSha: string;
  branch: string;
  workflowId: number;
  workflow: string;
  createdAt: string;
}

export interface GreenRun {
  runId: number;
  attempt: number;
  headSha: string;
  createdAt: string;
}

/** What radoub's state holds about the run. */
export interface RadoubSide {
  fixShas: string[];
  /** The patch radoub proposed and did not push (held, denied, or the branch moved). */
  proposed?: string;
}

/** Everything read from outside. The real one is `ghSources`; tests use a stand-in. */
export interface Sources {
  run(repo: string, runId: number, attempt: number): Promise<RunFacts>;
  /** The number of a later attempt of the same run that passed, if any. */
  laterGreenAttempt(repo: string, runId: number, attempt: number): Promise<number | undefined>;
  /** Successful runs of the workflow on the branch, any order. */
  greenRuns(repo: string, workflowId: number, branch: string): Promise<GreenRun[]>;
  /** The diff from `base` to `head`, and the commits in between (oldest first). */
  compare(repo: string, base: string, head: string): Promise<{ diff: string; commits: { sha: string; message: string }[] }>;
  commitDiff(repo: string, sha: string): Promise<string>;
  /** The body of the run's report issue. */
  report(address: string): Promise<string | undefined>;
  radoub(address: string): RadoubSide | undefined;
  isPublic(repo: string): Promise<boolean>;
}

export interface GraderAnswer {
  text: string;
  tokens: TokenCounts;
  model: string;
}
export type Grader = (system: string, prompt: string) => Promise<GraderAnswer>;

export interface AnswerKey {
  truth: Truth;
  answer: { runId: number; attempt: number; sha: string };
}

/**
 * Pure: the answer key for a failed run, or undefined while nothing green came after it. A later
 * attempt that passed wins; then the earliest green run after the failure on the branch.
 */
export function findAnswerKey(
  failed: { runId: number; attempt: number; headSha: string; createdAt: string },
  laterGreenAttempt: number | undefined,
  greens: GreenRun[],
  fixShas: string[],
): AnswerKey | undefined {
  if (laterGreenAttempt !== undefined) {
    return { truth: "rerun-green", answer: { runId: failed.runId, attempt: laterGreenAttempt, sha: failed.headSha } };
  }
  const after = greens
    .filter((g) => g.runId !== failed.runId && Date.parse(g.createdAt) > Date.parse(failed.createdAt))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.runId - b.runId);
  const first = after[0];
  if (!first) return undefined;
  const answer = { runId: first.runId, attempt: first.attempt, sha: first.headSha };
  if (first.headSha === failed.headSha) return { truth: "rerun-green", answer };
  if (fixShas.includes(first.headSha)) return { truth: "fixed-by-radoub", answer };
  return { truth: "fixed-by-commit", answer };
}

export const GRADER_SYSTEM = [
  "You grade an unattended CI-fixing agent called radoub. It saw a red CI run, wrote a report (diagnosis, fix, verification) and either pushed a fix, proposed one it did not push, or pushed nothing.",
  "You are given its report, its patch if any, and the answer key: what actually made CI green next on the same branch.",
  "Grade it with exactly one of:",
  '- "same-fix": right cause, and a patch that does what the answer key\'s fix did (when the answer key is radoub\'s own fix and CI was green on it, the patch is by definition sufficient; grade the diagnosis).',
  '- "right-cause": right cause; the patch differs from the answer key\'s fix, or there is none.',
  '- "right-no-fix": nothing pushed, and that was right (a flake, a cancelled runner, nothing to fix in this repository: e.g. green came from a rerun of the same commit or from changes unrelated to the failure).',
  '- "wrong": wrong cause, or a patch that would not have fixed it.',
  "An answer-key diff can contain unrelated work; judge only the part that bears on the failure. Be strict: a vague or hedged diagnosis is not a right cause.",
  'Answer with one JSON object and nothing else: {"grade": "<one of the four>", "note": "<one sentence, at most 200 characters, why>"}.',
].join("\n");

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[... cut: ${text.length - max} more characters not shown]`;
}

/** Pure: the grading prompt for one run. */
export function gradePrompt(input: {
  address: string;
  workflow: string;
  outcome: Outcome;
  report: string | undefined;
  patch: { kind: LiveGrade["patch"]; diff: string };
  key: AnswerKey;
  answerDiff: string;
  answerCommits: { sha: string; message: string }[];
}): string {
  const { key } = input;
  const keyText =
    key.truth === "rerun-green"
      ? `A rerun of the same commit (${key.answer.sha.slice(0, 12)}, run ${key.answer.runId} attempt ${key.answer.attempt}) passed. No code change made it green.`
      : key.truth === "fixed-by-radoub"
        ? `CI went green on radoub's own fix commit ${key.answer.sha.slice(0, 12)} (run ${key.answer.runId}). The answer key is radoub's fix; the diff below is that fix.`
        : `CI went green on ${key.answer.sha.slice(0, 12)} (run ${key.answer.runId}). The diff below is from the failing commit to that one; it is the owner's work (any radoub commit in it is named in the commit list).`;
  const commits = input.answerCommits.map((c) => `- ${c.sha.slice(0, 12)} ${c.message.split("\n")[0]}`).join("\n");
  return [
    `Run: ${input.address}, workflow "${input.workflow}". radoub's recorded outcome: ${input.outcome}.`,
    "",
    "## radoub's report",
    input.report ? clip(input.report, MAX_REPORT_CHARS) : "(no report found)",
    "",
    `## radoub's patch (${input.patch.kind === "pushed" ? "pushed" : input.patch.kind === "proposed" ? "proposed, not pushed" : "none"})`,
    input.patch.diff ? "```diff\n" + clip(input.patch.diff, MAX_PATCH_CHARS) + "\n```" : "(none)",
    "",
    "## Answer key",
    keyText,
    ...(commits ? ["", "Commits:", commits] : []),
    ...(input.answerDiff ? ["", "```diff", clip(input.answerDiff, MAX_ANSWER_CHARS), "```"] : []),
  ].join("\n");
}

/** Pure: the grade and note from the grader's answer. Throws on anything else. */
export function parseVerdict(text: string): { grade: EvalGrade; note: string } {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("The grader did not answer with a JSON object.");
  const parsed = JSON.parse(match[0]) as { grade?: unknown; note?: unknown };
  if (typeof parsed.grade !== "string" || !(EVAL_GRADES as readonly string[]).includes(parsed.grade)) {
    throw new Error(`The grader gave an unknown grade: ${JSON.stringify(parsed.grade)}.`);
  }
  const note = typeof parsed.note === "string" ? parsed.note.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  return { grade: parsed.grade as EvalGrade, note };
}

export function gradeKey(g: { repo: string; runId: number; attempt: number }): string {
  return `${g.repo}#${g.runId}.${g.attempt}`;
}

/** A rough upper estimate of one call's cost, from the prompt's length, to stay under the cap. */
export function estimateUsd(system: string, prompt: string, model: string): number {
  const input = Math.ceil((system.length + prompt.length) / 3);
  return costUsdFor({ input, output: 1500 }, model) ?? 0;
}

export interface GradeRun {
  added: LiveGrade[];
  /** Runs with no green after them yet. */
  unsettled: string[];
  /** Runs left for a later pass because the spend cap would be passed. */
  overCap: string[];
  failed: { run: string; error: string }[];
  spentUsd: number;
}

/** Grades every ungraded, settled run in the ledger. Appends to `existing.grades` only. */
export async function gradeLive(opts: {
  ledgerText: string;
  existing: LiveGrades;
  sources: Sources;
  grader: Grader;
  graderModel: string;
  maxUsd: number;
  now?: () => Date;
  /** Find answer keys, call no grader. */
  dry?: boolean;
}): Promise<GradeRun> {
  const { sources } = opts;
  const now = opts.now ?? (() => new Date());
  const done = new Set(opts.existing.grades.map(gradeKey));
  const out: GradeRun = { added: [], unsettled: [], overCap: [], failed: [], spentUsd: 0 };
  for (const line of latestPerRun(opts.ledgerText).lines as LedgerLine[]) {
    const address = gradeKey(line);
    if (done.has(address)) continue;
    try {
      const facts = await sources.run(line.repo, line.runId, line.attempt);
      const side = sources.radoub(address) ?? { fixShas: [] };
      const later = await sources.laterGreenAttempt(line.repo, line.runId, line.attempt);
      const greens = later === undefined ? await sources.greenRuns(line.repo, facts.workflowId, facts.branch) : [];
      const key = findAnswerKey({ runId: line.runId, attempt: line.attempt, headSha: facts.headSha, createdAt: facts.createdAt }, later, greens, side.fixShas);
      if (!key) {
        out.unsettled.push(address);
        continue;
      }
      if (opts.dry) {
        console.log(`${address}: ${key.truth} at ${key.answer.sha.slice(0, 12)} (run ${key.answer.runId})`);
        continue;
      }
      const answer = key.truth === "rerun-green" ? { diff: "", commits: [] } : await sources.compare(line.repo, facts.headSha, key.answer.sha);
      const pushed = side.fixShas.length ? (await Promise.all(side.fixShas.map((sha) => sources.commitDiff(line.repo, sha)))).join("\n") : "";
      const patch: { kind: LiveGrade["patch"]; diff: string } = pushed
        ? { kind: "pushed", diff: pushed }
        : side.proposed
          ? { kind: "proposed", diff: side.proposed }
          : { kind: "none", diff: "" };
      const prompt = gradePrompt({
        address,
        workflow: facts.workflow,
        outcome: line.outcome,
        report: await sources.report(address),
        patch,
        key,
        answerDiff: answer.diff,
        answerCommits: answer.commits.map((c) => ({ ...c, message: side.fixShas.includes(c.sha) ? `[radoub] ${c.message}` : c.message })),
      });
      if (out.spentUsd + estimateUsd(GRADER_SYSTEM, prompt, opts.graderModel) > opts.maxUsd) {
        out.overCap.push(address);
        continue;
      }
      const reply = await opts.grader(GRADER_SYSTEM, prompt);
      const costUsd = costUsdFor(reply.tokens, reply.model);
      out.spentUsd += costUsd ?? 0;
      const verdict = parseVerdict(reply.text);
      const grade: LiveGrade = {
        repo: line.repo,
        public: await sources.isPublic(line.repo),
        runId: line.runId,
        attempt: line.attempt,
        workflow: facts.workflow,
        outcome: line.outcome,
        gradedAt: now().toISOString(),
        failingSha: facts.headSha,
        truth: key.truth,
        answer: key.answer,
        patch: patch.kind,
        grade: verdict.grade,
        note: verdict.note,
        grader: { model: reply.model, tokens: reply.tokens, ...(costUsd !== undefined ? { costUsd } : {}) },
      };
      opts.existing.grades.push(grade);
      out.added.push(grade);
      done.add(address);
    } catch (error) {
      out.failed.push({ run: address, error: (error as Error).message });
    }
  }
  return out;
}

// ---- The real sources and grader ----

const run = promisify(execFile);

async function ghApi<T>(path: string, accept?: string): Promise<T> {
  const args = ["api", ...(accept ? ["-H", `Accept: ${accept}`] : []), path];
  const { stdout } = await run("gh", args, { maxBuffer: 64 * 1024 * 1024 });
  return (accept?.includes("diff") ? stdout : JSON.parse(stdout)) as T;
}

/** GitHub through `gh`, radoub's side from its state file. */
export function ghSources(env: Record<string, string | undefined>): Sources {
  const stateFile = join(resolve(env.RADOUB_STATE_DIR?.trim() || "state"), "state.json");
  const state = existsSync(stateFile)
    ? (JSON.parse(readFileSync(stateFile, "utf8")) as { runs: Record<string, { fixShas?: string[]; issueNumber?: number; proposal?: { shown?: string; patchPath?: string } }> })
    : { runs: {} };
  const reportRepo = env.RADOUB_REPORT_REPO?.trim();
  return {
    async run(repo, runId, attempt) {
      const r = await ghApi<{ head_sha: string; head_branch: string; workflow_id: number; name: string; event: string; created_at: string }>(
        `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}`,
      );
      return { headSha: r.head_sha, branch: r.head_branch, workflowId: r.workflow_id, workflow: `${r.name} (${r.event})`, createdAt: r.created_at };
    },
    async laterGreenAttempt(repo, runId, attempt) {
      const r = await ghApi<{ run_attempt: number }>(`/repos/${repo}/actions/runs/${runId}`);
      for (let n = attempt + 1; n <= r.run_attempt; n++) {
        const a = await ghApi<{ conclusion: string | null }>(`/repos/${repo}/actions/runs/${runId}/attempts/${n}`);
        if (a.conclusion === "success") return n;
      }
      return undefined;
    },
    async greenRuns(repo, workflowId, branch) {
      const r = await ghApi<{ workflow_runs: { id: number; run_attempt: number; head_sha: string; created_at: string }[] }>(
        `/repos/${repo}/actions/workflows/${workflowId}/runs?branch=${encodeURIComponent(branch)}&status=success&per_page=100`,
      );
      return r.workflow_runs.map((w) => ({ runId: w.id, attempt: w.run_attempt, headSha: w.head_sha, createdAt: w.created_at }));
    },
    async compare(repo, base, head) {
      const path = `/repos/${repo}/compare/${base}...${head}`;
      const [diff, json] = await Promise.all([
        ghApi<string>(path, "application/vnd.github.diff"),
        ghApi<{ commits: { sha: string; commit: { message: string } }[] }>(path),
      ]);
      return { diff, commits: json.commits.map((c) => ({ sha: c.sha, message: c.commit.message })) };
    },
    commitDiff: (repo, sha) => ghApi<string>(`/repos/${repo}/commits/${sha}`, "application/vnd.github.diff"),
    async report(address) {
      const number = state.runs[address]?.issueNumber;
      if (!reportRepo) return undefined;
      if (number) return (await ghApi<{ body: string | null }>(`/repos/${reportRepo}/issues/${number}`)).body ?? undefined;
      const issues = await ghApi<{ body: string | null }[]>(`/repos/${reportRepo}/issues?state=all&labels=ci-failure&per_page=100`);
      return issues.find((i) => i.body?.includes(`<!-- radoub run=${address} -->`))?.body ?? undefined;
    },
    radoub(address) {
      const r = state.runs[address];
      if (!r) return undefined;
      const fromFile = r.proposal?.patchPath && existsSync(r.proposal.patchPath) ? readFileSync(r.proposal.patchPath, "utf8") : undefined;
      const proposed = r.proposal?.shown || fromFile;
      return { fixShas: r.fixShas ?? [], ...(proposed ? { proposed } : {}) };
    },
    async isPublic(repo) {
      return !(await ghApi<{ private: boolean }>(`/repos/${repo}`)).private;
    },
  };
}

/** The grader on Anthropic's Messages API, with the service's Anthropic settings and key. */
export function anthropicGrader(env: Record<string, string | undefined>, model: string, http: typeof fetch = fetch): Grader {
  const config = parseModelConfig({ ...env, RADOUB_MODEL: model, RADOUB_MODEL_PROVIDER: "anthropic" }, (p) => readFileSync(p, "utf8"));
  const anthropic = config.anthropic!;
  const key = anthropic.apiKey ?? env.ANTHROPIC_API_KEY?.trim();
  if (!key) throw new Error("No Anthropic key: set RADOUB_MODEL_API_KEY_PATH (or ANTHROPIC_API_KEY).");
  return async (system, prompt) => {
    const res = await http(`${anthropic.baseUrl.replace(/\/$/, "")}/messages`, {
      method: "POST",
      headers: { ...anthropic.headers, "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01", "user-agent": "radoub-grade-live" },
      body: JSON.stringify({ model, max_tokens: 1500, system, messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(300_000),
    });
    const body = (await res.json()) as {
      model?: string;
      content?: { type: string; text?: string }[];
      usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(`Grader call failed: HTTP ${res.status} ${body.error?.message ?? ""}`.trim());
    const u = body.usage ?? { input_tokens: 0, output_tokens: 0 };
    const read = u.cache_read_input_tokens ?? 0;
    const write = u.cache_creation_input_tokens ?? 0;
    return {
      text: (body.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join(""),
      // As eve counts it: input includes cache reads and writes.
      tokens: { input: u.input_tokens + read + write, output: u.output_tokens, cacheRead: read, cacheWrite: write },
      model: body.model ?? model,
    };
  };
}

export function readGrades(path: string): LiveGrades {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as LiveGrades) : { about: ABOUT, grades: [] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const root = join(import.meta.dirname, "..");
  const env: Record<string, string | undefined> = { ...process.env };
  const envFile = flag("--env");
  if (envFile) Object.assign(env, parseEnvFile(readFileSync(resolve(envFile), "utf8")));
  const maxUsd = Number(flag("--max-usd") ?? "1");
  if (!Number.isFinite(maxUsd) || maxUsd < 0) throw new Error("--max-usd must be a number of dollars.");
  const ledgerPath = resolve(flag("--ledger") ?? join(root, "runs.jsonl"));
  const gradesPath = join(root, "records", "live-grades.json");
  const dry = args.includes("--dry");
  const graderModel = env.RADOUB_GRADER_MODEL?.trim() || GRADER_MODEL;
  const existing = readGrades(gradesPath);
  const before = existing.grades.length;
  const result = await gradeLive({
    ledgerText: existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "",
    existing,
    sources: ghSources(env),
    grader: dry ? () => Promise.reject(new Error("dry run")) : anthropicGrader(env, graderModel),
    graderModel,
    maxUsd,
    dry,
  });
  if (existing.grades.length > before) writeFileSync(gradesPath, `${JSON.stringify(existing, null, 2)}\n`);
  for (const g of result.added) console.log(`graded ${gradeKey(g)}: ${g.grade} (${g.truth}) $${(g.grader.costUsd ?? 0).toFixed(4)}`);
  if (result.unsettled.length) console.log(`not settled yet (no green after the failure): ${result.unsettled.join(", ")}`);
  if (result.overCap.length) console.log(`left for later (spend cap $${maxUsd}): ${result.overCap.join(", ")}`);
  for (const f of result.failed) console.error(`failed ${f.run}: ${f.error}`);
  console.log(`spent $${result.spentUsd.toFixed(4)} on ${result.added.length} grade${result.added.length === 1 ? "" : "s"}.`);
  if (result.failed.length) process.exitCode = 1;
}
