// One session per failed run. The poll schedule sends live runs. The routes are for the operator:
//   GET  /ci/status   heartbeat: last model answer, last dispatch, outage state, kill switch
//   POST /ci/poll     run one poll tick now
//   POST /ci/dry-run  start an evaluation run on a past failure (pushes nothing, writes no issue)
//   POST /ci/approve  approve or deny a fix that is held for a person
// eve listens on loopback only. The POST routes also need the token in <state dir>/operator-token
// (mode 0600) and are rate limited. A dry run gets the same scope checks as a live run, because
// the run is read back from GitHub, not taken from the request.
import { timingSafeEqual } from "node:crypto";

import { defineChannel, GET, POST } from "eve/channels";

import { botLogin, isRepoName, owner } from "../lib/config.ts";
import type { WorkflowRunEvent } from "../lib/filter.ts";
import { gh } from "../lib/github.ts";
import { dryRunIntake, rememberSession } from "../lib/intake.ts";
import { flush, killSwitchOn, onCompleted, onFailed, toFailure } from "../lib/lifecycle.ts";
import { addUsage } from "../lib/ledger.ts";
import { lastSeen } from "../lib/observe.ts";
import { waitingForCi } from "../lib/ci-wait.ts";
import { operatorToken } from "../lib/operator.ts";
import { runPoll } from "../lib/poll.ts";
import { notifyRun } from "../lib/notify.ts";
import { findRunBySession, loadState, updateState } from "../lib/state.ts";
import { OPERATOR_AUTH } from "../tools/push_fix.ts";

const POSTS_PER_HOUR = 60;
const postTimes: number[] = [];

/** Checks the bearer token and the rate limit. Returns the refusal, or null to go on. */
function refuse(request: Request): Response | null {
  const expected = Buffer.from(`Bearer ${operatorToken()}`);
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return new Response("unauthorized", { status: 401 });
  const now = Date.now();
  while (postTimes.length && postTimes[0]! < now - 3_600_000) postTimes.shift();
  if (postTimes.length >= POSTS_PER_HOUR) return new Response("rate limited", { status: 429 });
  postTimes.push(now);
  return null;
}

export const SERVICE_AUTH = {
  authenticator: "github-poll",
  principalType: "service",
  principalId: "github-app",
  attributes: {},
} as const;

/** The heartbeat. No secrets, no report text: times, counts and the outage state. */
function status(): Record<string, unknown> {
  const state = loadState();
  const runs = Object.values(state.runs).filter((r) => !r.dryRun);
  const { alertToClose: _alert, ...health } = state.health;
  // The poll runs every minute. If it has not finished one for five, something holds it.
  const pollStale = health.lastPollAt !== undefined && Date.now() - Date.parse(health.lastPollAt) > 5 * 60_000;
  return {
    ok: !state.outage && !health.lastPollError && !pollStale,
    pollStale,
    now: new Date().toISOString(),
    killSwitch: killSwitchOn(),
    ...health,
    outage: state.outage
      ? {
          since: state.outage.since,
          kind: state.outage.kind,
          code: state.outage.failure.code,
          status: state.outage.failure.status ?? null,
          probes: state.outage.probes,
          nextProbeAt: state.outage.nextProbeAt,
        }
      : null,
    runs: {
      total: runs.length,
      inFlight: runs.filter((r) => !r.outcome && !r.reported && !r.pendingError).length,
      waitingForModel: runs.filter((r) => r.requeue).length,
      reportsOwed: runs.filter((r) => r.pendingError || (r.ciMissing && !r.ciMissing.reported)).length,
      waitingForCi: waitingForCi(state, new Date()).map((w) => ({ run: w.address, commit: w.sha.slice(0, 12), since: w.pushedAt, reportedMissing: w.noted })),
      heldForApproval: runs.filter((r) => r.approval).map((r) => ({ run: r.address, since: r.approval!.at, patch: r.approval!.patchSha256?.slice(0, 12) ?? null, reasons: r.proposal?.reasons ?? [] })),
    },
  };
}

let lastOkWrite = 0;

/** Bookkeeping must never fail the model's turn: log and go on. */
async function quietly(what: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(`${what} failed`, error);
  }
}

