import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { appendLedger, lineCostUsd, type LedgerLine } from "../agent/lib/ledger.ts";
import { costAt, costUsdFor, pricesFor } from "../agent/lib/prices.ts";
import { ledgerSection } from "../scripts/tables.ts";

// 0.1M fresh at $2, 0.8M reads at $0.10, 0.1M writes at $2.50, 10k out at $10 = 0.2 + 0.08 + 0.25 + 0.1
const tokens = { input: 1_000_000, output: 10_000, cacheRead: 800_000, cacheWrite: 100_000 };
const SONNET = "claude-sonnet-5-5";

test("costs tokens at the model's price: fresh input, cache reads, cache writes and output each at their own rate", () => {
  assert.equal(costUsdFor(tokens, SONNET), 0.63);
  assert.ok(Math.abs(costAt(tokens, pricesFor(SONNET)!) - 0.63) < 1e-9);
  assert.equal(costUsdFor({ input: 1_000_000, output: 0 }, SONNET), 2, "no cache fields: all input is fresh");
  assert.equal(costUsdFor({ input: 100, output: 50, cacheRead: 500 }, SONNET), 0.00055, "cache reads above input never make fresh input negative");
});

test("an unknown, missing or inherited model name has no price", () => {
  for (const model of [undefined, "", "gpt-9", "constructor", "__proto__", "toString"]) assert.equal(costUsdFor(tokens, model), undefined, String(model));
  assert.equal(costUsdFor(undefined, SONNET), undefined);
  assert.equal(costUsdFor({ input: Number.NaN, output: 1 }, SONNET), undefined);
});

test("a gateway id or a dated snapshot prices like its model name", () => {
  assert.equal(costUsdFor(tokens, `anthropic/${SONNET}`), 0.63);
  assert.equal(costUsdFor(tokens, `${SONNET}-20261101`), 0.63);
  assert.equal(costUsdFor(tokens, `${SONNET}-beta`), undefined);
});

const line = (over: Partial<LedgerLine> & { runId: number }): LedgerLine => ({
  at: "2026-01-10T00:00:00.000Z",
  repo: "acme/x",
  attempt: 1,
  outcome: "no-fix",
  turns: 1,
  resumes: 0,
  tokens: { input: 1_000_000, output: 0 },
  fixes: 0,
  ...over,
});
const text = (lines: LedgerLine[]) => lines.map((l) => JSON.stringify(l)).join("\n");

test("appendLedger records the cost of a priced model and leaves it out for an unknown one", () => {
  const dir = mkdtempSync(join(tmpdir(), "radoub-ledger-"));
  const prior = { dir: process.env.RADOUB_STATE_DIR, model: process.env.RADOUB_MODEL };
  process.env.RADOUB_STATE_DIR = dir;
  try {
    process.env.RADOUB_MODEL = SONNET;
    appendLedger(line({ runId: 1, tokens }));
    appendLedger(line({ runId: 2, tokens, model: "mystery-1" }));
    process.env.RADOUB_MODEL = "";
    appendLedger(line({ runId: 3, tokens }));
    const [a, b, c] = readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(a.costUsd, 0.63);
    assert.equal(a.model, SONNET);
    assert.equal("costUsd" in b, false);
    assert.equal("costUsd" in c, false);
  } finally {
    if (prior.dir === undefined) delete process.env.RADOUB_STATE_DIR;
    else process.env.RADOUB_STATE_DIR = prior.dir;
    if (prior.model === undefined) delete process.env.RADOUB_MODEL;
    else process.env.RADOUB_MODEL = prior.model;
  }
});

test("lineCostUsd prefers the recorded cost, falls back to tokens and model, and gives up without a price", () => {
  assert.equal(lineCostUsd(line({ runId: 1, costUsd: 1.5, model: SONNET })), 1.5);
  assert.equal(lineCostUsd(line({ runId: 1, model: SONNET })), 2);
  assert.equal(lineCostUsd(line({ runId: 1 })), undefined);
  assert.equal(lineCostUsd(line({ runId: 1, model: "other-1", tokens: { input: 5, output: 5, costUsd: 0.42 } })), 0.42, "the provider's own price when radoub has none");
  assert.equal(lineCostUsd(line({ runId: 1, model: SONNET, tokens: { input: 1_000_000, output: 0, costUsd: 9 } })), 2, "the host's price wins over the provider's");
  assert.equal(lineCostUsd(line({ runId: 1, costUsd: -1, model: SONNET })), 2, "a bad recorded cost is ignored");
});

test("the ledger table totals the cost, gives the median per run and counts runs without a price", () => {
  const out = ledgerSection(
    text([
      line({ runId: 1, costUsd: 1, model: SONNET }),
      line({ runId: 2, costUsd: 3, model: SONNET }),
      line({ runId: 3, model: SONNET }), // old line: computed from tokens, $2
      line({ runId: 4 }), // no model
    ]),
  );
  assert.match(out, /Model cost at list prices, priced runs only \(3 of 4; 1 without a known model price\) \| \$6\.00 \|/);
  assert.match(out, /Median model cost per run \(priced runs\) \| \$2\.00 \|/);
});

test("the ledger table has no unpriced note when every run is priced, and says so when none is", () => {
  const priced = ledgerSection(text([line({ runId: 1, model: SONNET }), line({ runId: 2, model: SONNET, tokens: { input: 0, output: 100_000 } })]));
  assert.match(priced, /Model cost at list prices, all runs \| \$3\.00 \|/);
  assert.match(priced, /Median model cost per run \| \$1\.50 \|/);
  assert.match(ledgerSection(text([line({ runId: 1 })])), /Model cost \| n\/a \(no run has a known model price\) \|/);
});
