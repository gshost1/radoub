// State-changing tools of one run go one at a time, in call order; other runs do not wait.
import assert from "node:assert/strict";
import { test } from "node:test";

import { inRunOrder } from "../agent/lib/run-lock.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("calls for one run run in the order they came, even when sent at once; another run does not wait", async () => {
  const order: string[] = [];
  // As a model's parallel step: propose_fix (slow), push_fix, write_report, all started together.
  const propose = inRunOrder("r1", async () => {
    await pause(80);
    order.push("propose");
  });
  const push = inRunOrder("r1", async () => {
    order.push("push");
  });
  const report = inRunOrder("r1", async () => {
    order.push("report");
  });
  const other = inRunOrder("r2", async () => {
    order.push("other run");
  });
  await Promise.all([propose, push, report, other]);
  assert.deepEqual(order, ["other run", "propose", "push", "report"]);
});

test("a failing call does not block the ones behind it, and its error reaches its caller", async () => {
  const failed = inRunOrder("r3", async () => {
    throw new Error("No proposed fix");
  });
  const next = inRunOrder("r3", async () => "pushed");
  await assert.rejects(failed, /No proposed fix/);
  assert.equal(await next, "pushed");
});

test("a report waits for a push sent in the same step, and only for that", async () => {
  const { pushPending } = await import("../agent/lib/run-lock.ts");
  const now = Date.parse("2026-01-10T00:10:00Z");
  const at = (s: number) => new Date(now - s * 1000).toISOString();
  const proposal = { message: "m", verification: "verified-locally", files: [], reasons: [], patchPath: "/p", patchSha256: "x", at: at(5) };
  assert.equal(pushPending({ proposal }, now), true, "proposed just now, not pushed yet");
  assert.equal(pushPending({ proposal, pushTriedAt: at(1) }, now), false, "push_fix ran after the proposal");
  assert.equal(pushPending({ proposal, pushTriedAt: at(60) }, now), true, "a push before this proposal does not count");
  assert.equal(pushPending({ proposal, approval: { interactionId: "i", at: at(1) } }, now), false, "waiting for a person is the report's own refusal");
  assert.equal(pushPending({ proposal: { ...proposal, at: at(200) } }, now), false, "an old proposal nobody pushed does not hold the report");
  assert.equal(pushPending({}, now), false);
  const held = { ...proposal, reasons: ["test.sh: 1 checking line removed"] };
  assert.equal(pushPending({ proposal: held }, now), false, "a held patch nobody approved pushes nothing now: the report need not wait");
  assert.equal(pushPending({ proposal: held, approvedSha256: "x" }, now), true, "once approved, its push is on its way");
  assert.equal(pushPending({ proposal: held, dryRun: true }, now), true, "a dry run saves even a held patch");
});
