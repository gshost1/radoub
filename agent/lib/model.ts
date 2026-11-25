// Model provider settings, read from the environment. Pure, so it is unit-tested.
//
// Two shapes:
//   - RADOUB_MODEL_BASE_URL set: an OpenAI-compatible endpoint, called directly.
//   - not set: RADOUB_MODEL is an AI Gateway model id.

type Env = Record<string, string | undefined>;

export const REASONING = ["provider-default", "none", "minimal", "low", "medium", "high", "xhigh"] as const;
export type Reasoning = (typeof REASONING)[number];

export interface ModelConfig {
  /** Model id sent to the provider. */
  model: string;
  /** Set for an OpenAI-compatible endpoint; unset for the gateway. */
  endpoint?: {
    provider: string;
    baseUrl: string;
    apiKey?: string;
    /** Sent on every request. */
    headers: Record<string, string>;
    /** Header that carries one stable id per session, for providers that route or cache by it. */
    sessionHeader?: string;
    sessionPrefix: string;
    /** Merged into every request body, over what the SDK built. `null` removes a field. */
    body: Record<string, unknown>;
  };
  /** Left unset to send no reasoning setting at all. */
  reasoning?: Reasoning;
  contextTokens: number;
  /** Aborts a model request that has not finished after this long. */
  timeoutMs: number;
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

function jsonObject(env: Env, name: string): Record<string, unknown> {
  const raw = env[name]?.trim();
  if (!raw) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${name} must be a JSON object.`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`);
  return value;
}

/** `readKey` reads the key file; it is a parameter so this function stays pure. */
export function parseModelConfig(env: Env, readKey: (path: string) => string): ModelConfig {
  const model = env.RADOUB_MODEL?.trim();
  if (!model) throw new Error("RADOUB_MODEL is not set. See deploy/settings.example.");

  const reasoningRaw = env.RADOUB_MODEL_REASONING?.trim();
  if (reasoningRaw && !REASONING.includes(reasoningRaw as Reasoning)) {
    throw new Error(`RADOUB_MODEL_REASONING must be one of: ${REASONING.join(", ")}.`);
  }
  const common = {
    model,
    reasoning: reasoningRaw as Reasoning | undefined,
    contextTokens: positiveInt(env, "RADOUB_MODEL_CONTEXT_TOKENS", 256_000),
    timeoutMs: positiveInt(env, "RADOUB_MODEL_TIMEOUT_SECONDS", 300) * 1000,
  };

  const baseUrl = env.RADOUB_MODEL_BASE_URL?.trim().replace(/\/+$/, "");
  if (!baseUrl) return common;
  // The API key travels to this host. Plain http is for a local test server only.
  const local = env.RADOUB_TEST_MODE === "1" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(baseUrl);
  if (!baseUrl.startsWith("https://") && !local) throw new Error("RADOUB_MODEL_BASE_URL must be an https URL.");

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(jsonObject(env, "RADOUB_MODEL_HEADERS"))) {
    if (!HEADER_NAME.test(name) || typeof value !== "string") {
      throw new Error("RADOUB_MODEL_HEADERS must map header names to strings.");
    }
    headers[name.toLowerCase()] = value;
  }
  const sessionHeader = env.RADOUB_MODEL_SESSION_HEADER?.trim().toLowerCase() || undefined;
  if (sessionHeader && !HEADER_NAME.test(sessionHeader)) {
    throw new Error("RADOUB_MODEL_SESSION_HEADER must be a header name.");
  }

  const keyPath = env.RADOUB_MODEL_API_KEY_PATH?.trim();
  const apiKey = env.RADOUB_MODEL_API_KEY?.trim() || (keyPath ? readKey(keyPath).trim() : "") || undefined;

  return {
    ...common,
    endpoint: {
      provider: env.RADOUB_MODEL_PROVIDER?.trim() || "openai-compatible",
      baseUrl,
      apiKey,
      headers,
      sessionHeader,
      sessionPrefix: env.RADOUB_MODEL_SESSION_PREFIX ?? "",
      body: jsonObject(env, "RADOUB_MODEL_BODY"),
    },
  };
}

/** The per-session routing id: stable for the whole session, safe as a header value. */
export function sessionRoutingId(prefix: string, sessionId: string): string {
  return `${prefix}${sessionId.replace(/[^A-Za-z0-9_-]/g, "")}`;
}

/** Headers for one session's requests. */
export function requestHeaders(endpoint: NonNullable<ModelConfig["endpoint"]>, sessionId: string): Record<string, string> {
  if (!endpoint.sessionHeader) return { ...endpoint.headers };
  return { ...endpoint.headers, [endpoint.sessionHeader]: sessionRoutingId(endpoint.sessionPrefix, sessionId) };
}

/** The client name to lead the user agent with, so the provider sees more than a bare SDK string. */
export function userAgent(endpoint: NonNullable<ModelConfig["endpoint"]>, sdk: string | null): string {
  const own = endpoint.headers["user-agent"] ?? "radoub";
  return sdk && !sdk.startsWith(own) ? `${own} ${sdk}` : own;
}

/** Applies RADOUB_MODEL_BODY to the body the SDK built. A `null` value removes the field. */
export function applyBodyOverrides(body: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  const out = { ...body };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete out[key];
    else out[key] = value;
  }
  return out;
}
