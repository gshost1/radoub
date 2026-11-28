// The model probe: during an outage, when no red run is waiting to be let through, one tiny request
// (a few output tokens, no tools, no retries) through the same provider path as every turn,
// observedFetch included. Its answer decides whether the outage closes; see applyModelProbe.
import { readFileSync } from "node:fs";

import { generateText } from "ai";

import { parseModelConfig } from "./model.ts";
import { lastSeen } from "./observe.ts";
import { buildModel } from "./provider.ts";

/** The session id the probe's requests carry (routing header, observedFetch's record). */
export const PROBE_SESSION = "radoub-outage-probe";
const PROMPT = "Reply with the single word: ok";
/** The probe runs inside a poll tick (given up after 10 minutes): it never waits longer than this. */
export const PROBE_TIMEOUT_MS = 60_000;

export interface ModelProbeOutcome {
  ok: boolean;
  /** HTTP status of the provider's answer, when radoub saw one. */
  status?: number;
  /** Why it failed, trimmed. */
  message?: string;
  inputTokens?: number;
  outputTokens?: number;
}

export type ModelProbe = (maxTokens: number) => Promise<ModelProbeOutcome>;

/** Sends one model probe. Never throws: a failure is an outcome. */
export const sendModelProbe: ModelProbe = async (maxTokens) => {
  const started = Date.now();
  try {
    const config = parseModelConfig(process.env, (path) => readFileSync(path, "utf8"));
    const result = await generateText({
      model: buildModel({ ...config, timeoutMs: Math.min(config.timeoutMs, PROBE_TIMEOUT_MS) }, PROBE_SESSION),
      prompt: PROMPT,
      maxOutputTokens: maxTokens,
      // One request per probe: the backoff between probes is the retry.
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(Math.min(config.timeoutMs, PROBE_TIMEOUT_MS)),
    });
    return {
      ok: true,
      ...(result.usage.inputTokens !== undefined ? { inputTokens: result.usage.inputTokens } : {}),
      ...(result.usage.outputTokens !== undefined ? { outputTokens: result.usage.outputTokens } : {}),
    };
  } catch (error) {
    const seen = lastSeen(PROBE_SESSION);
    const fresh = seen && seen.at >= started ? seen : undefined;
    const status = fresh?.status ?? (error as { statusCode?: unknown }).statusCode;
    return {
      ok: false,
      ...(typeof status === "number" ? { status } : {}),
      message: String(fresh?.detail || (error as Error)?.message || error).slice(0, 1000),
    };
  }
};
