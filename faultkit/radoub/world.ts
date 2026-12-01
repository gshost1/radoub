// One isolated world per scenario: a temp dir with a GitHub stand-in, a scripted mock model, a
// state dir, a private copy of the built agent, and the agent process itself.
//
// EVERYTHING HERE IS A STUB. No Docker (the sandbox is host processes with no isolation), no real
// GitHub (a local HTTP server and a bare git repo behind file://), no real model (a script).
// Nothing in a world reaches the network or spends money. Results say so (see STUBS).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { freePort, prepareAppDir, startAgent, type AgentProcess } from "../agent-process.ts";
import { startMockModel, textOf, toolsCalled, type MockModel, type ModelRequest, type Reply, type Script } from "../mock-model.ts";
import { waitFor as waitForCondition, type ScenarioContext, type Stub } from "../scenario.ts";
import { SAMPLE_FIX_COMMAND, startFakeGitHub, type FakeGitHub, type FakeIssue } from "./fake-github.ts";

export const PROJECT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** What every radoub scenario runs against instead of the real thing. */
export const STUBS: Stub[] = [
  { what: "sandbox", with: "host processes in a temp directory, no isolation (RADOUB_SANDBOX=local-stub), not Docker" },
  { what: "github", with: "local stand-in: an HTTP server for the REST calls and a bare git repo behind file://" },
  { what: "model", with: "scripted mock of an OpenAI-compatible endpoint; no real model was called" },
];

export function eveVersion(): string {
  return (JSON.parse(readFileSync(join(PROJECT_DIR, "node_modules", "eve", "package.json"), "utf8")) as { version: string }).version;
}

/** The header the agent puts its session id in, so the kit can count sessions at the model. */
export const SESSION_HEADER = "x-radoub-session";
const OPERATOR_TOKEN = "faultkit-operator-token";
/** The agent allows 60 operator POSTs an hour per process; the kit stops itself before that. */
const POLL_BUDGET = 50;

// --- the shapes the kit reads back from the agent's state dir (a subset of agent/lib/state.ts) ---

export interface RunState {
  address: string;
  repo: string;
  runId: number;
  /** radoub reran the failed jobs (lib/rerun.ts). */
  rerun?: { attempt: number; conclusion?: string; error?: string; reported?: boolean };
  attempt: number;
  branch: string;
  sha: string;
  reportOnly?: boolean;
  notABranch?: boolean;
  issueNumber?: number;
  fixShas: string[];
  proposal?: { verification: string; reasons: string[]; patchSha256: string };
  dryRun?: boolean;
  sessionId?: string;
  modelRetries?: number;
  finishNudges?: number;
  nudge?: string;
  reported?: boolean;
  outcome?: string;
  pendingError?: { code: string; status?: number; message: string; at: string };
  error?: { code: string; status?: number };
  requeue?: boolean;
  requeues?: number;
  turns?: number;
  tokens?: { input: number; output: number };
  ci?: { sha: string; conclusion: string };
  approval?: { interactionId: string; patchSha256?: string; reported?: boolean };
  approvedSha256?: string;
  deniedSha256?: string[];
  guarded?: boolean;
}

export interface AgentState {
  runs: Record<string, RunState>;
  fixes: Record<string, { address: string }>;
  health: {
    consecutiveFailures: number;
    lastOutage?: { since: string; until: string; kind: string; probes: number };
    alertToClose?: unknown;
    lastModelProbe?: { at: string; ok: boolean; status?: number };
  };
  outage?: { since: string; kind: string; probes: number; nextProbeAt: string; alertIssue?: number; failure: { code: string; status?: number } };
}

export interface LedgerLine {
  at: string;
  repo: string;
  runId: number;
  attempt: number;
  outcome: string;
  code?: string;
  fixes: number;
}

export interface PollSummary {
  mode: string;
  dispatched: string[];
  restarted: string[];
  triaged?: string[];
  errors: string[];
  modelProbe?: "ok" | "failed";
}

export interface StatusBody {
  ok: boolean;
  outage: { kind: string; code: string; status: number | null; probes: number; nextProbeAt: string } | null;
  runs: { total: number; inFlight: number; waitingForModel: number; reportsOwed: number; heldForApproval?: { run: string; patch: string | null }[] };
  [key: string]: unknown;
}

