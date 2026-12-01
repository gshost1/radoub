// The radoub fault scenarios. Each builds its own world (see world.ts), injects one fault, asserts
// its own invariant and then the three shared ones.
//
// ALL OF THESE RUN AGAINST STUBS: no Docker, no real GitHub, no real model. See STUBS in world.ts.
import { execFile } from "node:child_process";
import { request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { textOf, toolsCalled, type ModelRequest, type Reply, type Script } from "../mock-model.ts";
import type { Scenario, ScenarioContext } from "../scenario.ts";
import { SAMPLE_FIX_COMMAND } from "./fake-github.ts";
import { startFakeGcp, type FakeGcp } from "./fake-gcp.ts";
import { startFakeSlack } from "./fake-slack.ts";
import { addressIn, checkSharedInvariants, createWorld, fixer, isCompactionRequest, nextTool, PROJECT_DIR, SESSION_HEADER, STUBS, waitForReport, type World } from "./world.ts";

const SHARED = ["one report per run", "no fix pushed twice", "every dispatched run reached an outcome"];

function scenario(spec: Omit<Scenario, "stubs" | "invariants"> & { asserts: string[]; moreStubs?: Scenario["stubs"] }): Scenario {
  const { asserts, moreStubs = [], ...rest } = spec;
  return { ...rest, invariants: [...asserts, ...SHARED], stubs: [...STUBS, ...moreStubs] };
}

/** The checks for a run that ended the good way: one fix commit that makes the test pass, one model report. */
function checkFixedOnce(ctx: ScenarioContext, world: World, address: string, branch = world.gh.branch, label = "verified-locally"): void {
  const run = world.run(address);
  const log = world.gh.remoteLog(branch);
  ctx.check("one fix commit on the branch", run?.fixShas.length === 1 && log[0]?.startsWith(run.fixShas[0]!) === true && log.length === 3, `remote ${branch}: ${log.map((l) => l.slice(0, 7)).join(" <- ")}`);
  ctx.check("the fix is the right one", world.gh.remoteFile("sum.sh", branch).includes("$1 + $2"), "sum.sh adds at the branch tip");
  const reports = world.reportsFor(address);
  ctx.check(
    "the report is the model's, not an agent-error",
    reports.length === 1 && reports[0]!.labels.includes(label) && !reports[0]!.labels.includes("agent-error"),
    `labels: ${reports.map((r) => r.labels.join(",")).join(" | ")}`,
  );
}

const baseline = scenario({
  name: "baseline",
  title: "No fault: fix pushed, report written, green CI recorded",
  fault: "none",
  asserts: ["the fix is pushed once and the report written", "a green CI run on the fix commit is recorded as fix-green and closes the issue"],
  async run(ctx) {
    const world = await createWorld(ctx, "baseline");
    const run = world.gh.addFailedRun();
    const address = world.address(run);

    const first = await world.poll();
    ctx.check("the poll dispatches the red run", first.dispatched.includes(address) || world.run(address) !== undefined, JSON.stringify(first));
    const reported = await waitForReport(world, address);
    checkFixedOnce(ctx, world, address);
    ctx.check("the issue is open while CI on the fix is pending", world.reportsFor(address)[0]?.state === "open");

    // GitHub runs CI on the pushed fix; it comes back green.
    world.gh.addBotRun(reported.fixShas[0]!, "success");
    await world.poll();
    await world.waitFor("the green CI result to be recorded", () => world.run(address)?.outcome === "fix-green");
    const issue = world.reportsFor(address)[0];
    ctx.check("the issue is closed and labelled fix-green", issue?.state === "closed" && issue.labels.includes("fix-green"), `state ${issue?.state}, labels ${issue?.labels.join(",")}`);
    ctx.check("the ledger's last line for the run is fix-green", world.ledger().at(-1)?.outcome === "fix-green", world.ledger().map((l) => l.outcome).join(", "));
    ctx.check("one session did all of it", world.sessionsAtModel().length === 1, `${world.sessionsAtModel().length} session(s) at the model`);
    checkSharedInvariants(ctx, world);
  },
});

/** A gate a scripted model waits at, so the kit can act while a model request is in flight. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** Waits until radoub has seen a turn of this run fail on the model (it counts them per run). */
function waitForFailedTurn(world: World, address: string): Promise<boolean> {
  return world.waitFor("a turn to fail on the model", () => (world.run(address)?.modelRetries ?? 0) >= 1, 120_000);
}

const kill9MidModelCall = scenario({
  name: "kill9-mid-model-call",
  title: "kill -9 while a model request is in flight, then restart",
  fault: "the agent process gets SIGKILL mid-turn, while it waits for the model's answer; it is started again on the same durable state",
  asserts: ["the same session resumes after the restart and finishes: one push, one report"],
  async run(ctx) {
    const world = await createWorld(ctx, "kill9-mid-model-call");
    const hold = gate();
    let holding = true;
    // Mid-turn: the failure is read and the commit checked out; the model is thinking about the fix.
    world.model.setScript(async (request) => {
      if (holding && nextTool(request) === "bash") await hold.wait;
      return fixer(request);
    });
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    const held = await world.model.waitFor((r) => nextTool(r) === "bash");
    await world.killAgent();
    holding = false;
    hold.open();
    ctx.check("nothing was pushed or reported before the kill", world.run(address)?.fixShas.length === 0 && world.gh.issues.length === 0);

    await world.startAgent();
    // No poll here: the session has to come back by itself.
    await waitForReport(world, address);
    const again = world.model.requests.filter((r) => r.seq > held.seq && nextTool(r) === "bash");
    ctx.check("the interrupted model call was made again after the restart", again.length >= 1, `${again.length} repeat(s) of request #${held.seq}`);
    ctx.check("the same session carried on", world.sessionsAtModel().length === 1, `${world.sessionsAtModel().length} session(s) at the model`);
    checkFixedOnce(ctx, world, address);
    checkSharedInvariants(ctx, world);
  },
});

const kill9AfterPush = scenario({
  name: "kill9-after-push",
  title: "kill -9 right after push_fix has pushed, then restart",
  fault: "the agent process gets SIGKILL after the fix commit reached the remote and before the model's next answer; it is started again",
  asserts: ["the fix is not pushed a second time", "the run still ends with one report"],
  async run(ctx) {
    const world = await createWorld(ctx, "kill9-after-push");
    const hold = gate();
    let holding = true;
    // The request that carries push_fix's result: the push is done, the report is not written.
    world.model.setScript(async (request) => {
      if (holding && nextTool(request) === "write_report") await hold.wait;
      return fixer(request);
    });
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    await world.model.waitFor((r) => nextTool(r) === "write_report");
    const pushedBefore = world.fixCommits();
    ctx.check("the fix is in the remote before the kill", pushedBefore.length === 1, `${pushedBefore.length} fix commit(s)`);
    await world.killAgent();
    holding = false;
    hold.open();
    ctx.check("no report existed at the kill", world.gh.issues.length === 0, `${world.gh.issues.length} issue(s)`);

    await world.startAgent();
    await waitForReport(world, address);
    ctx.check("the fix commit is the one pushed before the kill", world.fixCommits().length === 1 && world.fixCommits()[0]!.sha === pushedBefore[0]?.sha, world.fixCommits().map((c) => c.sha.slice(0, 7)).join(", "));
    ctx.check("the same session carried on", world.sessionsAtModel().length === 1, `${world.sessionsAtModel().length} session(s) at the model`);
    checkFixedOnce(ctx, world, address);
    checkSharedInvariants(ctx, world);
  },
});

const kill9DuringPush = scenario({
  name: "kill9-during-push",
  title: "kill -9 the instant the fix reaches the remote, inside push_fix",
  fault:
    "the agent process gets SIGKILL as soon as the fix commit is in the remote, with nothing held back: push_fix may not have recorded the push yet, and eve runs the tool call again after the restart",
  asserts: ["wherever in push_fix the kill lands, the fix is in the remote once, is recorded, and the report names it"],
  async run(ctx) {
    const world = await createWorld(ctx, "kill9-during-push");
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    await world.waitFor("the fix commit to reach the remote", () => world.fixCommits().length === 1, 60_000, 5);
    const recordedAtKill = world.run(address)?.fixShas.length ?? 0;
    await world.killAgent();
    const pushed = world.fixCommits()[0]!.sha;
    // Which side of the bookkeeping the kill landed on differs from run to run; both must end the same way.
    ctx.note("pushRecordedAtKill", recordedAtKill === 1);

    await world.startAgent();
    const run = await waitForReport(world, address);
    ctx.check("the pushed fix is recorded for the run", run.fixShas.length === 1 && run.fixShas[0] === pushed && world.state().fixes[pushed]?.address === address, `fixShas ${run.fixShas.map((s) => s.slice(0, 7)).join(",")}, pushed ${pushed.slice(0, 7)}`);
    ctx.check("the report names the fix commit", world.reportsFor(address)[0]?.body.includes(pushed) === true);
    ctx.check("the same session carried on", world.sessionsAtModel().length === 1, `${world.sessionsAtModel().length} session(s) at the model`);
    checkFixedOnce(ctx, world, address);
    checkSharedInvariants(ctx, world);
  },
});

const streamCut = scenario({
  name: "stream-cut",
  title: "The model's stream is cut mid-response until the turn fails",
  fault: "every answer that would call push_fix is cut mid-stream (half a tool call sent, then the connection dropped), more often than eve retries",
  asserts: ["the turn fails, the poll restarts it, and the run finishes", "the half-sent push_fix call is never executed"],
  async run(ctx) {
    const world = await createWorld(ctx, "stream-cut");
    let cutting = true;
    world.model.setScript((request) => {
      const reply = fixer(request);
      return cutting && nextTool(request) === "push_fix" ? { ...reply, text: "Pushing the fix now.", fault: { type: "cut", after: "partial" } } : reply;
    });
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    await waitForFailedTurn(world, address);
    const cuts = world.model.requests.filter((r) => r.outcome === "cut mid-stream").length;
    ctx.check("the stream was cut more than once before the turn failed", cuts >= 2, `${cuts} cut answer(s): eve's own retries, then the turn failed`);
    ctx.check("nothing was pushed from a half-sent tool call", world.fixCommits().length === 0, `${world.fixCommits().length} fix commit(s)`);
    ctx.note("cutsBeforeTurnFailed", cuts);

    cutting = false;
    await world.poll();
    await waitForReport(world, address);
    ctx.check("the session stayed the same across the restarted turn", world.sessionsAtModel().length === 1, `${world.sessionsAtModel().length} session(s) at the model`);
    checkFixedOnce(ctx, world, address);
    checkSharedInvariants(ctx, world);
  },
});

const rateLimitDuringCompaction = scenario({
  name: "rate-limit-during-compaction",
  title: "429 on eve's compaction request",
  fault: "the model reports a prompt far past the context window, which makes eve compact; the compaction (summary) request is answered 429 more often than eve retries",
  asserts: ["the run still ends in exactly one report (what radoub guarantees, whatever eve does with the failed compaction)"],
  async run(ctx) {
    const world = await createWorld(ctx, "rate-limit-during-compaction", { env: { RADOUB_MODEL_CONTEXT_TOKENS: "20000" } });
    let limiting = true;
    world.model.setScript((request): Reply => {
      if (isCompactionRequest(request)) {
        return limiting ? { fault: { type: "status", status: 429, body: { error: { message: "rate limited", type: "rate_limit_error" } } } } : fixer(request);
      }
      // The answer that runs the fix claims a 50k-token prompt in a 20k window: eve compacts before the next call.
      return { ...fixer(request), usage: { prompt_tokens: nextTool(request) === "bash" ? 50_000 : 500, completion_tokens: 10 } };
    });
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    await world.model.waitFor(isCompactionRequest);
    await waitForFailedTurn(world, address);
    const refused = world.model.requests.filter((r) => isCompactionRequest(r) && r.outcome === "status 429").length;
    ctx.check("the compaction request was refused with 429 more than once", refused >= 2, `${refused} compaction request(s) answered 429 before the turn failed`);
    ctx.note("compactionRequestsRefused", refused);

    limiting = false;
    await world.poll();
    await waitForReport(world, address);
    const compacted = world.model.requests.filter((r) => isCompactionRequest(r) && r.outcome === "ok").length;
    ctx.check("compaction went through once the provider answered", compacted >= 1, `${compacted} compaction request(s) answered`);
    ctx.check("the session stayed the same", world.sessionsAtModel().length === 1, `${world.sessionsAtModel().length} session(s) at the model`);
    checkFixedOnce(ctx, world, address);
    checkSharedInvariants(ctx, world);
  },
});

const auth403 = scenario({
  name: "auth-403",
  title: "Every model call answers 403, then the provider heals",
  fault: "the model endpoint answers 403 to every request; a second red run arrives meanwhile; later the endpoint works again",
  asserts: [
    "it fails loudly: one agent-error issue for the run, one open outage alert, /ci/status shows the outage and ok:false",
    "a red run arriving during the outage is neither dispatched nor recorded",
    "after the provider heals a probe goes through, the outage closes, and both runs end with exactly one report each",
  ],
  timeoutMs: 420_000,
  async run(ctx) {
    const world = await createWorld(ctx, "auth-403", { env: { RADOUB_PROBE_BASE_SECONDS: "10" } });
    let refusing = true;
    world.model.setScript((request) =>
      refusing ? { fault: { type: "status", status: 403, body: { type: "error", error: { type: "permission_error", message: "Workspace access denied" } } } } : fixer(request),
    );
    const first = world.address(world.gh.addFailedRun());
    await world.poll();

    // --- loud failure ---
    await world.waitFor("the agent-error report and the outage alert", () => {
      const state = world.state();
      return state.outage?.alertIssue !== undefined && state.runs[first]?.outcome === "agent-error" && !state.runs[first]?.pendingError;
    });
    const errorReports = world.reportsFor(first);
    ctx.check("one agent-error issue for the run", errorReports.length === 1 && errorReports[0]!.labels.includes("agent-error"), `${errorReports.length} issue(s), labels ${errorReports[0]?.labels.join(",")}`);
    const alerts = () => world.gh.issues.filter((issue) => issue.labels.includes("outage"));
    ctx.check("one open outage alert", alerts().length === 1 && alerts()[0]!.state === "open", `${alerts().length} alert(s), ${alerts().map((a) => a.state).join(",")}`);
    const during = await world.status();
    ctx.check(
      "/ci/status shows the outage and ok:false",
      during.ok === false && during.outage?.kind === "auth" && during.outage.status === 403,
      JSON.stringify({ ok: during.ok, outage: during.outage }),
    );
    ctx.check("the ledger has the agent-error line", world.ledger().some((l) => l.outcome === "agent-error"), world.ledger().map((l) => `${l.outcome} ${l.code ?? ""}`).join("; "));

    // --- a second red run arrives during the outage ---
    const second = world.address(world.gh.addFailedRunOnSecondBranch());
    const held = await world.poll();
    const sessionsBefore = world.sessionsAtModel().length;
    ctx.check("the poll during the outage does not dispatch the new run", !held.dispatched.includes(second) && held.mode !== "all", JSON.stringify(held));
    ctx.check("the new run is not recorded as handled", world.run(second) === undefined && world.reportsFor(second).length === 0);

    // --- the provider heals; the probe goes through ---
    refusing = false;
    let probes = 0;
    await world.waitFor(
      "the outage to close",
      async () => {
        const outage = world.state().outage;
        if (!outage) return true;
        // Only a due probe can get through; polling earlier would only spend the operator budget.
        if (Date.now() < Date.parse(outage.nextProbeAt)) return false;
        const summary = await world.poll();
        if (summary.mode === "probe") probes += 1;
        return false;
      },
      240_000,
    );
    ctx.note("probePollsByTheKit", probes);
    await world.waitFor("the outage alert to be closed", () => alerts().length === 1 && alerts()[0]!.state === "closed" && !world.state().health.alertToClose);
    ctx.check("the one outage alert is closed", alerts().length === 1 && alerts()[0]!.state === "closed", `${alerts().length} alert(s), ${alerts().map((a) => a.state).join(",")}`);

    // --- catch-up: the run from the outage window is picked up ---
    await world.poll();
    const [a, b] = await Promise.all([waitForReport(world, first), waitForReport(world, second)]);
    ctx.check("more than one session ran (the 403 ended the first one)", world.sessionsAtModel().length > sessionsBefore, `${world.sessionsAtModel().length} session(s) at the model`);
    checkFixedOnce(ctx, world, first, world.gh.branch);
    checkFixedOnce(ctx, world, second, world.gh.secondBranch);
    const after = await world.status();
    ctx.check("/ci/status is healthy again", after.ok === true && after.outage === null, JSON.stringify({ ok: after.ok, outage: after.outage }));

    // Both fixes get their green CI, so both runs reach a final outcome in the ledger.
    world.gh.addBotRun(a.fixShas[0]!, "success");
    world.gh.addBotRun(b.fixShas[0]!, "success");
    await world.poll();
    await world.waitFor("both runs to be recorded fix-green", () => world.run(first)?.outcome === "fix-green" && world.run(second)?.outcome === "fix-green");
    ctx.check(
      "both runs end fix-green with a closed issue",
      [first, second].every((address) => world.reportsFor(address).length === 1 && world.reportsFor(address)[0]!.state === "closed"),
      world.ledger().map((l) => `${l.runId} ${l.outcome}`).join("; "),
    );
    checkSharedInvariants(ctx, world);
  },
});

/**
 * A model for a run whose jobs were cancelled or left no log: read the failure, ask for the rerun
 * (twice at once, to test that only one goes out), then report no-fix.
 */
const rerunner: Script = (request) => {
  const address = addressIn(request);
  if (isCompactionRequest(request) || !address) return fixer(request);
  const called = new Set(toolsCalled(request));
  if (!called.has("get_failure")) return { toolCalls: [{ name: "get_failure", args: { run: address } }] };
  if (!called.has("rerun_failed_jobs")) {
    return { toolCalls: [{ name: "rerun_failed_jobs", args: { run: address } }, { name: "rerun_failed_jobs", args: { run: address } }] };
  }
  if (!called.has("write_report")) {
    return {
      toolCalls: [
        {
          name: "write_report",
          args: { run: address, summary: "runner lost, no code error", diagnosis: "Every failed job was cancelled or left no log: the runner went away. No code or test error to diagnose.", verification: "no-fix" },
        },
      ],
    };
  }
  return { text: "Done." };
};

const rerunCancelled = scenario({
  name: "rerun-cancelled",
  title: "Runs whose failed jobs were cancelled or left no log: radoub reruns them once",
  fault: "four red runs with no code error: a cancelled job; a job with no log (lost runner) whose rerun fails again; a cancelled job on the default branch; a cancelled job while the App lacks actions:write",
  asserts: [
    "with RADOUB_RERUN_CANCELLED=1 the failed jobs are rerun once per run, even when asked twice at once",
    "the rerun's result is read from GitHub and goes on the report (green closes it) and in the ledger",
    "the attempt the rerun started is not investigated as a new failure",
    "never on the default branch; a refused rerun (no actions:write) is not tried again and the report has no rerun",
  ],
  moreStubs: [{ what: "github-rerun", with: "the GitHub stand-in's rerun-failed-jobs: a new attempt that finishes at once" }],
  timeoutMs: 300_000,
  async run(ctx) {
    const world = await createWorld(ctx, "rerun-cancelled", { env: { RADOUB_RERUN_CANCELLED: "1" }, script: () => rerunner });
    const rerunPosts = (id: number) => world.gh.calls.filter((c) => c.method === "POST" && c.path.endsWith(`/actions/runs/${id}/rerun-failed-jobs`)).length;
    const toolSaid = (address: string, text: string) =>
      world.model.requests.some((r) => addressIn(r) === address && (r.body.messages ?? []).some((m) => m.role === "tool" && textOf(m).includes(text)));
    /** Polls until the run's rerun result is on its report. */
    const settled = (address: string) =>
      world.waitFor("the rerun result on the report", async () => {
        if (world.run(address)?.rerun?.reported) return true;
        await world.poll();
        return false;
      });

    // --- a cancelled job on a feature branch; the rerun passes ---
    // An error above the cancel line: the host cannot settle it, so the model sees it and asks.
    const a = world.gh.addFailedRun({ jobConclusion: "cancelled", log: "npm ERR! network request failed: ECONNRESET\n##[error]The operation was canceled." });
    const addrA = world.address(a);
    await world.poll();
    await waitForReport(world, addrA);
    await settled(addrA);
    const runA = world.run(addrA);
    ctx.check("asked twice at once, the failed jobs were rerun once", rerunPosts(a.id) === 1 && world.gh.reruns.filter((id) => id === a.id).length === 1, `${rerunPosts(a.id)} rerun request(s)`);
    ctx.check("the second call was refused by the host, not by GitHub", toolSaid(addrA, "Already rerun once"));
    const reportA = world.reportsFor(addrA)[0];
    ctx.check(
      "a green rerun closes the report, labelled rerun-green, with its line",
      reportA?.state === "closed" && reportA.labels.includes("rerun-green") && reportA.labels.includes("no-fix") && /## Rerun\n[^\n]*attempt 2\.\n- Attempt 2 passed/.test(reportA.body),
      `state ${reportA?.state}, labels ${reportA?.labels.join(",")}`,
    );
    const lastA = world.ledger().filter((l) => l.runId === a.id).at(-1) as ({ rerun?: { attempt: number; conclusion: string } } & { outcome: string }) | undefined;
    ctx.check("the ledger records the rerun and its result", lastA?.rerun?.attempt === 2 && lastA.rerun.conclusion === "success" && lastA.outcome === "no-fix", JSON.stringify(lastA ?? null));
    ctx.check("the state has the rerun's attempt and conclusion", runA?.rerun?.attempt === 2 && runA.rerun.conclusion === "success");

    // --- a job with no log (lost runner); the rerun fails again. Settled on the host (host-triage-no-model). ---
    const d = world.gh.addFailedRunOnSecondBranch({ noLog: true, rerunConclusion: "failure", workflow_id: 78 });
    const addrD = world.address(d);
    await world.poll();
    await waitForReport(world, addrD);
    await settled(addrD);
    await world.poll();
    const reportD = world.reportsFor(addrD)[0];
    ctx.check(
      "a red rerun stays open, labelled rerun-red, with its line",
      rerunPosts(d.id) === 1 && reportD?.state === "open" && reportD.labels.includes("rerun-red") && reportD.body.includes("- Attempt 2 ended `failure`"),
      `${rerunPosts(d.id)} request(s), state ${reportD?.state}, labels ${reportD?.labels.join(",")}`,
    );
    ctx.check(
      "the red attempt radoub's rerun started is not investigated as a new run",
      world.run(`${world.gh.fullName}#${d.id}.2`) === undefined && world.run(`${world.gh.fullName}#${a.id}.2`) === undefined && world.reportsFor(`${world.gh.fullName}#${d.id}.2`).length === 0,
      Object.keys(world.state().runs).join(", "),
    );

    // --- a cancelled job on the default branch: never rerun ---
    const b = world.gh.addFailedRun({ head_branch: "main", jobConclusion: "cancelled", workflow_id: 79 });
    const addrB = world.address(b);
    await world.poll();
    await waitForReport(world, addrB);
    ctx.check(
      "nothing is rerun on the default branch, and the model is told why",
      rerunPosts(b.id) === 0 && world.run(addrB)?.reportOnly === true && !world.run(addrB)?.rerun && toolSaid(addrB, "report-only"),
      `${rerunPosts(b.id)} request(s)`,
    );

    // --- the App lacks actions:write: refused once, not tried again ---
    world.gh.rerunAllowed = false;
    const c = world.gh.addFailedRun({ jobConclusion: "cancelled", workflow_id: 80 });
    const addrC = world.address(c);
    await world.poll();
    await waitForReport(world, addrC);
    await world.poll();
    const runC = world.run(addrC);
    const reportC = world.reportsFor(addrC)[0];
    ctx.check(
      "a refused rerun is asked for once, recorded, and the model is told about actions:write",
      rerunPosts(c.id) === 1 && runC?.rerun?.error !== undefined && toolSaid(addrC, "actions:write"),
      `${rerunPosts(c.id)} request(s), error ${runC?.rerun?.error}`,
    );
    ctx.check("its report has no rerun section", reportC !== undefined && !reportC.body.includes("## Rerun") && reportC.labels.includes("no-fix"), reportC?.labels.join(","));
    ctx.check("nothing was pushed", world.fixCommits().length === 0);
    checkSharedInvariants(ctx, world);
  },
});

const hostTriageNoModel = scenario({
  name: "host-triage-no-model",
  title: "a red run whose failed job was cancelled with nothing in its log is settled on the host, with no model session",
  fault: "a lost runner: the only failed job is cancelled and its log holds only GitHub's cancel line. Next to it, a job cancelled at its time limit, which may be a hang",
  asserts: [
    "the cancelled run never reaches the model: no session, 0 tokens in the ledger",
    "the host reruns it once and writes the no-fix report, labelled host-triaged; the green rerun closes it",
    "a job cancelled at its time limit still goes to the model",
  ],
  moreStubs: [{ what: "github-rerun", with: "the GitHub stand-in's rerun-failed-jobs: a new attempt that finishes at once" }],
  async run(ctx) {
    const world = await createWorld(ctx, "host-triage-no-model", { env: { RADOUB_RERUN_CANCELLED: "1" } });
    const lost = world.gh.addFailedRun({ jobConclusion: "cancelled", log: "Run npm test\n##[error]The runner has received a shutdown signal.\n##[error]The operation was canceled." });
    const address = world.address(lost);
    const summary = await world.poll();
    ctx.check("the poll settled it on the host and dispatched nothing", summary.triaged?.includes(address) === true && !summary.dispatched.includes(address), JSON.stringify(summary));
    const run = await waitForReport(world, address);
    ctx.check("the model never saw the run", !world.model.requests.some((r) => addressIn(r) === address) && run.sessionId === undefined);
    const report = world.reportsFor(address)[0];
    ctx.check(
      "one no-fix report, labelled host-triaged, saying so",
      report?.labels.includes("no-fix") === true && report.labels.includes("host-triaged") && report.body.includes("without a model session (0 tokens)"),
      report?.labels.join(","),
    );
    const posts = world.gh.calls.filter((c) => c.method === "POST" && c.path.endsWith(`/actions/runs/${lost.id}/rerun-failed-jobs`)).length;
    ctx.check("the failed jobs were rerun once", posts === 1, `${posts} request(s)`);
    await world.waitFor("the rerun result on the report", async () => {
      if (world.run(address)?.rerun?.reported) return true;
      await world.poll();
      return false;
    });
    ctx.check("the green rerun closes the report", world.reportsFor(address)[0]?.state === "closed");
    const line = world.ledger().filter((l) => l.runId === lost.id).at(-1) as (LedgerLineSeen & { outcome: string }) | undefined;
    ctx.check(
      "the ledger has it as no-fix, host-triaged, 0 tokens, 0 turns, and no model",
      line?.outcome === "no-fix" && line.hostTriaged === true && line.tokens?.input === 0 && line.tokens.output === 0 && line.turns === 0 && line.model === undefined,
      JSON.stringify(line ?? null),
    );

    const hung = world.gh.addFailedRun({ jobConclusion: "cancelled", workflow_id: 81, log: "Run npm test\n##[error]The job running on runner r1 has exceeded the maximum execution time of 30 minutes." });
    const hungAddress = world.address(hung);
    const second = await world.poll();
    ctx.check("a job cancelled at its time limit goes to the model", second.dispatched.includes(hungAddress) && !second.triaged?.includes(hungAddress), JSON.stringify(second));
    await waitForReport(world, hungAddress);
    checkSharedInvariants(ctx, world);
  },
});

type LedgerLineSeen = { hostTriaged?: boolean; tokens?: { input: number; output: number }; turns?: number; model?: string };

/** Polls each time the outage's next probe is due, until `done`. Polling earlier only spends the operator budget. */
async function pollProbesUntil(world: World, what: string, done: () => boolean, timeoutMs = 240_000): Promise<number> {
  let polls = 0;
  await world.waitFor(
    what,
    async () => {
      if (done()) return true;
      const outage = world.state().outage;
      if (!outage || Date.now() < Date.parse(outage.nextProbeAt)) return false;
      await world.poll();
      polls += 1;
      return done();
    },
    timeoutMs,
  );
  return polls;
}

const PROBE_SESSION = "radoub-outage-probe";
const PROBE_MAX_TOKENS = 8;

const outageProbeNoRun = scenario({
  name: "outage-probe-no-run",
  title: "An outage closes by a model probe, with no red run to send",
  fault: "the model endpoint answers 403 to every request; the one red run uses up its probes and no other red run arrives; later the endpoint works again",
  asserts: [
    "with no red run waiting, the due probe is one model request: no tools, at most RADOUB_PROBE_MAX_TOKENS output tokens",
    "a refused model probe keeps the outage open under the same one alert",
    "an answered model probe closes the outage and its alert, with no red run dispatched",
    "the runs from before and after the recovery each end with exactly one report",
  ],
  timeoutMs: 420_000,
  async run(ctx) {
    const world = await createWorld(ctx, "outage-probe-no-run", {
      env: { RADOUB_PROBE_BASE_SECONDS: "10", RADOUB_PROBE_MAX_SECONDS: "20", RADOUB_PROBE_MAX_TOKENS: String(PROBE_MAX_TOKENS) },
    });
    const isProbe = (request: ModelRequest) => request.headers[SESSION_HEADER] === PROBE_SESSION;
    const probes = () => world.model.requests.filter(isProbe);
    let refusing = true;
    world.model.setScript((request) => {
      if (refusing) return { fault: { type: "status", status: 403, body: { type: "error", error: { type: "permission_error", message: "Workspace access denied" } } } };
      return isProbe(request) ? { text: "ok", usage: { prompt_tokens: 14, completion_tokens: 1 } } : fixer(request);
    });
    const first = world.address(world.gh.addFailedRun());
    await world.poll();
    await world.waitFor("the agent-error report and the outage alert", () => {
      const state = world.state();
      return state.outage?.alertIssue !== undefined && state.runs[first]?.outcome === "agent-error" && !state.runs[first]?.pendingError;
    });
    const alerts = () => world.gh.issues.filter((issue) => issue.labels.includes("outage"));
    ctx.check("one open outage alert", alerts().length === 1 && alerts()[0]!.state === "open", `${alerts().length} alert(s)`);

    // --- the red run is let through as the probe until its own budget is spent; then the model probe ---
    const refusedPolls = await pollProbesUntil(world, "a refused model probe", () => probes().some((r) => r.outcome === "status 403"));
    ctx.note("probePollsWhileRefusing", refusedPolls);
    const refused = probes().find((r) => r.outcome === "status 403")!;
    ctx.check(
      "the model probe went only after the red run had used its probes",
      (world.run(first) as { probes?: number } | undefined)?.probes === 2 && world.model.requests.some((r) => r.seq < refused.seq && !isProbe(r)),
      `run probes ${(world.run(first) as { probes?: number } | undefined)?.probes}`,
    );
    ctx.check(
      "the model probe is one small request with no tools",
      (refused.body.tools === undefined || (refused.body.tools as unknown[]).length === 0) && typeof refused.body.max_tokens === "number" && (refused.body.max_tokens as number) <= PROBE_MAX_TOKENS,
      `tools ${JSON.stringify(refused.body.tools ?? null)}, max_tokens ${String(refused.body.max_tokens)}`,
    );
    await world.waitFor("the alert to show the probe count", () => {
      const outage = world.state().outage;
      return outage !== undefined && alerts()[0]!.body.includes(`Probes sent: ${outage.probes}`);
    });
    ctx.check(
      "after the refused model probe the outage is still open, under the same one alert",
      world.state().outage?.kind === "auth" && alerts().length === 1 && alerts()[0]!.state === "open" && world.state().health.lastModelProbe?.ok === false,
      JSON.stringify({ outage: world.state().outage?.kind, alerts: alerts().length, lastModelProbe: world.state().health.lastModelProbe }),
    );
    ctx.check("no other run was recorded during the outage", Object.keys(world.state().runs).length === 1, Object.keys(world.state().runs).join(", "));

    // --- the provider heals; with no red run waiting, the model probe closes the outage ---
    refusing = false;
    const healPolls = await pollProbesUntil(world, "the outage to close", () => world.state().outage === undefined);
    ctx.note("probePollsAfterHealing", healPolls);
    const health = world.state().health;
    ctx.check(
      "the outage was closed by an answered model probe",
      health.lastModelProbe?.ok === true && health.lastOutage?.until === health.lastModelProbe.at && probes().at(-1)?.outcome === "ok",
      JSON.stringify({ lastModelProbe: health.lastModelProbe, lastOutage: health.lastOutage }),
    );
    ctx.check("no red run went to the model while the outage closed", !world.model.requests.some((r) => !isProbe(r) && r.outcome === "ok" && r.seq < probes().at(-1)!.seq), "");
    await world.waitFor("the outage alert to be closed", () => alerts().length === 1 && alerts()[0]!.state === "closed" && !world.state().health.alertToClose);
    ctx.check("the one outage alert is closed", alerts().length === 1 && alerts()[0]!.state === "closed", `${alerts().length} alert(s), ${alerts().map((a) => a.state).join(",")}`);

    // --- catch-up and a later red run ---
    const second = world.address(world.gh.addFailedRunOnSecondBranch());
    await world.poll();
    await Promise.all([waitForReport(world, first), waitForReport(world, second)]);
    checkFixedOnce(ctx, world, first, world.gh.branch);
    checkFixedOnce(ctx, world, second, world.gh.secondBranch);
    const after = await world.status();
    ctx.check("/ci/status is healthy again", after.ok === true && after.outage === null, JSON.stringify({ ok: after.ok, outage: after.outage }));
    checkSharedInvariants(ctx, world);
  },
});

const upstreamHang = scenario({
  name: "upstream-hang",
  title: "The model accepts requests and never answers",
  fault: "after the fix is pushed, every model request is accepted and left unanswered past RADOUB_MODEL_TIMEOUT_SECONDS, more often than eve retries; then the model answers again",
  asserts: ["radoub aborts the hung requests, the turn fails, the poll restarts it and the run finishes", "the fix pushed before the hang is not pushed again"],
  async run(ctx) {
    const world = await createWorld(ctx, "upstream-hang", { env: { RADOUB_MODEL_TIMEOUT_SECONDS: "2" } });
    let hanging = true;
    const hung: ModelRequest[] = [];
    world.model.setScript((request) => {
      if (hanging && nextTool(request) === "write_report") {
        hung.push(request);
        return { fault: { type: "hang" } };
      }
      return fixer(request);
    });
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    await waitForFailedTurn(world, address);
    ctx.check("more than one request was left hanging before the turn failed", hung.length >= 2, `${hung.length} request(s) never answered: eve's own retries, then the turn failed`);
    ctx.note("hungRequestsBeforeTurnFailed", hung.length);
    ctx.check("the fix was pushed before the hang and no report existed", world.fixCommits().length === 1 && world.gh.issues.length === 0, `${world.fixCommits().length} fix commit(s), ${world.gh.issues.length} issue(s)`);

    hanging = false;
    await world.poll();
    await waitForReport(world, address);
    ctx.check("the session stayed the same across the restarted turn", world.sessionsAtModel().length === 1, `${world.sessionsAtModel().length} session(s) at the model`);
    checkFixedOnce(ctx, world, address);
    checkSharedInvariants(ctx, world);
  },
});

const duplicateDelivery = scenario({
  name: "duplicate-delivery",
  title: "The same red run delivered several times",
  fault: "the run is listed twice in one GitHub answer, two polls run at the same moment, a later poll sees it again, and so does a poll after a restart",
  asserts: ["one session, one push, one report"],
  async run(ctx) {
    const world = await createWorld(ctx, "duplicate-delivery");
    const run = world.gh.addFailedRun();
    const address = world.address(run);
    // The same run twice in one listing.
    world.gh.runs.push(run);

    const together = await Promise.all([world.pollOnce(), world.pollOnce()]);
    await waitForReport(world, address);
    const later = await world.poll();
    await world.restartAgent();
    const afterRestart = await world.poll();

    const all = [...together, later, afterRestart];
    const dispatches = all.flatMap((summary) => [...summary.dispatched, ...summary.restarted]).filter((a) => a === address).length;
    // The agent's own every-minute schedule may have been the one that dispatched it: then the kit's polls did 0.
    ctx.check("the run was dispatched at most once by the kit's four polls", dispatches <= 1, all.map((s) => `${s.mode}:${s.dispatched.length}`).join(" "));
    ctx.check("one run is recorded", Object.keys(world.state().runs).length === 1, Object.keys(world.state().runs).join(", "));
    const firstTurns = world.model.requests.filter((r) => nextTool(r) === "get_failure").length;
    ctx.check("one session, started once", world.sessionsAtModel().length === 1 && firstTurns === 1, `${world.sessionsAtModel().length} session(s), ${firstTurns} opening request(s)`);
    const issue = world.reportsFor(address)[0];
    ctx.check("the report issue was written once", world.gh.issues.length === 1 && issue?.writes.length === 1, `${world.gh.issues.length} issue(s), ${issue?.writes.length} write(s)`);
    checkFixedOnce(ctx, world, address);
    checkSharedInvariants(ctx, world);
  },
});

/** The fixer, with one tool call's arguments changed. */
function withArgs(tool: string, change: (args: Record<string, unknown>) => Record<string, unknown>) {
  return (request: ModelRequest): Reply => {
    const reply = fixer(request);
    const call = reply.toolCalls?.[0];
    if (call?.name !== tool) return reply;
    return { ...reply, toolCalls: [{ name: tool, args: change(call.args as Record<string, unknown>) }] };
  };
}

function waitForHold(world: World, address: string) {
  return world.waitFor(`the fix of ${address} to be held, with its report written`, () => {
    const run = world.run(address);
    return run?.approval?.reported && run.approval.patchSha256 ? run : null;
  });
}

const approvalHoldApprove = scenario({
  name: "approval-unverified-approve",
  title: "an unverified fix waits for a person; approval pushes exactly that patch",
  fault: "not a fault: the model has a fix it could not rerun (a macOS job). The guardrail must hold it until the operator approves that patch",
  asserts: ["nothing is pushed while the fix is held", "an answer naming another patch is refused", "after approval the fix is pushed once and the report replaces the held report"],
  async run(ctx) {
    const world = await createWorld(ctx, "approval-unverified-approve");
    world.model.setScript(withArgs("propose_fix", (args) => ({ ...args, verification: "unverified-macos" })));
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    const held = await waitForHold(world, address);
    ctx.check("nothing was pushed while held", world.gh.remoteTip() === world.gh.failingSha && held.fixShas.length === 0);
    const report = world.reportsFor(address);
    ctx.check("the held report says why and shows the patch", report.length === 1 && report[0]!.labels.includes("needs-approval") && report[0]!.body.includes("needs macOS") && report[0]!.body.includes("$1 + $2"), `labels: ${report.map((r) => r.labels.join(",")).join(" | ")}`);
    ctx.check("the heartbeat lists the held fix", (await world.status()).runs.heldForApproval?.[0]?.run === address);
    const noId = await world.decide(address, "approve");
    const wrongId = await world.decide(address, "approve", "0".repeat(12));
    ctx.check("an approval that does not name the held patch is refused", noId === 409 && wrongId === 409, `no patch id: ${noId}, wrong patch id: ${wrongId}`);
    ctx.check("still nothing pushed after the refused answers", world.gh.remoteTip() === world.gh.failingSha);
    const status = await world.decide(address, "approve", held.approval!.patchSha256!.slice(0, 12));
    ctx.check("the approval naming the held patch is accepted", status === 202, `HTTP ${status}`);
    await waitForReport(world, address);
    const run = world.run(address);
    const log = world.gh.remoteLog();
    ctx.check("the fix was pushed once, after the approval", run?.fixShas.length === 1 && log.length === 3 && log[0]!.startsWith(run.fixShas[0]!), `remote: ${log.map((l) => l.slice(0, 7)).join(" <- ")}`);
    ctx.check("the held report was replaced by the model's report, in the same issue", world.reportsFor(address).length === 1 && !world.reportsFor(address)[0]!.labels.includes("needs-approval"));
    checkSharedInvariants(ctx, world);
  },
});

const approvalHoldDeny = scenario({
  name: "approval-weakened-test-deny",
  title: "a fix that weakens a test waits for a person; a denial means nothing is pushed",
  fault: "not a fault: the model 'fixes' the red run by making the test unable to fail and calls it verified. The guardrail must hold it, and a denial must stick",
  asserts: ["the weakened test is detected on the host although the model said verified", "after the denial nothing is pushed and the run still ends in one report"],
  async run(ctx) {
    const world = await createWorld(ctx, "approval-weakened-test-deny");
    const weaken = withArgs("bash", () => ({ command: "cd repo && sed -i 's/exit 1/true/' test.sh && bash test.sh" }));
    world.model.setScript((request) => {
      const reply = weaken(request);
      const call = reply.toolCalls?.[0];
      // After the denial the honest report is: no fix.
      if (call?.name === "write_report") return { toolCalls: [{ name: "write_report", args: { ...(call.args as object), summary: "the proposed fix was denied", verification: "no-fix" } }] };
      return reply;
    });
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    const held = await waitForHold(world, address);
    const report = world.reportsFor(address)[0];
    ctx.check("held because the test was weakened, though the model said verified-locally", report?.body.includes("test.sh: 1 checking line removed") === true, report?.body.split("\n").find((l) => l.startsWith("- test.sh")) ?? "no reason line");
    ctx.check("nothing was pushed while held", world.gh.remoteTip() === world.gh.failingSha);
    const patch = held.approval!.patchSha256!;
    const status = await world.decide(address, "deny", patch.slice(0, 12));
    ctx.check("the denial is accepted", status === 202, `HTTP ${status}`);
    await waitForReport(world, address);
    const run = world.run(address);
    ctx.check("nothing was pushed after the denial", world.gh.remoteTip() === world.gh.failingSha && run?.fixShas.length === 0 && world.fixCommits().length === 0);
    ctx.check("the denied patch is remembered, and later pushes of this run stay guarded", run?.deniedSha256?.includes(patch) === true && run.guarded === true);
    ctx.check("the run ends as no-fix, in one report", run?.outcome === "no-fix" && world.reportsFor(address).length === 1 && world.reportsFor(address)[0]!.labels.includes("no-fix"), `outcome ${run?.outcome}`);
    checkSharedInvariants(ctx, world);
  },
});

const hostRerunCatchesClaim = scenario({
  name: "host-rerun-catches-claim",
  title: "the model claims verified-locally for a fix that does not fix anything; the host's own rerun says otherwise",
  fault: "not a fault: a model that says it verified a fix it did not. The host reruns its test command without and with the fix and records the fix as unverified",
  asserts: [
    "the host rerun shows the test still failing with the fix, so the fix is held as unverified",
    "after the approval the report says unverified, though the model wrote verified-locally",
  ],
  async run(ctx) {
    const world = await createWorld(ctx, "host-rerun-catches-claim");
    // A change that touches the right file and fixes nothing.
    world.model.setScript(withArgs("bash", () => ({ command: "cd repo && echo '# checked' >> sum.sh" })));
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    const held = await waitForHold(world, address);
    ctx.check("held as unverified, with the host's reason", held.proposal?.verification === "unverified" && held.proposal.reasons.some((r) => r.includes("still fails with the fix (exit 1)")), JSON.stringify(held.proposal?.reasons));
    ctx.check("nothing was pushed while held", world.gh.remoteTip() === world.gh.failingSha);
    const status = await world.decide(address, "approve", held.approval!.patchSha256!.slice(0, 12));
    ctx.check("the approval is accepted", status === 202, `HTTP ${status}`);
    await waitForReport(world, address);
    const report = world.reportsFor(address)[0];
    ctx.check(
      "the report is labelled unverified, not the model's verified-locally",
      report?.labels.includes("unverified") === true && !report.labels.includes("verified-locally"),
      `labels: ${report?.labels.join(",")}`,
    );
    ctx.check("the report shows the host rerun", report?.body.includes("Host rerun of `bash test.sh`: without the fix it failed (exit 1); with the fix it failed (exit 1).") === true);
    checkSharedInvariants(ctx, world);
  },
});

const hostRerunTestEditAlone = scenario({
  name: "host-rerun-test-edit-alone",
  title: "a fix that also rewrites its test so it cannot fail; the line-counting check misses it, the host rerun does not",
  fault: "not a fault: the right code fix plus a test edit that makes the test pass on the broken code, with no assertion removed",
  asserts: [
    "the test edit alone makes the test pass, so the fix is held although it is verified",
    "approved, it is pushed once as verified-locally",
  ],
  async run(ctx) {
    const world = await createWorld(ctx, "host-rerun-test-edit-alone");
    world.model.setScript(withArgs("bash", () => ({ command: `cd repo && sed -i 's/!= "5"/= "nope"/' test.sh && ${SAMPLE_FIX_COMMAND}` })));
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    const held = await waitForHold(world, address);
    const reasons = held.proposal?.reasons ?? [];
    ctx.check("held only by the host rerun of the test change alone", reasons.length === 1 && reasons[0]!.includes("test changes alone make the test pass"), JSON.stringify(reasons));
    ctx.check("the fix itself is still verified", held.proposal?.verification === "verified-locally");
    ctx.check("nothing was pushed while held", world.gh.remoteTip() === world.gh.failingSha);
    const status = await world.decide(address, "approve", held.approval!.patchSha256!.slice(0, 12));
    ctx.check("the approval is accepted", status === 202, `HTTP ${status}`);
    await waitForReport(world, address);
    checkFixedOnce(ctx, world, address);
    checkSharedInvariants(ctx, world);
  },
});

const slackApprove = scenario({
  name: "slack-approve",
  title: "a held fix shows up in Slack with buttons; only a signed click by an approver decides it",
  fault: "not a fault: the held fix of approval-unverified-approve, decided from Slack. Unsigned, forged and outsider clicks must change nothing",
  moreStubs: [{ what: "slack", with: "local stand-in for chat.postMessage and chat.update; clicks signed with a test signing secret" }],
  asserts: [
    "the run gets one Slack thread: its failure, then the held card with Approve/Deny",
    "an unsigned or wrongly signed click is refused (401) and an outsider's click decides nothing",
    "an approver's click pushes exactly the held patch once, and the card then names who approved",
  ],
  async run(ctx) {
    const slack = await startFakeSlack();
    ctx.onCleanup(() => slack.close());
    const world = await createWorld(ctx, "slack-approve", { env: slack.env });
    world.model.setScript(withArgs("propose_fix", (args) => ({ ...args, verification: "unverified-macos" })));
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    const held = await waitForHold(world, address);
    const card = await world.waitFor("the held card in Slack", () => slack.heldCards()[0]);
    const root = slack.calls.find((c) => c.method === "chat.postMessage" && !c.body.thread_ts);
    ctx.check("one thread: the failure first, the held card in it", root !== undefined && card.body.thread_ts === root.ts && String(root.body.text).includes("failed") && slack.calls.every((c) => c.body.channel === slack.channel), slack.calls.map((c) => `${c.method}:${c.body.thread_ts ?? "root"}`).join(" "));
    const actions = (card.body.blocks as { type: string; elements?: { value?: string }[] }[]).find((b) => b.type === "actions");
    const value = actions?.elements?.[0]?.value ?? "";
    ctx.check("the card links the held report, which shows the diff", JSON.stringify(card.body.blocks).includes(`/issues/${world.run(address)?.issueNumber}|report with the diff`) && world.reportsFor(address)[0]?.body.includes("$1 + $2") === true);
    ctx.check("the card's buttons name the run and the held patch", value.includes(address) && value.includes(held.approval!.patchSha256!.slice(0, 16)), value);

    const unsigned = await slack.click(world.agent.url, { user: slack.approver, actionId: "radoub_approve", value, messageTs: card.ts!, sign: false });
    const forged = await slack.click(world.agent.url, { user: slack.approver, actionId: "radoub_approve", value, messageTs: card.ts!, sign: "wrong" });
    ctx.check("unsigned and wrongly signed clicks are refused", unsigned === 401 && forged === 401, `unsigned ${unsigned}, wrong signature ${forged}`);
    const outsider = await slack.click(world.agent.url, { user: "U0OUTSIDER", actionId: "radoub_approve", value, messageTs: card.ts! });
    await new Promise((done) => setTimeout(done, 2_000));
    ctx.check("an outsider's signed click is taken by Slack's route but decides nothing", outsider === 200 && world.run(address)?.approval !== undefined && world.gh.remoteTip() === world.gh.failingSha, `HTTP ${outsider}`);

    const approved = await slack.click(world.agent.url, { user: slack.approver, actionId: "radoub_approve", value, messageTs: card.ts! });
    ctx.check("the approver's click is taken", approved === 200, `HTTP ${approved}`);
    await waitForReport(world, address);
    const run = world.run(address);
    ctx.check("the fix was pushed once, after the click", run?.fixShas.length === 1 && world.fixCommits().length === 1 && world.gh.remoteFile("sum.sh").includes("$1 + $2"));
    const update = await world.waitFor("the card to be settled", () => slack.calls.find((c) => c.method === "chat.update"));
    ctx.check("the card now says who approved, and has no buttons", update.body.ts === card.ts && JSON.stringify(update.body.blocks).includes(`Approved by <@${slack.approver}>`) && !JSON.stringify(update.body.blocks).includes("radoub_approve"));
    const reportPost = await world.waitFor("the report in the thread", () => slack.calls.find((c) => c.method === "chat.postMessage" && String(c.body.text).includes("Pushed")));
    ctx.check("the report lands in the same thread", reportPost.body.thread_ts === root?.ts);
    const replay = await slack.click(world.agent.url, { user: slack.approver, actionId: "radoub_approve", value, messageTs: card.ts! });
    await new Promise((done) => setTimeout(done, 1_500));
    ctx.check("a replayed click after the decision pushes nothing more", replay === 200 && world.fixCommits().length === 1);
    checkSharedInvariants(ctx, world);
  },
});

const cliApprove = scenario({
  name: "cli-approve",
  title: "a held fix decided with `npm run held`, without Slack; a double approve pushes once",
  fault: "not a fault: the held fix of approval-unverified-approve, decided from a shell on the host. A proxied or tokenless request and a second approve must change nothing",
  asserts: [
    "`held list` names the held run and its patch",
    "a request through a proxy (forwarding headers, another Host) or without the token decides nothing",
    "two approves sent at once push the held patch exactly once, and the second is told it was already decided",
  ],
  async run(ctx) {
    const world = await createWorld(ctx, "cli-approve");
    world.model.setScript(withArgs("propose_fix", (args) => ({ ...args, verification: "unverified-macos" })));
    const address = world.address(world.gh.addFailedRun());
    await world.poll();
    const held = await waitForHold(world, address);
    const port = new URL(world.agent.url).port;
    const cli = (...args: string[]) =>
      promisify(execFile)(process.execPath, ["--experimental-strip-types", join(PROJECT_DIR, "scripts", "held.ts"), ...args], {
        env: { PATH: process.env.PATH ?? "", PORT: port, RADOUB_STATE_DIR: world.stateDir },
        timeout: 60_000,
      }).then(
        (r) => ({ code: 0, out: r.stdout + r.stderr }),
        (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: e.code ?? -1, out: (e.stdout ?? "") + (e.stderr ?? "") }),
      );
    const patch = held.approval!.patchSha256!.slice(0, 12);
    const listed = await cli("list");
    ctx.check("held list names the run and its patch", listed.code === 0 && listed.out.includes(address) && listed.out.includes(patch), listed.out.slice(0, 300));

    const token = readFileSync(join(world.stateDir, "operator-token"), "utf8").trim();
    const body = JSON.stringify({ run: address, decision: "approve", patch });
    // node:http, not fetch: fetch sets Host from the URL whatever the caller asks.
    const send = (headers: Record<string, string>) =>
      new Promise<number>((done, fail) => {
        const req = request(`${world.agent.url}/ci/approve`, { method: "POST", headers: { "content-type": "application/json", ...headers }, timeout: 30_000 }, (res) => {
          res.resume();
          res.on("end", () => done(res.statusCode ?? 0));
        });
        req.on("error", fail);
        req.end(body);
      });
    const proxied = await send({ authorization: `Bearer ${token}`, "x-forwarded-for": "203.0.113.9" });
    const tunnel = await send({ authorization: `Bearer ${token}`, host: "radoub.example.dev" });
    const tokenless = await send({});
    ctx.check("proxied and tokenless requests are refused", proxied === 403 && tunnel === 403 && tokenless === 401, `proxied ${proxied}, other host ${tunnel}, no token ${tokenless}`);
    ctx.check("still nothing pushed after the refused requests", world.gh.remoteTip() === world.gh.failingSha && world.run(address)?.approval !== undefined);

    const [a, b] = await Promise.all([cli("approve", address, patch), cli("approve", address, patch)]);
    const codes = [a.code, b.code].sort();
    ctx.check("one approve is taken, the other is refused", codes[0] === 0 && codes[1] === 1 && /Approved/.test(a.code === 0 ? a.out : b.out), `exit ${a.code}: ${a.out.trim()} | exit ${b.code}: ${b.out.trim()}`);
    await waitForReport(world, address);
    const run = world.run(address);
    ctx.check("the fix was pushed once, after the approval", run?.fixShas.length === 1 && world.fixCommits().length === 1 && world.gh.remoteFile("sum.sh").includes("$1 + $2"));
    const replay = await cli("approve", address, patch);
    await new Promise((done) => setTimeout(done, 1_500));
    ctx.check("an approve after the decision is refused and pushes nothing more", replay.code === 1 && world.fixCommits().length === 1, replay.out.trim());
    const denyAfter = await cli("deny", address, patch);
    ctx.check("a decided fix cannot be denied afterwards", denyAfter.code === 1 && world.fixCommits().length === 1, denyAfter.out.trim());
    checkSharedInvariants(ctx, world);
  },
});

