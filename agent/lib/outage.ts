// The outage breaker and the heartbeat, as pure functions over plain state. Unit-tested.
//
// Why it exists: a session that dies on a model call writes nothing, while the poll loop keeps
// running and keeps marking new runs as handled. The service then looks healthy for weeks. The
// breaker turns "the model is unreachable" into a state the poll obeys:
//   - open:   an auth failure (401/403), or several failed turns in a row with none completing
//   - while open: one alert report; the poll dispatches nothing and records nothing as handled
//   - probe:  after a backoff (30 min, doubling, capped at 6 h) exactly one run is let through; with
//             no red run waiting, a model probe instead (a few tokens, no tools; see lib/probe.ts)
//   - close:  the first completed turn or answered model probe; the poll then looks back to the
//             start of the outage

export interface Failure {
  /** eve's error code, or one of radoub's own (NO_REPORT, RUN_TIMED_OUT, ...). */
  code: string;
  /** HTTP status of the provider's answer, when radoub saw one. */
  status?: number;
  /** The upstream message, already trimmed. */
  message: string;
  at: string;
}

export interface Outage {
  since: string;
  kind: "auth" | "repeated-failures";
  failure: Failure;
  /** The report issue that announces the outage. */
  alertIssue?: number;
  /** The probe count the alert issue currently shows. */
  alertedProbes?: number;
  /** Probes sent so far. */
  probes: number;
  nextProbeAt: string;
  /** The run let through as the current probe, until its turn settles. */
  probeAddress?: string;
}

export interface Health {
  lastModelOkAt?: string;
  lastModelError?: Failure;
  lastDispatchAt?: string;
  lastPollAt?: string;
  lastPollError?: { at: string; message: string };
  /** Failed turns since the last completed one, across all sessions. */
  consecutiveFailures: number;
  /** The sessions those failures came from. */
  failingSessions?: string[];
  /** Set when an outage closes: the next full poll looks back to here, then clears it. */
  catchUpSince?: string;
  lastOutage?: { since: string; until: string; kind: Outage["kind"]; probes: number };
  /** A closed outage whose alert issue still has to be closed. */
  alertToClose?: { outage: Outage; until: string };
  /** The last model probe: a tiny request sent during an outage when no red run was waiting. */
  lastModelProbe?: { at: string; ok: boolean; status?: number; inputTokens?: number; outputTokens?: number };
}

export const FAILURES_TO_OPEN = 3;
export const PROBE_BASE_MS = 30 * 60_000;
export const PROBE_MAX_MS = 6 * 60 * 60_000;

export type FailureKind = "auth" | "model" | "other";

const MODEL_CODES = new Set(["MODEL_CALL_FAILED", "MODEL_CREDENTIAL_FAILED", "MODEL_CREATE_FAILED", "MODEL_PROBE_FAILED"]);

/** The probe address of a model probe, as opposed to a run let through as the probe. */
export const MODEL_PROBE_ADDRESS = "model-probe";

/**
 * Whether a model probe (a few tokens, no tools) can tell that this outage is over. Not for one
 * opened by rate limits: those depend on load, so a tiny request gets through while real turns
 * would still be refused. Such an outage keeps waiting for a run to be the probe.
 */
export function modelProbeMayClose(outage: Pick<Outage, "failure">): boolean {
  return outage.failure.status !== 429;
}

/**
 * auth:  the provider refuses the credential; retrying cannot help until someone fixes it.
 * model: the provider is failing or unreachable; it may recover by itself.
 * other: a problem with this one run (a request the provider rejects, a tool crash, a timeout).
 */
export function classify(failure: Pick<Failure, "code" | "status">): FailureKind {
  const { code, status } = failure;
  if (status === 401 || status === 403 || code === "MODEL_AUTHORIZATION_FAILED") return "auth";
  if (status !== undefined) {
    if (status === 408 || status === 429 || status >= 500) return "model";
    // 200 with a broken or cut stream.
    if (status >= 200 && status < 300) return MODEL_CODES.has(code) ? "model" : "other";
    // Any other 4xx is about the request (too long, filtered, malformed), not the provider's health.
    return "other";
  }
  return MODEL_CODES.has(code) ? "model" : "other";
}

export interface ProbeTiming {
  baseMs: number;
  maxMs: number;
}

