import assert from "node:assert/strict";
import { test } from "node:test";

import { faultKitSection, ledgerSection, replaceSection } from "../scripts/tables.ts";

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
  assert.match(text, /Models named in the ledger: `claude-sonnet-5-5`\./);
  assert.doesNotMatch(ledgerSection(line({ runId: 1 })), /prompt cache|Models named/);
});