export default defineChannel<undefined, void, { address: string }>({
  turnPolicy: "queue",
  routes: [
    GET("/ci/status", async () => Response.json(status())),
    POST("/ci/poll", async (request, { from }) => {
      const refused = refuse(request);
      if (refused) return refused;
      const summary = await runPoll(async (address, message) => {
        await from(address).send(message, { auth: SERVICE_AUTH });
      });
      return Response.json(summary);
    }),
    POST("/ci/dry-run", async (request, { from, waitUntil }) => {
      const refused = refuse(request);
      if (refused) return refused;
      let input: { repo?: unknown; runId?: unknown };
      try {
        input = (await request.json()) as typeof input;
      } catch {
        return new Response("bad json", { status: 400 });
      }
      const { repo, runId } = input;
      if (typeof repo !== "string" || !isRepoName(repo) || !repo.startsWith(`${owner()}/`) || !Number.isSafeInteger(runId)) {
        return new Response("need repo (owner/name) and runId", { status: 400 });
      }
      let workflowRun: NonNullable<WorkflowRunEvent["workflow_run"]>;
      let repository: NonNullable<WorkflowRunEvent["repository"]>;
      try {
        [workflowRun, repository] = await Promise.all([
          gh<typeof workflowRun>(repo, "GET", `/repos/${repo}/actions/runs/${runId}`),
          gh<typeof repository>(repo, "GET", `/repos/${repo}`),
        ]);
      } catch (error) {
        console.error("dry-run lookup failed", repo, runId, error);
        return new Response("run not found", { status: 404 });
      }
      const result = await dryRunIntake({ action: "completed", workflow_run: workflowRun, repository }, botLogin());
      if ("ignored" in result) return new Response(`ignored: ${result.ignored}`, { status: 422 });
      waitUntil(
        from(result.address)
          .send(result.message, { auth: SERVICE_AUTH })
          .catch((error) => console.error("dry-run dispatch failed", result.address, error)),
      );
      return Response.json({ address: result.address }, { status: 202 });
    }),
    POST("/ci/approve", async (request, { from }) => {
      const refused = refuse(request);
      if (refused) return refused;
      let input: { run?: unknown; decision?: unknown; note?: unknown; patch?: unknown; by?: unknown };
      try {
        input = (await request.json()) as typeof input;
      } catch {
        return new Response("bad json", { status: 400 });
      }
      const { run: address, decision, note } = input;
      if (typeof address !== "string" || (decision !== "approve" && decision !== "deny") || (note !== undefined && typeof note !== "string")) {
        return new Response("need run, decision (approve or deny), optional note", { status: 400 });
      }
      const run = loadState().runs[address];
      if (!run?.approval) return new Response("no fix is held for that run", { status: 404 });
      // The decision names the patch it is for, as shown in the report.
      const { patch } = input;
      const held = run.approval.patchSha256 ?? "";
      if (typeof patch !== "string" || patch.length < 12 || !held.startsWith(patch.toLowerCase())) {
        return new Response("need patch: the start of the held patch's SHA-256, as shown in the report", { status: 409 });
      }
      // Who decided, as the caller names them (the Slack route passes the clicker's user id).
      const by = typeof input.by === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(input.by) ? input.by : undefined;
      // The first decider is recorded; a later click on the same request does not overwrite it.
      const interactionId = run.approval.interactionId;
      const named = by
        ? await updateState((s) => {
            const r = s.runs[address];
            if (r?.approval?.interactionId !== interactionId || r.approval.decidedBy) return false;
            r.approval.decidedBy = by;
            return true;
          })
        : false;
      const answer = { interactionId: run.approval.interactionId, optionId: decision, ...(note ? { text: note.slice(0, 500) } : {}) };
      try {
        await from(address).respond([answer], { auth: OPERATOR_AUTH });
      } catch (error) {
        console.error("approval answer failed", address, error);
        if (named) {
          await updateState((s) => {
            const r = s.runs[address];
            if (r?.approval?.interactionId === interactionId && r.approval.decidedBy === by) delete r.approval.decidedBy;
          });
        }
        return new Response("the session did not accept the answer", { status: 409 });
      }
      console.error("operator decision", address, decision, by ?? "");
      return Response.json({ run: address, decision }, { status: 202 });
    }),
  ],
  async receive({ message, target, auth }, { from }) {
    return from(target.address).send(message, { auth: auth ?? SERVICE_AUTH });
  },
  events: {
    // Binds the session to its run before the first model call, so tools can check that a run id
    // the model passes is the session's own. The channel address is the run address.
    async "turn.started"(_event, ctx) {
      await quietly("turn.started handler", async () => {
        const address = ctx.channel.continuation?.token;
        if (address) await rememberSession(address, ctx.session.id);
      });
    },
    // A trail of every tool call in the journal, to audit what a session ran.
    "call.requested"(event, ctx) {
      console.log("call", ctx.session.id, JSON.stringify(event.data).slice(0, 800));
    },
    // Heartbeat: the last time the model answered. Written at most twice a minute.
    async "model.settled"(event) {
      await quietly("model.settled handler", async () => {
        if (event.data.outcome !== "completed" || Date.now() - lastOkWrite < 30_000) return;
        lastOkWrite = Date.now();
        await updateState((s) => {
          s.health.lastModelOkAt = new Date().toISOString();
        });
      });
    },
    async "usage.recorded"(event, ctx) {
      await quietly("usage.recorded handler", async () => {
        const usage = event.data.usage;
        await updateState((s) => {
          const run = findRunBySession(s, ctx.session.id);
          if (!run) return;
          run.tokens = addUsage(run.tokens, usage);
          run.model = process.env.RADOUB_MODEL?.trim() || run.model;
        });
      });
    },
    async "turn.settled"(event, ctx) {
      await quietly("turn.settled handler", async () => {
        const { outcome, error } = event.data;
        if (outcome === "completed") {
          // A model can end its turn mid-task; the poll asks it to finish (bounded), then the host
          // writes the report itself.
          const result = await onCompleted(ctx.session.id);
          if (result.closed) console.error("outage over: a turn completed");
          if (result.finish) console.error(result.finish === "queued" ? "turn ended without a report; will ask to finish" : "no report after repeated asks", result.address);
          return;
        }
        // A cancelled turn is how eve ends the turn of a failed session; session.ended handles that.
        if (outcome !== "failed") return;
        const failure = toFailure(error, lastSeen(ctx.session.id)?.status, new Date());
        console.error("turn failed", ctx.session.id, failure.code, failure.status ?? "", failure.message.slice(0, 300));
        // eve retries a failed model call a few times within seconds and then fails the turn. The
        // session stays open, so the poll restarts the turn (bounded); past that the host reports.
        const result = await onFailed(ctx.session.id, failure, false);
        if (result.opened) console.error("OUTAGE OPENED", failure.code, failure.status ?? "");
        else if (result.resumeQueued) console.error("will restart the turn", result.address);
      });
    },
    // A push waits for a person: remember which request to answer, and say so in the run's report.
    async "interaction.opened"(event, ctx) {
      await quietly("interaction.opened handler", async () => {
        if (event.data.request.kind !== "approval") return;
        const held = await updateState((s) => {
          const run = findRunBySession(s, ctx.session.id);
          if (!run) return false;
          // What the person is asked about: this patch, and no other.
          run.approval = { interactionId: event.data.interactionId, at: new Date().toISOString(), patchSha256: run.proposal?.patchSha256 };
          run.guarded = true;
          return true;
        });
        // flush writes the held report, and posts the Slack card once that report is written.
        if (held) await flush();
      });
    },
    async "interaction.settled"(event, ctx) {
      await quietly("interaction.settled handler", async () => {
        const decided = await updateState((s) => {
          const run = findRunBySession(s, ctx.session.id);
          if (run?.approval?.interactionId !== event.data.interactionId) return undefined;
          console.error("approval settled", run.address, event.data.outcome);
          const by = run.approval.decidedBy;
          const sha = run.approval.patchSha256;
          if (sha && event.data.outcome === "accepted") run.approvedSha256 = sha;
          if (sha && event.data.outcome === "declined") run.deniedSha256 = [...(run.deniedSha256 ?? []), sha].slice(-20);
          delete run.approval;
          // A decision ends the wait for this push, whether or not it goes ahead.
          run.pushTriedAt = new Date().toISOString();
          return { address: run.address, by, interactionId: event.data.interactionId };
        });
        const outcome = event.data.outcome;
        // Every end of the request takes the buttons away: a decision says who; anything else says nothing was decided.
        if (decided) notifyRun(decided.address, { kind: "decided", interactionId: decided.interactionId, decision: outcome === "accepted" || outcome === "declined" ? { outcome, by: decided.by ?? "the operator" } : { outcome: "closed" } });
      });
    },
    async "session.ended"(event, ctx) {
      await quietly("session.ended handler", async () => {
        if (event.data.outcome !== "failed") return;
        const failure = toFailure(event.data.error, lastSeen(ctx.session.id)?.status, new Date());
        console.error("session failed", ctx.session.id, failure.code, failure.status ?? "", failure.message.slice(0, 300));
        // The session is gone: nothing can be restarted in it. The host writes the error report.
        const result = await onFailed(ctx.session.id, failure, true);
        if (result.opened) console.error("OUTAGE OPENED", failure.code, failure.status ?? "");
      });
    },
  },
});
