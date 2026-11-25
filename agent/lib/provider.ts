// Builds the model for one session from the settings. Kept apart from agent.ts so a test can send
// a real request through it to a local server and check what goes over the wire.
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

import { applyBodyOverrides, requestHeaders, userAgent, type ModelConfig } from "./model.ts";
import { observedFetch } from "./observe.ts";

/** The model instance for an OpenAI-compatible endpoint, or the gateway model id. */
export function buildModel(config: ModelConfig, sessionId: string) {
  const { endpoint } = config;
  if (!endpoint) return config.model;
  const required = requestHeaders(endpoint, sessionId);
  // The last word on headers, below the SDK: whatever kind of call this is (a turn, a retry, a
  // summary), it carries the session's routing header and a user agent that names the client.
  const withHeaders: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(required)) headers.set(name, value);
    headers.set("user-agent", userAgent(endpoint, headers.get("user-agent")));
    return fetch(input, { ...init, headers });
  };
  const provider = createOpenAICompatible({
    name: endpoint.provider,
    baseURL: endpoint.baseUrl,
    apiKey: endpoint.apiKey,
    headers: required,
    includeUsage: true,
    // Aborts a request the provider leaves hanging (eve then sees a failed model call), and
    // records each answer's HTTP status for the outage breaker.
    fetch: observedFetch(sessionId, config.timeoutMs, withHeaders),
    transformRequestBody: (body) => applyBodyOverrides(body, endpoint.body),
  });
  return provider(config.model);
}