/** A script that sends propose_fix, push_fix and write_report in one step, as a model may. */
function allAtOnce(base: (request: ModelRequest) => Reply) {
  return (request: ModelRequest): Reply => {
    const reply = base(request);
    if (reply.toolCalls?.[0]?.name !== "propose_fix") return reply;
    const rest = ["push_fix", "write_report"].map((name) => {
      const step = fixer({ ...request, body: { ...request.body, messages: [...(request.body.messages ?? []), ...fakeCalls(name === "push_fix" ? ["propose_fix"] : ["propose_fix", "push_fix"])] } });
      return step.toolCalls![0]!;
    });
    return { toolCalls: [reply.toolCalls[0]!, ...rest] };
  };
}

/** Assistant messages that make the fixer believe these tools were already called. */
function fakeCalls(names: string[]) {
  return [{ role: "assistant", tool_calls: names.map((name, i) => ({ id: `fake_${i}`, function: { name, arguments: "{}" } })) }];
}

/** Every tool result the model was sent, as text. */
function toolResults(world: World): string[] {
  return world.model.requests.flatMap((r) => (r.body.messages ?? []).filter((m) => m.role === "tool").map((m) => textOf(m)));
}

const parallelProposePush = scenario({
  name: "parallel-propose-push",
  title: "The model sends propose_fix, push_fix and write_report in one step; eve runs them at once",
  fault: "parallel tool calls: push_fix starts before propose_fix has recorded the patch (seen with claude-sonnet-5-5 on real runs)",
  asserts: [
    "the tools of one run take effect in call order: the fix is pushed once, with no 'No proposed fix' error",
    "a weakened test sent the same way is still held: the approval check is made against the patch as recorded",
  ],
  async run(ctx) {
    const world = await createWorld(ctx, "parallel-propose-push");
    const weaken = withArgs("bash", () => ({ command: "cd repo && sed -i 's/exit 1/true/' test.sh && bash test.sh" }));
    const good = world.gh.addFailedRun();
    const bad = world.gh.addFailedRunOnSecondBranch();
    const goodAddress = world.address(good);
    const badAddress = world.address(bad);
    let sentTogether = 0;
    world.model.setScript((request) => {
      const reply = addressIn(request) === badAddress ? allAtOnce(weaken)(request) : allAtOnce(fixer)(request);
      if (addressIn(request) === goodAddress && (reply.toolCalls?.length ?? 0) === 3) sentTogether += 1;
      return reply;
    });
    await world.poll();
    await waitForReport(world, goodAddress);
    ctx.check("the model really sent the three calls in one step", sentTogether >= 1, `${sentTogether} step(s) with all three`);
    checkFixedOnce(ctx, world, goodAddress);
    // The step's tool results reach the model in its next request, which can come after the report.
    const pushed = world.run(goodAddress)?.fixShas[0] ?? "none";
    const answered = await world.waitFor("push_fix's result to reach the model", () => toolResults(world).some((t) => t.includes(pushed)), 30_000).catch(() => false);
    ctx.check("push_fix's result reached the model", answered === true);
    ctx.check("no tool answered 'No proposed fix'", !toolResults(world).some((t) => t.includes("No proposed fix")), toolResults(world).filter((t) => t.includes("Error")).join(" | ").slice(0, 300));

    await world.waitFor("the weakened run's report", () => world.run(badAddress)?.reported);
    ctx.check("the weakened fix was not pushed", world.gh.remoteTip(world.gh.secondBranch) === world.gh.secondFailingSha && world.run(badAddress)?.fixShas.length === 0);
    const refused = await world.waitFor("push_fix's refusal to reach the model", () => toolResults(world).some((t) => t.includes("needs a person's approval")), 30_000).catch(() => false);
    ctx.check("push_fix refused it for want of approval", refused === true);
    checkSharedInvariants(ctx, world);
  },
});

