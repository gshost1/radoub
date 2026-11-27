import assert from "node:assert/strict";
import { test } from "node:test";

import { anthropicGrader, findAnswerKey, gradeLive, parseVerdict, type Grader, type GreenRun, type LiveGrades, type Sources } from "../scripts/grade-live.ts";
import { liveGradesSection } from "../scripts/tables.ts";

const failed = { runId: 10, attempt: 1, headSha: "aaa", createdAt: "2026-01-10T00:00:00Z" };
const green = (runId: number, headSha: string, createdAt: string): GreenRun => ({ runId, attempt: 1, headSha, createdAt });

test("a later attempt that passed is a rerun-green answer key", () => {
  const key = findAnswerKey(failed, 2, [green(11, "bbb", "2026-01-10T01:00:00Z")], []);
  assert.deepEqual(key, { truth: "rerun-green", answer: { runId: 10, attempt: 2, sha: "aaa" } });
});

test("the first green after the failure is the answer key; earlier greens do not count", () => {
  const greens = [green(9, "old", "2026-01-09T00:00:00Z"), green(13, "ccc", "2026-01-10T03:00:00Z"), green(12, "bbb", "2026-01-10T02:00:00Z")];
  assert.deepEqual(findAnswerKey(failed, undefined, greens, []), { truth: "fixed-by-commit", answer: { runId: 12, attempt: 1, sha: "bbb" } });
});

test("green on radoub's own fix commit makes radoub's fix the answer key", () => {
  assert.equal(findAnswerKey(failed, undefined, [green(12, "fix1", "2026-01-10T02:00:00Z")], ["fix1"])?.truth, "fixed-by-radoub");
});

test("green on the same commit in a new run is a rerun", () => {
  assert.equal(findAnswerKey(failed, undefined, [green(12, "aaa", "2026-01-10T02:00:00Z")], [])?.truth, "rerun-green");
});

test("no green after the failure: not settled", () => {
  assert.equal(findAnswerKey(failed, undefined, [green(9, "old", "2026-01-09T00:00:00Z")], []), undefined);
});

test("the verdict must be a known grade", () => {
  assert.deepEqual(parseVerdict('Sure.\n{"grade": "same-fix", "note": "Same  lock\\nfix."}'), { grade: "same-fix", note: "Same lock fix." });
  assert.throws(() => parseVerdict('{"grade": "mostly-right"}'), /unknown grade/);
  assert.throws(() => parseVerdict("no json"), /JSON/);
});

const ledger = [
  { at: "2026-01-10T00:10:00Z", repo: "acme/x", runId: 10, attempt: 1, outcome: "fix-green", turns: 1, resumes: 0, tokens: { input: 1, output: 1 }, fixes: 1 },
  { at: "2026-01-10T00:20:00Z", repo: "acme/x", runId: 20, attempt: 1, outcome: "no-fix", turns: 1, resumes: 0, tokens: { input: 1, output: 1 }, fixes: 0 },
  { at: "2026-01-10T00:30:00Z", repo: "acme/private", runId: 30, attempt: 1, outcome: "no-fix", turns: 1, resumes: 0, tokens: { input: 1, output: 1 }, fixes: 0 },
]
  .map((l) => JSON.stringify(l))
  .join("\n");

function sources(): Sources {
  return {
    run: async (repo, runId) => ({ headSha: `fail${runId}`, branch: "b", workflowId: 1, workflow: "CI (push)", createdAt: "2026-01-10T00:00:00Z" }),
    laterGreenAttempt: async () => undefined,
    greenRuns: async (repo) => (repo === "acme/private" ? [] : [green(99, "fix10", "2026-01-10T01:00:00Z")]),
    compare: async (_r, base, head) => ({ diff: `diff ${base}..${head}`, commits: [{ sha: head, message: "owner fix" }] }),
    commitDiff: async (_r, sha) => `radoub diff ${sha}`,
    report: async (address) => `report for ${address}`,
    radoub: (address) => (address === "acme/x#10.1" ? { fixShas: ["fix10"] } : address === "acme/x#20.1" ? { fixShas: [], proposed: "proposed diff" } : undefined),
    isPublic: async (repo) => repo === "acme/x",
  };
}

const stand: Grader = async (_s, prompt) => ({
  text: JSON.stringify({ grade: prompt.includes("radoub's own fix") ? "same-fix" : "right-cause", note: "stand-in" }),
  tokens: { input: 10_000, output: 100 },
  model: "claude-sonnet-5-5",
});

