// One sandbox environment that picks, per session, where the session's commands run: the Linux
// sandbox (Docker, Vercel or the test stub) for most runs, a macOS guest (lib/sandbox-xnu.ts) for a
// run with a failing macOS job.
//
// eve lets a sandbox file export one environment, so the choice lives inside a provider that wraps
// the Linux one. It reaches the wrapped provider's lifecycle through eve's provider-runtime symbol;
// `baseRuntime` checks its shape, so an eve change fails at start, not mid-run.
import { defineSandboxProvider, SandboxSessionGoneError, type SandboxConnection, type SandboxJson, type SandboxProviderImplementation, type SandboxSessionContext } from "eve/sandbox/provider";

import type { XnuConfig } from "./config.ts";
import { gh } from "./github.ts";
import { runnerKind, selectFailedJobs } from "./logs.ts";
import { guestId, xnuConnection, xnuManager, type XnuManager } from "./sandbox-xnu.ts";
import { findRunBySession, loadState, updateState, type RunRecord } from "./state.ts";

const PROVIDER_RUNTIME = Symbol.for("eve.sandbox-provider-runtime");

type Implementation = SandboxProviderImplementation<object | undefined, SandboxJson, SandboxJson, object>;

interface BaseRuntime {
  implementation: Implementation;
  idleTimeoutMs: number | false;
  providerName: string;
}

/** The lifecycle behind an eve sandbox environment. */
export function baseRuntime(environment: object): BaseRuntime {
  const runtime = (environment as Record<symbol, unknown>)[PROVIDER_RUNTIME] as Partial<BaseRuntime> | undefined;
  const impl = runtime?.implementation as Partial<Implementation> | undefined;
  if (!runtime || typeof runtime.providerName !== "string" || !impl || typeof impl.prepare !== "function" || typeof impl.start !== "function" || typeof impl.resume !== "function" || typeof impl.onSessionEnd !== "function") {
    throw new Error("This eve version does not expose a sandbox provider's lifecycle the way radoub expects (lib/sandbox-router.ts).");
  }
  return runtime as BaseRuntime;
}

type State = { kind: "base"; state: SandboxJson } | { kind: "xnu"; id: string };
type Artifact = { base: SandboxJson };

interface Job {
  conclusion: string | null;
  labels: string[];
}

/**
 * True when a failing job runs on macOS: only a macOS guest can rerun it. A Linux job failing
 * beside it is often a gate that failed because the macOS job did, and most of what a Linux job
 * runs (Node, Python, Go, Rust) runs on macOS too.
 */
export function failingJobsNeedMacos(jobs: Job[]): boolean {
  const { failed } = selectFailedJobs(jobs);
  return failed.some((job) => runnerKind(job.labels) === "macos");
}

async function runForSession(sessionId: string): Promise<RunRecord | undefined> {
  // The run is bound to the session when its turn starts; the sandbox can open a moment later.
  for (let i = 0; i < 20; i++) {
    const run = findRunBySession(loadState(), sessionId);
    if (run) return run;
    await new Promise((done) => setTimeout(done, 250));
  }
  return undefined;
}

/** Whether this session's run should get a macOS guest. Any doubt: no. */
export async function sessionNeedsMacos(sessionId: string): Promise<RunRecord | undefined> {
  const run = await runForSession(sessionId);
  if (!run) return undefined;
  const ci = run.ciRun ?? { runId: run.runId, attempt: run.attempt };
  const { jobs } = await gh<{ jobs: Job[] }>(run.repo, "GET", `/repos/${run.repo}/actions/runs/${ci.runId}/attempts/${ci.attempt}/jobs?per_page=100`);
  return failingJobsNeedMacos(jobs) ? run : undefined;
}

async function markRun(address: string, change: (run: RunRecord) => void): Promise<void> {
  await updateState((s) => {
    const run = s.runs[address];
    if (run) change(run);
  });
}

export interface RouterOptions {
  base: object;
  xnu?: XnuConfig;
  /** Overrides for tests. */
  manager?: XnuManager;
  needsMacos?: (sessionId: string) => Promise<RunRecord | undefined>;
}

export const RoutedSandbox = defineSandboxProvider<RouterOptions, object | undefined, Artifact, State, object>({
  name: "radoub",
  environment(options) {
    const base = baseRuntime(options.base).implementation;
    const manager = () => options.manager ?? xnuManager(options.xnu!);
    const needsMacos = options.needsMacos ?? sessionNeedsMacos;

    const startBase = async (ctx: SandboxSessionContext, open: object | undefined, artifact: Artifact) => {
      const started = await base.start(ctx, open, artifact.base);
      return { connection: started.connection as SandboxConnection<object>, state: { kind: "base" as const, state: started.state } };
    };

    return {
      async prepare(ctx) {
        return { base: await base.prepare(ctx) };
      },
      async start(ctx, open, artifact) {
        if (!options.xnu || ctx.kind !== "session") return startBase(ctx, open, artifact);
        let run: RunRecord | undefined;
        try {
          run = await needsMacos(ctx.session.id);
        } catch (error) {
          console.error("xnu: could not tell whether the run needs macOS; using the Linux sandbox", (error as Error).message);
        }
        if (!run) {
          // A session that had a guest and now gets Linux must not keep the macOS mark.
          const bound = findRunBySession(loadState(), ctx.session.id);
          if (bound?.sandbox) await markRun(bound.address, (r) => void delete r.sandbox);
          return startBase(ctx, open, artifact);
        }
        const id = guestId(ctx.session.id);
        try {
          await manager().acquire(id);
          // A session's earlier guest (released while the session was idle) took its files along.
          const replaced = run.sandbox === "xnu";
          await markRun(run.address, (r) => {
            r.sandbox = "xnu";
            delete r.sandboxFallback;
          });
          return { connection: xnuConnection(manager(), id, { replaced }), state: { kind: "xnu", id } };
        } catch (error) {
          // The run goes on in the Linux sandbox; its macOS fix stays unverified, as before.
          const reason = (error as Error).message.slice(0, 300);
          console.error("xnu: no macOS guest, using the Linux sandbox:", reason);
          await manager().release(id).catch(() => undefined);
          await markRun(run.address, (r) => {
            // Whatever an earlier guest of this run did, from now on it runs on Linux.
            delete r.sandbox;
            r.sandboxFallback = reason;
          });
          return startBase(ctx, open, artifact);
        }
      },
      async resume(ctx, artifact, state) {
        if (state.kind === "base") return base.resume(ctx, artifact.base, state.state);
        if (!options.xnu) throw new SandboxSessionGoneError("macOS guests are no longer configured.");
        const ip = await manager().address(state.id).catch(() => undefined);
        if (!ip) throw new SandboxSessionGoneError("The session's macOS guest is gone.");
        return xnuConnection(manager(), state.id);
      },
      async onSessionEnd(ctx, state, end) {
        if (state?.kind !== "xnu") await base.onSessionEnd(ctx, state?.kind === "base" ? state.state : null, end);
        if (options.xnu && state?.kind !== "base") await manager().release(state?.id ?? guestId(ctx.session.id));
      },
      async onSessionIdle(ctx, state, idle) {
        if (state?.kind === "xnu") {
          // A guest keeps nothing once stopped, and an idle one bills: end it. The next turn gets a
          // fresh sandbox (eve starts one when resume says the old one is gone).
          await manager().release(state.id);
          return;
        }
        await base.onSessionIdle?.(ctx, state?.kind === "base" ? state.state : null, idle);
      },
    };
  },
});