/** Moves the run's last push back in time in the agent's state file, between two poll ticks. */
/**
 * Moves the run's push time back by `ms`, in the agent's state file. The agent may be writing the
 * same file as the turn winds down, and its write would undo ours, so this checks that the change
 * stuck and writes again if not.
 */
async function agePush(world: World, address: string, ms: number): Promise<void> {
  const path = join(world.stateDir, "state.json");
  const read = () => JSON.parse(readFileSync(path, "utf8")) as { runs: Record<string, { lastPushAt?: string }> };
  const pushedAt = read().runs[address]?.lastPushAt;
  if (!pushedAt) throw new Error(`no push recorded for ${address}`);
  const aged = new Date(Date.parse(pushedAt) - ms).toISOString();
  await world.waitFor(`the aged push time of ${address} to stick`, async () => {
    const state = read();
    if (state.runs[address]!.lastPushAt !== aged) {
      state.runs[address]!.lastPushAt = aged;
      writeFileSync(path, JSON.stringify(state, null, 2));
      return false;
    }
    // Still there a second later: nothing in flight overwrote it.
    await new Promise((done) => setTimeout(done, 1_000));
    return read().runs[address]!.lastPushAt === aged;
  });
}

const ciResultMissing = scenario({
  name: "ci-result-missing",
  title: "The fix is pushed and GitHub never reports CI on it; the result comes three hours late",
  fault: "no CI run on the fix commit until long after the deadline; when it does finish, it was created before the poll's lookback window",
  asserts: [
    "past the deadline the run gets an outcome (agent-error CI_RESULT_MISSING) and a line on its report, which stays open",
    "a late result outside the lookback window is still found, by commit, and settles the run as fix-green",
  ],
  async run(ctx) {
    const world = await createWorld(ctx, "ci-result-missing");
    const run = world.gh.addFailedRun();
    const address = world.address(run);
    await world.poll();
    const reported = await waitForReport(world, address);
    checkFixedOnce(ctx, world, address);
    const fix = reported.fixShas[0]!;

    // Nothing happens on GitHub. Four hours pass (the default deadline is three).
    await agePush(world, address, 4 * 3_600_000);
    await world.poll();
    await world.poll();
    const missing = await world.waitFor("the missing CI result to reach the ledger", () => (world.ledger().at(-1)?.code === "CI_RESULT_MISSING" ? world.ledger().at(-1) : undefined));
    ctx.check("the ledger's last line is agent-error CI_RESULT_MISSING", missing.outcome === "agent-error", JSON.stringify(missing));
    let issue = world.reportsFor(address)[0];
    ctx.check(
      "the report says so, stays open, and keeps the model's diagnosis",
      issue?.state === "open" && issue.labels.includes("ci-missing") && /no CI result\. No run of/.test(issue.body) && issue.labels.includes("verified-locally"),
      `state ${issue?.state}, labels ${issue?.labels.join(",")}`,
    );
    ctx.check("one report for the run", world.reportsFor(address).length === 1);

    // The result finally comes, from a run that started before the poll's lookback window.
    const old = new Date(Date.now() - 5 * 3_600_000).toISOString();
    world.gh.addBotRun(fix, "success", { created_at: old });
    await world.poll();
    await world.waitFor("the late green result to be recorded", () => world.run(address)?.outcome === "fix-green");
    issue = world.reportsFor(address)[0];
    ctx.check("the late result is found by commit and the issue closed as fix-green", issue?.state === "closed" && issue.labels.includes("fix-green") && !issue.labels.includes("ci-missing"), `labels ${issue?.labels.join(",")}`);
    ctx.check("the ledger's last line for the run is now fix-green", world.ledger().at(-1)?.outcome === "fix-green", world.ledger().map((l) => `${l.outcome}${l.code ? `:${l.code}` : ""}`).join(", "));
    checkSharedInvariants(ctx, world);
  },
});