test("grades settled runs once, skips unsettled ones, and appends only", async () => {
  const existing: LiveGrades = { about: "x", grades: [] };
  const src = sources();
  const first = await gradeLive({ ledgerText: ledger, existing, sources: src, grader: stand, graderModel: "claude-sonnet-5-5", maxUsd: 1, now: () => new Date("2026-01-11T00:00:00Z") });
  assert.deepEqual(first.unsettled, ["acme/private#30.1"]);
  assert.deepEqual(first.failed, []);
  assert.equal(first.added.length, 2);
  const [a, b] = first.added;
  assert.equal(a!.truth, "fixed-by-radoub");
  assert.equal(a!.grade, "same-fix");
  assert.equal(a!.patch, "pushed");
  assert.equal(b!.truth, "fixed-by-commit");
  assert.equal(b!.patch, "proposed");
  assert.equal(a!.grader.costUsd, 0.021); // 10,000 in at $2/M + 100 out at $10/M
  assert.ok(Math.abs(first.spentUsd - 0.042) < 1e-9);

  const calls: string[] = [];
  const counting: Grader = async (s, p) => (calls.push(p), stand(s, p));
  const again = await gradeLive({ ledgerText: ledger, existing, sources: src, grader: counting, graderModel: "claude-sonnet-5-5", maxUsd: 1 });
  assert.equal(again.added.length, 0);
  assert.equal(calls.length, 0, "graded runs are not graded again");
  assert.equal(existing.grades.length, 2);
});

test("the spend cap leaves runs for later instead of passing it", async () => {
  const existing: LiveGrades = { about: "x", grades: [] };
  const out = await gradeLive({ ledgerText: ledger, existing, sources: sources(), grader: stand, graderModel: "claude-sonnet-5-5", maxUsd: 0.0001 });
  assert.equal(out.added.length, 0);
  assert.deepEqual(out.overCap, ["acme/x#10.1", "acme/x#20.1"]);
});

test("a grader failure is reported per run and writes nothing for it", async () => {
  const existing: LiveGrades = { about: "x", grades: [] };
  const bad: Grader = async () => ({ text: "I think it is fine", tokens: { input: 1, output: 1 }, model: "claude-sonnet-5-5" });
  const out = await gradeLive({ ledgerText: ledger, existing, sources: sources(), grader: bad, graderModel: "claude-sonnet-5-5", maxUsd: 1 });
  assert.equal(out.failed.length, 2);
  assert.equal(existing.grades.length, 0);
});

test("the Anthropic grader sends the key, counts cache tokens as input, and keeps the key out of errors", async () => {
  let seen: { url: string; headers: Headers; body: { model: string } } | undefined;
  const http = (async (url: string, init: RequestInit) => {
    seen = { url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) };
    return new Response(
      JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "text", text: '{"grade":"wrong","note":"n"}' }], usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } }),
      { status: 200 },
    );
  }) as typeof fetch;
  const grade = anthropicGrader({ RADOUB_MODEL_API_KEY: "sk-test-secret" }, "claude-sonnet-5-5", http);
  const reply = await grade("sys", "prompt");
  assert.equal(seen!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(seen!.headers.get("x-api-key"), "sk-test-secret");
  assert.equal(seen!.body.model, "claude-sonnet-5-5");
  assert.deepEqual(reply.tokens, { input: 125, output: 7, cacheRead: 100, cacheWrite: 20 });

  const failing = anthropicGrader({ RADOUB_MODEL_API_KEY: "sk-test-secret" }, "claude-sonnet-5-5", (async () => new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 529 })) as unknown as typeof fetch);
  await assert.rejects(failing("s", "p"), (e: Error) => /529 overloaded/.test(e.message) && !e.message.includes("sk-test"));
});

test("the README grades table names public runs, hides private ones and counts what waits", () => {
  const grades = [
    { repo: "acme/x", public: true, runId: 10, attempt: 1, workflow: "CI", outcome: "fix-green", truth: "fixed-by-radoub" as const, grade: "same-fix" as const, note: "a | b", grader: { model: "claude-sonnet-5-5", costUsd: 0.02 } },
    { repo: "acme/secret", public: false, runId: 20, attempt: 1, workflow: "CI", outcome: "no-fix", truth: "fixed-by-commit" as const, grade: "wrong" as const, note: "n", grader: { model: "claude-sonnet-5-5", costUsd: 0.03 } },
  ];
  const text = liveGradesSection({ grades }, ledger);
  assert.match(text, /^2 live runs graded/);
  assert.match(text, /Grader cost \$0\.05\./);
  assert.match(text, /2 ledger runs are not graded yet/);
  assert.match(text, /\| `same-fix` \| 1 \|/);
  assert.match(text, /\| `right-no-fix` \| 0 \|/);
  assert.match(text, /\[acme\/x #10\]\(https:\/\/github.com\/acme\/x\/actions\/runs\/10\)/);
  assert.ok(!text.includes("acme/secret"));
  assert.match(text, /a \\\| b/);
  assert.match(liveGradesSection(undefined, ""), /^No live run graded yet\.$/);
  assert.throws(() => liveGradesSection({ grades: [{ ...grades[0]!, grade: "meh" as never }] }, ""), /Unknown grade/);
});
