// Native Anthropic and AI Gateway models, sent through the same construction the agent uses to
// local stand-ins, checking what goes over the wire. No real provider is contacted.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { generateText, streamText, tool } from "ai";
import { z } from "zod";

// eve's own rule for which models get prompt-cache breakpoints. It is internal to eve, so this
// import pins the behavior radoub relies on: an eve upgrade that changes it fails here.
import { resolveModelProfile } from "../node_modules/eve/dist/src/harness/model-profile.js";
import { parseModelConfig } from "../agent/lib/model.ts";
import { lastSeen } from "../agent/lib/observe.ts";
import { buildModel, modelOptions } from "../agent/lib/provider.ts";
import { startFakeAnthropic, startFakeGateway, type FakeServer } from "./fake-providers.ts";

let anthropic: FakeServer;
let gateway: FakeServer;
before(async () => {
  anthropic = await startFakeAnthropic();
  gateway = await startFakeGateway();
});
after(async () => {
  await anthropic.close();
  await gateway.close();
});

function anthropicSettings(extra: Record<string, string> = {}) {
  return parseModelConfig(
    {
      RADOUB_TEST_MODE: "1",
      RADOUB_MODEL: "claude-sonnet-5-5",
      RADOUB_MODEL_PROVIDER: "anthropic",
      RADOUB_MODEL_BASE_URL: anthropic.url,
      RADOUB_MODEL_API_KEY_PATH: "/keys/anthropic",
      ...extra,
    },
    (path) => (path === "/keys/anthropic" ? "sk-test\n" : ""),
  );
}

function gatewaySettings(extra: Record<string, string> = {}) {
  return parseModelConfig(
    { RADOUB_TEST_MODE: "1", RADOUB_MODEL: "anthropic/claude-sonnet-5-5", RADOUB_MODEL_PROVIDER: "gateway", RADOUB_MODEL_BASE_URL: gateway.url, RADOUB_MODEL_API_KEY: "gw-test", ...extra },
    () => "",
  );
}

async function drain(result: { textStream: AsyncIterable<string> }): Promise<string> {
  let text = "";
  for await (const part of result.textStream) text += part;
  return text;
}

test("anthropic: Messages API with x-api-key, the pinned API version and a named user agent", async () => {
  anthropic.reply({ text: "hello" });
  const start = anthropic.requests.length;
  const model = buildModel(anthropicSettings({ RADOUB_MODEL_HEADERS: '{"anthropic-beta":"some-beta-2026-01-01"}' }), "wrun_A1");
  assert.equal(await drain(streamText({ model, prompt: "one" })), "hello");
  assert.equal((await generateText({ model, prompt: "two" })).text, "hello");
  const sent = anthropic.requests.slice(start);
  assert.equal(sent.length, 2);
  for (const request of sent) {
    assert.equal(request.method, "POST");
    assert.equal(request.path, "/v1/messages");
    assert.equal(request.headers["x-api-key"], "<redacted>", "the key goes in x-api-key");
    assert.equal(request.headers.authorization, undefined, "and not as a bearer token");
    assert.equal(request.headers["anthropic-version"], "2023-06-01");
    assert.match(request.headers["anthropic-beta"] ?? "", /some-beta-2026-01-01/);
    assert.match(request.headers["user-agent"] ?? "", /^radoub\b/);
    assert.equal(request.body.model, "claude-sonnet-5-5");
  }
  assert.equal(sent[0]!.body.stream, true);
  assert.notEqual(sent[1]!.body.stream, true);
});

test("anthropic: eve's cache breakpoints reach the wire, and cache reads come back in the usage", async () => {
  anthropic.reply({ text: "ok", usage: { input: 120, cacheRead: 9000, cacheWrite: 300, output: 4 } });
  const start = anthropic.requests.length;
  // The marker eve's harness puts on the system prompt and the newest messages.
  const mark = { anthropic: { cacheControl: { type: "ephemeral" } } };
  const result = await generateText({
    model: buildModel(anthropicSettings(), "wrun_A2"),
    instructions: { role: "system", content: "You fix CI.", providerOptions: mark },
    messages: [{ role: "user", content: "the run failed", providerOptions: mark }],
  });
  const body = anthropic.requests[start]!.body;
  assert.deepEqual(body.system?.at(-1)?.cache_control, { type: "ephemeral" });
  assert.deepEqual(body.messages?.at(-1)?.content?.at(-1)?.cache_control, { type: "ephemeral" });
  assert.equal(result.usage.inputTokenDetails?.cacheReadTokens, 9000);
  assert.equal(result.usage.inputTokenDetails?.cacheWriteTokens, 300);
});

test("anthropic: a configured anthropic-beta is added to the betas the SDK needs, not put in their place", async () => {
  anthropic.reply({ text: "ok" });
  const start = anthropic.requests.length;
  const model = buildModel(anthropicSettings({ RADOUB_MODEL_HEADERS: '{"anthropic-beta":"my-beta-2026-01-01"}' }), "s");
  // A strict tool makes the SDK add a beta of its own.
  const tools = { get_failure: tool({ description: "d", inputSchema: z.object({ run: z.string() }), strict: true }) };
  await generateText({ model, prompt: "p", tools });
  const betas = (anthropic.requests[start]!.headers["anthropic-beta"] ?? "").split(",").map((b) => b.trim());
  assert.ok(betas.includes("my-beta-2026-01-01"), betas.join(","));
  assert.ok(betas.some((b) => b.startsWith("structured-outputs-")), betas.join(","));
});

