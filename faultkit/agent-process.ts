// Runs a built eve agent as a child process that a test can stop, kill and start again on the
// same durable state. Works for any eve project that has been built with `eve build`.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

/** A free loopback port. */
export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

/**
 * Makes a private copy of a built eve project in `appDir`, so each test run has its own durable
 * workflow state (eve keeps it under `.eve/` in the app directory).
 */
export function prepareAppDir(projectDir: string, appDir: string): void {
  const project = resolve(projectDir);
  if (!existsSync(join(project, ".output", "server"))) {
    throw new Error(`${project} has no .output/server. Run \`eve build\` there first.`);
  }
  mkdirSync(appDir, { recursive: true });
  // Dependencies are linked. The agent sources are copied: eve does not accept a linked agent root.
  if (!existsSync(join(appDir, "node_modules"))) symlinkSync(join(project, "node_modules"), join(appDir, "node_modules"));
  for (const name of ["agent", "package.json", "tsconfig.json"]) {
    if (existsSync(join(project, name))) cpSync(join(project, name), join(appDir, name), { recursive: true });
  }
  cpSync(join(project, ".output"), join(appDir, ".output"), { recursive: true });
  // Build records only; the workflow data of the source project stays behind.
  cpSync(join(project, ".eve"), join(appDir, ".eve"), {
    recursive: true,
    filter: (source) => !source.includes(`${join(".eve", ".workflow-data")}`) && !source.includes(`${join(".eve", "locks")}`),
  });
}

export interface AgentProcess {
  url: string;
  port: number;
  pid: number;
  /** How many times this app directory has been started. */
  generation: number;
  exited: Promise<number | null>;
  /** SIGKILL: no shutdown hooks run, as in a crash or an OOM kill. */
  kill9(): Promise<void>;
  /** SIGTERM, then SIGKILL after a grace period. */
  stop(): Promise<void>;
  log(): string;
}

export interface StartOptions {
  appDir: string;
  port: number;
  /** The whole environment of the child, besides PATH, HOME and NODE_ENV. */
  env: Record<string, string>;
  healthTimeoutMs?: number;
}

const generations = new Map<string, number>();

export async function startAgent(options: StartOptions): Promise<AgentProcess> {
  const { appDir, port } = options;
  const generation = (generations.get(appDir) ?? 0) + 1;
  generations.set(appDir, generation);
  const logPath = join(appDir, "agent.log");
  const out = createWriteStream(logPath, { flags: "a" });
  out.write(`\n=== start ${generation} at ${new Date().toISOString()} ===\n`);

  const child: ChildProcess = spawn(
    process.execPath,
    [join(appDir, "node_modules", "eve", "bin", "eve.js"), "start", "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: appDir,
      // Nothing from the caller's environment reaches the agent except what is listed here.
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: appDir, NODE_ENV: "production", PORT: String(port), ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  child.stdout?.pipe(out, { end: false });
  child.stderr?.pipe(out, { end: false });
  const exited = new Promise<number | null>((resolveExit) => child.once("exit", (code) => resolveExit(code)));
  let gone = false;
  void exited.then(() => {
    gone = true;
  });

  const signal = (name: NodeJS.Signals) => {
    if (gone || child.pid === undefined) return;
    try {
      // The whole process group, so helpers the server started die with it.
      process.kill(-child.pid, name);
    } catch {
      // already gone
    }
  };

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + (options.healthTimeoutMs ?? 60_000);
  for (;;) {
    if (gone) throw new Error(`agent exited before it was healthy:\n${readFileSync(logPath, "utf8").slice(-2000)}`);
    try {
      const res = await fetch(`${url}/eve/v1/health`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      signal("SIGKILL");
      throw new Error(`agent not healthy at ${url}:\n${readFileSync(logPath, "utf8").slice(-2000)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  return {
    url,
    port,
    pid: child.pid!,
    generation,
    exited,
    async kill9() {
      signal("SIGKILL");
      await exited;
    },
    async stop() {
      signal("SIGTERM");
      const timer = setTimeout(() => signal("SIGKILL"), 10_000);
      await exited;
      clearTimeout(timer);
    },
    log: () => readFileSync(logPath, "utf8"),
  };
}
