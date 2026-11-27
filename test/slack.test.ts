// Slack: settings, what is posted (escaped), the thread per run, and who may decide from a button.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.RADOUB_STATE_DIR = mkdtempSync(join(tmpdir(), "radoub-slack-"));
process.env.RADOUB_OWNER = "acme";
process.env.RADOUB_REPORT_REPO = "acme/reports";

const slack = await import("../agent/lib/slack.ts");
const { updateState, loadState } = await import("../agent/lib/state.ts");
const { onHeldClick, onRadoubCommand } = await import("../agent/channels/slack.ts");
type RunRecord = import("../agent/lib/state.ts").RunRecord;

const files: Record<string, string> = { "/k/bot": "xoxb-1-abc\n", "/k/user": "xoxp-1-abc", "/k/sign": "0123456789abcdef0123456789abcdef\n" };
const read = (path: string) => {
  const value = files[path];
  if (value === undefined) throw new Error("ENOENT");
  return value;
};
const ON = { RADOUB_SLACK_CHANNEL: "C0123456", RADOUB_SLACK_BOT_TOKEN_PATH: "/k/bot", RADOUB_SLACK_APPROVERS: "U0AAAAAA, U0BBBBBB" };

test("Slack is off without a channel; a half-done or wrong setting is an error, not quietly off", () => {
  assert.equal(slack.slackConfig({}, read), null);
  assert.throws(() => slack.slackConfig({ ...ON, RADOUB_SLACK_CHANNEL: "#radoub" }, read), /channel id/);
  assert.throws(() => slack.slackConfig({ RADOUB_SLACK_CHANNEL: "C0123456" }, read), /BOT_TOKEN_PATH/);
  assert.throws(() => slack.slackConfig({ ...ON, RADOUB_SLACK_APPROVERS: "george" }, read), /user ids/);
  const cfg = slack.slackConfig(ON, read)!;
  assert.deepEqual([...cfg.approvers], ["U0AAAAAA", "U0BBBBBB"]);
  assert.equal(cfg.botToken(), "xoxb-1-abc");
  assert.equal(cfg.apiUrl, "https://slack.com/api", "the API base is fixed outside test mode");
  assert.equal(slack.slackConfig({ ...ON, RADOUB_SLACK_API_URL: "http://127.0.0.1:9/api" }, read)!.apiUrl, "https://slack.com/api");
  // A user token acts as a person, with their access: refused.
  assert.throws(() => slack.slackConfig({ ...ON, RADOUB_SLACK_BOT_TOKEN_PATH: "/k/user" }, read)!.botToken(), /bot token/);
  assert.equal(slack.slackSigningSecret({ RADOUB_SLACK_SIGNING_SECRET_PATH: "/k/sign" }, read), "0123456789abcdef0123456789abcdef");
  assert.equal(slack.slackSigningSecret({ RADOUB_SLACK_SIGNING_SECRET_PATH: "/k/user" }, read), undefined, "a token in the secret's place is not a secret");
  assert.equal(slack.slackSigningSecret({ RADOUB_SLACK_SIGNING_SECRET_PATH: "/k/none" }, read), undefined);
});

function run(over: Partial<RunRecord> = {}): RunRecord {
  return {
    address: "acme/x#7.1",
    repo: "acme/x",
    runId: 7,
    attempt: 1,
    branch: "feat",
    sha: "a".repeat(40),
    reportOnly: false,
    createdAt: "2026-01-10T00:00:00Z",
    fixShas: [],
    workflow: "CI",
    issueNumber: 3,
    ...over,
  };
}

test("text from a repo, branch or the model is shown, never parsed as a mention or link", () => {
  const evil = run({ branch: "<!channel>", workflow: "x|<https://evil|y>" });
  const root = slack.rootText(evil);
  assert.doesNotMatch(root, /<!channel>|<https:\/\/evil/);
  assert.match(root, /&lt;!channel&gt;/);
  const { text } = slack.reportBlocks(evil, "cc <!here> & <@U999>");
  assert.doesNotMatch(text, /<!here>|<@U999>/);
  assert.match(text, /&lt;!here&gt; &amp; &lt;@U999&gt;/);
  // A backtick in a branch cannot close the code span; a URL the model wrote is not made a link.
  assert.match(slack.rootText(run({ branch: "a`<!channel>`b" })), /`a'&lt;!channel&gt;'b`/);
  assert.doesNotMatch(slack.reportBlocks(run(), "see https://evil.example/x").text, /https:\/\/evil\.example/);
});

