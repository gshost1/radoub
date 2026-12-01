// One poll tick: what the schedule runs every minute, and what POST /ci/poll runs on demand.
// It obeys the kill switch and the outage breaker, writes whatever reports are owed, and then
// dispatches new red runs, CI results on our fixes, and queued restarts.
import { botLogin, modelProbeMaxTokens, owner, poll as pollConfig, probeTiming } from "./config.ts";
import { supersededRuns, type WorkflowRunEvent } from "./filter.ts";
import { appInstallations, installationTokenById, raw } from "./github.ts";
import { accept, consider, forget, releaseFollowup, restoreRequeue, takePendingNudges, takeRequeues, type Candidate, type Dispatch } from "./intake.ts";
import { ciVerdict, LOOKUP_AFTER_MS, markCiMissing, waitingForCi } from "./ci-wait.ts";
import { applyModelProbe, applyWatchdog, flush, killSwitchOn } from "./lifecycle.ts";
import { notifyRun } from "./notify.ts";
import { MODEL_PROBE_ADDRESS, modelProbeMayClose, pollFinished, pollPlan, probeSent, type PollPlan } from "./outage.ts";
import { sendModelProbe, type ModelProbe } from "./probe.ts";
import { rerunVerdict, settleRerun, waitingReruns } from "./rerun.ts";
import { loadState, updateState } from "./state.ts";
import { settleByHost, triageRun, type Triage, type TriageTarget } from "./triage.ts";

/** Delivers a message to the session at `address`, creating it if needed. */
export type Send = (address: string, message: string) => Promise<void>;

export interface PollSummary {
  mode: PollPlan["mode"] | "stopped" | "busy";
  since?: string;
  dispatched: string[];
  restarted: string[];
  /** Red runs the host settled without a model session (lib/triage.ts). */
  triaged: string[];
  errors: string[];
  /** Set when this tick sent a model probe (no red run was waiting to be the probe). */
  modelProbe?: "ok" | "failed";
}

type Repo = NonNullable<WorkflowRunEvent["repository"]>;
type Run = NonNullable<WorkflowRunEvent["workflow_run"]>;

const MAX_PAGES = 3;
const MAX_REPO_PAGES = 10;
/** A tick that has not finished after this long is given up, so the next one can run. */
const TICK_TIMEOUT_MS = 10 * 60_000;
const SEND_TIMEOUT_MS = 2 * 60_000;
const RUNNING = Symbol.for("radoub.poll.running");
const shared = globalThis as unknown as Record<symbol, boolean | undefined>;

function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish in ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Runs of one repository since `since`. `truncated` when there were more than the pages read. */
async function completedRuns(token: string, repo: string, since: Date): Promise<{ runs: Run[]; truncated: boolean }> {
  const out: Run[] = [];
  let truncated = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { workflow_runs } = await raw<{ workflow_runs: Run[] }>(
      "GET",
      `/repos/${repo}/actions/runs?status=completed&per_page=100&page=${page}&created=%3E%3D${encodeURIComponent(since.toISOString())}`,
      token,
    );
    out.push(...workflow_runs);
    if (workflow_runs.length < 100) break;
    truncated = page === MAX_PAGES;
  }
  return { runs: out, truncated };
}

async function installationRepos(token: string): Promise<{ repos: Repo[]; truncated: boolean }> {
  const repos: Repo[] = [];
  for (let page = 1; page <= MAX_REPO_PAGES; page++) {
    const { repositories } = await raw<{ repositories: Repo[] }>("GET", `/installation/repositories?per_page=100&page=${page}`, token);
    repos.push(...repositories);
    if (repositories.length < 100) return { repos, truncated: false };
  }
  return { repos, truncated: true };
}

/**
 * Asks GitHub, by commit, about each fix in `repository` still waiting for its CI result. A finished
 * result goes through the normal follow-up path (deduplicated there); past the deadline, the
 * result is recorded as missing and flush() writes it to the report and the ledger.
 */
async function checkWaitingFixes(
  token: string,
  repository: Repo,
  now: Date,
  deadlineMs: number,
  bot: string,
  me: string,
  dispatch: (item: Dispatch, onFail: () => Promise<void>, list: string[]) => Promise<boolean>,
  summary: PollSummary,
): Promise<void> {
  const waiting = waitingForCi(loadState(), now).filter((w) => w.repo === repository.full_name && now.getTime() - Date.parse(w.pushedAt) >= LOOKUP_AFTER_MS);
  for (const fix of waiting) {
    let runs: Run[];
    try {
      const path = fix.workflowId !== undefined ? `/repos/${fix.repo}/actions/workflows/${fix.workflowId}/runs` : `/repos/${fix.repo}/actions/runs`;
      ({ workflow_runs: runs } = await raw<{ workflow_runs: Run[] }>("GET", `${path}?head_sha=${fix.sha}&per_page=100`, token));
    } catch (error) {
      console.error("poll: looking up CI on a fix failed", fix.address, error);
      summary.errors.push(`ci lookup ${fix.address}`);
      continue;
    }
    const verdict = ciVerdict(fix, runs, now, deadlineMs, bot);
    if (verdict.kind === "wait") continue;
    if (verdict.kind === "missing") {
      if (fix.noted) continue;
      const marked = await updateState((s) => markCiMissing(s, fix.address, fix.sha, verdict.message, now));
      if (marked) console.error("CI result missing", fix.address, verdict.message);
      continue;
    }
    for (const run of verdict.runs) {
      const candidate = consider({ action: "completed", workflow_run: run, repository }, bot, loadState(), me);
      if ("ignored" in candidate || candidate.kind !== "followup") continue;
      if (loadState().runs[candidate.decision.fix.address]?.approval) continue;
      const item = await accept(candidate);
      if ("ignored" in item) continue;
      console.log("poll: dispatching a CI result found by commit", item.address);
      await dispatch(item, () => releaseFollowup(item.address), summary.dispatched);
    }
  }
}