test("anthropic: eve's tool breakpoint reaches the wire on the last tool", async () => {
  anthropic.reply({ text: "ok" });
  const start = anthropic.requests.length;
  const mark = { anthropic: { cacheControl: { type: "ephemeral" } } };
  const tools = {
    get_failure: tool({ description: "a", inputSchema: z.object({ run: z.string() }) }),
    write_report: tool({ description: "b", inputSchema: z.object({ run: z.string() }), providerOptions: mark }),
  };
  await generateText({ model: buildModel(anthropicSettings(), "s"), prompt: "p", tools });
  const sent = anthropic.requests[start]!.body.tools as { name: string; cache_control?: unknown }[];
  assert.deepEqual(sent.at(-1)?.cache_control, { type: "ephemeral" });
  assert.equal(sent[0]?.cache_control, undefined);
});

test("anthropic: eve recognizes the model and places breakpoints, 5 minutes unless set to 1 hour", () => {
  const model = buildModel(anthropicSettings(), "s");
  assert.ok(typeof model !== "string");
  assert.equal(model.provider, "anthropic.messages");
  assert.deepEqual(resolveModelProfile(model, undefined).anthropicCache, { ttl: "5m" });
  assert.equal(modelOptions(anthropicSettings()), undefined, "the default sends no option");
  const hour = anthropicSettings({ RADOUB_MODEL_PROMPT_CACHE_TTL: "1h" });
  assert.deepEqual(modelOptions(hour), { promptCache: { anthropic: { ttl: "1h" } } });
  assert.deepEqual(resolveModelProfile(model, modelOptions(hour)!.promptCache).anthropicCache, { ttl: "1h" });
});

test("anthropic: a reasoning setting maps to adaptive thinking and effort; none never disables thinking", async () => {
  anthropic.reply({ text: "ok" });
  let start = anthropic.requests.length;
  await generateText({ model: buildModel(anthropicSettings(), "s"), prompt: "p", reasoning: "medium" });
  let body = anthropic.requests[start]!.body;
  assert.equal(body.thinking?.type, "adaptive");
  assert.equal(body.output_config?.effort, "medium");
  // Sonnet 5.5 answers 400 to thinking "disabled"; the SDK sends its lowest setting instead.
  start = anthropic.requests.length;
  await generateText({ model: buildModel(anthropicSettings(), "s"), prompt: "p", reasoning: "none" });
  body = anthropic.requests[start]!.body;
  assert.equal(body.thinking?.type, "between_tools");
});

test("anthropic: a refused key is recorded for the breaker, and a hang is cut by radoub's timeout", async () => {
  anthropic.reply({ status: 401, body: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } });
  await assert.rejects(generateText({ model: buildModel(anthropicSettings(), "wrun_A401"), prompt: "p", maxRetries: 0 }));
  assert.equal(lastSeen("wrun_A401")?.status, 401);
  assert.match(lastSeen("wrun_A401")?.detail ?? "", /authentication_error/);

  anthropic.reply({ hang: true });
  const started = Date.now();
  await assert.rejects(generateText({ model: buildModel({ ...anthropicSettings(), timeoutMs: 300 }, "wrun_Ahang"), prompt: "p", maxRetries: 0 }));
  assert.ok(Date.now() - started < 5000);
  assert.equal(lastSeen("wrun_Ahang")?.status, undefined);
  assert.ok(lastSeen("wrun_Ahang")?.detail);
  anthropic.reply({ text: "ok" });
});

test("gateway: the language-model protocol with a bearer key, the model id header and a named user agent", async () => {
  gateway.reply({ text: "hi", usage: { input: 50, cacheRead: 4000, output: 3 } });
  const start = gateway.requests.length;
  const model = buildModel(gatewaySettings(), "wrun_G1");
  assert.equal(await drain(streamText({ model, prompt: "one" })), "hi");
  const result = await generateText({ model, prompt: "two", providerOptions: { gateway: { caching: "auto" } } });
  assert.equal(result.text, "hi");
  assert.equal(result.usage.inputTokenDetails?.cacheReadTokens, 4000);
  const sent = gateway.requests.slice(start);
  assert.equal(sent.length, 2);
  for (const request of sent) {
    assert.equal(request.path, "/v4/ai/language-model");
    assert.equal(request.headers.authorization, "Bearer <redacted>");
    assert.equal(request.headers["ai-language-model-id"], "anthropic/claude-sonnet-5-5");
    assert.match(request.headers["user-agent"] ?? "", /^radoub\b/);
  }
  assert.equal(sent[0]!.headers["ai-language-model-streaming"], "true");
  assert.equal(sent[1]!.body.providerOptions?.gateway?.caching, "auto", "eve's auto-caching option is forwarded");
});

test("gateway: eve sees an Anthropic model behind the gateway and asks it to cache", () => {
  const model = buildModel(gatewaySettings(), "s");
  const profile = resolveModelProfile(model, undefined);
  assert.equal(profile.gateway, true);
  assert.equal(profile.provider, "anthropic");
});

test("gateway: a refused key is recorded for the breaker", async () => {
  gateway.reply({ status: 403, body: { error: { type: "authentication_error", message: "Invalid API key" } } });
  await assert.rejects(generateText({ model: buildModel(gatewaySettings(), "wrun_G403"), prompt: "p", maxRetries: 0 }));
  assert.equal(lastSeen("wrun_G403")?.status, 403);
  gateway.reply({ text: "ok" });
});
