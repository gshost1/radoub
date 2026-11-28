import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classify,
  FAILURES_TO_OPEN,
  modelProbeMayClose,
  pollFinished,
  pollPlan,
  probeDelayMs,
  probeSent,
  recordCompletedTurn,
  recordFailure,
  type BreakerState,
  type Failure,
} from "../agent/lib/outage.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const cfg = { lookbackMs: 2 * HOUR, maxLookbackMs: 72 * HOUR };
const t0 = Date.parse("2026-01-10T00:00:00Z");
const at = (ms: number) => new Date(t0 + ms);
const fresh = (): BreakerState => ({ health: { consecutiveFailures: 0 } });
const fail = (code: string, status?: number): Failure => ({ code, status, message: "m", at: at(0).toISOString() });

test("classify: credential refused, provider failing, or this run's own problem", () => {
  assert.equal(classify({ code: "MODEL_CALL_FAILED", status: 403 }), "auth");
  assert.equal(classify({ code: "MODEL_CALL_FAILED", status: 401 }), "auth");
  assert.equal(classify({ code: "MODEL_AUTHORIZATION_FAILED" }), "auth");
  assert.equal(classify({ code: "MODEL_CALL_FAILED", status: 429 }), "model");
  assert.equal(classify({ code: "MODEL_CALL_FAILED", status: 503 }), "model");
  assert.equal(classify({ code: "MODEL_CALL_FAILED", status: 200 }), "model", "a cut stream answers 200 first");
  assert.equal(classify({ code: "MODEL_CALL_FAILED" }), "model", "no status seen: a network error or a timeout");
  assert.equal(classify({ code: "MODEL_CALL_FAILED", status: 400 }), "other", "the provider rejects this request, not the agent");
  assert.equal(classify({ code: "MODEL_CALL_FAILED", status: 413 }), "other");
  assert.equal(classify({ code: "TURN_FAILED" }), "other");
  assert.equal(classify({ code: "NO_REPORT" }), "other");
  assert.equal(classify({ code: "STEP_INTERRUPTED", status: 200 }), "other");
});

test("an auth failure opens the outage at once", () => {
  const s = fresh();
  assert.equal(recordFailure(s, fail("MODEL_CALL_FAILED", 403), at(0)), true);
  assert.equal(s.outage?.kind, "auth");
  assert.equal(s.outage?.since, at(0).toISOString());
  assert.equal(s.outage?.nextProbeAt, at(30 * MIN).toISOString());
  assert.equal(s.health.lastModelError?.status, 403);
  // A second failure while open does not open another one.
  assert.equal(recordFailure(s, fail("MODEL_CALL_FAILED", 403), at(MIN)), false);
  assert.equal(s.outage?.since, at(0).toISOString());
});

test("provider failures open the outage only after several turns in a row", () => {
  const s = fresh();
  for (let i = 1; i < FAILURES_TO_OPEN; i++) {
    assert.equal(recordFailure(s, fail("MODEL_CALL_FAILED", 429), at(i * MIN), undefined, `s${i}`), false);
    assert.equal(s.outage, undefined);
  }
  assert.equal(recordFailure(s, fail("MODEL_CALL_FAILED", 429), at(FAILURES_TO_OPEN * MIN), undefined, "s9"), true);
  assert.equal(s.outage?.kind, "repeated-failures");
});

test("one session failing over and over does not stop the agent for everyone", () => {
  const s = fresh();
  for (let i = 0; i < 12; i++) assert.equal(recordFailure(s, fail("MODEL_CALL_FAILED"), at(i * MIN), undefined, "poison"), false);
  assert.equal(s.outage, undefined);
  // A second session failing too is what an outage looks like.
  assert.equal(recordFailure(s, fail("MODEL_CALL_FAILED"), at(13 * MIN), undefined, "other"), true);
  // An auth failure needs no second witness.
  const t = fresh();
  assert.equal(recordFailure(t, fail("MODEL_CALL_FAILED", 401), at(0), undefined, "one"), true);
});

test("a completed turn in between resets the count", () => {
  const s = fresh();
  recordFailure(s, fail("MODEL_CALL_FAILED", 503), at(0));
  recordFailure(s, fail("MODEL_CALL_FAILED", 503), at(MIN));
  assert.equal(recordCompletedTurn(s, at(2 * MIN)), undefined);
  assert.equal(s.health.consecutiveFailures, 0);
  recordFailure(s, fail("MODEL_CALL_FAILED", 503), at(3 * MIN));
  assert.equal(s.outage, undefined);
});

test("failures that are about one run never open an outage", () => {
  const s = fresh();
  for (let i = 0; i < 10; i++) assert.equal(recordFailure(s, fail("MODEL_CALL_FAILED", 400), at(i * MIN)), false);
  for (let i = 0; i < 10; i++) assert.equal(recordFailure(s, fail("TURN_FAILED"), at(i * MIN)), false);
  assert.equal(s.outage, undefined);
  assert.equal(s.health.consecutiveFailures, 0);
});

