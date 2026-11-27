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

/**
 * A fetch that records each answer's status for `sessionId`, and aborts a request whose answer
 * stalls: no response headers within `timeoutMs`, or no new bytes of the body for `timeoutMs`.
 * An idle limit, not a total one: a long answer that keeps streaming (thinking, a big patch, the
 * provider's keep-alive pings) is never cut, and a stream that stops mid-answer still is.
 */
export function observedFetch(sessionId: string, timeoutMs: number, inner: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const stall = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let phase = "no response headers";
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const detail = `${phase} for ${Math.round(timeoutMs / 1000)} s; radoub aborted the request`;
        recordSeen(sessionId, { detail, at: Date.now() });
        stall.abort(new DOMException(detail, "TimeoutError"));
      }, timeoutMs);
      timer.unref?.();
    };
    const signal = init?.signal ? AbortSignal.any([init.signal, stall.signal]) : stall.signal;
    // The caller giving up ends the watch too.
    const stop = () => clearTimeout(timer);
    init?.signal?.addEventListener("abort", stop, { once: true });
    const done = () => {
      clearTimeout(timer);
      init?.signal?.removeEventListener("abort", stop);
    };
    arm();
    let response: Response;
    try {
      response = await inner(input, { ...init, signal });
    } catch (error) {
      done();
      recordSeen(sessionId, { detail: String((error as Error)?.message ?? error).slice(0, 300), at: Date.now() });
      throw error;
    }
    if (!response.ok) {
      let detail: string | undefined;
      try {
        detail = (await response.clone().text()).slice(0, 300);
      } catch {
        // The status is what matters.
      }
      recordSeen(sessionId, { status: response.status, detail, at: Date.now() });
    } else {
      recordSeen(sessionId, { status: response.status, at: Date.now() });
    }
    if (!response.body) {
      done();
      return response;
    }
    // From here every chunk of the body restarts the clock.
    phase = "no new data in the answer";
    arm();
    // A reader that stops early, or a body that breaks, ends the watch too (`cancel`, which Node's
    // streams call but the DOM typings do not list): no stall is recorded over the status seen.
    const watcher: Transformer<Uint8Array, Uint8Array> & { cancel: () => void } = {
      transform(chunk, controller) {
        arm();
        controller.enqueue(chunk);
      },
      flush() {
        done();
      },
      cancel() {
        done();
      },
    };
    const watched = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(watcher));
    return new Response(watched, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
