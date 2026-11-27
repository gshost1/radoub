import assert from "node:assert/strict";
import { test } from "node:test";

import { evalCostUsd, faultKitSection, followUpEvalSection, ledgerSection, liveEvalSection, replaceSection, type EvalRecord } from "../scripts/tables.ts";

const line = (over: Record<string, unknown>) => JSON.stringify({ at: "2026-01-10T00:00:00.000Z", repo: "acme/x", runId: 1, attempt: 1, outcome: "no-fix", turns: 2, resumes: 0, tokens: { input: 1000, output: 100 }, fixes: 0, ...over });

test("an empty ledger says so and invents nothing", () => {
  const text = ledgerSection("");
  assert.match(text, /No live runs yet/);
  assert.ok(!/\d/.test(text.replace("runs.jsonl", "")), "no numbers");
});

test("the ledger table counts the last line per run", () => {
  const text = ledgerSection(
    [
      line({ runId: 1, outcome: "agent-error" }),
      line({ runId: 1, outcome: "fix-green", at: "2026-01-10T00:10:00.000Z", secondsDetectToPush: 120, secondsToGreen: 600, turns: 4, resumes: 1 }),
      line({ runId: 2, outcome: "fix-green", at: "2026-01-11T00:00:00.000Z", secondsDetectToPush: 240, secondsToGreen: 900 }),
      line({ runId: 3, repo: "acme/y", outcome: "flake", at: "2026-01-12T00:00:00.000Z" }),
      "garbage",
    ].join("\n"),
  );
  assert.match(text, /^3 runs in 2 repositories, 2026-01-10 to 2026-01-12\./);
  assert.match(text, /\| `fix-green` \| 2 \|/);
  assert.match(text, /\| `agent-error` \| 0 \|/);
  assert.match(text, /\| `flake` \| 1 \|/);
  assert.match(text, /first pushed fix \| 3 min \|/);
  assert.match(text, /to green CI \| 13 min \|/);
  assert.match(text, /restart after a model failure \| 1 \|/);
  assert.match(text, /Tokens, all runs \| 3,300 \|/);
  assert.match(text, /1 ledger line was unreadable/);
});

test("the fault kit table shows each scenario, failures by name, and what it ran against", () => {
  assert.equal(faultKitSection(undefined), "Not run yet.");
  const text = faultKitSection({
    generatedAt: "2026-01-10T00:00:00.000Z",
    eveVersion: "1.4.0",
    stubs: { sandbox: "host processes, no isolation", GitHub: "local stand-in" },
    scenarios: [
      { name: "auth-403", fault: "every model call answers 403 | then heals", ok: true, checks: [{ name: "a", ok: true }, { name: "b", ok: true }] },
      { name: "stream-cut", fault: "stream cut", ok: false, checks: [{ name: "one report per run", ok: false }, { name: "b", ok: true }] },
    ],
  });
  assert.match(text, /^1 of 2 scenarios pass, run 2026-01-10 on eve 1\.4\.0\./);
  assert.match(text, /\| `auth-403` \| every model call answers 403 \\\| then heals \| pass \| 2\/2 \|/);
  assert.match(text, /\| `stream-cut` \| stream cut \| \*\*FAIL\*\* \(one report per run\) \| 1\/2 \|/);
  assert.match(text, /stand-ins, not the real services\. sandbox: host processes, no isolation; GitHub: local stand-in\./);
});

test("replaceSection swaps only what is between the markers", () => {
  const readme = "a\n<!-- generated:x:start -->\nold\n<!-- generated:x:end -->\nb";
  assert.equal(replaceSection(readme, "x", "new"), "a\n<!-- generated:x:start -->\nnew\n<!-- generated:x:end -->\nb");
  assert.equal(replaceSection(replaceSection(readme, "x", "new"), "x", "new"), replaceSection(readme, "x", "new"));
  assert.throws(() => replaceSection(readme, "y", "new"), /no generated section/);
});

test("the ledger table shows the prompt-cache share and the models when lines carry them", () => {
  const text = ledgerSection(
    [
      line({ runId: 1, tokens: { input: 1000, output: 10 } }),
      line({ runId: 2, tokens: { input: 9000, output: 90, cacheRead: 8000, cacheWrite: 500 }, model: "claude-sonnet-5-5" }),
    ].join("\n"),
  );
  assert.match(text, /served from the prompt cache \(1 run that counted it\) \| 89 % \|/, "older lines without cache fields are left out");
  assert.match(text, /Models named in the ledger: `claude-sonnet-5-5`\. 1 older line does not name one\./);
  assert.doesNotMatch(ledgerSection(line({ runId: 1 })), /prompt cache|Models named/);
});

