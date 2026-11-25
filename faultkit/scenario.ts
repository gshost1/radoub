// Fault scenarios and the runner that executes them. Nothing here knows about a particular agent:
// a scenario is a named function that sets up its own world, injects one fault and records checks.
//
// The runner runs scenarios with a concurrency cap and a per-scenario timeout, catches every
// error, always runs the scenario's cleanups (child processes, servers, temp dirs), and returns
// plain data that can be written to a JSON file.

/** Something a scenario ran against instead of the real thing. Results always carry these. */
export interface Stub {
  /** What was replaced, e.g. "model". */
  what: string;
  /** What it was replaced with, in plain words. */
  with: string;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ScenarioContext {
  /** Records one check. Returns `ok`, so a scenario can stop early when going on makes no sense. */
  check(name: string, ok: boolean, detail?: string): boolean;
  /** Registers something to stop or remove when the scenario ends, however it ends. Runs last-in first-out. */
  onCleanup(fn: () => Promise<void> | void): void;
  /** A line for the progress log (stderr), prefixed with the scenario name. */
  log(message: string): void;
  /** Aborted when the scenario times out, so waits can stop early. */
  signal: AbortSignal;
  /** Free-form facts worth keeping in the result (counts, timings, paths of kept evidence). */
  note(key: string, value: unknown): void;
}

export interface Scenario {
  /** Short id, used with `--only`. */
  name: string;
  title: string;
  /** The fault that is injected, in plain words. */
  fault: string;
  /** What the scenario asserts, in plain words. */
  invariants: string[];
  /** Everything that was a stand-in during this scenario. Empty means it ran against the real thing. */
  stubs: Stub[];
  timeoutMs?: number;
  run(ctx: ScenarioContext): Promise<void>;
}

export interface ScenarioResult {
  name: string;
  title: string;
  fault: string;
  invariants: string[];
  ok: boolean;
  checks: Check[];
  stubs: Stub[];
  /** True when any part of the scenario's world was a stand-in. */
  ranAgainstStubs: boolean;
  durationMs: number;
  eveVersion: string;
  startedAt: string;
  notes: Record<string, unknown>;
  /** Set when the scenario threw or timed out. */
  error?: string;
}

export interface RunOptions {
  eveVersion: string;
  /** How many scenarios run at once. Each must have its own world. Default 1. */
  concurrency?: number;
  /** Used when a scenario has no timeout of its own. Default 5 minutes. */
  defaultTimeoutMs?: number;
  /** Called as each scenario finishes. */
  onResult?: (result: ScenarioResult) => void;
  log?: (line: string) => void;
}

/** Thrown inside a scenario to stop it once a check it depends on has failed. */
export class ScenarioStopped extends Error {}

/** Resolves when `predicate` returns something truthy; rejects after `timeoutMs` or on abort. */
export async function waitFor<T>(
  what: string,
  predicate: () => T | Promise<T>,
  opts: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
): Promise<NonNullable<T>> {
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  let lastError: unknown;
  for (;;) {
    if (opts.signal?.aborted) throw new Error(`gave up waiting for: ${what} (scenario stopped)`);
    try {
      const value = await predicate();
      if (value) return value as NonNullable<T>;
      lastError = undefined;
    } catch (error) {
      // The thing being read may not exist yet (a file, a server). Keep trying until the deadline.
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const why = lastError ? ` (last error: ${(lastError as Error).message ?? lastError})` : "";
      throw new Error(`timed out after ${Math.round((opts.timeoutMs ?? 60_000) / 1000)}s waiting for: ${what}${why}`);
    }
    await new Promise((resolve) => setTimeout(resolve, opts.intervalMs ?? 100));
  }
}

async function runOne(scenario: Scenario, options: RunOptions): Promise<ScenarioResult> {
  const startedAt = new Date();
  const checks: Check[] = [];
  const notes: Record<string, unknown> = {};
  const cleanups: (() => Promise<void> | void)[] = [];
  const abort = new AbortController();
  const log = options.log ?? (() => {});
  let finished = false;
  let error: string | undefined;

  const ctx: ScenarioContext = {
    check(name, ok, detail = "") {
      // A check recorded after the scenario was stopped would describe a world already torn down.
      if (!finished) checks.push({ name, ok, detail });
      return ok;
    },
    onCleanup(fn) {
      cleanups.push(fn);
    },
    log(message) {
      log(`[${scenario.name}] ${message}`);
    },
    signal: abort.signal,
    note(key, value) {
      if (!finished) notes[key] = value;
    },
  };

  const timeoutMs = scenario.timeoutMs ?? options.defaultTimeoutMs ?? 300_000;
  let timer: NodeJS.Timeout | undefined;
  const body = scenario.run(ctx).then(
    () => undefined,
    (thrown: unknown) => {
      if (thrown instanceof ScenarioStopped) return undefined;
      return thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown);
    },
  );
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`timed out after ${Math.round(timeoutMs / 1000)}s`), timeoutMs);
  });
  error = await Promise.race([body, timeout]);
  clearTimeout(timer);
  finished = true;
  abort.abort();

  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (cleanupError) {
      log(`[${scenario.name}] cleanup failed: ${(cleanupError as Error).message}`);
    }
  }
  // After a timeout the body may still be unwinding; its world is gone, so it ends by itself.
  await Promise.race([body, new Promise((resolve) => setTimeout(resolve, 5_000))]);

  if (error) checks.push({ name: "scenario ran to the end", ok: false, detail: error.split("\n")[0] ?? error });
  // A scenario that checked nothing has proved nothing.
  const ok = !error && checks.length > 0 && checks.every((c) => c.ok);
  return {
    name: scenario.name,
    title: scenario.title,
    fault: scenario.fault,
    invariants: scenario.invariants,
    ok,
    checks,
    stubs: scenario.stubs,
    ranAgainstStubs: scenario.stubs.length > 0,
    durationMs: Date.now() - startedAt.getTime(),
    eveVersion: options.eveVersion,
    startedAt: startedAt.toISOString(),
    notes,
    ...(error ? { error } : {}),
  };
}

