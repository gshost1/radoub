// One poll tick: what the schedule runs every minute, and what POST /ci/poll runs on demand.
// It obeys the kill switch and the outage breaker, writes whatever reports are owed, and then
// dispatches new red runs, CI results on our fixes, and queued restarts.
import { botLogin, owner, poll as pollConfig, probeTiming } from "./config.ts";
import { supersededRuns, type WorkflowRunEvent } from "./filter.ts";
import { appInstallations, installationTokenById, raw } from "./github.ts";
import { accept, consider, forget, restoreRequeue, takePendingNudges, takeRequeues, type Candidate, type Dispatch } from "./intake.ts";
import { applyWatchdog, flush, killSwitchOn } from "./lifecycle.ts";
import { pollFinished, pollPlan, probeSent, type PollPlan } from "./outage.ts";
import { loadState, updateState } from "./state.ts";

/** Delivers a message to the session at `address`, creating it if needed. */
export type Send = (address: string, message: string) => Promise<void>;

export interface PollSummary {
  mode: PollPlan["mode"] | "stopped" | "busy";
  since?: string;
  dispatched: string[];
  restarted: string[];
  errors: string[];
}

type Repo = NonNullable<WorkflowRunEvent["repository"]>;
type Run = NonNullable<WorkflowRunEvent["workflow_run"]>;

const MAX_PAGES = 3;
const RUNNING = Symbol.for("radoub.poll.running");
const shared = globalThis as unknown as Record<symbol, boolean | undefined>;

async function completedRuns(token: string, repo: string, since: Date): Promise<Run[]> {
  const out: Run[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { workflow_runs } = await raw<{ workflow_runs: Run[] }>(
      "GET",
      `/repos/${repo}/actions/runs?status=completed&per_page=100&page=${page}&created=%3E%3D${encodeURIComponent(since.toISOString())}`,
      token,
    );
    out.push(...workflow_runs);
    if (workflow_runs.length < 100) break;
  }
  return out;
}

export async function runPoll(send: Send): Promise<PollSummary> {
  if (shared[RUNNING]) return { mode: "busy", dispatched: [], restarted: [], errors: [] };
  shared[RUNNING] = true;
  try {
    return await tick(send);
  } finally {
    shared[RUNNING] = false;
  }
}

async function tick(send: Send): Promise<PollSummary> {
  const summary: PollSummary = { mode: "all", dispatched: [], restarted: [], errors: [] };
  const now = new Date();
  const config = pollConfig();

  // Reports owed from earlier failures go out even when dispatching is stopped.
  await updateState((s) => applyWatchdog(s, now, config.runDeadlineMs));
  await flush();

  if (killSwitchOn()) {
    await updateState((s) => {
      s.health.lastPollAt = now.toISOString();
    });
    return { ...summary, mode: "stopped" };
  }

  const plan = pollPlan(loadState(), now, config);
  summary.mode = plan.mode;
  summary.since = plan.since.toISOString();
  if (plan.mode === "hold") {
    await updateState((s) => pollFinished(s, plan, now));
    return summary;
  }

  let probeLeft = plan.mode === "probe" ? 1 : Infinity;
  const dispatch = async (item: Dispatch, onFail: () => Promise<void>, list: string[]): Promise<boolean> => {
    try {
      await send(item.address, item.message);
    } catch (error) {
      console.error("poll: dispatch failed", item.address, error);
      summary.errors.push(`dispatch ${item.address}`);
      await onFail();
      return false;
    }
    list.push(item.address);
    probeLeft -= 1;
    await updateState((s) => {
      s.health.lastDispatchAt = new Date().toISOString();
      if (plan.mode === "probe" && s.outage) probeSent(s.outage, item.address, new Date(), probeTiming());
    });
    return true;
  };

  if (plan.mode === "all") {
    for (const nudge of await takePendingNudges()) {
      console.log("poll: restarting turn", nudge.address);
      await dispatch(nudge, async () => {}, summary.restarted);
    }
  }
  // Runs that failed on the model come first: as the probe, or all of them once the model is back.
  for (const requeue of await takeRequeues(plan.mode === "probe")) {
    console.log(plan.mode === "probe" ? "poll: probing with" : "poll: dispatching again", requeue.address);
    await dispatch(requeue, () => restoreRequeue(requeue.address, plan.mode === "probe"), summary.restarted);
  }

  const bot = botLogin();
  const me = owner();
  let complete = true;
  try {
    for (const id of await appInstallations()) {
      if (probeLeft <= 0) break;
      const token = await installationTokenById(id);
      const { repositories } = await raw<{ repositories: Repo[] }>("GET", "/installation/repositories?per_page=100", token);
      for (const repository of repositories) {
        if (probeLeft <= 0) break;
        let runs: Run[];
        try {
          runs = await completedRuns(token, repository.full_name, plan.since);
        } catch (error) {
          // One repository failing must not starve the ones after it.
          console.error("poll: listing runs failed", repository.full_name, error);
          summary.errors.push(`list ${repository.full_name}`);
          complete = false;
          continue;
        }
        const old = supersededRuns(runs);
        // Oldest first, so a fix's CI result is handled before anything newer on the branch.
        for (const run of [...runs].reverse()) {
          if (probeLeft <= 0) break;
          const candidate: Candidate | { ignored: string } = consider({ action: "completed", workflow_run: run, repository }, bot, loadState(), me);
          if ("ignored" in candidate) continue;
          if (candidate.kind === "investigate" && old.has(run.id)) continue;
          // During an outage only a fresh investigation can be the probe; CI results wait.
          if (plan.mode === "probe" && candidate.kind !== "investigate") continue;
          const item = await accept(candidate);
          if ("ignored" in item) continue;
          console.log(plan.mode === "probe" ? "poll: probing with" : "poll: dispatching", item.address);
          await dispatch(item, () => (candidate.kind === "investigate" ? forget(item.address) : Promise.resolve()), summary.dispatched);
        }
      }
    }
  } catch (error) {
    console.error("poll failed", error);
    summary.errors.push(String((error as Error).message ?? error).slice(0, 200));
    await updateState((s) => {
      s.health.lastPollAt = now.toISOString();
      s.health.lastPollError = { at: now.toISOString(), message: String((error as Error).message ?? error).slice(0, 300) };
    });
    return summary;
  }

  await updateState((s) => {
    // The catch-up window after an outage is only done when every repository was listed.
    pollFinished(s, complete ? plan : { ...plan, mode: "hold" }, now);
    if (!complete) s.health.lastPollError = { at: now.toISOString(), message: summary.errors.join("; ").slice(0, 300) };
  });
  return summary;
}
