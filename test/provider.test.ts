// Sends real requests through the same model construction the agent uses, to a local scripted
// server, and checks what went over the wire. No real provider is contacted.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { generateText, streamText, tool } from "ai";
import { z } from "zod";

import { parseModelConfig } from "../agent/lib/model.ts";
import { lastSeen } from "../agent/lib/observe.ts";
import { buildModel } from "../agent/lib/provider.ts";
import { startMockModel, type MockModel } from "../faultkit/mock-model.ts";

let mock: MockModel;
before(async () => {
  mock = await startMockModel();
});
after(async () => {
  await mock.close();
});

/** Settings shaped like a provider that routes by a session header and takes an API key. */
function settings(extra: Record<string, string> = {}) {
  return parseModelConfig(
    {
      RADOUB_TEST_MODE: "1",
      RADOUB_MODEL: "some-model",
      RADOUB_MODEL_BASE_URL: mock.url,
      RADOUB_MODEL_PROVIDER: "example-provider",
      RADOUB_MODEL_API_KEY: "test-key",
      RADOUB_MODEL_SESSION_HEADER: "x-example-session",
      RADOUB_MODEL_SESSION_PREFIX: "ses_",
      ...extra,
    },
    () => "",
  );
}

async function drain(result: { textStream: AsyncIterable<string> }): Promise<string> {
  let text = "";
  for await (const part of result.textStream) text += part;
  return text;
}

const tools = { get_failure: tool({ description: "d", inputSchema: z.object({ run: z.string() }) }) };

test("every request of a session carries the same session header, the key and a named user agent", async () => {
  mock.setScript(() => ({ text: "hello" }));
  const start = mock.requests.length;
  const model = buildModel(settings(), "wrun_01ABC");
  assert.equal(await drain(streamText({ model, prompt: "one", tools })), "hello");
  assert.equal(await drain(streamText({ model, prompt: "two" })), "hello");
  // A non-streaming call, as a summary or decision call may be.
  assert.equal((await generateText({ model, prompt: "three" })).text, "hello");
  const sent = mock.requests.slice(start);
  assert.equal(sent.length, 3);
  for (const request of sent) {
    assert.equal(request.method, "POST");
    assert.ok(request.path.endsWith("/v1/chat/completions"), request.path);
    assert.equal(request.headers["x-example-session"], "ses_wrun_01ABC");
    assert.equal(request.headers.authorization, "Bearer <redacted>", "a bearer key was sent (the mock never stores it)");
    assert.match(request.headers["user-agent"] ?? "", /^radoub\b/);
    assert.equal(request.body.model, "some-model");
  }
  assert.equal(sent[0]!.body.stream, true);
  assert.deepEqual(sent[0]!.body.stream_options, { include_usage: true }, "usage is requested while streaming");
  assert.equal(sent[0]!.body.tools?.[0]?.function?.name, "get_failure");
  assert.notEqual(sent[2]!.body.stream, true);
});

test("another session gets another id", async () => {
  mock.setScript(() => ({ text: "ok" }));
  const start = mock.requests.length;
  await drain(streamText({ model: buildModel(settings(), "wrun_02XYZ"), prompt: "p" }));
  assert.equal(mock.requests[start]!.headers["x-example-session"], "ses_wrun_02XYZ");
});

test("by default no reasoning or thinking setting is sent at all", async () => {
  mock.setScript(() => ({ text: "ok" }));
  const start = mock.requests.length;
  await drain(streamText({ model: buildModel(settings(), "s"), prompt: "p" }));
  const body = mock.requests[start]!.body;
  assert.ok(!("reasoning_effort" in body), "no reasoning_effort");
  assert.ok(!("thinking" in body), "no thinking");
  assert.ok(!("reasoning" in body), "no reasoning");
});

test("a reasoning setting the provider rejects can be removed and replaced from settings", async () => {
  mock.setScript(() => ({ text: "ok" }));
  // What eve sends for `reasoning: "none"`.
  const plainStart = mock.requests.length;
  await drain(streamText({ model: buildModel(settings(), "s"), prompt: "p", reasoning: "none" }));
  assert.equal(mock.requests[plainStart]!.body.reasoning_effort, "none", "the SDK maps the setting to reasoning_effort");
  // The same call with RADOUB_MODEL_BODY: the field is dropped and the provider's own switch is sent.
  const start = mock.requests.length;
  const model = buildModel(settings({ RADOUB_MODEL_BODY: '{"reasoning_effort":null,"thinking":{"type":"enabled"}}' }), "s");
  await drain(streamText({ model, prompt: "p", reasoning: "none" }));
  const body = mock.requests[start]!.body;
  assert.ok(!("reasoning_effort" in body));
  assert.deepEqual(body.thinking, { type: "enabled" });
});

test("extra headers from settings are sent, and cannot replace the session header", async () => {
  mock.setScript(() => ({ text: "ok" }));
  const start = mock.requests.length;
  const model = buildModel(settings({ RADOUB_MODEL_HEADERS: '{"X-Team":"blue","x-example-session":"fixed"}' }), "wrun_03");
  await drain(streamText({ model, prompt: "p" }));
  const headers = mock.requests[start]!.headers;
  assert.equal(headers["x-team"], "blue");
  assert.equal(headers["x-example-session"], "ses_wrun_03");
});

test("the provider's HTTP status is recorded per session for the outage breaker", async () => {
  mock.setScript(() => ({ fault: { type: "status", status: 403, body: { error: { type: "permission_error", message: "Workspace access denied" } } } }));
  const model = buildModel(settings(), "wrun_denied");
  await assert.rejects(generateText({ model, prompt: "p", maxRetries: 0 }));
  const seen = lastSeen("wrun_denied");
  assert.equal(seen?.status, 403);
  assert.match(seen?.detail ?? "", /Workspace access denied/);
  mock.setScript(() => ({ text: "ok" }));
  await generateText({ model: buildModel(settings(), "wrun_fine"), prompt: "p" });
  assert.equal(lastSeen("wrun_fine")?.status, 200);
  assert.equal(lastSeen("wrun_denied")?.status, 403, "one session's answers do not overwrite another's");
});

test("a request the provider never answers is aborted by radoub's own timeout", async () => {
  mock.setScript(() => ({ fault: { type: "hang" } }));
  const model = buildModel({ ...settings(), timeoutMs: 300 }, "wrun_hang");
  const started = Date.now();
  await assert.rejects(generateText({ model, prompt: "p", maxRetries: 0 }));
  assert.ok(Date.now() - started < 5000, "aborted well before any default timeout");
  assert.equal(lastSeen("wrun_hang")?.status, undefined);
  assert.ok(lastSeen("wrun_hang")?.detail, "the network error is recorded");
});
