import assert from "node:assert/strict";
import { test } from "node:test";

import { applyBodyOverrides, parseModelConfig, requestHeaders, sessionRoutingId } from "../agent/lib/model.ts";

const noKey = () => {
  throw new Error("no key file expected");
};

test("a bare model id is a gateway model", () => {
  const config = parseModelConfig({ RADOUB_MODEL: "vendor/some-model" }, noKey);
  assert.equal(config.endpoint, undefined);
  assert.equal(config.model, "vendor/some-model");
  assert.equal(config.reasoning, undefined);
  assert.equal(config.contextTokens, 256_000);
});

test("an endpoint reads its key from a file and lowercases header names", () => {
  const config = parseModelConfig(
    {
      RADOUB_MODEL: "m",
      RADOUB_MODEL_BASE_URL: "https://models.example/v1/",
      RADOUB_MODEL_PROVIDER: "example",
      RADOUB_MODEL_API_KEY_PATH: "/keys/model",
      RADOUB_MODEL_HEADERS: '{"X-Team":"a"}',
      RADOUB_MODEL_SESSION_HEADER: "X-Session",
      RADOUB_MODEL_SESSION_PREFIX: "ses_",
      RADOUB_MODEL_BODY: '{"thinking":{"type":"enabled"},"reasoning_effort":null}',
      RADOUB_MODEL_TIMEOUT_SECONDS: "45",
    },
    (path) => (path === "/keys/model" ? " secret\n" : noKey()),
  );
  assert.equal(config.timeoutMs, 45_000);
  assert.deepEqual(config.endpoint, {
    provider: "example",
    baseUrl: "https://models.example/v1",
    apiKey: "secret",
    headers: { "x-team": "a" },
    sessionHeader: "x-session",
    sessionPrefix: "ses_",
    body: { thinking: { type: "enabled" }, reasoning_effort: null },
  });
  assert.deepEqual(requestHeaders(config.endpoint!, "wrun_01ABC"), { "x-team": "a", "x-session": "ses_wrun_01ABC" });
});

test("bad settings are rejected with the variable's name", () => {
  assert.throws(() => parseModelConfig({}, noKey), /RADOUB_MODEL is not set/);
  assert.throws(() => parseModelConfig({ RADOUB_MODEL: "m", RADOUB_MODEL_REASONING: "max" }, noKey), /RADOUB_MODEL_REASONING/);
  assert.throws(() => parseModelConfig({ RADOUB_MODEL: "m", RADOUB_MODEL_BASE_URL: "ftp://x" }, noKey), /RADOUB_MODEL_BASE_URL/);
  assert.throws(() => parseModelConfig({ RADOUB_MODEL: "m", RADOUB_MODEL_BASE_URL: "http://models.example/v1" }, noKey), /https/, "the key never goes out in clear text");
  assert.throws(() => parseModelConfig({ RADOUB_MODEL: "m", RADOUB_MODEL_BASE_URL: "http://localhost:1/v1" }, noKey), /https/, "a local server needs test mode");
  assert.throws(() => parseModelConfig({ RADOUB_TEST_MODE: "1", RADOUB_MODEL: "m", RADOUB_MODEL_BASE_URL: "http://models.example/v1" }, noKey), /https/);
  const base = { RADOUB_TEST_MODE: "1", RADOUB_MODEL: "m", RADOUB_MODEL_BASE_URL: "http://localhost:1/v1" };
  assert.throws(() => parseModelConfig({ ...base, RADOUB_MODEL_HEADERS: "[1]" }, noKey), /RADOUB_MODEL_HEADERS/);
  assert.throws(() => parseModelConfig({ ...base, RADOUB_MODEL_HEADERS: '{"a b":"c"}' }, noKey), /RADOUB_MODEL_HEADERS/);
  assert.throws(() => parseModelConfig({ ...base, RADOUB_MODEL_BODY: "nope" }, noKey), /RADOUB_MODEL_BODY/);
  assert.throws(() => parseModelConfig({ ...base, RADOUB_MODEL_CONTEXT_TOKENS: "-1" }, noKey), /RADOUB_MODEL_CONTEXT_TOKENS/);
});

test("the session id is stable and header-safe", () => {
  assert.equal(sessionRoutingId("ses_", "wrun_01:AB/C\r\n"), "ses_wrun_01ABC");
  assert.equal(sessionRoutingId("", "abc"), "abc");
});

test("body overrides replace fields and null removes them", () => {
  assert.deepEqual(applyBodyOverrides({ model: "m", reasoning_effort: "none", stream: true }, { reasoning_effort: null, thinking: { type: "enabled" } }), {
    model: "m",
    stream: true,
    thinking: { type: "enabled" },
  });
});