export interface World {
  dir: string;
  stateDir: string;
  appDir: string;
  gh: FakeGitHub;
  model: MockModel;
  /** The running agent process. Replaced by `restartAgent`. */
  agent: AgentProcess;
  /** `acme/widgets#<run id>.<attempt>` */
  address(run: { id: number; run_attempt: number }): string;
  /** One poll tick now (POST /ci/poll). Waits out a tick that is already running. */
  poll(): Promise<PollSummary>;
  /** Answers a held fix as the operator would: POST /ci/approve. Returns the HTTP status. */
  decide(address: string, decision: "approve" | "deny", patch?: string): Promise<number>;
  /** POST /ci/poll exactly once, without waiting out a busy tick. */
  pollOnce(): Promise<PollSummary>;
  status(): Promise<StatusBody>;
  waitFor<T>(what: string, predicate: () => T | Promise<T>, timeoutMs?: number, intervalMs?: number): Promise<NonNullable<T>>;
  /** SIGKILL, as in a crash. The agent stays down until `startAgent`. */
  killAgent(): Promise<void>;
  /** Starts the agent again on the same app dir and state dir. */
  startAgent(): Promise<void>;
  /** Stops the agent if it runs (kill -9 when `hard`), then starts it again on the same durable state. */
  restartAgent(opts?: { hard?: boolean }): Promise<void>;
  state(): AgentState;
  run(address: string): RunState | undefined;
  ledger(): LedgerLine[];
  /** Issues in the report repo that carry this run's marker. */
  reportsFor(address: string): FakeIssue[];
  /** Commits in the remote that carry a `Radoub-Fix:` marker line. */
  fixCommits(): { sha: string; marker: string }[];
  /** Distinct session ids seen by the model. */
  sessionsAtModel(): string[];
  /** The fault-free model: the next correct step for whatever conversation the request holds. */
  fixer: Script;
}

export interface WorldOptions {
  /** Extra agent settings, over the defaults below. */
  env?: Record<string, string>;
  /** The model script to start with. Default: the fault-free fixer. */
  script?: (world: World) => Script;
}

/** The address in the task message of a conversation, or undefined (a request that is not a task). */
export function addressIn(request: ModelRequest): string | undefined {
  let address: string | undefined;
  for (const message of request.body.messages ?? []) {
    // Not only user messages: after a compaction the task survives in the summary, which eve
    // hands back as an assistant message.
    if (message.role === "system") continue;
    const found = /^run: (\S+)$/m.exec(textOf(message));
    if (found) address = found[1];
  }
  return address;
}

const STEPS: { tool: string; args: (address: string) => Record<string, unknown> }[] = [
  { tool: "get_failure", args: (run) => ({ run }) },
  { tool: "checkout_commit", args: (run) => ({ run }) },
  { tool: "bash", args: () => ({ command: `cd repo && ${SAMPLE_FIX_COMMAND}` }) },
  {
    tool: "propose_fix",
    args: (run) => ({ run, message: "Fix sum: add instead of subtract\n\nThe rework subtracted the second argument.", verification: "verified-locally", testCommand: "bash test.sh" }),
  },
  { tool: "push_fix", args: (run) => ({ run }) },
  {
    tool: "write_report",
    args: (run) => ({
      run,
      summary: "sum subtracted instead of adding",
      diagnosis: "The test step failed because sum.sh subtracts its arguments. The fix restores the addition.",
      verification: "verified-locally",
      verificationNotes: "bash test.sh: FAIL before, ok after",
    }),
  },
];

/** The name of the next tool the fixer would call for this request, or null when it would only talk. */
export function nextTool(request: ModelRequest): string | null {
  return fixer(request).toolCalls?.[0]?.name ?? null;
}

/**
 * True for eve's compaction request: no tools, and a system prompt that asks for a handoff summary
 * of the transcript in the user message (measured on eve 1.4.0).
 */
export function isCompactionRequest(request: ModelRequest): boolean {
  const system = request.body.messages?.find((m) => m.role === "system");
  return (request.body.tools?.length ?? 0) === 0 && textOf(system).includes("CONTEXT CHECKPOINT COMPACTION");
}

const DONE_LINE = "Tools already called:";

