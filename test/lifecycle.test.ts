import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { supersededRuns } from "../agent/lib/filter.ts";
import { deriveOutcome, latestPerRun, ledgerLine } from "../agent/lib/ledger.ts";
import { applyCompleted, applyFailed, applyModelProbe, applyWatchdog, MAX_FINISH_NUDGES, MAX_MODEL_RETRIES, MAX_REQUEUES, toFailure } from "../agent/lib/lifecycle.ts";
import { FAILURES_TO_OPEN, MODEL_PROBE_ADDRESS, type Failure } from "../agent/lib/outage.ts";
import { agentErrorReport, outageReport, quoteUpstream } from "../agent/lib/report.ts";
import type { RunRecord, State } from "../agent/lib/state.ts";

process.env.RADOUB_STATE_DIR = mkdtempSync(join(tmpdir(), "radoub-"));

const t0 = Date.parse("2026-01-10T00:00:00Z");
const at = (ms: number) => new Date(t0 + ms);
const MIN = 60_000;

function run(over: Partial<RunRecord> = {}): RunRecord {
  return {
    address: "acme/x#7.1",
    repo: "acme/x",
    runId: 7,
    attempt: 1,
    branch: "feat",
    sha: "a".repeat(40),
    reportOnly: false,
    createdAt: at(0).toISOString(),
    fixShas: [],
    sessionId: "s1",
    ...over,
  };
}

function state(...runs: RunRecord[]): State {
  return { runs: Object.fromEntries(runs.map((r) => [r.address, r])), fixes: {}, followups: {}, health: { consecutiveFailures: 0 } };
}

const fail = (code: string, status?: number): Failure => ({ code, status, message: "upstream said no", at: at(0).toISOString() });

test("a provider failure restarts the turn, a bounded number of times", () => {
  const s = state(run());
  const r = applyFailed(s, "s1", fail("MODEL_CALL_FAILED", 429), false, at(0));
  assert.deepEqual(r, { address: "acme/x#7.1", opened: false, resumeQueued: true });
  assert.equal(s.runs["acme/x#7.1"]!.nudge, "resume");
  assert.equal(s.runs["acme/x#7.1"]!.pendingError, undefined);
});

test("repeated provider failures open the outage; the run is reported and kept for later", () => {
  const s = state(run(), run({ address: "acme/x#8.1", runId: 8, sessionId: "s2" }));
  applyFailed(s, "s2", fail("MODEL_CALL_FAILED", 503), false, at(0));
  let last;
  for (let i = 1; i < FAILURES_TO_OPEN; i++) last = applyFailed(s, "s1", fail("MODEL_CALL_FAILED", 503), false, at(i * MIN));
  assert.equal(last!.opened, true);
  assert.equal(last!.resumeQueued, false);
  const r = s.runs["acme/x#7.1"]!;
  assert.equal(r.nudge, undefined, "no restart is queued into an outage");
  assert.equal(r.pendingError?.status, 503);
  assert.equal(r.requeue, true);
  assert.ok(r.requeueAfter! > at(FAILURES_TO_OPEN * MIN).toISOString(), "not retried at once");
  assert.ok(s.outage);
});

test("a failed turn after the report keeps the report and releases the CI result for another delivery", () => {
  const sha = "b".repeat(40);
  const s = state(run({ reported: true, fixShas: [sha], followup: { key: "acme/x#9.1", tries: 1 } }));
  s.followups["acme/x#9.1"] = true;
  applyFailed(s, "s1", fail("MODEL_CALL_FAILED", 502), false, at(0));
  const r = s.runs["acme/x#7.1"]!;
  assert.equal(r.pendingError, undefined, "the diagnosis is not replaced by an error report");
  assert.equal(r.nudge, undefined);
  assert.equal(s.followups["acme/x#9.1"], undefined, "the next poll delivers the CI result again");
  // Bounded: after the last try the key stays consumed.
  s.followups["acme/x#9.1"] = true;
  r.followup = { key: "acme/x#9.1", tries: 3 };
  applyFailed(s, "s1", fail("MODEL_CALL_FAILED", 502), false, at(MIN));
  assert.equal(s.followups["acme/x#9.1"], true);
});

