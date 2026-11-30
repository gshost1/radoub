// Deciding a held fix without Slack: the /ci/approve checks (loopback, token, one answer per held
// fix) and `npm run held` (list, approve, deny), with the session and the service mocked.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const STATE = mkdtempSync(join(tmpdir(), "radoub-held-"));
process.env.RADOUB_STATE_DIR = STATE;
process.env.RADOUB_OWNER = "acme";
process.env.RADOUB_REPORT_REPO = "acme/reports";
writeFileSync(join(STATE, "operator-token"), "t".repeat(64), { mode: 0o600 });

const { decideHeld, fromLoopback, tokenMatches, CLAIM_TTL_MS } = await import("../agent/lib/decide.ts");
const { updateState, loadState } = await import("../agent/lib/state.ts");
const { refuse } = await import("../agent/channels/ci.ts");
const { held } = await import("../scripts/held.ts");
type Answer = import("../agent/lib/decide.ts").Answer;

const ADDRESS = "acme/x#7.1";
const PATCH = "c".repeat(64);

async function hold(interactionId = "int-1"): Promise<void> {
  await updateState((s) => {
    s.runs[ADDRESS] = { address: ADDRESS, approval: { interactionId, at: new Date().toISOString(), patchSha256: PATCH } } as (typeof s.runs)[string];
  });
}

/** A session stand-in: records answers; settles the held request like eve's interaction.settled would. */
function session(settle = true) {
  const answers: Answer[] = [];
  const respond = async (address: string, answer: Answer) => {
    answers.push(answer);
    if (settle) {
      await updateState((s) => {
        const r = s.runs[address]!;
        if (answer.optionId === "approve") r.approvedSha256 = r.approval!.patchSha256;
        delete r.approval;
      });
    }
  };
  return { answers, respond };
}

const req = (headers: Record<string, string>, url = "http://127.0.0.1:3100/ci/approve") => new Request(url, { method: "POST", headers });

test("approve answers the held request once; a second approve is refused and answers nothing", async () => {
  await hold();
  const s = session(false); // the answer is taken, but eve has not settled it yet: the window a double click hits
  const first = await decideHeld({ run: ADDRESS, decision: "approve", patch: PATCH.slice(0, 16), by: "cli-george" }, s.respond);
  assert.equal(first.status, 202);
  const again = await decideHeld({ run: ADDRESS, decision: "approve", patch: PATCH.slice(0, 16) }, s.respond);
  assert.equal(again.status, 409);
  assert.match(await again.text(), /already decided/);
  const flip = await decideHeld({ run: ADDRESS, decision: "deny", patch: PATCH.slice(0, 16) }, s.respond);
  assert.equal(flip.status, 409, "a decided fix cannot be re-decided the other way");
  assert.deepEqual(s.answers, [{ interactionId: "int-1", optionId: "approve" }]);
  assert.equal(loadState().runs[ADDRESS]!.approval!.decidedBy, "cli-george");
});

test("two approves at once: one answer", async () => {
  await hold("int-2");
  const s = session();
  const results = await Promise.all([1, 2, 3].map(() => decideHeld({ run: ADDRESS, decision: "approve", patch: PATCH.slice(0, 12) }, s.respond)));
  assert.ok(results.every((r) => [202, 404, 409].includes(r.status)), results.map((r) => r.status).join(" "));
  assert.equal(results.filter((r) => r.status === 202).length, 1);
  assert.equal(s.answers.length, 1);
  assert.equal(loadState().runs[ADDRESS]!.approvedSha256, PATCH);
  // Once settled nothing is held: a replay finds nothing to decide.
  assert.equal((await decideHeld({ run: ADDRESS, decision: "approve", patch: PATCH.slice(0, 12) }, s.respond)).status, 404);
});

test("deny answers deny with the note; wrong patch, bad input and no hold are refused", async () => {
  await hold("int-3");
  const s = session();
  assert.equal((await decideHeld({ run: ADDRESS, decision: "deny", patch: "d".repeat(16) }, s.respond)).status, 409, "another patch than the held one");
  assert.equal((await decideHeld({ run: ADDRESS, decision: "deny", patch: PATCH.slice(0, 8) }, s.respond)).status, 409, "too short a patch id");
  assert.equal((await decideHeld({ run: ADDRESS, decision: "maybe", patch: PATCH }, s.respond)).status, 400);
  assert.equal((await decideHeld(null, s.respond)).status, 400);
  assert.equal((await decideHeld({ run: "acme/x#8.1", decision: "deny", patch: PATCH }, s.respond)).status, 404);
  assert.equal(s.answers.length, 0);
  const denied = await decideHeld({ run: ADDRESS, decision: "deny", patch: PATCH.slice(0, 16), note: "not this way" }, s.respond);
  assert.equal(denied.status, 202);
  assert.deepEqual(s.answers, [{ interactionId: "int-3", optionId: "deny", text: "not this way" }]);
  assert.equal(loadState().runs[ADDRESS]!.approvedSha256, undefined);
});