test("a held push gets two buttons naming the run and the patch; once decided, the buttons go", () => {
  const held = run({ proposal: { message: "m", files: ["a.ts"], patchPath: "/p", patchSha256: "b".repeat(64), reasons: ["not verified: needs macOS"], at: "t" } as RunRecord["proposal"], approval: { interactionId: "i1", at: "t", patchSha256: "b".repeat(64) } });
  const open = slack.heldBlocks(held);
  const actions = open.blocks.find((b) => b.type === "actions") as unknown as { elements: { action_id: string; value: string }[] };
  assert.deepEqual(actions.elements.map((e) => e.action_id), ["radoub_approve", "radoub_deny"]);
  assert.deepEqual(slack.parseHeldClick(actions.elements[0]!.value), { run: "acme/x#7.1", patch: "b".repeat(16) });
  assert.match(JSON.stringify(open.blocks), /needs macOS/);
  const done = slack.heldBlocks(held, { outcome: "accepted", by: "U0AAAAAA" });
  assert.equal(done.blocks.some((b) => b.type === "actions"), false);
  assert.match(JSON.stringify(done.blocks), /Approved by <@U0AAAAAA>/);
  assert.match(JSON.stringify(slack.heldBlocks(held, { outcome: "declined", by: "the operator" }).blocks), /Denied by the operator/);
});

test("only a button radoub made is read", () => {
  for (const bad of [undefined, "", "x", "{}", '{"run":"a","patch":"zz"}', '{"run":"a","patch":"abc"}', JSON.stringify({ run: "a".repeat(300), patch: "b".repeat(16) })]) {
    assert.equal(slack.parseHeldClick(bad), null, String(bad));
  }
});