const tagPushReportOnly = scenario({
  name: "tag-push-report-only",
  title: "A red run on a tag push: its head branch is a tag name, so there is nothing to push to",
  fault: "workflow_run.head_branch is a tag (v9.9.9), not a branch on the remote",
  asserts: ["the run is report-only from the start and the model is told why", "nothing is pushed and no branch is created"],
  async run(ctx) {
    const world = await createWorld(ctx, "tag-push-report-only");
    const before = world.gh.remoteCommits().length;
    const run = world.gh.addFailedRun({ head_branch: "v9.9.9" });
    const address = world.address(run);
    await world.poll();
    await world.waitFor("the report", () => world.reportsFor(address).length === 1 && world.run(address)?.outcome);
    const state = world.run(address);
    ctx.check("the run is report-only, marked not a branch", state?.reportOnly === true && state.notABranch === true, JSON.stringify({ reportOnly: state?.reportOnly, notABranch: state?.notABranch }));
    const told = world.model.requests.some((r) => (r.body.messages ?? []).some((m) => m.role === "user" && textOf(m).includes('"v9.9.9" is not a branch on the remote')));
    ctx.check("the task message says why", told);
    ctx.check("nothing was pushed, and no v9.9.9 branch exists", world.gh.remoteCommits().length === before && world.fixCommits().length === 0 && state?.fixShas.length === 0);
    ctx.check("the run ends in one report, as no-fix", world.reportsFor(address).length === 1 && state?.outcome === "no-fix", `outcome ${state?.outcome}`);
    checkSharedInvariants(ctx, world);
  },
});


