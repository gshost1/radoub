// STUB sandbox for tests and the fault kit: commands run as host processes in a per-session
// directory. It isolates nothing. Never use it for real runs; production uses the Docker sandbox.
// It exists because the fault kit needs a real shell and git where no Docker daemon is available.
import { spawn as spawnChild } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable, Writable } from "node:stream";

import { defineSandboxProvider, SANDBOX_AGENT_ENV, SandboxSessionGoneError, type SandboxConnection } from "eve/sandbox/provider";

function connect(root: string): SandboxConnection {
  // File operations stay inside the session directory. Commands are not confined: this is a stub.
  const inside = (path: string) => {
    const full = resolve(path);
    if (full !== root && !full.startsWith(root + sep)) throw new Error(`${path} is outside the sandbox directory.`);
    return full;
  };
  return {
    workspaceRoot: root,
    async spawn({ command, env, workingDirectory, signal, stdin }) {
      const child = spawnChild("bash", ["-lc", command], {
        cwd: workingDirectory,
        // The host environment is not passed on: only a minimal PATH and the per-call values.
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, ...SANDBOX_AGENT_ENV, ...env },
        stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
        detached: true,
      });
      const kill = async () => {
        if (child.pid === undefined || child.exitCode !== null) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // already gone
        }
      };
      signal?.addEventListener("abort", () => void kill(), { once: true });
      const exit = new Promise<{ exitCode: number }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve({ exitCode: code ?? 137 }));
      });
      // Keep a rejection from a failed spawn from going unhandled before wait() is called.
      exit.catch(() => {});
      return {
        pid: child.pid,
        ...(stdin && child.stdin ? { stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array> } : {}),
        stdout: Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
        stderr: Readable.toWeb(child.stderr!) as ReadableStream<Uint8Array>,
        wait: () => exit,
        kill,
      };
    },
    async readFile({ path: given }) {
      const path = inside(given);
      if (!existsSync(path)) return null;
      if (statSync(path).isDirectory()) throw new Error(`${path} is a directory.`);
      return new Uint8Array(await readFile(path));
    },
    async writeFiles({ files }) {
      for (const file of files) {
        const path = inside(file.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, file.content);
      }
    },
    async removePath({ path, force, recursive }) {
      await rm(inside(path), { force: force ?? false, recursive: recursive ?? false });
    },
    async stop() {},
  };
}

export const LocalStubSandbox = defineSandboxProvider({
  name: "radoub-local-stub",
  environment(options: { readonly baseDir?: string }) {
    const rootFor = (storagePath: string, sessionId: string) =>
      join(options.baseDir ?? storagePath, createHash("sha256").update(sessionId).digest("hex").slice(0, 24));
    return {
      async prepare() {
        return { stub: true };
      },
      async start(ctx) {
        const root = rootFor(ctx.storagePath, ctx.session.id);
        await mkdir(root, { recursive: true });
        return { connection: connect(root), state: { root } };
      },
      async resume(_ctx, _artifact, state: { root: string }) {
        if (typeof state.root !== "string" || !existsSync(state.root)) {
          throw new SandboxSessionGoneError(`Local stub sandbox ${String(state.root)} is gone.`);
        }
        return connect(state.root);
      },
      async onSessionEnd(ctx, state) {
        await rm(state?.root ?? rootFor(ctx.storagePath, ctx.session.id), { recursive: true, force: true });
      },
    };
  },
});
