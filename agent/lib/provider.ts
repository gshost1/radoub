// Builds the model for one session from the settings. Kept apart from agent.ts so a test can send
// a real request through it to a local server and check what goes over the wire.
//
// Every shape goes through observedFetch: it aborts a request the provider leaves hanging (eve
// then sees a failed model call), and records each answer's HTTP status for the outage breaker.
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGateway } from "@ai-sdk/gateway";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

import { applyBodyOverrides, requestHeaders, userAgent, type ModelConfig } from "./model.ts";
import { observedFetch } from "./observe.ts";

/** A fetch that sets `required` headers and a user agent naming the client, on every call. */
function withHeaders(required: Record<string, string>, own: { headers: Record<string, string> }): typeof fetch {
  // The last word on headers, below the SDK: whatever kind of call this is (a turn, a retry, a
  // summary), it carries these headers.
  return (input, init) => {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(required)) headers.set(name, value);
    headers.set("user-agent", userAgent(own, headers.get("user-agent")));
    return fetch(input, { ...init, headers });
  };
}

/** The model instance for the configured provider. */
export function buildModel(config: ModelConfig, sessionId: string) {
  if (config.anthropic) {
    const { anthropic } = config;
    const provider = createAnthropic({
      baseURL: anthropic.baseUrl,
      // Unset falls back to ANTHROPIC_API_KEY inside the SDK.
      ...(anthropic.apiKey ? { apiKey: anthropic.apiKey } : {}),
      headers: anthropic.headers,
      // The SDK already sends the configured headers, merged with its own (anthropic-beta is a list
      // the SDK adds to); setting them again below it would replace that merged value.
      fetch: observedFetch(sessionId, config.timeoutMs, withHeaders({}, anthropic)),
    });
    // Provider name "anthropic.messages": eve recognizes it and places the cache breakpoints.
    return provider(config.model);
  }
  if (config.gateway) {
    const { gateway } = config;
    const provider = createGateway({
      baseURL: gateway.baseUrl,
      // Unset falls back to AI_GATEWAY_API_KEY, then the Vercel OIDC token, inside the SDK.
      ...(gateway.apiKey ? { apiKey: gateway.apiKey } : {}),
      headers: gateway.headers,
      fetch: observedFetch(sessionId, config.timeoutMs, withHeaders({}, gateway)),
    });
    return provider(config.model);
  }
  const endpoint = config.endpoint!;
  const required = requestHeaders(endpoint, sessionId);
  const provider = createOpenAICompatible({
    name: endpoint.provider,
    baseURL: endpoint.baseUrl,
    apiKey: endpoint.apiKey,
    headers: required,
    includeUsage: true,
    fetch: observedFetch(sessionId, config.timeoutMs, withHeaders(required, endpoint)),
    transformRequestBody: (body) => applyBodyOverrides(body, endpoint.body),
  });
  return provider(config.model);
}

/** eve's per-model options: the Anthropic cache lifetime, when it is not eve's 5-minute default. */
export function modelOptions(config: ModelConfig) {
  const ttl = config.anthropic?.cacheTtl;
  return ttl && ttl !== "5m" ? { promptCache: { anthropic: { ttl } } } : undefined;
}