test("a run that keeps failing while others succeed is given up after its own retries", () => {
  const s = state(run(), run({ address: "acme/x#8.1", runId: 8, sessionId: "s2" }));
  for (let i = 0; i < MAX_MODEL_RETRIES; i++) {
    assert.equal(applyFailed(s, "s1", fail("MODEL_CALL_FAILED", 502), false, at(i * MIN)).resumeQueued, true);
    applyCompleted(s, "s2", at(i * MIN + 1)); // another session's turn completes: the provider is up
    s.runs["acme/x#8.1"]!.reported = true;
  }
  const r = applyFailed(s, "s1", fail("MODEL_CALL_FAILED", 502), false, at(10 * MIN));
  assert.equal(r.resumeQueued, false);
  assert.equal(s.outage, undefined);
  assert.equal(s.runs["acme/x#7.1"]!.pendingError?.code, "MODEL_CALL_FAILED");
});

test("a refused credential opens the outage on the first failure and keeps the run", () => {
  const s = state(run());
  const r = applyFailed(s, "s1", fail("MODEL_CALL_FAILED", 403), true, at(0));
  assert.equal(r.opened, true);
  assert.equal(s.outage?.kind, "auth");
  assert.equal(s.runs["acme/x#7.1"]!.pendingError?.status, 403);
  assert.equal(s.runs["acme/x#7.1"]!.requeue, true);
});

test("a failed session cannot be restarted in place", () => {
  const s = state(run());
  const r = applyFailed(s, "s1", fail("MODEL_CALL_FAILED", 500), true, at(0));
  assert.equal(r.resumeQueued, false);
  assert.ok(s.runs["acme/x#7.1"]!.pendingError);
});

test("a failure that is about the run itself is reported and not retried", () => {
  const s = state(run());
  applyFailed(s, "s1", fail("TURN_FAILED"), false, at(0));
  const r = s.runs["acme/x#7.1"]!;
  assert.equal(r.pendingError?.code, "TURN_FAILED");
  assert.equal(r.requeue, false);
  assert.equal(s.outage, undefined);
});

test("the retry budget after an outage is bounded", () => {
  const s = state(run({ requeues: MAX_REQUEUES }));
  applyFailed(s, "s1", fail("MODEL_CALL_FAILED", 403), true, at(0));
  assert.equal(s.runs["acme/x#7.1"]!.requeue, false);
  assert.ok(s.runs["acme/x#7.1"]!.pendingError);
});

test("a failure after the report changes nothing for a run that pushed no fix", () => {
  const s = state(run({ reported: true, outcome: "no-fix" }));
  applyFailed(s, "s1", fail("MODEL_CALL_FAILED", 403), true, at(0));
  assert.equal(s.runs["acme/x#7.1"]!.pendingError, undefined);
  assert.ok(s.outage, "the provider failure still counts");
});

test("a failure for an unknown session still feeds the breaker", () => {
  const s = state();
  assert.deepEqual(applyFailed(s, "nobody", fail("MODEL_CALL_FAILED", 401), true, at(0)), { opened: true, resumeQueued: false });
});

test("a turn that ends without a report is asked to finish, then reported by the host", () => {
  const s = state(run());
  for (let i = 0; i < MAX_FINISH_NUDGES; i++) {
    assert.equal(applyCompleted(s, "s1", at(i)).finish, "queued");
    assert.equal(applyCompleted(s, "s1", at(i)).finish, undefined, "one ask at a time");
    delete s.runs["acme/x#7.1"]!.nudge; // the poll sent it
  }
  assert.equal(applyCompleted(s, "s1", at(99)).finish, "exhausted");
  const r = s.runs["acme/x#7.1"]!;
  assert.equal(r.pendingError?.code, "NO_REPORT");
  assert.equal(r.requeue, false);
});