export const DEFAULT_TIMING: ProbeTiming = { baseMs: PROBE_BASE_MS, maxMs: PROBE_MAX_MS };

/** The wait before the next probe, given how many have been sent. */
export function probeDelayMs(probesSent: number, timing: ProbeTiming = DEFAULT_TIMING): number {
  return Math.min(timing.baseMs * 2 ** Math.min(probesSent, 20), timing.maxMs);
}

export interface BreakerState {
  health: Health;
  outage?: Outage;
}

/** Records a failed turn or session. Returns true when this failure opened an outage. */
/**
 * `sessionId` matters for provider failures: one run that keeps failing (a prompt the provider
 * chokes on, a request that always times out) must not stop the agent for everyone. The breaker
 * opens on repeated failures only when they come from at least two sessions.
 */
export function recordFailure(state: BreakerState, failure: Failure, now: Date, timing: ProbeTiming = DEFAULT_TIMING, sessionId?: string): boolean {
  const kind = classify(failure);
  if (kind === "other") return false;
  state.health.lastModelError = failure;
  state.health.consecutiveFailures += 1;
  if (sessionId && !state.health.failingSessions?.includes(sessionId)) {
    state.health.failingSessions = [...(state.health.failingSessions ?? []), sessionId].slice(-20);
  }
  if (state.outage) {
    // A failed probe: free the slot so the next one can go after the backoff.
    delete state.outage.probeAddress;
    return false;
  }
  const sessions = state.health.failingSessions?.length ?? 0;
  if (kind !== "auth" && (state.health.consecutiveFailures < FAILURES_TO_OPEN || sessions < 2)) return false;
  state.outage = {
    since: now.toISOString(),
    kind: kind === "auth" ? "auth" : "repeated-failures",
    failure,
    probes: 0,
    nextProbeAt: new Date(now.getTime() + probeDelayMs(0, timing)).toISOString(),
  };
  return true;
}

/** Records a completed turn. Returns the outage it closed, if one was open. */
export function recordCompletedTurn(state: BreakerState, now: Date): Outage | undefined {
  state.health.consecutiveFailures = 0;
  delete state.health.failingSessions;
  state.health.lastModelOkAt = now.toISOString();
  const closed = state.outage;
  if (!closed) return undefined;
  delete state.outage;
  state.health.catchUpSince = closed.since;
  state.health.lastOutage = { since: closed.since, until: now.toISOString(), kind: closed.kind, probes: closed.probes };
  return closed;
}

export interface PollPlan {
  /** all: dispatch every new red run. probe: dispatch exactly one. hold: dispatch nothing. */
  mode: "all" | "probe" | "hold";
  /** Look for runs created at or after this time. */
  since: Date;
}

export function pollPlan(state: BreakerState, now: Date, cfg: { lookbackMs: number; maxLookbackMs: number }): PollPlan {
  const floor = now.getTime() - cfg.maxLookbackMs;
  const normal = now.getTime() - cfg.lookbackMs;
  const anchor = state.outage?.since ?? state.health.catchUpSince;
  // During and right after an outage: back to its start (minus the normal lookback), but capped.
  const since = anchor ? Math.max(Math.min(normal, Date.parse(anchor) - cfg.lookbackMs), floor) : normal;
  if (!state.outage) return { mode: "all", since: new Date(since) };
  // nextProbeAt moves forward when a probe is sent, so "due" also means the last probe had its time.
  const due = now.getTime() >= Date.parse(state.outage.nextProbeAt);
  return { mode: due ? "probe" : "hold", since: new Date(since) };
}

/** Records that `address` went out as the probe, and schedules the next one. */
export function probeSent(outage: Outage, address: string, now: Date, timing: ProbeTiming = DEFAULT_TIMING): void {
  outage.probes += 1;
  outage.probeAddress = address;
  outage.nextProbeAt = new Date(now.getTime() + probeDelayMs(outage.probes, timing)).toISOString();
}

/** After a poll that ran in mode "all" and finished: the catch-up window is no longer needed. */
export function pollFinished(state: BreakerState, plan: PollPlan, now: Date): void {
  state.health.lastPollAt = now.toISOString();
  delete state.health.lastPollError;
  if (plan.mode === "all") delete state.health.catchUpSince;
}
