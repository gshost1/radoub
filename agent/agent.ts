import { readFileSync } from "node:fs";

import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent, defineDynamic } from "eve";

import { applyBodyOverrides, parseModelConfig, requestHeaders, type ModelConfig } from "./lib/model.ts";
import { observedFetch } from "./lib/observe.ts";

let cached: ModelConfig | undefined;

function modelConfig(): ModelConfig {
  cached ??= parseModelConfig(process.env, (path) => readFileSync(path, "utf8"));
  return cached;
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
      // Aborts a request the provider leaves hanging (eve then sees a failed model call), and
      // records each answer's HTTP status for the outage breaker.
      fetch: observedFetch(ctx.session.id, config.timeoutMs),
      transformRequestBody: (body) => applyBodyOverrides(body, endpoint.body),
    });
    return { model: provider(config.model), ...selection };
  }),
  // Compact well below the window so the context resent on every call stays small.
  compaction: { threshold: 0.6 },
});