/** A Slack stand-in: records calls, answers ok with a new ts. */
function fakeSlack(fail = false) {
  const calls: { method: string; body: Record<string, unknown>; auth: string }[] = [];
  let ts = 100;
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const method = String(url).split("/").pop()!;
    calls.push({ method, body: JSON.parse(String(init?.body)), auth: String((init?.headers as Record<string, string>).authorization) });
    if (fail) return new Response(JSON.stringify({ ok: false, error: "not_in_channel" }), { status: 200 });
    return Response.json({ ok: true, ts: `${++ts}.0001`, channel: "C0123456" });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test("posts for a run go in one thread, made by the first; a dry run or Slack off posts nothing; a failure never throws", async () => {
  Object.assign(process.env, ON, { RADOUB_SLACK_BOT_TOKEN_PATH: join(process.env.RADOUB_STATE_DIR!, "bot") });
  (await import("node:fs")).writeFileSync(process.env.RADOUB_SLACK_BOT_TOKEN_PATH!, "xoxb-test", { mode: 0o600 });
  await updateState((s) => {
    s.runs["acme/x#7.1"] = run();
    s.runs["acme/x#8.1"] = run({ address: "acme/x#8.1", runId: 8, dryRun: true });
  });
  const { calls, fetchImpl } = fakeSlack();
  await slack.postToRun("acme/x#7.1", () => ({ text: "first" }), { fetchImpl });
  await slack.postToRun("acme/x#7.1", () => ({ text: "second", blocks: [{ type: "section", text: "card" }, { type: "actions" }] }), { held: true, fetchImpl });
  assert.deepEqual(calls.map((c) => [c.method, c.body.thread_ts ?? null, c.body.text]), [
    ["chat.postMessage", null, slack.rootText(run())],
    ["chat.postMessage", "101.0001", "first"],
    ["chat.postMessage", "101.0001", "second"],
  ]);
  assert.equal(calls[0]!.auth, "Bearer xoxb-test");
  assert.deepEqual(loadState().runs["acme/x#7.1"]!.slack, { channel: "C0123456", ts: "101.0001", heldTs: "103.0001", heldText: "second", heldBlocks: [{ type: "section", text: "card" }] });
  await slack.settleHeldCard("acme/x#7.1", { outcome: "declined", by: "U0AAAAAA" }, fetchImpl);
  assert.equal(calls.at(-1)!.method, "chat.update");
  assert.equal(calls.at(-1)!.body.ts, "103.0001");
  assert.equal(JSON.stringify(calls.at(-1)!.body.blocks).includes('"actions"'), false, "the settled card has no buttons, and keeps what it said");
  assert.match(JSON.stringify(calls.at(-1)!.body.blocks), /"card".*Denied by <@U0AAAAAA>/);
  assert.equal(loadState().runs["acme/x#7.1"]!.slack!.heldTs, undefined, "a card is settled once");
  await slack.settleHeldCard("acme/x#7.1", { outcome: "declined" }, fetchImpl);
  assert.equal(calls.length, 4);

  await slack.postToRun("acme/x#8.1", () => ({ text: "dry" }), { fetchImpl });
  assert.equal(calls.length, 4, "dry runs stay out of Slack");
  const broken = fakeSlack(true);
  await slack.postToRun("acme/x#7.1", () => ({ text: "x" }), { fetchImpl: broken.fetchImpl });
  // A message that cannot even be built is dropped like a failed post: it never reaches the caller.
  await slack.postToRun("acme/x#7.1", () => {
    throw new Error("bad url");
  }, { fetchImpl });
  delete process.env.RADOUB_SLACK_CHANNEL;
  await slack.postToRun("acme/x#7.1", () => ({ text: "off" }), { fetchImpl });
  assert.equal(calls.length, 4);
  Object.assign(process.env, { RADOUB_SLACK_CHANNEL: ON.RADOUB_SLACK_CHANNEL });
  // A second held card for the run: the first loses its buttons ("no longer waiting") before the new one goes out.
  await slack.postToRun("acme/x#7.1", () => ({ text: "held 1", blocks: [{ type: "actions" }] }), { held: true, fetchImpl });
  await slack.postToRun("acme/x#7.1", () => ({ text: "held 2", blocks: [{ type: "actions" }] }), { held: true, fetchImpl });
  assert.deepEqual(calls.slice(-3).map((c) => c.method), ["chat.postMessage", "chat.update", "chat.postMessage"]);
  assert.match(JSON.stringify(calls.at(-2)!.body.blocks), /No longer waiting/);
});

test("a click goes to the operator route on loopback, with the token, naming who clicked", async () => {
  const seen: { url: string; body: Record<string, unknown>; auth: string }[] = [];
  const answer = (status: number, text = "") =>
    (async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: String((init?.headers as Record<string, string>).authorization) });
      return new Response(text, { status });
    }) as typeof fetch;
  const click = { run: "acme/x#7.1", patch: "b".repeat(16) };
  const ok = await slack.decideFromSlack(click, "approve", "U0AAAAAA", "tok", answer(202), { PORT: "3100" });
  assert.equal(ok.ok, true);
  assert.equal(seen[0]!.url, "http://127.0.0.1:3100/ci/approve");
  assert.equal(seen[0]!.auth, "Bearer tok");
  assert.deepEqual({ run: seen[0]!.body.run, decision: seen[0]!.body.decision, patch: seen[0]!.body.patch, by: seen[0]!.body.by }, { run: "acme/x#7.1", decision: "approve", patch: "b".repeat(16), by: "U0AAAAAA" });
  assert.match((await slack.decideFromSlack(click, "deny", "U0AAAAAA", "tok", answer(404))).message, /Nothing is held/);
  assert.match((await slack.decideFromSlack(click, "deny", "U0AAAAAA", "tok", answer(409, "need patch"))).message, /Not taken: need patch/);
  assert.equal(slack.operatorUrl({ PORT: "http://evil" }), "http://127.0.0.1:3000/ci/approve");
});

