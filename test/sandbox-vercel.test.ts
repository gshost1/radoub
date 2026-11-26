import assert from "node:assert/strict";
import { test } from "node:test";

import { parseVercelSandboxConfig, resolveSandboxKind } from "../agent/lib/sandbox-vercel.ts";

const noRead = (): string => {
  throw new Error("should not read token file");
};

test("resolveSandboxKind defaults to docker, allows vercel, and guards local-stub", () => {
  assert.equal(resolveSandboxKind({}), "docker");
  assert.equal(resolveSandboxKind({ RADOUB_SANDBOX: "docker" }), "docker");
  assert.equal(resolveSandboxKind({ RADOUB_SANDBOX: "vercel" }), "vercel");
  assert.throws(() => resolveSandboxKind({ RADOUB_SANDBOX: "local-stub" }), /RADOUB_TEST_MODE=1/);
  assert.equal(resolveSandboxKind({ RADOUB_SANDBOX: "local-stub", RADOUB_TEST_MODE: "1" }), "local-stub");
  assert.throws(() => resolveSandboxKind({ RADOUB_SANDBOX: "podman" }), /docker, vercel, or local-stub/);
});

test("parseVercelSandboxConfig defaults keep resource cost bounded and defer auth to eve", () => {
  assert.deepEqual(parseVercelSandboxConfig({}, noRead), {
    environment: {},
    open: {
      env: { CI: "true", PIP_BREAK_SYSTEM_PACKAGES: "1" },
      networkPolicy: "allow-all",
      resources: { vcpus: 2 },
      timeout: 15 * 60_000,
    },
  });
});

test("parseVercelSandboxConfig reads RADOUB_VERCEL_TOKEN_PATH and validates all options", () => {
  const cfg = parseVercelSandboxConfig(
    {
      RADOUB_VERCEL_TOKEN_PATH: "/etc/radoub/vercel.token",
      RADOUB_VERCEL_TEAM_ID: "team_abc123",
      RADOUB_VERCEL_PROJECT_ID: "prj_xyz789",
      RADOUB_VERCEL_REGION: "iad1",
      RADOUB_VERCEL_IMAGE: "vcr.vercel.com/vercel/eve/base:1.4.0",
      RADOUB_VERCEL_NETWORK_POLICY: "deny-all",
      RADOUB_SANDBOX_VCPUS: "1",
      RADOUB_SANDBOX_TIMEOUT_MINUTES: "5",
    },
    (path) => {
      assert.equal(path, "/etc/radoub/vercel.token");
      return "  vcp_secret_token \n";
    },
  );
  assert.deepEqual(cfg, {
    environment: {
      token: "vcp_secret_token",
      teamId: "team_abc123",
      projectId: "prj_xyz789",
      region: "iad1",
      image: "vcr.vercel.com/vercel/eve/base:1.4.0",
    },
    open: {
      env: { CI: "true", PIP_BREAK_SYSTEM_PACKAGES: "1" },
      networkPolicy: "deny-all",
      resources: { vcpus: 1 },
      timeout: 5 * 60_000,
    },
  });
});

test("RADOUB_VERCEL_TOKEN_PATH accepts standard VERCEL_TEAM_ID, VERCEL_ORG_ID and VERCEL_PROJECT_ID", () => {
  const cfg = parseVercelSandboxConfig(
    {
      RADOUB_VERCEL_TOKEN_PATH: "/etc/radoub/vercel.token",
      VERCEL_TEAM_ID: "team_1",
      VERCEL_PROJECT_ID: "prj_1",
    },
    () => "vcp_tok",
  );
  assert.equal(cfg.environment.token, "vcp_tok");
  assert.equal(cfg.environment.teamId, undefined);
  assert.equal(cfg.environment.projectId, undefined);
  const orgCfg = parseVercelSandboxConfig(
    {
      RADOUB_VERCEL_TOKEN_PATH: "/etc/radoub/vercel.token",
      VERCEL_ORG_ID: "team_2",
      VERCEL_PROJECT_ID: "prj_2",
    },
    () => "vcp_tok2",
  );
  assert.equal(orgCfg.environment.token, "vcp_tok2");
});

test("parseVercelSandboxConfig rejects empty/multiline token files, missing IDs, and malformed values", () => {
  assert.throws(
    () => parseVercelSandboxConfig({ RADOUB_VERCEL_TOKEN_PATH: "/tmp/empty", RADOUB_VERCEL_TEAM_ID: "t", RADOUB_VERCEL_PROJECT_ID: "p" }, () => "  \n"),
    /empty file/,
  );
  assert.throws(
    () => parseVercelSandboxConfig({ RADOUB_VERCEL_TOKEN_PATH: "/tmp/multi", RADOUB_VERCEL_TEAM_ID: "t", RADOUB_VERCEL_PROJECT_ID: "p" }, () => "tok1\ntok2"),
    /without whitespace/,
  );
  assert.throws(() => parseVercelSandboxConfig({ RADOUB_VERCEL_TOKEN_PATH: "/tmp/tok" }, () => "tok"), /team id.*project id/);
  assert.throws(() => parseVercelSandboxConfig({ RADOUB_SANDBOX_VCPUS: "0" }, noRead), /RADOUB_SANDBOX_VCPUS/);
  assert.throws(() => parseVercelSandboxConfig({ RADOUB_SANDBOX_VCPUS: "1.5" }, noRead), /RADOUB_SANDBOX_VCPUS/);
  assert.throws(() => parseVercelSandboxConfig({ RADOUB_SANDBOX_VCPUS: "33" }, noRead), /RADOUB_SANDBOX_VCPUS/);
  assert.throws(() => parseVercelSandboxConfig({ RADOUB_SANDBOX_TIMEOUT_MINUTES: "0" }, noRead), /RADOUB_SANDBOX_TIMEOUT_MINUTES/);
  assert.throws(() => parseVercelSandboxConfig({ RADOUB_SANDBOX_TIMEOUT_MINUTES: "301" }, noRead), /RADOUB_SANDBOX_TIMEOUT_MINUTES/);
  assert.throws(() => parseVercelSandboxConfig({ RADOUB_VERCEL_REGION: "IAD 1" }, noRead), /RADOUB_VERCEL_REGION/);
  assert.throws(() => parseVercelSandboxConfig({ RADOUB_VERCEL_TEAM_ID: "team/evil" }, noRead), /RADOUB_VERCEL_TEAM_ID/);
  assert.throws(() => parseVercelSandboxConfig({ RADOUB_VERCEL_IMAGE: "img with spaces" }, noRead), /RADOUB_VERCEL_IMAGE/);
  assert.throws(() => parseVercelSandboxConfig({ RADOUB_VERCEL_NETWORK_POLICY: "custom" }, noRead), /allow-all or deny-all/);
});