/** Asks GitHub about each rerun radoub started in `repository` that has no result yet. */
async function checkReruns(token: string, repository: Repo, now: Date, deadlineMs: number, summary: PollSummary): Promise<boolean> {
  let settled = false;
  for (const run of waitingReruns(repository.full_name)) {
    const rerun = run.rerun!;
    let attempt: { status?: string; conclusion?: string | null; html_url?: string } | undefined;
    try {
      attempt = await raw(`GET`, `/repos/${run.repo}/actions/runs/${run.runId}/attempts/${rerun.attempt}`, token);
    } catch (error) {
      // Not there yet (404) is a wait; anything else too, until the deadline.
      if (!String((error as Error).message).endsWith(": 404")) {
        console.error("poll: looking up a rerun failed", run.address, error);
        summary.errors.push(`rerun lookup ${run.address}`);
      }
    }
    const verdict = rerunVerdict(rerun, attempt, now, deadlineMs);
    if (verdict.kind === "done" && (await settleRerun(run.address, rerun.attempt, verdict, now))) {
      console.log("poll: rerun settled", run.address, verdict.conclusion);
      settled = true;
    }
  }
  return settled;
}

/** Runs under investigation: dispatched, with no report and no outcome yet. */
function inFlight(): number {
  return Object.values(loadState().runs).filter((r) => !r.dryRun && !r.reported && !r.outcome && !r.pendingError && !r.requeue && !r.approval).length;
}

/**
 * A due probe that no red run could take: one tiny model request instead, so an outage can close
 * with no red run arriving. Its backoff is the probe schedule the breaker already keeps.
 */
async function probeModel(probe: ModelProbe, summary: PollSummary): Promise<void> {
  let maxTokens: number;
  let timing: ReturnType<typeof probeTiming>;
  try {
    maxTokens = modelProbeMaxTokens();
    timing = probeTiming();
  } catch (error) {
    // A bad setting must not fail the whole tick in the middle of an outage.
    console.error("poll: model probe skipped", error);
    summary.errors.push(`model probe: ${String((error as Error).message ?? error).slice(0, 200)}`);
    return;
  }
  if (maxTokens === 0) return;
  const outage = loadState().outage;
  // A rate limit depends on load: a tiny request gets through while real turns still would not.
  if (!outage || !modelProbeMayClose(outage)) return;
  const sent = await updateState((s) => {
    if (s.outage?.since !== outage.since) return false;
    // A run still out as the probe stays recorded as such.
    const running = s.outage.probeAddress;
    probeSent(s.outage, MODEL_PROBE_ADDRESS, new Date(), timing);
    if (running && running !== MODEL_PROBE_ADDRESS) s.outage.probeAddress = running;
    return true;
  });
  if (!sent) return;
  console.log("poll: probing the model (no red run waiting)");
  const outcome = await probe(maxTokens);
  summary.modelProbe = outcome.ok ? "ok" : "failed";
  const { closed } = await updateState((s) => applyModelProbe(s, outage.since, outcome, new Date(), timing));
  console.log(outcome.ok ? "poll: model probe answered" : "poll: model probe failed", outcome.status ?? "", closed ? "; outage closed" : "");
  // The alert: updated with the probe count, or closed.
  await flush();
}

/**
 * Settles a red run on the host when its failed jobs have nothing to diagnose (lib/triage.ts).
 * False sends it to the model, as before: any doubt, and any failure along the way, does.
 */
/** Reading jobs and logs for triage: past this, the model takes the run. */
const TRIAGE_TIMEOUT_MS = 2 * 60_000;

/** Whether the host can settle a red run (lib/triage.ts). Any failure or timeout: the model. */
export async function triageFor(target: TriageTarget): Promise<Triage> {
  try {
    return await within(triageRun(target), TRIAGE_TIMEOUT_MS, `triage of ${target.repo}#${target.runId}`);
  } catch (error) {
    console.error("poll: triage failed; the model takes the run", target.repo, target.runId, error);
    return { kind: "model", reason: "triage failed" };
  }
}