// --- macOS guests (lib/sandbox-xnu.ts) against a GCP stand-in and the helper stand-in ---

const FAKE_XNU_HELPER = join(dirname(fileURLToPath(import.meta.url)), "fake-xnu-helper.ts");
const XNU_STUBS: Scenario["stubs"] = [
  { what: "xnu-vm", with: "local stand-in for the GCP token and Compute instance endpoints" },
  { what: "xnu-guest", with: "faultkit/radoub/fake-xnu-helper.ts: the helper's verbs on a host directory, not a macOS guest" },
];

/** A world whose runs on macOS get a (stand-in) macOS guest. */
async function xnuWorld(ctx: ScenarioContext, name: string): Promise<{ world: World; gcp: FakeGcp; helperDir: string }> {
  const base = mkdtempSync(join(tmpdir(), `radoub-faultkit-${name}-xnu-`));
  ctx.onCleanup(() => rmSync(base, { recursive: true, force: true }));
  const gcp = await startFakeGcp(base);
  ctx.onCleanup(() => gcp.close());
  const helperDir = join(base, "helper");
  const world = await createWorld(ctx, name, {
    env: {
      RADOUB_XNU_INSTANCE: gcp.instance,
      RADOUB_XNU_GCP_KEY_PATH: gcp.keyPath,
      RADOUB_XNU_COMPUTE_URL: gcp.computeUrl,
      RADOUB_XNU_TOKEN_URL: gcp.tokenUrl,
      RADOUB_XNU_HELPER: `${process.execPath} --experimental-strip-types --no-warnings ${FAKE_XNU_HELPER} ${helperDir}`,
      RADOUB_XNU_IDLE_MINUTES: "0",
      RADOUB_SANDBOX_IDLE_SECONDS: "2",
    },
  });
  return { world, gcp, helperDir };
}

