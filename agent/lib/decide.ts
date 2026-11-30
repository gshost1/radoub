// Deciding a held fix: the one code path behind POST /ci/approve. The Slack buttons, `npm run held`
// and deploy/approve.sh all reach it through that route, so each gets the same checks: loopback
// only, the operator token (compared in constant time), the held patch named, one decision per
// request.
import { timingSafeEqual } from "node:crypto";

import { loadState, updateState } from "./state.ts";

type Env = Record<string, string | undefined>;

/** A claimed decision that never settled (the process died mid-answer) may be taken again after this. */
export const CLAIM_TTL_MS = 5 * 60_000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
// A proxy or tunnel in front of eve adds one of these. Its requests come from loopback too, so the
// socket alone does not tell; these headers and the Host do.
const FORWARDED = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "cf-connecting-ip", "true-client-ip"];

/** True when the request was sent to radoub's loopback address directly, not through a proxy. */
export function fromLoopback(request: Request): boolean {
  if (FORWARDED.some((h) => request.headers.has(h))) return false;
  const host = request.headers.get("host") ?? new URL(request.url).host;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  return LOOPBACK_HOSTS.has(name.toLowerCase());
}

/** Constant-time check of `Authorization: Bearer <token>`. */
export function tokenMatches(request: Request, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export interface Answer {
  interactionId: string;
  optionId: "approve" | "deny";
  text?: string;
}

/**
 * Decides the held fix of a run, from the body of POST /ci/approve. `respond` hands the answer to
 * the run's session. A request is decided at most once: the first caller claims it before
 * answering, any later caller is refused until that answer fails (and the claim is dropped).
 */
export async function decideHeld(input: unknown, respond: (address: string, answer: Answer) => Promise<void>, now = new Date()): Promise<Response> {
  const body = (input && typeof input === "object" ? input : {}) as { run?: unknown; decision?: unknown; note?: unknown; patch?: unknown; by?: unknown };
  const { run: address, decision, note, patch } = body;
  if (typeof address !== "string" || (decision !== "approve" && decision !== "deny") || (note !== undefined && typeof note !== "string")) {
    return new Response("need run, decision (approve or deny), optional note", { status: 400 });
  }
  const run = loadState().runs[address];
  if (!run?.approval) return new Response("no fix is held for that run", { status: 404 });
  // The decision names the patch it is for, as shown in the report.
  const held = run.approval.patchSha256 ?? "";
  if (typeof patch !== "string" || patch.length < 12 || !held.startsWith(patch.toLowerCase())) {
    return new Response("need patch: the start of the held patch's SHA-256, as shown in the report", { status: 409 });
  }
  // Who decided, as the caller names them (the Slack route passes the clicker's user id).
  const by = typeof body.by === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(body.by) ? body.by : undefined;
  const interactionId = run.approval.interactionId;
  const claimedAt = now.toISOString();
  // undefined: refused; otherwise whether this call recorded the decider (so a rollback removes only its own).
  const claimed = await updateState((s) => {
    const a = s.runs[address]?.approval;
    if (a?.interactionId !== interactionId) return undefined;
    // An answer the session took is final, however long it takes to settle.
    if (a.answeredAt) return undefined;
    // A claim whose answer never returned (the process died mid-answer) may be taken again after the TTL.
    if (a.claimedAt && now.getTime() - Date.parse(a.claimedAt) < CLAIM_TTL_MS) return undefined;
    a.claimedAt = claimedAt;
    // The first decider is recorded; a later caller does not overwrite it.
    const named = Boolean(by && !a.decidedBy);
    if (named) a.decidedBy = by;
    return { named };
  });
  if (!claimed) return new Response("already decided: this held fix has an answer", { status: 409 });
  const answer: Answer = { interactionId, optionId: decision, ...(note ? { text: note.slice(0, 500) } : {}) };
  try {
    await respond(address, answer);
  } catch (error) {
    console.error("approval answer failed", address, error);
    await updateState((s) => {
      const a = s.runs[address]?.approval;
      if (a?.interactionId === interactionId && a.claimedAt === claimedAt) {
        delete a.claimedAt;
        if (claimed.named && a.decidedBy === by) delete a.decidedBy;
      }
    });
    return new Response("the session did not accept the answer", { status: 409 });
  }
  await updateState((s) => {
    const a = s.runs[address]?.approval;
    if (a?.interactionId === interactionId) a.answeredAt = new Date().toISOString();
  });
  console.error("operator decision", address, decision, by ?? "");
  return Response.json({ run: address, decision }, { status: 202 });
}

/** The operator route on loopback, where eve listens. */
export function operatorUrl(env: Env = process.env): string {
  const port = Number(env.PORT);
  return `http://127.0.0.1:${Number.isInteger(port) && port > 0 && port < 65536 ? port : 3000}/ci/approve`;
}

/**
 * Sends a decision to /ci/approve with the operator token. Returns whether it was taken and what
 * to tell the person. Used by the Slack buttons and by `npm run held`.
 */
export async function postDecision(
  request: { run: string; decision: "approve" | "deny"; patch: string; by?: string; note?: string },
  token: string,
  fetchImpl: typeof fetch = fetch,
  env: Env = process.env,
): Promise<{ ok: boolean; status: number; message: string }> {
  let response: Response;
  try {
    response = await fetchImpl(operatorUrl(env), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const timedOut = (error as Error).name === "TimeoutError" || (error as Error).name === "AbortError";
    return {
      ok: false,
      status: 0,
      message: timedOut ? "No answer within 15 s: the decision may or may not have been taken. Check the held list or /ci/status before trying again." : `radoub is not answering on loopback (${(error as Error).message}).`,
    };
  }
  const status = response.status;
  if (status === 202) return { ok: true, status, message: request.decision === "approve" ? "Approved. radoub pushes the fix now." : "Denied. radoub pushes nothing and writes its report." };
  const why = (await response.text().catch(() => "")).slice(0, 200);
  if (status === 404) return { ok: false, status, message: "Nothing is held for that run any more (already decided, or the run ended)." };
  if (status === 409) return { ok: false, status, message: `Not taken: ${why || "the held patch changed"}. Look at the newest card for this run.` };
  return { ok: false, status, message: `Not taken (HTTP ${status}${why ? `: ${why}` : ""}).` };
}