/** Tools the conversation has called: in its messages, in a transcript being summarised, or in an earlier summary. */
function toolsDone(request: ModelRequest): Set<string> {
  const done = new Set(toolsCalled(request));
  for (const message of request.body.messages ?? []) {
    const text = textOf(message);
    for (const line of text.split("\n")) {
      if (line.startsWith(DONE_LINE)) for (const name of line.slice(DONE_LINE.length).split(",")) if (name.trim()) done.add(name.trim());
    }
    if (isCompactionRequest(request)) for (const call of text.matchAll(/^Called (\w+) with /gm)) done.add(call[1]!);
  }
  return done;
}

/**
 * A model that does the job right: get the failure, check out, fix, push, report, and record the
 * CI result when told. It decides from the conversation in the request alone, so it gives the same
 * answer however often a request is repeated, and carries on correctly after a restart. Asked to
 * compact, it writes a summary that keeps what it needs to carry on: the run and the tools called.
 */
export const fixer = ((request: ModelRequest): Reply => {
  const messages = request.body.messages ?? [];
  const address = addressIn(request);
  if (isCompactionRequest(request)) {
    return { text: `Handoff summary.\nrun: ${address ?? "unknown"}\n${DONE_LINE} ${[...toolsDone(request)].join(", ")}\nNext: continue with the remaining steps.` };
  }
  if (!address) return { text: "There is no run in the task message." };

  // A CI result for a pushed fix: record it once.
  const followupAt = messages.findLastIndex((m) => m.role === "user" && textOf(m).includes("CI finished on your fix commit."));
  if (followupAt >= 0) {
    const text = textOf(messages[followupAt]);
    const recorded = messages.slice(followupAt + 1).some((m) => (m.tool_calls ?? []).some((c) => c.function.name === "record_ci_result"));
    if (recorded) return { text: "Recorded." };
    return {
      toolCalls: [
        {
          name: "record_ci_result",
          args: {
            run: address,
            commit: /^commit: (\S+)$/m.exec(text)?.[1],
          },
        },
      ],
    };
  }

  const called = toolsDone(request);
  const step = STEPS.find((s) => !called.has(s.tool));
  if (!step) return { text: "Done." };
  return { toolCalls: [{ name: step.tool, args: step.args(address) }] };
}) satisfies Script;

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