test("only an approver's click is decided; anyone can ask whoami, only approvers see status", async () => {
  const cfg = slack.slackConfig(ON, read);
  const decided: unknown[] = [];
  const decide = (async (...args: unknown[]) => {
    decided.push(args.slice(0, 3));
    return { ok: true, message: "Approved." };
  }) as typeof slack.decideFromSlack;
  const replies: string[] = [];
  const reply = async (_url: string | undefined, text: string) => {
    replies.push(text);
  };
  const action = (user: string, actionId = "radoub_approve", value = JSON.stringify({ run: "acme/x#7.1", patch: "b".repeat(16) })) => ({ actionId, value, user: { id: user }, responseUrl: "https://hooks.slack.com/x" });
  await onHeldClick(action("U0STRANGE"), "C0123456", cfg, decide, reply);
  assert.equal(decided.length, 0);
  assert.match(replies.at(-1)!, /Only the people in RADOUB_SLACK_APPROVERS/);
  await onHeldClick(action("U0AAAAAA", "something_else"), "C0123456", cfg, decide, reply);
  await onHeldClick(action("U0AAAAAA"), "C0OTHER01", cfg, decide, reply);
  assert.match(replies.at(-1)!, /only in radoub's channel/);
  await onHeldClick(action("U0AAAAAA", "radoub_deny", "forged"), "C0123456", cfg, decide, reply);
  assert.equal(decided.length, 0);
  assert.match(replies.at(-1)!, /not one radoub made/);
  await onHeldClick(action("U0BBBBBB", "radoub_deny"), "C0123456", cfg, decide, reply);
  assert.deepEqual(decided, [[{ run: "acme/x#7.1", patch: "b".repeat(16) }, "deny", "U0BBBBBB"]]);

  const command = (user: string, text: string) => ({ command: "/radoub", text, user: { id: user }, channelId: "C0123456", isEnterpriseInstall: false, responseUrl: "https://hooks.slack.com/y" });
  await onRadoubCommand(command("U0STRANGE", "whoami"), cfg, reply);
  assert.match(replies.at(-1)!, /U0STRANGE.*C0123456/);
  await onRadoubCommand(command("U0STRANGE", ""), cfg, reply);
  assert.match(replies.at(-1)!, /Only the people/);
  await onRadoubCommand(command("U0AAAAAA", "status"), cfg, reply);
  assert.match(replies.at(-1)!, /Runs: \d+ in all/);
});

test("doctor: Slack off passes; a bot token, the signing secret and approvers make it pass; a user token fails", async () => {
  const { checkSlack } = await import("../scripts/doctor.ts");
  const { writeFileSync } = await import("node:fs");
  const dir = process.env.RADOUB_STATE_DIR!;
  writeFileSync(join(dir, "d-bot"), "xoxb-d", { mode: 0o600 });
  writeFileSync(join(dir, "d-sign"), "0123456789abcdef0123456789abcdef", { mode: 0o600 });
  const env = { RADOUB_SLACK_CHANNEL: "C0123456", RADOUB_SLACK_BOT_TOKEN_PATH: join(dir, "d-bot"), RADOUB_SLACK_SIGNING_SECRET_PATH: join(dir, "d-sign"), RADOUB_SLACK_APPROVERS: "U0AAAAAA" };
  const answer = (body: object) => (async () => Response.json(body)) as unknown as typeof fetch;
  assert.equal((await checkSlack({})).level, "PASS");
  assert.equal((await checkSlack(env, answer({ ok: true, user: "radoub", team: "T", bot_id: "B1" }))).level, "PASS");
  assert.equal((await checkSlack({ ...env, RADOUB_SLACK_APPROVERS: "" }, answer({ ok: true, bot_id: "B1" }))).level, "WARN");
  assert.equal((await checkSlack(env, answer({ ok: false, error: "invalid_auth" }))).level, "FAIL");
  assert.equal((await checkSlack(env, answer({ ok: true }))).level, "FAIL", "no bot_id: not a bot token");
  assert.equal((await checkSlack({ ...env, RADOUB_SLACK_SIGNING_SECRET_PATH: "" }, answer({ ok: true, bot_id: "B1" }))).level, "FAIL");
});

test("a dispatched run opens its Slack thread at once: the root, nothing else", async () => {
  Object.assign(process.env, ON, { RADOUB_SLACK_BOT_TOKEN_PATH: join(process.env.RADOUB_STATE_DIR!, "bot") });
  await updateState((s) => {
    s.runs["acme/z#9.1"] = run({ address: "acme/z#9.1", repo: "acme/z", runId: 9 });
  });
  const { calls, fetchImpl } = fakeSlack();
  await slack.slackRunEvent("acme/z#9.1", { kind: "started" }, fetchImpl);
  await slack.slackRunEvent("acme/z#9.1", { kind: "started" }, fetchImpl);
  assert.deepEqual(calls.map((c) => [c.method, c.body.thread_ts ?? null]), [["chat.postMessage", null]]);
  await slack.slackRunEvent("acme/z#9.1", { kind: "error", code: "RUN_TIMED_OUT" }, fetchImpl);
  assert.equal(calls.at(-1)!.body.thread_ts, "101.0001", "the error lands in the thread the root opened");
});
