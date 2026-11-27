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

export function poll(env: Env = process.env): PollConfig {
  return {
    lookbackMs: int(env, "RADOUB_LOOKBACK_MINUTES", 120, 5, 7 * 24 * 60) * 60_000,
    maxLookbackMs: int(env, "RADOUB_MAX_LOOKBACK_HOURS", 72, 1, 30 * 24) * 3_600_000,
    runDeadlineMs: int(env, "RADOUB_RUN_DEADLINE_MINUTES", 180, 5, 7 * 24 * 60) * 60_000,
    maxInFlight: int(env, "RADOUB_MAX_IN_FLIGHT", 3, 1, 50),
    ciDeadlineMs: int(env, "RADOUB_CI_DEADLINE_MINUTES", 180, 10, 7 * 24 * 60) * 60_000,
  };
}