test("a completed turn of a reported run asks for nothing, and closes an open outage", () => {
  const s = state(run({ reported: true }));
  applyFailed(s, "other", fail("MODEL_CALL_FAILED", 403), true, at(0));
  const r = applyCompleted(s, "s1", at(MIN));
  assert.equal(r.finish, undefined);
  assert.equal(r.closed?.kind, "auth");
  assert.equal(s.outage, undefined);
  assert.equal(s.health.alertToClose?.until, at(MIN).toISOString());
});

test("the watchdog reports runs that went silent, and only those", () => {
  const old = at(-200 * MIN).toISOString();
  const s = state(
    run({ address: "a#1.1", createdAt: old }),
    run({ address: "a#2.1", createdAt: old, reported: true }),
    run({ address: "a#3.1", createdAt: old, nudge: "resume" }),
    run({ address: "a#4.1", createdAt: old, requeue: true }),
    run({ address: "a#5.1", createdAt: old, dryRun: true }),
    run({ address: "a#6.1", createdAt: at(-10 * MIN).toISOString() }),
    run({ address: "a#7.1", createdAt: old, outcome: "agent-error" }),
  );
  assert.deepEqual(applyWatchdog(s, at(0), 180 * MIN), ["a#1.1"]);
  assert.equal(s.runs["a#1.1"]!.pendingError?.code, "RUN_TIMED_OUT");
  assert.deepEqual(applyWatchdog(s, at(MIN), 180 * MIN), [], "reported once");
});

test("toFailure keeps the code, the status radoub saw, and a bounded message", () => {
  const f = toFailure({ code: "MODEL_CALL_FAILED", message: "x".repeat(5000) }, 403, at(0));
  assert.equal(f.code, "MODEL_CALL_FAILED");
  assert.equal(f.status, 403);
  assert.equal(f.message.length, 1000);
  assert.deepEqual(toFailure(undefined, undefined, at(0)), { code: "UNKNOWN", message: "no message", at: at(0).toISOString() });
});

