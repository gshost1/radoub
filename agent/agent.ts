import { readFileSync } from "node:fs";

import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent, defineDynamic } from "eve";

import { applyBodyOverrides, parseModelConfig, requestHeaders, type ModelConfig } from "./lib/model.ts";

let cached: ModelConfig | undefined;

function modelConfig(): ModelConfig {
  cached ??= parseModelConfig(process.env, (path) => readFileSync(path, "utf8"));
  return cached;
}

/** Aborts a request that the provider leaves hanging; eve then sees a failed model call. */
function withTimeout(timeoutMs: number): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetch(input, { ...init, signal });
  };
}

export default defineAgent({
  // Dynamic so that each session sends its own routing header, and so that a missing or bad model
  // setting fails the turn with a clear error instead of failing the build.
  model: defineDynamic((ctx) => {
    const config = modelConfig();
    const selection = {
      modelContextWindowTokens: config.contextTokens,
      ...(config.reasoning ? { reasoning: config.reasoning } : {}),
    };
    const { endpoint } = config;
    if (!endpoint) return { model: config.model, ...selection };
    const provider = createOpenAICompatible({
      name: endpoint.provider,
      baseURL: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
      headers: requestHeaders(endpoint, ctx.session.id),
      includeUsage: true,
      fetch: withTimeout(config.timeoutMs),
      transformRequestBody: (body) => applyBodyOverrides(body, endpoint.body),
    });
    return { model: provider(config.model), ...selection };
  }),
  // Compact well below the window so the context resent on every call stays small.
  compaction: { threshold: 0.6 },
});
