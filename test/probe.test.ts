// The model probe, sent for real through the provider path to a local scripted server.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { PROBE_SESSION, sendModelProbe } from "../agent/lib/probe.ts";
import { startMockModel, type MockModel } from "../faultkit/mock-model.ts";

let mock: MockModel;
before(async () => {
  mock = await startMockModel();
  Object.assign(process.env, {
    RADOUB_TEST_MODE: "1",
    RADOUB_MODEL: "some-model",
    RADOUB_MODEL_BASE_URL: mock.url,
    RADOUB_MODEL_PROVIDER: "example-provider",
    RADOUB_MODEL_API_KEY: "test-key",
    RADOUB_MODEL_SESSION_HEADER: "x-example-session",
    RADOUB_MODEL_TIMEOUT_SECONDS: "5",
  });
});
after(async () => {
  await mock.close();
});

test("a model probe is one small request with no tools, and an answer is ok", async () => {
  mock.setScript(() => ({ text: "ok", usage: { prompt_tokens: 12, completion_tokens: 1 } }));
  const start = mock.requests.length;
  const outcome = await sendModelProbe(8);
  assert.deepEqual(outcome, { ok: true, inputTokens: 12, outputTokens: 1 });
  const sent = mock.requests.slice(start);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.body.max_tokens, 8);
  assert.equal(sent[0]!.body.tools, undefined);
  assert.equal(sent[0]!.headers["x-example-session"], PROBE_SESSION);
  assert.equal(sent[0]!.headers.authorization, "Bearer <redacted>");
});

test("a refused model probe reports the provider's status, and is not retried", async () => {
  mock.setScript(() => ({ fault: { type: "status", status: 403, body: { error: { message: "Workspace access denied" } } } }));
  const start = mock.requests.length;
  const outcome = await sendModelProbe(8);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 403);
  assert.match(outcome.message ?? "", /Workspace access denied/);
  assert.equal(mock.requests.length - start, 1, "one request: the backoff between probes is the retry");
});

test("a model probe left hanging fails on radoub's own timeout, with no status", async () => {
  process.env.RADOUB_MODEL_TIMEOUT_SECONDS = "1";
  mock.setScript(() => ({ fault: { type: "hang" } }));
  const outcome = await sendModelProbe(8);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, undefined);
  process.env.RADOUB_MODEL_TIMEOUT_SECONDS = "5";
});