test("the live evaluation counts grades, costs each case from its tokens, and names no private repository", () => {
  const prices = { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10, source: "list prices" };
  const tokens = { input: 1_000_000, cacheRead: 800_000, cacheWrite: 100_000, output: 10_000 };
  assert.equal(evalCostUsd(tokens, prices).toFixed(2), "0.63", "0.1M fresh at $2, 0.8M reads at $0.10, 0.1M writes at $2.50, 10k out at $10");
  const record: EvalRecord = {
    date: "2026-11-27",
    model: "claude-sonnet-5-5",
    reasoning: "medium",
    eve: "1.4.0",
    radoub: "abc1234",
    sandbox: "Vercel Sandbox",
    grader: "Graded against the owner's later fix.",
    prices,
    cases: [
      { repo: "acme/public", public: true, runId: 1, workflow: "CI", truth: "fixed-by-commit", grade: "same-fix", verification: "verified-locally", tokens, note: "n | 1" },
      { repo: "acme/secret", public: false, runId: 2, workflow: "CI", truth: "rerun-green", grade: "right-no-fix", verification: "no-fix", tokens: { input: 30_000, output: 500 }, note: "flake" },
      { repo: "acme/public", public: true, runId: 3, workflow: "Test", truth: "fixed-by-commit", grade: "wrong", verification: "unverified", tokens: { input: 10, output: 1 }, note: "x" },
    ],
  };
  const text = liveEvalSection(record);
  assert.match(text, /^3 past CI failures from 2 repositories/);
  assert.match(text, /\| `same-fix` \| 1 \|/);
  assert.match(text, /\| `wrong` \| 1 \|/);
  assert.match(text, /\| Right .* \| 2 of 3 \|/);
  assert.match(text, /\| Fix rerun and passing in the sandbox \(`verified-locally`\) \| 1 \|/);
  assert.match(text, /\[acme\/public #1\]\(https:\/\/github.com\/acme\/public\/actions\/runs\/1\)/);
  assert.doesNotMatch(text, /acme\/secret/, "a private repository is counted, not named");
  assert.match(text, /n \\\| 1/, "cells are escaped");
});

test("model-written eval notes cannot break the README, and an unknown grade is refused", () => {
  const prices = { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10, source: "p" };
  const base = { date: "2026-11-27", model: "m", eve: "1.4.0", radoub: "abc", sandbox: "s", grader: "g", prices };
  const one = (over: Record<string, unknown>) => ({ repo: "acme/x", public: true, runId: 1, workflow: "CI", truth: "fixed-by-commit", grade: "same-fix", verification: "unverified", tokens: { input: 1, output: 1 }, note: "n", ...over });
  const text = liveEvalSection({ ...base, cases: [one({ note: "a <!-- generated:live-eval:end --> b \\| c", truth: "fixed-by-radoub" })] } as EvalRecord);
  assert.doesNotMatch(text, /<!--/, "no HTML comment survives");
  assert.match(text, /&lt;!-- generated:live-eval:end --&gt;/);
  assert.match(text, /radoub's live fix, CI green/);
  assert.throws(() => liveEvalSection({ ...base, cases: [one({ grade: "mostly-right" })] } as EvalRecord), /Unknown grade "mostly-right"/);
});

test("a follow-up evaluation shows each case before and after, flake calls and partial patches, and refuses an unknown grade", () => {
  const prices = { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10, source: "p" };
  const base = { date: "2026-11-27", model: "m", eve: "1.4.0", radoub: "abc", sandbox: "s", grader: "g", prices };
  const one = (over: Record<string, unknown>) => ({ repo: "acme/x", public: true, runId: 1, workflow: "CI", truth: "fixed-by-commit", grade: "right-no-fix", verification: "no-fix", tokens: { input: 1, output: 1 }, note: "n", ...over });
  const record = {
    ...base,
    followUp: { of: "eval-2026-11-27.json", why: "Timing flakes.", firstPass: "First pass <b>x</b>." },
    cases: [
      one({ before: "right-cause", flake: true, patched: false }),
      one({ runId: 2, before: "right-cause", grade: "same-fix", patched: true, partial: true, public: false, repo: "acme/secret" }),
    ],
  } as EvalRecord;
  const text = followUpEvalSection(record);
  assert.match(text, /^2 cases of `records\/eval-2026-11-27.json`/);
  assert.match(text, /\| Grades \| 2 `right-cause` \| 1 `same-fix`, 1 `right-no-fix` \|/);
  assert.match(text, /\| Flake called, nothing pushed \| – \| 1 of 2 \|/);
  assert.match(text, /\| Patch written \| – \| 1 of 2 \(1 labelled partial\) \|/);
  assert.match(text, /\| `right-cause` \| `same-fix` \| no \| partial \|/);
  assert.doesNotMatch(text, /acme\/secret|<b>/);
  assert.throws(() => followUpEvalSection({ ...record, followUp: undefined }), /Not a follow-up/);
  assert.throws(() => followUpEvalSection({ ...record, cases: [one({ before: "meh" })] } as EvalRecord), /Unknown grade "meh"/);
});