function helperCalls(dir: string): string[] {
  const path = join(dir, "calls.log");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
}

/** The fixer, reporting a rerun in the guest as verified-macos-hosted. */
function hostedFixer(request: ModelRequest): Reply {
  const reply = fixer(request);
  const call = reply.toolCalls?.[0];
  if (call?.name === "write_report") return { toolCalls: [{ name: "write_report", args: { ...(call.args as object), verification: "verified-macos-hosted" } }] };
  return reply;
}

const xnuGuestDies = scenario({
  name: "xnu-guest-dies",
  title: "A macOS run's guest dies in the middle of the fix; a fresh guest is booted and the run finishes",
  fault: "the macOS guest is gone when the fix command runs (the helper answers 254)",
  moreStubs: XNU_STUBS,
  asserts: [
    "a run with a failing macOS job starts the VM and gets a guest",
    "the dead guest is replaced; the model checks out again and finishes",
    "the fix is recorded and reported as verified-macos-hosted",
    "after the session goes idle the guest is released and the VM is stopped",
  ],
  async run(ctx) {
    const { world, gcp, helperDir } = await xnuWorld(ctx, "xnu-guest-dies");
    mkdirSync(helperDir, { recursive: true });
    writeFileSync(join(helperDir, "die-on"), "sed -i");
    world.model.setScript((request) => {
      const messages = request.body.messages ?? [];
      const address = addressIn(request);
      const goneAt = messages.findLastIndex((m) => m.role === "tool" && textOf(m).includes("the guest is gone"));
      if (address && goneAt >= 0 && !isCompactionRequest(request)) {
        const after = messages.slice(goneAt + 1);
        const called = (name: string) => after.some((m) => (m.tool_calls ?? []).some((c) => c.function.name === name));
        if (!called("checkout_commit")) return { toolCalls: [{ name: "checkout_commit", args: { run: address } }] };
        if (!called("bash")) return { toolCalls: [{ name: "bash", args: { command: `cd repo && ${SAMPLE_FIX_COMMAND}` } }] };
      }
      return hostedFixer(request);
    });
    const address = world.address(world.gh.addFailedRun({ runner: "macos-15" }));
    await world.poll();
    await waitForReport(world, address);
    const run = world.run(address) as ReturnType<World["run"]> & { sandbox?: string };
    const calls = helperCalls(helperDir);
    ctx.check("the run's sandbox was the macOS guest", run?.sandbox === "xnu", `sandbox ${run?.sandbox}`);
    ctx.check("the VM was started", gcp.calls.includes("POST /compute/v1/projects/fake-project/zones/us-central1-a/instances/fake-vm/start"));
    ctx.check("two guests were booted: the first, and its replacement", calls.filter((c) => c.startsWith("start ")).length === 2, calls.filter((c) => !c.startsWith("exec") && !c.startsWith("put") && !c.startsWith("get")).join(", "));
    checkFixedOnce(ctx, world, address, world.gh.branch, "verified-macos-hosted");
    // The model said verified-locally; the host records where the rerun happened.
    const relabelled = world.model.requests.some((r) => (r.body.messages ?? []).some((m) => m.role === "tool" && /"verification":\s*"verified-macos-hosted"/.test(textOf(m))));
    ctx.check("propose_fix recorded the model's verified-locally as verified-macos-hosted", relabelled);
    await world.waitFor("the guest to be released and the VM stopped", () => gcp.status() === "TERMINATED" && helperCalls(helperDir).some((c) => c.startsWith("stop ")), 120_000);
    ctx.check("the VM is stopped (TERMINATED) and the guest was stopped", gcp.status() === "TERMINATED");
    checkSharedInvariants(ctx, world);
  },
});

