import { readFileSync } from "node:fs";

import { defineAgent, defineDynamic } from "eve";

import { parseModelConfig, type ModelConfig } from "./lib/model.ts";
import { buildModel, modelOptions } from "./lib/provider.ts";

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
      ...(modelOptions(config) ? { modelOptions: modelOptions(config) } : {}),
    };
    return { model: buildModel(config, ctx.session.id), ...selection };
  }),
  // Compact well below the window so the context resent on every call stays small.
  compaction: { threshold: 0.6 },
});
