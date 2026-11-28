// The doctor's model check against local stand-ins: it must pass a good setup, fail a refused key
// or an unknown model, and never spend a token (only GET requests go out).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { checkModel } from "../scripts/doctor.ts";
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

const anthropicEnv = () => ({
  RADOUB_TEST_MODE: "1",
  RADOUB_MODEL: "claude-sonnet-5-5",
  RADOUB_MODEL_PROVIDER: "anthropic",
  RADOUB_MODEL_BASE_URL: anthropic.url,
  RADOUB_MODEL_API_KEY: "sk-test",
});
const gatewayEnv = () => ({
  RADOUB_TEST_MODE: "1",
  RADOUB_MODEL: "anthropic/claude-sonnet-5-5",
  RADOUB_MODEL_PROVIDER: "gateway",
  RADOUB_MODEL_BASE_URL: gateway.url,
  AI_GATEWAY_API_KEY: "gw-test",
});

test("doctor: anthropic passes with x-api-key and the API version, and reads the model's window", async () => {
  anthropic.route("/v1/models/claude-sonnet-5-5", 200, { id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5", max_input_tokens: 1_000_000 });
  const start = anthropic.requests.length;
  const check = await checkModel(anthropicEnv());
  assert.equal(check.level, "PASS", check.detail);
  assert.match(check.detail, /Claude Sonnet 5\.5.*1,000,000-token window.*prompt cache 5m/);
  const sent = anthropic.requests.slice(start);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.method, "GET", "no token is spent");
  assert.equal(sent[0]!.headers["x-api-key"], "<redacted>");
  assert.equal(sent[0]!.headers["anthropic-version"], "2023-06-01");
  assert.doesNotMatch(check.detail, /sk-test/, "the key is never printed");
});

test("doctor: anthropic fails a refused key, an unknown model, and a missing key", async () => {
  anthropic.route("/v1/models/claude-sonnet-5-5", 401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
  let check = await checkModel(anthropicEnv());
  assert.equal(check.level, "FAIL");
  assert.match(check.detail, /refused the key \(HTTP 401\).*authentication_error/);
  check = await checkModel({ ...anthropicEnv(), RADOUB_MODEL: "claude-nope" });
  assert.equal(check.level, "FAIL");
  assert.match(check.detail, /does not know model "claude-nope"/);
  const { RADOUB_MODEL_API_KEY: _key, ...noKey } = anthropicEnv();
  check = await checkModel(noKey);
  assert.equal(check.level, "FAIL");
  assert.match(check.detail, /ANTHROPIC_API_KEY/);
});

test("doctor: the gateway passes with a listed model and credit, by GET only", async () => {
  gateway.route("/v1/credits", 200, { balance: "4.20", total_used: "0.80" });
  gateway.route("/v4/ai/config", 200, { models: [{ id: "anthropic/claude-sonnet-5-5", name: "Claude Sonnet 5.5", specification: { specificationVersion: "v4", provider: "anthropic", modelId: "claude-sonnet-5-5" } }] });
  const start = gateway.requests.length;
  const check = await checkModel(gatewayEnv());
  assert.equal(check.level, "PASS", check.detail);
  assert.match(check.detail, /balance \$4\.20/);
  for (const request of gateway.requests.slice(start)) {
    assert.equal(request.method, "GET");
    assert.equal(request.headers.authorization, "Bearer <redacted>");
  }
});

test("doctor: the gateway fails a refused key or an unlisted model, and warns on no credit", async () => {
  gateway.route("/v1/credits", 401, { error: { message: "Invalid API key" } });
  let check = await checkModel(gatewayEnv());
  assert.equal(check.level, "FAIL");
  assert.match(check.detail, /refused the key/);
  gateway.route("/v1/credits", 200, { balance: "0", total_used: "5" });
  check = await checkModel(gatewayEnv());
  assert.equal(check.level, "WARN");
  check = await checkModel({ ...gatewayEnv(), RADOUB_MODEL: "anthropic/claude-nope" });
  assert.equal(check.level, "FAIL");
  assert.match(check.detail, /not among/);
  const { AI_GATEWAY_API_KEY: _key, ...noKey } = gatewayEnv();
  assert.equal((await checkModel(noKey)).level, "FAIL");
  assert.equal((await checkModel({ ...noKey, VERCEL_OIDC_TOKEN: "t" })).level, "WARN");
});

test("doctor: a bad setting fails with its name", async () => {
  const check = await checkModel({ RADOUB_MODEL: "claude-sonnet-5-5", RADOUB_MODEL_PROVIDER: "anthropic", RADOUB_MODEL_BODY: "{}" });
  assert.equal(check.level, "FAIL");
  assert.match(check.detail, /RADOUB_MODEL_BODY/);
});

test("doctor: macOS guests are off by default, and checked with one read of the VM", async () => {
  const { checkXnu } = await import("../scripts/doctor.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  assert.equal((await checkXnu({})).level, "PASS");
  const dir = mkdtempSync(join(tmpdir(), "radoub-doctor-xnu-"));
  for (const f of ["gcp.json", "ssh", "kh"]) writeFileSync(join(dir, f), "x", { mode: 0o600 });
  const env = {
    RADOUB_XNU_INSTANCE: "my-project/us-central1-a/my-vm",
    RADOUB_XNU_GCP_KEY_PATH: join(dir, "gcp.json"),
    RADOUB_XNU_SSH_KEY_PATH: join(dir, "ssh"),
    RADOUB_XNU_KNOWN_HOSTS_PATH: join(dir, "kh"),
  };
  const calls: string[] = [];
  const vm = { get: async () => (calls.push("get"), { status: "TERMINATED" as const }), start: async () => void calls.push("start"), stop: async () => void calls.push("stop") };
  const ok = await checkXnu(env, () => vm);
  assert.equal(ok.level, "PASS", ok.detail);
  assert.match(ok.detail, /my-vm is TERMINATED/);
  assert.deepEqual(calls, ["get"], "never starts or stops the VM");
  const refused = await checkXnu(env, () => ({ ...vm, get: async () => Promise.reject(new Error("GCP GET instance: HTTP 403")) }));
  assert.equal(refused.level, "FAIL");
  assert.equal((await checkXnu({ ...env, RADOUB_XNU_SSH_KEY_PATH: join(dir, "nope") })).level, "FAIL");
});