/** Runs the scenarios and returns their results in the order given. Never throws for a scenario's failure. */
export async function runScenarios(scenarios: Scenario[], options: RunOptions): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = new Array(scenarios.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      const scenario = scenarios[index];
      if (!scenario) return;
      options.log?.(`[${scenario.name}] start`);
      const result = await runOne(scenario, options);
      results[index] = result;
      options.onResult?.(result);
    }
  };
  const workers = Math.max(1, Math.min(options.concurrency ?? 1, scenarios.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

export interface Totals {
  scenarios: number;
  passed: number;
  failed: number;
  checks: number;
  checksFailed: number;
}

export function totals(results: ScenarioResult[]): Totals {
  const checks = results.flatMap((r) => r.checks);
  return {
    scenarios: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    checks: checks.length,
    checksFailed: checks.filter((c) => !c.ok).length,
  };
}

/** A short fixed-width table of the results, for a terminal. */
export function formatTable(results: ScenarioResult[]): string {
  const width = Math.max(8, ...results.map((r) => r.name.length));
  const lines = [`${"scenario".padEnd(width)}  result  checks  seconds  stubs`, `${"-".repeat(width)}  ------  ------  -------  -----`];
  for (const r of results) {
    const passed = r.checks.filter((c) => c.ok).length;
    lines.push(
      [
        r.name.padEnd(width),
        (r.ok ? "PASS" : "FAIL").padEnd(6),
        `${passed}/${r.checks.length}`.padStart(6),
        (r.durationMs / 1000).toFixed(1).padStart(7),
        r.stubs.map((s) => s.what).join(",") || "none",
      ].join("  "),
    );
    for (const c of r.checks.filter((check) => !check.ok)) lines.push(`${" ".repeat(width)}  ✗ ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
  }
  return lines.join("\n");
}
