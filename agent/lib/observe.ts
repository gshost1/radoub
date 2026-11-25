// What radoub itself saw of the provider's HTTP answers. eve's failure events carry a code and a
// message but not the HTTP status, and the breaker needs the status to tell "credential refused"
// from "provider down". The model's fetch wrapper records it here, per session.
const SEEN = Symbol.for("radoub.model.seen");

export interface Seen {
  status?: number;
  /** Start of the error body, or the network error's message. */
  detail?: string;
  at: number;
}

function table(): Map<string, Seen> {
  const shared = globalThis as unknown as Record<symbol, Map<string, Seen> | undefined>;
  return (shared[SEEN] ??= new Map());
}

export function recordSeen(sessionId: string, seen: Seen): void {
  const all = table();
  all.set(sessionId, seen);
  // Sessions end; keep the table small.
  if (all.size > 500) {
    const oldest = [...all.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 250);
    for (const [key] of oldest) all.delete(key);
  }
}

/** The last answer seen for this session, if it is recent enough to belong to the failure at hand. */
export function lastSeen(sessionId: string, now = Date.now(), maxAgeMs = 10 * 60_000): Seen | undefined {
  const seen = table().get(sessionId);
  return seen && now - seen.at <= maxAgeMs ? seen : undefined;
}

/** A fetch that records each answer's status for `sessionId` and aborts after `timeoutMs`. */
export function observedFetch(sessionId: string, timeoutMs: number, inner: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await inner(input, { ...init, signal });
    } catch (error) {
      recordSeen(sessionId, { detail: String((error as Error)?.message ?? error).slice(0, 300), at: Date.now() });
      throw error;
    }
    if (response.ok) {
      recordSeen(sessionId, { status: response.status, at: Date.now() });
      return response;
    }
    let detail: string | undefined;
    try {
      detail = (await response.clone().text()).slice(0, 300);
    } catch {
      // The status is what matters.
    }
    recordSeen(sessionId, { status: response.status, detail, at: Date.now() });
    return response;
  };
}
