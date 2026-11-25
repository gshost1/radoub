// One session per failed run. The poll schedule sends live runs; POST /ci/dry-run starts an
// evaluation run on a past failure. eve listens on loopback only; dry runs also need the token in
// <state dir>/dry-run-token (mode 0600), are rate limited, and get the same scope
// checks as live ones because the run is read back from GitHub, not taken from the request.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { defineChannel, GET, POST } from "eve/channels";

import type { WorkflowRunEvent } from "../lib/filter.ts";
import { botLogin, isRepoName, owner, stateDir } from "../lib/config.ts";
import { gh } from "../lib/github.ts";
import { dryRunIntake, markModelFailure, markTurnCompleted, rememberSession } from "../lib/intake.ts";

const DRY_RUNS_PER_HOUR = 20;
const dryRunTimes: number[] = [];

function dryRunToken(): string {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const path = join(stateDir(), "dry-run-token");
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  return readFileSync(path, "utf8").trim();
}

function authorized(header: string | null): boolean {
  const expected = Buffer.from(`Bearer ${dryRunToken()}`);
  const given = Buffer.from(header ?? "");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export const SERVICE_AUTH = {
  authenticator: "github-poll",
  principalType: "service",
  principalId: "github-app",
  attributes: {},
} as const;

export default defineChannel<undefined, void, { address: string }>({
  turnPolicy: "queue",
  routes: [
    GET("/ci/status", async () => new Response("polling")),
    POST("/ci/dry-run", async (request, { from, waitUntil }) => {
      if (!authorized(request.headers.get("authorization"))) return new Response("unauthorized", { status: 401 });
      const now = Date.now();
      while (dryRunTimes.length && dryRunTimes[0]! < now - 3_600_000) dryRunTimes.shift();
      if (dryRunTimes.length >= DRY_RUNS_PER_HOUR) return new Response("rate limited", { status: 429 });
      dryRunTimes.push(now);
      let input: { repo?: unknown; runId?: unknown };
      try {
        input = (await request.json()) as typeof input;
      } catch {
        return new Response("bad json", { status: 400 });
      }
      const { repo, runId } = input;
      if (
        typeof repo !== "string" ||
        !isRepoName(repo) ||
        !repo.startsWith(`${owner()}/`) ||
        !Number.isSafeInteger(runId)
      ) {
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
          .then((delivery) => rememberSession(result.address, delivery.sessionId))
          .catch((error) => console.error("dry-run dispatch failed", result.address, error)),
      );
      return Response.json({ address: result.address }, { status: 202 });
    }),
  ],
  async receive({ message, target, auth }, { from }) {
    const delivery = await from(target.address).send(message, { auth: auth ?? SERVICE_AUTH });
    await rememberSession(target.address, delivery.sessionId);
    return delivery;
  },
  events: {
    // Binds the session to its run before the first model call, so tools can check that a run id
    // the model passes is the session's own. The channel address is the run address.
    async "turn.started"(_event, ctx) {
      const address = ctx.channel.continuation?.token;
      if (address) await rememberSession(address, ctx.session.id);
    },
    // A trail of every tool call in the journal, to audit what a session ran.
    "call.requested"(event, ctx) {
      console.log("call", ctx.session.id, JSON.stringify(event.data).slice(0, 800));
    },
    async "turn.settled"(event, ctx) {
      const { outcome, error } = event.data;
      if (outcome === "completed") {
        // A model can end its turn mid-task; the poll nudges it to finish (bounded).
        const nudge = await markTurnCompleted(ctx.session.id);
        if (nudge) console.error(nudge.queued ? "finish nudge queued" : "finish nudges exhausted", nudge.address);
        return;
      }
      if (outcome !== "failed") return;
      console.error("turn failed", ctx.session.id, JSON.stringify(error).slice(0, 2000));
      // Upstream stream cuts and outages end the turn; the poll resumes the session next minute.
      if (error?.code === "MODEL_CALL_FAILED") {
        const retry = await markModelFailure(ctx.session.id);
        if (retry) console.error(retry.queued ? "resume queued" : "model retries exhausted", retry.address);
      }
    },
    "session.ended"(event, ctx) {
      if (event.data.outcome === "failed") {
        console.error("session failed", ctx.session.id, JSON.stringify(event.data.error).slice(0, 2000));
      }
    },
  },
});
