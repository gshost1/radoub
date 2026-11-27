// Model provider settings, read from the environment. Pure, so it is unit-tested.
//
// Three shapes, picked by RADOUB_MODEL_PROVIDER:
//   - `anthropic`: Anthropic's Messages API, called directly. eve places prompt-cache breakpoints.
//   - `gateway`, or unset with no RADOUB_MODEL_BASE_URL: RADOUB_MODEL is an AI Gateway model id.
//   - anything else, with RADOUB_MODEL_BASE_URL: an OpenAI-compatible endpoint, called directly.

type Env = Record<string, string | undefined>;

export const REASONING = ["provider-default", "none", "minimal", "low", "medium", "high", "xhigh"] as const;
export type Reasoning = (typeof REASONING)[number];

export const PROMPT_CACHE_TTLS = ["5m", "1h"] as const;
export type PromptCacheTtl = (typeof PROMPT_CACHE_TTLS)[number];

export type ModelKind = "anthropic" | "gateway" | "openai-compatible";

export const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
export const GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh/v4/ai";

export interface ModelConfig {
  /** Model id sent to the provider. */
  model: string;
  kind: ModelKind;
  /** Anthropic's Messages API. Set when `kind` is `anthropic`. */
  anthropic?: {
    baseUrl: string;
    /** Unset: the SDK falls back to ANTHROPIC_API_KEY. */
    apiKey?: string;
    headers: Record<string, string>;
    /** Lifetime of each prompt-cache breakpoint eve places. */
    cacheTtl: PromptCacheTtl;
  };
  /** The Vercel AI Gateway. Set when `kind` is `gateway`. */
  gateway?: {
    baseUrl: string;
    /** Unset: the SDK falls back to AI_GATEWAY_API_KEY, then the Vercel OIDC token. */
    apiKey?: string;
    headers: Record<string, string>;
  };
  /** Set for an OpenAI-compatible endpoint (`kind` is `openai-compatible`). */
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
  /** Aborts a model request whose answer stalls this long: no headers, or no new bytes of the body. */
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

/** A base URL the API key may travel to: https, or plain http to a local test server in test mode. */
function keyedBaseUrl(env: Env, raw: string): string {
  const baseUrl = raw.trim().replace(/\/+$/, "");
  const local = env.RADOUB_TEST_MODE === "1" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(baseUrl);
  if (!baseUrl.startsWith("https://") && !local) throw new Error("RADOUB_MODEL_BASE_URL must be an https URL.");
  return baseUrl;
}

/**
 * The base URL for a provider with a home of its own. Another host is refused unless the operator
 * says it is a proxy they trust: a RADOUB_MODEL_BASE_URL left over from an earlier provider would
 * otherwise send this provider's key to that host.
 */
function ownBaseUrl(env: Env, raw: string | undefined, home: string, kind: ModelKind): string {
  if (!raw) return home;
  const url = keyedBaseUrl(env, raw);
  const local = env.RADOUB_TEST_MODE === "1" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(url);
  if (local || new URL(url).host === new URL(home).host || env.RADOUB_MODEL_BASE_URL_PROXY === "1") return url;
  throw new Error(
    `RADOUB_MODEL_BASE_URL (${new URL(url).host}) is not ${new URL(home).host}, the home of ${kind}. Remove it, or set RADOUB_MODEL_BASE_URL_PROXY=1 if it is a proxy you trust with the key.`,
  );
}

function extraHeaders(env: Env): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(jsonObject(env, "RADOUB_MODEL_HEADERS"))) {
    if (!HEADER_NAME.test(name) || typeof value !== "string") {
      throw new Error("RADOUB_MODEL_HEADERS must map header names to strings.");
    }
    headers[name.toLowerCase()] = value;
  }
  return headers;
}

/** Settings that only an OpenAI-compatible endpoint uses; refused elsewhere so none is silently ignored. */
const OPENAI_COMPATIBLE_ONLY = ["RADOUB_MODEL_SESSION_HEADER", "RADOUB_MODEL_SESSION_PREFIX", "RADOUB_MODEL_BODY"] as const;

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

  const keyPath = env.RADOUB_MODEL_API_KEY_PATH?.trim();
  const apiKey = env.RADOUB_MODEL_API_KEY?.trim() || (keyPath ? readKey(keyPath).trim() : "") || undefined;
  const rawBaseUrl = env.RADOUB_MODEL_BASE_URL?.trim();
  const provider = env.RADOUB_MODEL_PROVIDER?.trim() || undefined;
  const kind: ModelKind =
    provider?.toLowerCase() === "anthropic" ? "anthropic" : provider?.toLowerCase() === "gateway" || (!provider && !rawBaseUrl) ? "gateway" : "openai-compatible";

  const ttlRaw = env.RADOUB_MODEL_PROMPT_CACHE_TTL?.trim();
  if (ttlRaw && !PROMPT_CACHE_TTLS.includes(ttlRaw as PromptCacheTtl)) {
    throw new Error(`RADOUB_MODEL_PROMPT_CACHE_TTL must be one of: ${PROMPT_CACHE_TTLS.join(", ")}.`);
  }
  if (ttlRaw && kind !== "anthropic") {
    throw new Error("RADOUB_MODEL_PROMPT_CACHE_TTL applies to RADOUB_MODEL_PROVIDER=anthropic only (the gateway caches by itself).");
  }
  if (kind !== "openai-compatible") {
    const stray = OPENAI_COMPATIBLE_ONLY.filter((name) => env[name]?.trim());
    if (stray.length) throw new Error(`${stray.join(", ")} apply to an OpenAI-compatible endpoint only, not to ${kind}.`);
  }

  if (kind === "anthropic") {
    if (model.includes("/")) throw new Error(`RADOUB_MODEL for anthropic is a bare Anthropic model id (e.g. claude-sonnet-5-5), not "${model}".`);
    return {
      ...common,
      kind,
      anthropic: {
        baseUrl: ownBaseUrl(env, rawBaseUrl, ANTHROPIC_BASE_URL, kind),
        apiKey,
        headers: extraHeaders(env),
        cacheTtl: (ttlRaw as PromptCacheTtl | undefined) ?? "5m",
      },
    };
  }
  if (kind === "gateway") {
    if (!model.includes("/")) throw new Error(`RADOUB_MODEL for the AI Gateway is a "creator/model" id (e.g. anthropic/claude-sonnet-5-5), not "${model}".`);
    return {
      ...common,
      kind,
      gateway: { baseUrl: ownBaseUrl(env, rawBaseUrl, GATEWAY_BASE_URL, kind), apiKey, headers: extraHeaders(env) },
    };
  }

  if (!rawBaseUrl) throw new Error(`RADOUB_MODEL_BASE_URL is required for RADOUB_MODEL_PROVIDER=${provider}.`);
  const baseUrl = keyedBaseUrl(env, rawBaseUrl);
  const sessionHeader = env.RADOUB_MODEL_SESSION_HEADER?.trim().toLowerCase() || undefined;
  if (sessionHeader && !HEADER_NAME.test(sessionHeader)) {
    throw new Error("RADOUB_MODEL_SESSION_HEADER must be a header name.");
  }

  return {
    ...common,
    kind,
    endpoint: {
      provider: provider || "openai-compatible",
      baseUrl,
      apiKey,
      headers: extraHeaders(env),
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
export function userAgent(endpoint: { headers: Record<string, string> }, sdk: string | null): string {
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