test("the host-written error report carries code, status and upstream message, defanged", () => {
  const report = agentErrorReport(run({ turns: 2, modelRetries: 1 }), { code: "MODEL_CALL_FAILED", status: 403, message: "Workspace access denied for @someone\n```\n# injected", at: at(0).toISOString() }, { willRetry: true });
  assert.deepEqual(report.labels, ["ci-failure", "agent-error"]);
  assert.match(report.title, /agent error \(MODEL_CALL_FAILED\)/);
  assert.match(report.body, /Code: `MODEL_CALL_FAILED`/);
  assert.match(report.body, /Provider HTTP status: 403/);
  assert.match(report.body, /Workspace access denied/);
  assert.match(report.body, /written by the host, not by the model/);
  assert.match(report.body, /investigated again when the model answers/);
  assert.match(report.body, /<!-- radoub run=acme\/x#7\.1 -->/);
  assert.ok(!report.body.includes("@someone"), "no live mention");
  assert.ok(!report.body.includes("```"), "upstream text cannot open a code block");
  assert.ok(!/\n# injected/.test(report.body), "upstream text stays on one line");
  assert.match(agentErrorReport(run(), { code: "NO_REPORT", message: "m", at: "t" }, { willRetry: false }).body, /will not be retried/);
});

test("quoteUpstream flattens and bounds", () => {
  assert.equal(quoteUpstream("a\n\n b\t`c`"), "a b 'c'");
  assert.equal(quoteUpstream("x".repeat(700)).length, 602);
});

test("the outage alert says what is wrong and what happens next", () => {
  const outage = { since: "2026-01-10T00:00:00.000Z", kind: "auth", failure: { code: "MODEL_CALL_FAILED", status: 403, message: "Workspace access denied" }, probes: 2, nextProbeAt: "2026-01-10T03:30:00.000Z" };
  const open = outageReport(outage);
  assert.deepEqual(open.labels, ["outage"]);
  assert.match(open.title, /^Outage: model calls failing since/);
  assert.match(open.body, /not investigating CI failures/);
  assert.match(open.body, /refuses the agent's credential/);
  assert.match(open.body, /Provider HTTP status: 403/);
  assert.match(open.body, /Probes sent: 2/);
  assert.match(open.body, /Next probe: 2026-01-10T03:30/);
  const closed = outageReport(outage, "2026-01-11T00:00:00.000Z");
  assert.match(closed.title, /^Outage over/);
  assert.match(closed.body, /\*\*Recovered\*\* at 2026-01-11/);
  assert.ok(!closed.body.includes("Next probe"));
});

test("deriveOutcome maps what happened to the fixed set", () => {
  const sha = "b".repeat(40);
  assert.equal(deriveOutcome(run()), undefined, "no report yet");
  assert.equal(deriveOutcome(run({ outcome: "agent-error" })), "agent-error");
  assert.equal(deriveOutcome(run({ reported: true })), "no-fix");
  assert.equal(deriveOutcome(run({ reported: true, flake: true })), "flake");
  assert.equal(deriveOutcome(run({ reported: true, fixShas: [sha], verification: "verified-locally" })), undefined, "waits for CI");
  assert.equal(deriveOutcome(run({ reported: true, fixShas: [sha], verification: "unverified-macos" })), "unverified-macos");
  const green = { sha, conclusion: "success" as const, at: "t" };
  const red = { sha, conclusion: "failure" as const, at: "t" };
  assert.equal(deriveOutcome(run({ reported: true, fixShas: [sha], verification: "unverified-macos", ci: green })), "fix-green");
  assert.equal(deriveOutcome(run({ reported: true, fixShas: [sha], ci: red })), undefined, "one more attempt is allowed");
  assert.equal(deriveOutcome(run({ reported: true, fixShas: [sha], ci: red, reportedAfterRedCi: true })), "fix-red");
  assert.equal(deriveOutcome(run({ reported: true, fixShas: ["c".repeat(40), sha], ci: red })), "fix-red", "attempts used up");
  assert.equal(deriveOutcome(run({ reported: true, fixShas: [sha, "c".repeat(40)], ci: green })), undefined, "the result is for an older fix");
});

test("ledger lines carry times, turns, restarts and tokens; the last line per run wins", () => {
  const r = run({ firstPushAt: at(90_000).toISOString(), turns: 3, restarts: 3, modelRetries: 0, tokens: { input: 1200, output: 80 }, fixShas: ["b".repeat(40)] });
  const line = ledgerLine(r, "fix-green", at(300_000));
  assert.deepEqual(line, {
    at: at(300_000).toISOString(),
    repo: "acme/x",
    runId: 7,
    attempt: 1,
    outcome: "fix-green",
    secondsDetectToPush: 90,
    secondsToGreen: 300,
    turns: 3,
    resumes: 3,
    tokens: { input: 1200, output: 80 },
    fixes: 1,
  });
  const error = ledgerLine(run(), "agent-error", at(0), "MODEL_CALL_FAILED");
  assert.equal(error.code, "MODEL_CALL_FAILED");
  assert.equal(error.secondsToGreen, undefined);
  const text = [JSON.stringify(error), "not json", JSON.stringify({ ...line, outcome: "bogus" }), JSON.stringify(line), ""].join("\n");
  const { lines, skipped } = latestPerRun(text);
  assert.equal(skipped, 2);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.outcome, "fix-green");
});

test("supersededRuns marks every run that has a newer one on the same workflow and branch", () => {
  const r = (id: number, branch: string, created_at: string, workflow_id = 1) => ({ id, head_branch: branch, created_at, workflow_id, event: "push", conclusion: "failure", head_sha: "x" });
  const runs = [r(1, "feat", "2026-01-01T00:00:00Z"), r(2, "feat", "2026-01-02T00:00:00Z"), r(3, "other", "2026-01-01T12:00:00Z"), r(4, "feat", "2026-01-03T00:00:00Z", 2), r(5, "feat", "2026-01-02T00:00:00Z")];
  assert.deepEqual([...supersededRuns(runs)].sort(), [1, 2]);
  assert.equal(supersededRuns([]).size, 0);
});

// --- intake rules that need the state file ---
process.env.RADOUB_OWNER = "acme";
process.env.RADOUB_REPORT_REPO = "acme/reports";
const { accept, consider, takeRequeues } = await import("../agent/lib/intake.ts");
const { loadState, updateState } = await import("../agent/lib/state.ts");
const { MAX_PROBES_PER_RUN } = await import("../agent/lib/lifecycle.ts");

test("only the workflow that failed can say the fix worked, and the result comes from GitHub", async () => {
  const sha = "f".repeat(40);
  await updateState((s) => {
    s.runs["acme/x#7.1"] = run({ workflowId: 77, fixShas: [sha], reported: true });
    s.fixes[sha] = { address: "acme/x#7.1", repo: "acme/x", branch: "feat", attempt: 1 };
  });
  const event = (id: number, workflow_id: number, conclusion: string) => ({
    action: "completed",
    repository: { full_name: "acme/x", default_branch: "main", owner: { login: "acme" } },
    workflow_run: { id, run_attempt: 1, name: "w", event: "push", conclusion, head_branch: "feat", head_sha: sha, workflow_id, actor: { login: "bot[bot]" }, triggering_actor: { login: "bot[bot]" }, head_repository: { full_name: "acme/x" } },
  });
  const lint = consider(event(50, 12, "success"), "bot[bot]", loadState(), "acme");
  assert.deepEqual(lint, { ignored: "another workflow on the fix commit" });
  const real = consider(event(51, 77, "failure"), "bot[bot]", loadState(), "acme");
  assert.ok(!("ignored" in real) && real.kind === "followup");
  const sent = await accept(real as Exclude<typeof real, { ignored: string }>);
  assert.ok("message" in sent);
  const recorded = loadState().runs["acme/x#7.1"]!;
  assert.equal(recorded.ci?.conclusion, "failure");
  assert.equal(recorded.ci?.sha, sha);
  assert.deepEqual(recorded.followup, { key: "acme/x#51.1", tries: 1 });
  assert.equal(deriveOutcome(recorded), undefined, "red with an attempt left is not an outcome yet");
});

test("one run is not the outage probe forever, and a requeue waits its time", async () => {
  await updateState((s) => {
    s.runs = {
      "acme/x#1.1": run({ address: "acme/x#1.1", runId: 1, requeue: true, requeueAfter: "2999-01-01T00:00:00.000Z" }),
    };
  });
  assert.deepEqual(await takeRequeues(false), [], "not before its time");
  for (let i = 0; i < MAX_PROBES_PER_RUN; i++) {
    assert.equal((await takeRequeues(true)).length, 1);
    await updateState((s) => {
      s.runs["acme/x#1.1"]!.requeue = true; // the probe failed
    });
  }
  assert.deepEqual(await takeRequeues(true), [], "another run gets to be the probe");
  assert.equal(loadState().runs["acme/x#1.1"]!.restarts, MAX_PROBES_PER_RUN);
  assert.equal(loadState().runs["acme/x#1.1"]!.requeues ?? 0, 0, "probes do not use up the retry budget");
});

// --- the model probe: an outage probe with no red run ---

function inOutage(): State {
  const s = state();
  applyFailed(s, "nobody", fail("MODEL_CALL_FAILED", 403), true, at(0));
  assert.ok(s.outage, "a 403 opens the outage");
  return s;
}

test("an answered model probe closes the outage exactly as a completed turn does", () => {
  const s = inOutage();
  const since = s.outage!.since;
  s.outage!.probes = 2;
  s.outage!.probeAddress = MODEL_PROBE_ADDRESS;
  const { closed } = applyModelProbe(s, since, { ok: true, inputTokens: 14, outputTokens: 1 }, at(90 * MIN));
  assert.equal(closed?.since, since);
  assert.equal(s.outage, undefined);
  // The poll looks back to the outage start (capped there), and the alert is owed its close.
  assert.equal(s.health.catchUpSince, since);
  assert.equal(s.health.alertToClose?.until, at(90 * MIN).toISOString());
  assert.deepEqual(s.health.lastOutage, { since, until: at(90 * MIN).toISOString(), kind: "auth", probes: 2 });
  assert.equal(s.health.consecutiveFailures, 0);
  assert.deepEqual(s.health.lastModelProbe, { at: at(90 * MIN).toISOString(), ok: true, inputTokens: 14, outputTokens: 1 });
});

test("a failed model probe keeps the outage open and frees the probe slot", () => {
  const s = inOutage();
  const since = s.outage!.since;
  s.outage!.probes = 1;
  s.outage!.probeAddress = MODEL_PROBE_ADDRESS;
  const next = s.outage!.nextProbeAt;
  const { closed } = applyModelProbe(s, since, { ok: false, status: 403, message: "denied" }, at(31 * MIN));
  assert.equal(closed, undefined);
  assert.equal(s.outage?.since, since);
  assert.equal(s.outage?.probeAddress, undefined);
  assert.equal(s.outage?.nextProbeAt, next, "the backoff set when the probe was sent stands");
  assert.equal(s.health.lastModelError?.code, "MODEL_PROBE_FAILED");
  assert.equal(s.health.lastModelError?.status, 403);
  assert.equal(s.health.alertToClose, undefined);
});

test("a model probe with no HTTP status counts as a model failure, not a problem with one run", () => {
  const s = inOutage();
  const before = s.health.consecutiveFailures;
  applyModelProbe(s, s.outage!.since, { ok: false, message: "fetch failed" }, at(31 * MIN));
  assert.equal(s.health.consecutiveFailures, before + 1);
  assert.equal(s.health.lastModelError?.code, "MODEL_PROBE_FAILED");
});

test("a model probe for an outage that is already over changes nothing but the heartbeat", () => {
  const s = inOutage();
  const since = s.outage!.since;
  applyCompleted(s, "nobody", at(40 * MIN));
  const closing = s.health.alertToClose;
  applyModelProbe(s, since, { ok: false, status: 503 }, at(41 * MIN));
  assert.equal(s.outage, undefined, "a late failed probe does not reopen anything");
  assert.equal(s.health.consecutiveFailures, 0);
  assert.equal(s.health.alertToClose, closing);
  // A late answer for an older outage does not close a newer one either.
  applyFailed(s, "nobody", fail("MODEL_CALL_FAILED", 401), true, at(50 * MIN));
  applyModelProbe(s, since, { ok: true }, at(51 * MIN));
  assert.equal((s as State).outage?.since, at(50 * MIN).toISOString());
  assert.equal(s.health.lastModelProbe?.ok, true);
});

test("a model probe refused for the request itself leaves the outage as it was but shows why", () => {
  const s = inOutage();
  const before = s.health.consecutiveFailures;
  applyModelProbe(s, s.outage!.since, { ok: false, status: 404, message: "model not found" }, at(31 * MIN));
  assert.ok(s.outage);
  assert.equal(s.health.consecutiveFailures, before, "a 404 says nothing about the provider's health");
  assert.equal(s.health.lastModelError?.status, 404);
  assert.equal(s.health.lastModelError?.code, "MODEL_PROBE_FAILED");
});