test("an answer the session refused drops the claim, so it can be decided again; a stale claim expires", async () => {
  await hold("int-4");
  let fail = true;
  const answers: Answer[] = [];
  const respond = async (_a: string, answer: Answer) => {
    answers.push(answer);
    if (fail) throw new Error("no such interaction");
  };
  assert.equal((await decideHeld({ run: ADDRESS, decision: "approve", patch: PATCH.slice(0, 12), by: "U0A" }, respond)).status, 409);
  assert.equal(loadState().runs[ADDRESS]!.approval!.claimedAt, undefined);
  assert.equal(loadState().runs[ADDRESS]!.approval!.decidedBy, undefined);
  fail = false;
  assert.equal((await decideHeld({ run: ADDRESS, decision: "approve", patch: PATCH.slice(0, 12) }, respond)).status, 202);
  // An answer the session took is final, even if it settles long after (an outage, a queued turn).
  const later = new Date(Date.now() + CLAIM_TTL_MS + 5_000);
  assert.equal((await decideHeld({ run: ADDRESS, decision: "deny", patch: PATCH.slice(0, 12) }, respond, later)).status, 409);
  assert.equal(answers.length, 2);
});

test("a claim whose answer never returned (the process died mid-answer) is retaken after the TTL, not before", async () => {
  await hold("int-5");
  const claimedAt = new Date().toISOString();
  await updateState((s) => {
    s.runs[ADDRESS]!.approval!.claimedAt = claimedAt;
    s.runs[ADDRESS]!.approval!.decidedBy = "U0FIRST";
  });
  const s = session(false);
  const soon = new Date(Date.parse(claimedAt) + CLAIM_TTL_MS - 5_000);
  const later = new Date(Date.parse(claimedAt) + CLAIM_TTL_MS + 5_000);
  assert.equal((await decideHeld({ run: ADDRESS, decision: "approve", patch: PATCH.slice(0, 12), by: "cli-x" }, s.respond, soon)).status, 409);
  assert.equal((await decideHeld({ run: ADDRESS, decision: "approve", patch: PATCH.slice(0, 12), by: "cli-x" }, s.respond, later)).status, 202);
  assert.equal(s.answers.length, 1);
  assert.equal(loadState().runs[ADDRESS]!.approval!.decidedBy, "U0FIRST", "the first decider stays recorded");
});

test("the operator routes: loopback only, and only with the token", () => {
  const token = "t".repeat(64);
  const auth = { authorization: `Bearer ${token}` };
  assert.equal(refuse(req({ ...auth, host: "127.0.0.1:3100" })), null);
  assert.equal(refuse(req({ authorization: `Bearer ${"t".repeat(63)}x`, host: "127.0.0.1:3100" }))?.status, 401, "wrong token");
  assert.equal(refuse(req({ authorization: "Bearer short", host: "127.0.0.1:3100" }))?.status, 401, "wrong length");
  assert.equal(refuse(req({ host: "127.0.0.1:3100" }))?.status, 401, "no token");
  assert.equal(refuse(req({ ...auth, host: "radoub.example.dev" }))?.status, 403, "through a tunnel: another Host");
  assert.equal(refuse(req({ ...auth, host: "127.0.0.1:3100", "x-forwarded-for": "203.0.113.9" }))?.status, 403, "through a proxy");
  assert.equal(refuse(req({ ...auth, host: "127.0.0.1:3100", "cf-connecting-ip": "203.0.113.9" }))?.status, 403);
  assert.equal(refuse(req({ ...auth, host: "127.0.0.1.evil.example" }))?.status, 403);
  assert.equal(fromLoopback(req({ host: "localhost:3000" })), true);
  assert.equal(fromLoopback(req({ host: "[::1]:3000" })), true);
  assert.equal(fromLoopback(req({ host: "10.0.0.5:3100" })), false);
  assert.equal(tokenMatches(req(auth), token), true);
  assert.equal(tokenMatches(req({ authorization: token }), token), false, "the Bearer prefix is part of it");
});

/** `npm run held` with the service mocked. */
function cli(status: number, body: unknown = {}, token: string | Error = "secret-token") {
  const calls: { url: string; init?: RequestInit }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps = {
    env: { PORT: "3100", RADOUB_STATE_DIR: STATE } as Record<string, string | undefined>,
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as typeof fetch,
    readToken: () => {
      if (token instanceof Error) throw token;
      return token;
    },
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    user: () => "george",
  };
  return { deps, calls, out, err };
}