test("probe backoff: 30 minutes, doubling, capped at 6 hours", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map((n) => probeDelayMs(n) / MIN), [30, 60, 120, 240, 360, 360, 360]);
});

test("while open the poll holds, lets one probe through when due, then holds again", () => {
  const s = fresh();
  recordFailure(s, fail("MODEL_CALL_FAILED", 403), at(0));
  assert.equal(pollPlan(s, at(MIN), cfg).mode, "hold");
  assert.equal(pollPlan(s, at(29 * MIN), cfg).mode, "hold");
  assert.equal(pollPlan(s, at(30 * MIN), cfg).mode, "probe");
  probeSent(s.outage!, "acme/x#1.1", at(30 * MIN));
  assert.equal(s.outage!.probes, 1);
  assert.equal(pollPlan(s, at(31 * MIN), cfg).mode, "hold", "one probe per backoff window");
  // The probe fails: still open, next probe an hour after the first.
  assert.equal(recordFailure(s, fail("MODEL_CALL_FAILED", 403), at(32 * MIN)), false);
  assert.equal(pollPlan(s, at(89 * MIN), cfg).mode, "hold");
  assert.equal(pollPlan(s, at(90 * MIN), cfg).mode, "probe");
  probeSent(s.outage!, "acme/x#1.1", at(90 * MIN));
  assert.equal(s.outage!.nextProbeAt, at(210 * MIN).toISOString());
});

test("a probe that never settles does not block the next one", () => {
  const s = fresh();
  recordFailure(s, fail("MODEL_CALL_FAILED", 403), at(0));
  probeSent(s.outage!, "acme/x#1.1", at(30 * MIN));
  assert.equal(s.outage!.probeAddress, "acme/x#1.1");
  assert.equal(pollPlan(s, at(90 * MIN), cfg).mode, "probe");
});

test("the first completed turn closes the outage and the poll looks back to its start", () => {
  const s = fresh();
  recordFailure(s, fail("MODEL_CALL_FAILED", 403), at(0));
  // During the outage the window already reaches back past its start.
  assert.equal(pollPlan(s, at(10 * HOUR), cfg).since.toISOString(), at(-2 * HOUR).toISOString());
  const closed = recordCompletedTurn(s, at(10 * HOUR));
  assert.equal(closed?.kind, "auth");
  assert.equal(s.outage, undefined);
  assert.deepEqual(s.health.lastOutage, { since: at(0).toISOString(), until: at(10 * HOUR).toISOString(), kind: "auth", probes: 0 });
  const plan = pollPlan(s, at(10 * HOUR + MIN), cfg);
  assert.equal(plan.mode, "all");
  assert.equal(plan.since.toISOString(), at(-2 * HOUR).toISOString());
  // Once a full poll has run, the window is the normal one again.
  pollFinished(s, plan, at(10 * HOUR + MIN));
  assert.equal(s.health.catchUpSince, undefined);
  assert.equal(pollPlan(s, at(11 * HOUR), cfg).since.toISOString(), at(9 * HOUR).toISOString());
});

test("a poll that did not finish keeps the catch-up window", () => {
  const s = fresh();
  recordFailure(s, fail("MODEL_CALL_FAILED", 403), at(0));
  recordCompletedTurn(s, at(HOUR));
  pollFinished(s, { mode: "hold", since: at(0) }, at(HOUR));
  assert.equal(s.health.catchUpSince, at(0).toISOString());
});

test("the lookback is capped however long the outage lasted", () => {
  const s = fresh();
  recordFailure(s, fail("MODEL_CALL_FAILED", 403), at(0));
  const threeWeeks = 21 * 24 * HOUR;
  assert.equal(pollPlan(s, at(threeWeeks), cfg).since.toISOString(), at(threeWeeks - 72 * HOUR).toISOString());
  recordCompletedTurn(s, at(threeWeeks));
  assert.equal(pollPlan(s, at(threeWeeks), cfg).since.toISOString(), at(threeWeeks - 72 * HOUR).toISOString());
});

test("with no outage the window is the plain lookback", () => {
  const plan = pollPlan(fresh(), at(5 * HOUR), cfg);
  assert.equal(plan.mode, "all");
  assert.equal(plan.since.toISOString(), at(3 * HOUR).toISOString());
});

test("a model probe may close any outage but one opened by rate limits", () => {
  assert.equal(modelProbeMayClose({ failure: fail("MODEL_CALL_FAILED", 403) }), true);
  assert.equal(modelProbeMayClose({ failure: fail("MODEL_CALL_FAILED", 503) }), true);
  assert.equal(modelProbeMayClose({ failure: fail("MODEL_CALL_FAILED") }), true);
  assert.equal(modelProbeMayClose({ failure: fail("MODEL_CALL_FAILED", 429) }), false);
});