export async function settledByHost(address: string, summary: Pick<PollSummary, "triaged" | "errors">, known?: Triage): Promise<boolean> {
  try {
    const run = loadState().runs[address];
    if (!run) return false;
    const verdict = known ?? (await triageFor(run));
    if (verdict.kind !== "host") return false;
    await settleByHost(address, verdict.jobs);
  } catch (error) {
    console.error("poll: host triage failed; the model takes the run", address, error);
    summary.errors.push(`triage ${address}`);
    return false;
  }
  console.log("poll: settled on the host, no model session", address);
  summary.triaged.push(address);
  return true;
}

export async function runPoll(send: Send, probe: ModelProbe = sendModelProbe): Promise<PollSummary> {
  if (shared[RUNNING]) return { mode: "busy", dispatched: [], restarted: [], triaged: [], errors: [] };
  shared[RUNNING] = true;
  try {
    return await within(tick(send, probe), TICK_TIMEOUT_MS, "poll tick");
  } catch (error) {
    // A stuck tick must not stop polling for good, and must show on the heartbeat.
    console.error("poll tick failed", error);
    const at = new Date().toISOString();
    await updateState((s) => {
      s.health.lastPollError = { at, message: String((error as Error).message ?? error).slice(0, 300) };
    }).catch(() => {});
    return { mode: "hold", dispatched: [], restarted: [], triaged: [], errors: [String((error as Error).message ?? error).slice(0, 200)] };
  } finally {
    shared[RUNNING] = false;
  }
}

async function tick(send: Send, probe: ModelProbe): Promise<PollSummary> {
  const summary: PollSummary = { mode: "all", dispatched: [], restarted: [], triaged: [], errors: [] };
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
      await within(send(item.address, item.message), SEND_TIMEOUT_MS, `dispatch to ${item.address}`);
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
      const { repos: repositories, truncated: moreRepos } = await installationRepos(token);
      if (moreRepos) complete = false;
      for (const repository of repositories) {
        if (probeLeft <= 0) break;
        let runs: Run[];
        try {
          const listed = await completedRuns(token, repository.full_name, plan.since);
          runs = listed.runs;
          // More runs than were read: the window is not covered, so the catch-up must stay open.
          if (listed.truncated) {
            complete = false;
            summary.errors.push(`more runs than read in ${repository.full_name}`);
          }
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
          // Decided before the in-flight cap: a run the host settles takes no model session.
          const verdict = candidate.kind === "investigate" ? await triageFor(candidate.decision) : undefined;
          if (candidate.kind === "investigate" && verdict?.kind !== "host" && plan.mode === "all" && inFlight() >= config.maxInFlight) {
            // Not recorded, so the next poll sees it again. The catch-up window stays open.
            complete = false;
            continue;
          }
          // A message to a session that waits for a person would withdraw the approval request.
          if (candidate.kind === "followup" && loadState().runs[candidate.decision.fix.address]?.approval) continue;
          const item = await accept(candidate);
          if ("ignored" in item) continue;
          // Nothing to diagnose: settled on the host, and it does not count as the probe.
          if (candidate.kind === "investigate" && verdict?.kind === "host" && (await settledByHost(item.address, summary, verdict))) continue;
          console.log(plan.mode === "probe" ? "poll: probing with" : "poll: dispatching", item.address);
          const sent = await dispatch(item, () => (candidate.kind === "investigate" ? forget(item.address) : releaseFollowup(item.address)), summary.dispatched);
          // The run's thread opens now, in Slack and on the board, not only once there is a report.
          if (sent && candidate.kind === "investigate") notifyRun(item.address, { kind: "started" });
        }
        // CI results the listing above cannot see: long runs that started before the window, or
        // no run at all. Only once the model is up, like every other CI result.
        if (plan.mode === "all") await checkWaitingFixes(token, repository, now, config.ciDeadlineMs, bot, me, dispatch, summary);
        // A rerun radoub started: GitHub alone decides it. Read on ticks that list this repository;
        // while an outage holds (or a probe run takes the tick) it waits for the next such tick.
        if (await checkReruns(token, repository, now, config.ciDeadlineMs, summary)) await flush();
      }
    }
  } catch (error) {
    console.error("poll failed", error);
    summary.errors.push(String((error as Error).message ?? error).slice(0, 200));
    await updateState((s) => {
      s.health.lastPollAt = now.toISOString();
      s.health.lastPollError = { at: now.toISOString(), message: String((error as Error).message ?? error).slice(0, 300) };
    });
    // GitHub failing says nothing about the model: the due probe still goes.
    if (probeLeft > 0 && plan.mode === "probe") await probeModel(probe, summary);
    return summary;
  }

  // A due probe and no red run took it.
  if (probeLeft > 0 && plan.mode === "probe") await probeModel(probe, summary);

  await updateState((s) => {
    // The catch-up window after an outage is only done when every repository was listed.
    pollFinished(s, complete ? plan : { ...plan, mode: "hold" }, now);
    if (summary.errors.length) s.health.lastPollError = { at: now.toISOString(), message: summary.errors.join("; ").slice(0, 300) };
  });
  return summary;
}