test("held list shows what is held, from the loopback status route, with no token", async () => {
  const c = cli(200, { runs: { heldForApproval: [{ run: ADDRESS, since: "2026-11-30T10:00:00Z", patch: "cccccccccccc", reasons: ["unverified on macOS"] }] } });
  assert.equal(await held(["list"], c.deps), 0);
  assert.equal(c.calls[0]!.url, "http://127.0.0.1:3100/ci/status");
  assert.equal(new Headers(c.calls[0]!.init?.headers).get("authorization"), null);
  assert.match(c.out[0]!, /acme\/x#7\.1\tpatch cccccccccccc\tsince 2026-11-30T10:00:00Z\tunverified on macOS/);
  const none = cli(200, { runs: { heldForApproval: [] } });
  assert.equal(await held(["list"], none.deps), 0);
  assert.deepEqual(none.out, ["No fix is held."]);
  const down = cli(502);
  assert.equal(await held(["list"], down.deps), 1);
});

test("held approve/deny posts the Slack buttons' request to loopback, with the token, as cli-<user>", async () => {
  const c = cli(202);
  assert.equal(await held(["approve", ADDRESS, "CCCCCCCCCCCCCCCC", "--note", "ok"], c.deps), 0);
  assert.equal(c.calls[0]!.url, "http://127.0.0.1:3100/ci/approve");
  assert.equal(new Headers(c.calls[0]!.init?.headers).get("authorization"), "Bearer secret-token");
  assert.deepEqual(JSON.parse(String(c.calls[0]!.init?.body)), { run: ADDRESS, decision: "approve", patch: "c".repeat(16), by: "cli-george", note: "ok" });
  assert.match(c.out[0]!, /Approved/);
  const d = cli(202);
  assert.equal(await held(["deny", ADDRESS, "c".repeat(12)], d.deps), 0);
  assert.equal(JSON.parse(String(d.calls[0]!.init?.body)).decision, "deny");
  const taken = cli(409, "already decided: this held fix has an answer");
  assert.equal(await held(["approve", ADDRESS, "c".repeat(12)], taken.deps), 1);
  assert.match(taken.err[0]!, /already decided/);
  const refused = cli(401, "unauthorized");
  assert.equal(await held(["approve", ADDRESS, "c".repeat(12)], refused.deps), 1);
  assert.match(refused.err[0]!, /HTTP 401/);
});

test("held refuses bad input and a missing token before sending anything; the port defaults to 3100 and can't redirect it off loopback", async () => {
  for (const argv of [[], ["approve"], ["approve", ADDRESS], ["approve", ADDRESS, "xyz"], ["approve", ADDRESS, "c".repeat(12), "extra"], ["list", "x"], ["push", ADDRESS, "c".repeat(12)]]) {
    const c = cli(202);
    assert.equal(await held(argv, c.deps), 2, argv.join(" "));
    assert.equal(c.calls.length, 0);
  }
  const noToken = cli(202, {}, Object.assign(new Error("nope"), { code: "EACCES" }));
  assert.equal(await held(["approve", ADDRESS, "c".repeat(12)], noToken.deps), 1);
  assert.equal(noToken.calls.length, 0);
  assert.match(noToken.err[0]!, /EACCES/);
  const noPort = cli(202);
  delete noPort.deps.env.PORT;
  assert.equal(await held(["approve", ADDRESS, "c".repeat(12)], noPort.deps), 0, "no port set: the default 3100, on loopback");
  assert.equal(noPort.calls[0]!.url, "http://127.0.0.1:3100/ci/approve");
  const emptyPorts = cli(202);
  emptyPorts.deps.env.PORT = "";
  emptyPorts.deps.env.RADOUB_PORT = "";
  assert.equal(await held(["approve", ADDRESS, "c".repeat(12)], emptyPorts.deps), 0);
  assert.equal(emptyPorts.calls[0]!.url, "http://127.0.0.1:3100/ci/approve");
  const override = cli(202);
  override.deps.env = { PORT: "4200", RADOUB_PORT: "4300", RADOUB_STATE_DIR: STATE };
  assert.equal(await held(["approve", ADDRESS, "c".repeat(12)], override.deps), 0);
  assert.equal(override.calls[0]!.url, "http://127.0.0.1:4200/ci/approve", "PORT wins over RADOUB_PORT");
  const viaRadoubPort = cli(202);
  viaRadoubPort.deps.env = { RADOUB_PORT: "3100", RADOUB_STATE_DIR: STATE };
  assert.equal(await held(["approve", ADDRESS, "c".repeat(12)], viaRadoubPort.deps), 0);
  assert.equal(viaRadoubPort.calls[0]!.url, "http://127.0.0.1:3100/ci/approve");
  for (const bad of ["abc", "70000", "0", " "]) {
    const c = cli(202);
    c.deps.env.PORT = bad;
    assert.equal(await held(["approve", ADDRESS, "c".repeat(12)], c.deps), bad === " " ? 0 : 2, `PORT=${bad}`);
    if (bad !== " ") assert.equal(c.calls.length, 0);
    else assert.equal(c.calls[0]!.url, "http://127.0.0.1:3100/ci/approve", "blank PORT falls back to the default");
  }
  const listDefault = cli(200);
  delete listDefault.deps.env.PORT;
  await held(["list"], listDefault.deps);
  assert.equal(listDefault.calls[0]!.url, "http://127.0.0.1:3100/ci/status");
  const slow = cli(202);
  slow.deps.fetch = (async () => {
    throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
  }) as typeof fetch;
  assert.equal(await held(["approve", ADDRESS, "c".repeat(12)], slow.deps), 1);
  assert.match(slow.err[0]!, /may or may not have been taken/);
  const evil = cli(202);
  evil.deps.env.PORT = "80@evil.example";
  assert.equal(await held(["approve", ADDRESS, "c".repeat(12)], evil.deps), 2);
  assert.equal(evil.calls.length, 0);
});
