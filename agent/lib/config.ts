// Every host-specific value comes from the environment. Nothing here has a host-specific default.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

type Env = Record<string, string | undefined>;

function need(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. See deploy/settings.example.`);
  return value;
}

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

/** Test mode allows what must never be on in production: local GitHub stand-ins and the stub sandbox. */
export function testMode(env: Env = process.env): boolean {
  return env.RADOUB_TEST_MODE === "1";
}

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/;

function baseUrl(env: Env, name: string, fallback: string, allowFile: boolean): string {
  const value = (env[name]?.trim() || fallback).replace(/\/+$/, "");
  if (value.startsWith("https://")) return value;
  // Credentials travel to these hosts, so anything but https is for tests only.
  if (testMode(env) && (LOOPBACK.test(value) || (allowFile && value.startsWith("file:///")))) return value;
  throw new Error(`${name} must be an https URL.`);
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

/** True for `owner/name` with a real repository name. */
export function isRepoName(value: string): boolean {
  return REPO.test(value);
}

/** The GitHub account whose repositories the agent may act on. */
export function owner(env: Env = process.env): string {
  const value = need(env, "RADOUB_OWNER");
  if (!NAME.test(value)) throw new Error("RADOUB_OWNER must be a GitHub account name.");
  return value;
}

/** The repository that receives report issues. It must belong to the owner. */
export function reportRepo(env: Env = process.env): string {
  const value = need(env, "RADOUB_REPORT_REPO");
  if (!REPO.test(value) || !value.startsWith(`${owner(env)}/`)) {
    throw new Error("RADOUB_REPORT_REPO must be <RADOUB_OWNER>/<name>.");
  }
  return value;
}

export function stateDir(env: Env = process.env): string {
  return resolve(env.RADOUB_STATE_DIR?.trim() || "state");
}

export interface GitHubConfig {
  /** REST API base, no trailing slash. */
  apiUrl: string;
  /** Web and git base, no trailing slash. */
  webUrl: string;
}

export function github(env: Env = process.env): GitHubConfig {
  return {
    apiUrl: baseUrl(env, "RADOUB_GITHUB_API_URL", "https://api.github.com", false),
    webUrl: baseUrl(env, "RADOUB_GITHUB_URL", "https://github.com", true),
  };
}

export function appId(env: Env = process.env): string {
  return need(env, "RADOUB_GITHUB_APP_ID");
}

export function appSlug(env: Env = process.env): string {
  const value = need(env, "RADOUB_GITHUB_APP_SLUG");
  if (!NAME.test(value)) throw new Error("RADOUB_GITHUB_APP_SLUG must be the App's slug.");
  return value;
}

export function appPrivateKey(env: Env = process.env): string {
  return readFileSync(need(env, "RADOUB_GITHUB_APP_PRIVATE_KEY_PATH"), "utf8").trim();
}

/** The login GitHub shows as the actor of the App's pushes. */
export function botLogin(env: Env = process.env): string {
  return `${appSlug(env)}[bot]`;
}

export function botIdentity(env: Env = process.env): { name: string; email: string } {
  const name = botLogin(env);
  const email = env.RADOUB_BOT_EMAIL?.trim() || `${name}@users.noreply.github.com`;
  if (!/^[A-Za-z0-9._+\[\]-]+@[A-Za-z0-9.-]+$/.test(email)) throw new Error("RADOUB_BOT_EMAIL must be a plain email address.");
  return { name, email };
}

export const USER_AGENT = "radoub";

export interface PollConfig {
  /** How far back each poll looks for completed runs. */
  lookbackMs: number;
  /** The furthest an outage may extend the lookback. */
  maxLookbackMs: number;
  /** A dispatched run with no report after this long gets a host-written error report. */
  runDeadlineMs: number;
  /** The most runs under investigation at once; further red runs wait for the next poll. */
  maxInFlight: number;
  /** A pushed fix whose CI result has not arrived after this long is reported as CI_RESULT_MISSING. */
  ciDeadlineMs: number;
}

/** The most fix commits the agent pushes to one branch in 24 hours, across all runs on it. */
export function maxFixesPerBranchPerDay(env: Env = process.env): number {
  return int(env, "RADOUB_MAX_FIXES_PER_BRANCH_PER_DAY", 3, 1, 50);
}

/** Probe backoff during an outage: first wait, and the cap it doubles up to. */
export function probeTiming(env: Env = process.env): { baseMs: number; maxMs: number } {
  const baseMs = int(env, "RADOUB_PROBE_BASE_SECONDS", 1800, 1, 86_400) * 1000;
  return { baseMs, maxMs: Math.max(baseMs, int(env, "RADOUB_PROBE_MAX_SECONDS", 21_600, 1, 7 * 86_400) * 1000) };
}

/**
 * Whether radoub may rerun the failed jobs of a run that has only cancelled jobs or jobs with no
 * log (a lost runner). Off unless RADOUB_RERUN_CANCELLED=1: it needs the GitHub App permission
 * actions:write, which a read-only install does not have (`npm run doctor` says which it has).
 */
export function rerunCancelledEnabled(env: Env = process.env): boolean {
  const raw = env.RADOUB_RERUN_CANCELLED?.trim();
  if (!raw || raw === "0") return false;
  if (raw === "1") return true;
  throw new Error("RADOUB_RERUN_CANCELLED must be 0 or 1.");
}

/**
 * The most output tokens of one model probe (an outage probe sent when no red run is waiting).
 * 0 turns model probes off: then an outage stays open until a red run can be the probe.
 */
export function modelProbeMaxTokens(env: Env = process.env): number {
  return int(env, "RADOUB_PROBE_MAX_TOKENS", 16, 0, 64);
}

export function poll(env: Env = process.env): PollConfig {
  return {
    lookbackMs: int(env, "RADOUB_LOOKBACK_MINUTES", 120, 5, 7 * 24 * 60) * 60_000,
    maxLookbackMs: int(env, "RADOUB_MAX_LOOKBACK_HOURS", 72, 1, 30 * 24) * 3_600_000,
    runDeadlineMs: int(env, "RADOUB_RUN_DEADLINE_MINUTES", 180, 5, 7 * 24 * 60) * 60_000,
    maxInFlight: int(env, "RADOUB_MAX_IN_FLIGHT", 3, 1, 50),
    ciDeadlineMs: int(env, "RADOUB_CI_DEADLINE_MINUTES", 180, 10, 7 * 24 * 60) * 60_000,
  };
}

// --- macOS guests on the xnulinux VM (see lib/sandbox-xnu.ts) ---

export interface XnuConfig {
  /** Compute API URL of the VM: <base>/projects/<p>/zones/<z>/instances/<name>. */
  instanceUrl: string;
  /** OAuth token endpoint the service-account JWT is exchanged at. */
  tokenUrl: string;
  /** Service-account key (JSON) allowed to get, start and stop that VM only. */
  keyPath: string;
  /** How radoub reaches the helper on the VM: over SSH, or (test mode only) a local command. */
  transport:
    | { kind: "ssh"; user: string; keyPath: string; knownHostsPath: string; hostKeyAlias: string }
    | { kind: "local"; command: string[] };
  /** The VM is stopped after this long with no guest. 0: as soon as the last guest ends. */
  idleMs: number;
  /** Guests at once on the VM; a further macOS run waits for a slot, then falls back. */
  maxGuests: number;
  /** How long a macOS run waits for a guest slot before it falls back to the Linux sandbox. */
  slotWaitMs: number;
  /** A guest with no command for this long is torn down (a stuck or forgotten session). */
  guestIdleMs: number;
}

const GCP_ID = /^[a-z][a-z0-9-]{0,62}$/;

/**
 * Parses RADOUB_XNU_*. Returns undefined when RADOUB_XNU_INSTANCE is unset: no macOS guests, every
 * run uses the Linux sandbox as before.
 */
export function xnuConfig(env: Env = process.env): XnuConfig | undefined {
  const instance = env.RADOUB_XNU_INSTANCE?.trim();
  if (!instance) return undefined;
  const parts = /^([a-z][a-z0-9-]{4,61}[a-z0-9])\/([a-z]+-[a-z]+\d+-[a-z])\/([a-z][a-z0-9-]{0,62})$/.exec(instance);
  if (!parts) throw new Error("RADOUB_XNU_INSTANCE must be <project>/<zone>/<instance>, e.g. my-project/us-central1-a/my-vm.");
  const [, project, zone, name] = parts;
  if (!GCP_ID.test(name!)) throw new Error("RADOUB_XNU_INSTANCE has a bad instance name.");
  const computeBase = baseUrl(env, "RADOUB_XNU_COMPUTE_URL", "https://compute.googleapis.com/compute/v1", false);
  const tokenUrl = baseUrl(env, "RADOUB_XNU_TOKEN_URL", "https://oauth2.googleapis.com/token", false);
  const helper = env.RADOUB_XNU_HELPER?.trim();
  let transport: XnuConfig["transport"];
  if (helper) {
    // A local stand-in for the VM-side helper: it runs on this host, so tests only.
    if (!testMode(env)) throw new Error("RADOUB_XNU_HELPER is a test stand-in and needs RADOUB_TEST_MODE=1.");
    transport = { kind: "local", command: helper.split(/\s+/) };
  } else {
    const user = env.RADOUB_XNU_SSH_USER?.trim() || "george";
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error("RADOUB_XNU_SSH_USER must be a Unix user name.");
    const alias = env.RADOUB_XNU_HOST_KEY_ALIAS?.trim() || "xnu-runner";
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(alias)) throw new Error("RADOUB_XNU_HOST_KEY_ALIAS must be a plain host alias.");
    transport = { kind: "ssh", user, keyPath: need(env, "RADOUB_XNU_SSH_KEY_PATH"), knownHostsPath: need(env, "RADOUB_XNU_KNOWN_HOSTS_PATH"), hostKeyAlias: alias };
  }
  return {
    instanceUrl: `${computeBase}/projects/${project}/zones/${zone}/instances/${name}`,
    tokenUrl,
    keyPath: need(env, "RADOUB_XNU_GCP_KEY_PATH"),
    transport,
    idleMs: int(env, "RADOUB_XNU_IDLE_MINUTES", 15, 0, 24 * 60) * 60_000,
    maxGuests: int(env, "RADOUB_XNU_MAX_GUESTS", 1, 1, 8),
    slotWaitMs: int(env, "RADOUB_XNU_SLOT_WAIT_MINUTES", 20, 0, 24 * 60) * 60_000,
    guestIdleMs: int(env, "RADOUB_XNU_GUEST_IDLE_MINUTES", 60, 5, 24 * 60) * 60_000,
  };
}

/** How long a session's sandbox keeps running between turns before eve stops it (eve's default: 300). */
export function sandboxIdleMs(env: Env = process.env): number {
  return int(env, "RADOUB_SANDBOX_IDLE_SECONDS", 300, testMode(env) ? 1 : 30, 24 * 3600) * 1000;
}
