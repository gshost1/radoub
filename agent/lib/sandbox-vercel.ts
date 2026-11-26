// Configuration for the optional Vercel Sandbox backend (RADOUB_SANDBOX=vercel). Pure, so it is
// unit-tested. Docker remains the default backend (see agent/sandbox/sandbox.ts).
import type { VercelSandboxEnvironmentOptions, VercelSandboxRuntimeOptions } from "eve/sandbox/vercel";

import { testMode } from "./config.ts";

type Env = Record<string, string | undefined>;

export const SANDBOX_KINDS = ["docker", "vercel", "local-stub"] as const;
export type SandboxKind = (typeof SANDBOX_KINDS)[number];

/** Picks the sandbox provider from RADOUB_SANDBOX (default: docker). */
export function resolveSandboxKind(env: Env = process.env): SandboxKind {
  const kind = env.RADOUB_SANDBOX?.trim() || "docker";
  if (kind !== "docker" && kind !== "vercel" && kind !== "local-stub") {
    throw new Error("RADOUB_SANDBOX must be docker, vercel, or local-stub.");
  }
  if (kind === "local-stub" && !testMode(env)) {
    throw new Error("RADOUB_SANDBOX=local-stub isolates nothing and needs RADOUB_TEST_MODE=1. Never set either in production.");
  }
  return kind;
}

const ID = /^[A-Za-z0-9_-]+$/;
const REGION = /^[a-z0-9-]+$/;
const IMAGE = /^\S+$/;

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function optionalMatch(env: Env, name: string, pattern: RegExp, description: string): string | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  if (!pattern.test(raw)) throw new Error(`${name} must be ${description}.`);
  return raw;
}

export interface VercelSandboxConfig {
  /** Passed to VercelSandbox.environment(...). */
  environment: VercelSandboxEnvironmentOptions;
  /** Passed to environment.open(...). */
  open: VercelSandboxRuntimeOptions;
}

/**
 * Parses RADOUB_VERCEL_* and resource settings for the Vercel Sandbox backend.
 * `readSecret` reads RADOUB_VERCEL_TOKEN_PATH; it is a parameter so this function stays pure.
 * When RADOUB_VERCEL_TOKEN_PATH is unset, eve falls back to VERCEL_OIDC_TOKEN / VERCEL_TOKEN.
 */
export function parseVercelSandboxConfig(env: Env, readSecret: (path: string) => string): VercelSandboxConfig {
  const teamId = optionalMatch(env, "RADOUB_VERCEL_TEAM_ID", ID, "a Vercel team id");
  const projectId = optionalMatch(env, "RADOUB_VERCEL_PROJECT_ID", ID, "a Vercel project id");
  const region = optionalMatch(env, "RADOUB_VERCEL_REGION", REGION, "a Vercel region (e.g. iad1)");
  const image = optionalMatch(env, "RADOUB_VERCEL_IMAGE", IMAGE, "an OCI image reference without whitespace");

  const tokenPath = env.RADOUB_VERCEL_TOKEN_PATH?.trim();
  let token: string | undefined;
  if (tokenPath) {
    token = readSecret(tokenPath).trim();
    if (!token) throw new Error("RADOUB_VERCEL_TOKEN_PATH points to an empty file.");
    if (/\s/.test(token)) throw new Error("RADOUB_VERCEL_TOKEN_PATH must contain a single token without whitespace.");
    const hasTeam = Boolean(teamId || env.VERCEL_TEAM_ID?.trim() || env.VERCEL_ORG_ID?.trim());
    const hasProject = Boolean(projectId || env.VERCEL_PROJECT_ID?.trim());
    if (!hasTeam || !hasProject) {
      throw new Error("RADOUB_VERCEL_TOKEN_PATH also requires a team id (RADOUB_VERCEL_TEAM_ID or VERCEL_TEAM_ID) and project id (RADOUB_VERCEL_PROJECT_ID or VERCEL_PROJECT_ID).");
    }
  }

  const vcpus = int(env, "RADOUB_SANDBOX_VCPUS", 2, 1, 32);
  const timeoutMinutes = int(env, "RADOUB_SANDBOX_TIMEOUT_MINUTES", 15, 1, 300);

  const policyRaw = env.RADOUB_VERCEL_NETWORK_POLICY?.trim() || "allow-all";
  if (policyRaw !== "allow-all" && policyRaw !== "deny-all") {
    throw new Error("RADOUB_VERCEL_NETWORK_POLICY must be allow-all or deny-all.");
  }

  return {
    environment: {
      ...(token ? { token } : {}),
      ...(teamId ? { teamId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(region ? { region } : {}),
      ...(image ? { image } : {}),
    },
    open: {
      // Match agent/sandbox/Dockerfile so test runners stay non-interactive.
      env: { CI: "true", PIP_BREAK_SYSTEM_PACKAGES: "1" },
      networkPolicy: policyRaw,
      resources: { vcpus },
      timeout: timeoutMinutes * 60_000,
    },
  };
}