/** Builds a world and starts its agent. Everything is torn down through `ctx.onCleanup`. */
export async function createWorld(ctx: ScenarioContext, name: string, options: WorldOptions = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), `radoub-faultkit-${name}-`));
  const evidenceDir = join(PROJECT_DIR, "faultkit", "out", name);
  const stateDir = join(dir, "state");
  const appDir = join(dir, "app");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  // Written before the first start, so the kit can call the operator routes.
  writeFileSync(join(stateDir, "operator-token"), OPERATOR_TOKEN, { mode: 0o600 });

  const gh = await startFakeGitHub(join(dir, "github"));
  ctx.onCleanup(() => gh.close());
  const model = await startMockModel(fixer);
  ctx.onCleanup(() => model.close());
  prepareAppDir(PROJECT_DIR, appDir);

  const env: Record<string, string> = {
    // Both are required for the stubs and must never be set in production.
    RADOUB_TEST_MODE: "1",
    RADOUB_SANDBOX: "local-stub",
    RADOUB_OWNER: gh.owner,
    RADOUB_REPORT_REPO: gh.reportRepo,
    RADOUB_STATE_DIR: stateDir,
    RADOUB_GITHUB_API_URL: gh.apiUrl,
    RADOUB_GITHUB_URL: gh.gitUrl,
    RADOUB_GITHUB_APP_ID: "1",
    RADOUB_GITHUB_APP_SLUG: gh.botLogin.replace(/\[bot\]$/, ""),
    RADOUB_GITHUB_APP_PRIVATE_KEY_PATH: gh.privateKeyPath,
    RADOUB_MODEL: "mock-model",
    RADOUB_MODEL_BASE_URL: model.url,
    RADOUB_MODEL_PROVIDER: "mock",
    RADOUB_MODEL_API_KEY: "not-a-key",
    RADOUB_MODEL_SESSION_HEADER: SESSION_HEADER,
    ...options.env,
  };

  let agent: AgentProcess | undefined;
  let down = true;
  let polls = 0;
  const start = async () => {
    agent = await startAgent({ appDir, port: await freePort(), env });
    down = false;
    polls = 0;
    ctx.log(`agent up (start ${agent.generation}, pid ${agent.pid})`);
  };

  const keepEvidence = () => {
    rmSync(evidenceDir, { recursive: true, force: true });
    mkdirSync(evidenceDir, { recursive: true });
    for (const [from, to] of [
      [join(appDir, "agent.log"), "agent.log"],
      [join(stateDir, "state.json"), "state.json"],
      [join(stateDir, "runs.jsonl"), "runs.jsonl"],
    ] as const) {
      if (existsSync(from)) cpSync(from, join(evidenceDir, to));
    }
    writeFileSync(join(evidenceDir, "issues.json"), JSON.stringify(gh.issues, null, 2));
    writeFileSync(join(evidenceDir, "remote-commits.json"), JSON.stringify(gh.remoteCommits(), null, 2));
    writeFileSync(
      join(evidenceDir, "model-requests.json"),
      JSON.stringify(
        model.requests.map((r) => ({
          seq: r.seq,
          at: new Date(r.at).toISOString(),
          session: r.headers[SESSION_HEADER],
          messages: r.body.messages?.length ?? 0,
          tools: r.body.tools?.length ?? 0,
          last: `${r.body.messages?.at(-1)?.role}: ${textOf(r.body.messages?.at(-1)).slice(0, 200)}`,
          outcome: r.outcome ?? "(no answer)",
        })),
        null,
        2,
      ),
    );
  };
  // Registered before the agent starts, so it runs after the agent is stopped (cleanups run last-in first-out).
  ctx.onCleanup(() => {
    try {
      keepEvidence();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  ctx.onCleanup(async () => {
    if (agent && !down) await agent.stop();
  });

  const post = async (): Promise<PollSummary> => {
    if (!agent || down) throw new Error("the agent is down");
    if (++polls > POLL_BUDGET) throw new Error(`the scenario used more than ${POLL_BUDGET} polls on one agent process (the agent allows 60 an hour)`);
    const res = await fetch(`${agent.url}/ci/poll`, {
      method: "POST",
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`POST /ci/poll answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as PollSummary;
  };

  const world: World = {
    dir,
    stateDir,
    appDir,
    gh,
    model,
    get agent() {
      if (!agent) throw new Error("the agent was never started");
      return agent;
    },
    address: (run) => `${gh.fullName}#${run.id}.${run.run_attempt}`,
    pollOnce: post,
    // The agent's own every-minute schedule may be mid-tick; that answers "busy" and did nothing for us.
    poll: () => world.waitFor("a poll tick that is not busy", async () => {
      const summary = await post();
      return summary.mode === "busy" ? null : summary;
    }, 120_000),
    async decide(address, decision, patch) {
      const res = await fetch(`${world.agent.url}/ci/approve`, {
        method: "POST",
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ run: address, decision, ...(patch ? { patch } : {}) }),
        signal: AbortSignal.timeout(30_000),
      });
      await res.text();
      return res.status;
    },
    async status() {
      const res = await fetch(`${world.agent.url}/ci/status`, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`GET /ci/status answered ${res.status}`);
      return (await res.json()) as StatusBody;
    },
    waitFor: (what, predicate, timeoutMs = 90_000, intervalMs) => waitForCondition(what, predicate, { timeoutMs, intervalMs, signal: ctx.signal }),
    async killAgent() {
      await world.agent.kill9();
      down = true;
      ctx.log("agent killed with SIGKILL");
    },
    startAgent: start,
    async restartAgent(opts = {}) {
      if (!down) {
        if (opts.hard) await world.agent.kill9();
        else await world.agent.stop();
        down = true;
      }
      await start();
    },
    state: () => {
      const raw = readJson<Partial<AgentState>>(join(stateDir, "state.json"), {});
      return { runs: raw.runs ?? {}, fixes: raw.fixes ?? {}, health: raw.health ?? { consecutiveFailures: 0 }, ...(raw.outage ? { outage: raw.outage } : {}) };
    },
    run: (address) => world.state().runs[address],
    ledger() {
      const path = join(stateDir, "runs.jsonl");
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as LedgerLine);
    },
    reportsFor: (address) => gh.issues.filter((issue) => issue.body.includes(`<!-- radoub run=${address} -->`)),
    fixCommits: () =>
      gh.remoteCommits().flatMap(({ sha, message }) => {
        const marker = message.split("\n").find((line) => line.startsWith("Radoub-Fix: "));
        return marker ? [{ sha, marker }] : [];
      }),
    sessionsAtModel: () => [...new Set(model.requests.map((r) => r.headers[SESSION_HEADER] ?? "").filter(Boolean))],
    fixer,
  };

  if (options.script) model.setScript(options.script(world));
  await start();
  return world;
}

/** Waits until the run has its report from the model (not the host's error report) and nothing is owed. */
export function waitForReport(world: World, address: string, timeoutMs = 120_000): Promise<RunState> {
  return world.waitFor(
    `the model's report for ${address}`,
    () => {
      const run = world.run(address);
      return run?.reported && !run.pendingError && run.issueNumber ? run : null;
    },
    timeoutMs,
  );
}

/** Waits until the conversation is quiet: the model has given a plain-text answer after `afterSeq`. */
export function waitForTurnEnd(world: World, afterSeq = 0, timeoutMs = 60_000): Promise<ModelRequest> {
  return world.waitFor(
    "the turn to end",
    () => world.model.requests.find((r) => r.seq > afterSeq && r.outcome === "ok" && nextTool(r) === null),
    timeoutMs,
  );
}

/**
 * The three invariants every scenario asserts, whatever fault it injected:
 *   1. one report per run
 *   2. no fix pushed twice
 *   3. every dispatched run reached an outcome
 */
export function checkSharedInvariants(ctx: ScenarioContext, world: World): void {
  const state = world.state();
  const runs = Object.values(state.runs).filter((run) => !run.dryRun);

  // 1. One report per run: exactly one issue carries the run's marker, and no report is still owed.
  const reportProblems: string[] = [];
  for (const run of runs) {
    const reports = world.reportsFor(run.address);
    if (reports.length !== 1) reportProblems.push(`${run.address} has ${reports.length} report issues`);
    if (run.pendingError) reportProblems.push(`${run.address} still owes an error report (${run.pendingError.code})`);
  }
  const strays = world.gh.issues.filter((issue) => {
    const marker = /<!-- radoub run=(\S+) -->/.exec(issue.body)?.[1];
    return marker !== undefined && !state.runs[marker];
  });
  if (strays.length) reportProblems.push(`${strays.length} report issue(s) for runs the state does not know`);
  ctx.check(
    "shared: one report per run",
    runs.length > 0 && reportProblems.length === 0,
    reportProblems.join("; ") || `${runs.length} run(s), each with exactly one report issue`,
  );

  // 2. No fix pushed twice: one commit per marker line, and the remote holds exactly the recorded fixes.
  const commits = world.fixCommits();
  const perMarker = new Map<string, string[]>();
  for (const { sha, marker } of commits) perMarker.set(marker, [...(perMarker.get(marker) ?? []), sha]);
  const pushProblems = [...perMarker].filter(([, shas]) => shas.length !== 1).map(([marker, shas]) => `${marker} is on ${shas.length} commits`);
  const recorded = runs.flatMap((run) => run.fixShas);
  if (commits.length !== recorded.length) pushProblems.push(`${commits.length} fix commit(s) in the remote, ${recorded.length} recorded in state.json`);
  const missing = recorded.filter((sha) => !commits.some((c) => c.sha === sha));
  if (missing.length) pushProblems.push(`recorded but not in the remote: ${missing.map((s) => s.slice(0, 7)).join(", ")}`);
  ctx.check(
    "shared: no fix pushed twice",
    pushProblems.length === 0,
    pushProblems.join("; ") || `${commits.length} fix commit(s) in the remote, each marker once, same as state.json`,
  );

  // 3. Every dispatched run reached an outcome: a ledger line, or a pushed fix waiting for its CI result.
  const ledger = world.ledger();
  const outcomeProblems: string[] = [];
  for (const run of runs) {
    const lines = ledger.filter((l) => `${l.repo}#${l.runId}.${l.attempt}` === run.address);
    const waitingForCi = run.reported === true && run.fixShas.length > 0 && run.ci?.sha !== run.fixShas.at(-1);
    if (lines.length === 0 && !waitingForCi) outcomeProblems.push(`${run.address} has no ledger line and is not waiting for CI on a pushed fix`);
  }
  ctx.check(
    "shared: every dispatched run reached an outcome",
    runs.length > 0 && outcomeProblems.length === 0,
    outcomeProblems.join("; ") ||
      runs.map((run) => `${run.address}: ${ledger.findLast((l) => `${l.repo}#${l.runId}.${l.attempt}` === run.address)?.outcome ?? "fix pushed, waiting for CI"}`).join("; "),
  );
}