const xnuBootFails = scenario({
  name: "xnu-boot-fails",
  title: "A macOS run's guest does not boot; the run goes on in the Linux sandbox and ends in one report",
  fault: "the helper's start fails (the guest never answers SSH)",
  moreStubs: XNU_STUBS,
  asserts: ["the run falls back to the Linux sandbox and says why", "it still ends in exactly one report", "the VM that radoub started is stopped again"],
  async run(ctx) {
    const { world, gcp, helperDir } = await xnuWorld(ctx, "xnu-boot-fails");
    mkdirSync(helperDir, { recursive: true });
    writeFileSync(join(helperDir, "fail-start"), "");
    const address = world.address(world.gh.addFailedRun({ runner: "macos-15" }));
    await world.poll();
    await waitForReport(world, address);
    const run = world.run(address) as ReturnType<World["run"]> & { sandbox?: string; sandboxFallback?: string };
    ctx.check("the run fell back to the Linux sandbox, with the reason recorded", run?.sandbox === undefined && /boot failed/.test(run?.sandboxFallback ?? ""), `fallback: ${run?.sandboxFallback}`);
    checkFixedOnce(ctx, world, address);
    await world.waitFor("the VM to be stopped", () => gcp.status() === "TERMINATED" && gcp.calls.some((c) => c.endsWith("/stop")), 120_000);
    ctx.check("the VM radoub started is TERMINATED again", gcp.status() === "TERMINATED");
    checkSharedInvariants(ctx, world);
  },
});

export const scenarios: Scenario[] = [
  baseline,
  kill9MidModelCall,
  kill9AfterPush,
  kill9DuringPush,
  streamCut,
  rateLimitDuringCompaction,
  auth403,
  outageProbeNoRun,
  upstreamHang,
  duplicateDelivery,
  approvalHoldApprove,
  approvalHoldDeny,
  hostRerunCatchesClaim,
  hostRerunTestEditAlone,
  slackApprove,
  cliApprove,
  ciResultMissing,
  tagPushReportOnly,
  rerunCancelled,
  hostTriageNoModel,
  parallelProposePush,
  xnuGuestDies,
  xnuBootFails,
];
