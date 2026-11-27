// macOS guests for runs whose failing job is macOS: hosted macOS 27.2 on xnulinux, one GCP VM.
//
//   radoub ──REST (service account: get/start/stop that VM only)──▶ the VM's power
//   radoub ──SSH (key restricted to deploy/xnu/xnu-sandbox)──────▶ helper verbs ──▶ the guest
//
// A guest lives for a whole session: started on first use, many commands, stopped when the session
// ends or goes idle. Each guest boots on a fresh copy-on-write overlay of a read-only golden disk,
// so nothing carries over between runs. The guest gets no credentials: the repo arrives as a
// tarball the host fetched, exactly as in the Linux sandboxes.
//
// The VM is started when a macOS run needs it and stopped after RADOUB_XNU_IDLE_MINUTES with no
// guest. A watchdog on the VM powers it off after 30 minutes without a guest or a helper call, so a
// radoub that crashed does not leave it billing.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createSign, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import { SANDBOX_AGENT_ENV, type SandboxConnection } from "eve/sandbox/provider";

import { stateDir, type XnuConfig } from "./config.ts";

/** Where the helper puts the session's workspace in the guest. */
export const GUEST_WORKSPACE = "/Users/xnu/workspace";
/** Exit code of a helper verb when the session has no live guest. */
export const GUEST_GONE = 254;
/** Exit code of `start` when every guest slot on the VM is taken. */
export const BUSY = 75;
/**
 * Above this many characters a command goes to the guest as a file: the helper quotes it twice,
 * so a command full of quotes grows about twentyfold, and one argument may not pass 128 KiB.
 */
const MAX_INLINE_COMMAND = 4_000;
const EXEC_TIMEOUT_S = 3600;
const MAX_RESTARTS = 2;

/** radoub's name for an eve session on the VM: short, fixed alphabet, not reversible. */
export function guestId(sessionId: string): string {
  return createHash("sha256").update(`radoub-xnu\0${sessionId}`).digest("hex").slice(0, 24);
}

export function b64url(value: string | Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}

// --- VM power: Compute Engine REST with a self-signed service-account JWT ---

export type VmStatus = "PROVISIONING" | "STAGING" | "RUNNING" | "STOPPING" | "STOPPED" | "SUSPENDING" | "SUSPENDED" | "REPAIRING" | "TERMINATED";

export interface Vm {
  get(): Promise<{ status: VmStatus; ip?: string }>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

function readKey(path: string): ServiceAccountKey {
  const key = JSON.parse(readFileSync(path, "utf8")) as Partial<ServiceAccountKey>;
  if (typeof key.client_email !== "string" || typeof key.private_key !== "string") {
    throw new Error("RADOUB_XNU_GCP_KEY_PATH is not a service-account key (client_email, private_key).");
  }
  return key as ServiceAccountKey;
}

export function computeVm(config: Pick<XnuConfig, "instanceUrl" | "tokenUrl" | "keyPath">, fetchImpl: typeof fetch = fetch): Vm {
  let token: { value: string; until: number } | undefined;
  const bearer = async (): Promise<string> => {
    if (token && token.until > Date.now() + 60_000) return token.value;
    const key = readKey(config.keyPath);
    const now = Math.floor(Date.now() / 1000);
    const part = (o: object) => b64url(JSON.stringify(o));
    const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: key.client_email, scope: "https://www.googleapis.com/auth/compute", aud: config.tokenUrl, iat: now, exp: now + 3600 })}`;
    const signature = createSign("RSA-SHA256").update(unsigned).sign(key.private_key).toString("base64url");
    const res = await fetchImpl(config.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    // The error code only: the response can echo parts of the request.
    if (!res.ok || !body.access_token) throw new Error(`GCP token request failed: HTTP ${res.status} ${String(body.error ?? "").slice(0, 60)}`);
    token = { value: body.access_token, until: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return token.value;
  };
  const call = async (method: "GET" | "POST", suffix: string) => {
    const res = await fetchImpl(`${config.instanceUrl}${suffix}`, {
      method,
      headers: { authorization: `Bearer ${await bearer()}` },
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const message = (body.error as { message?: string } | undefined)?.message ?? "";
      throw new Error(`GCP ${method} instance${suffix}: HTTP ${res.status} ${message.slice(0, 200)}`);
    }
    return body;
  };
  return {
    async get() {
      const body = (await call("GET", "")) as { status?: VmStatus; networkInterfaces?: { accessConfigs?: { natIP?: string }[] }[] };
      const ip = body.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP;
      return { status: body.status ?? "TERMINATED", ...(ip ? { ip } : {}) };
    },
    async start() {
      await call("POST", "/start");
    },
    async stop() {
      await call("POST", "/stop");
    },
  };
}

// --- the helper on the VM ---

export interface HelperResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface Helper {
  /** Starts one helper verb. The caller owns the child's stdio. */
  spawn(ip: string, verb: string, args: string[], stdin: boolean): ChildProcess;
}

const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;

export function sshArgv(transport: Extract<XnuConfig["transport"], { kind: "ssh" }>, controlDir: string, ip: string, verb: string, args: string[]): string[] {
  if (!IPV4.test(ip)) throw new Error("The VM's address is not an IPv4 address.");
  return [
    "-F", "/dev/null",
    "-i", transport.keyPath,
    "-o", "IdentitiesOnly=yes",
    "-o", `HostKeyAlias=${transport.hostKeyAlias}`,
    "-o", `UserKnownHostsFile=${transport.knownHostsPath}`,
    "-o", "StrictHostKeyChecking=yes",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=20",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=4",
    "-o", "ClearAllForwardings=yes",
    "-o", "LogLevel=ERROR",
    // One TCP and SSH handshake for the many commands of an investigation.
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${controlDir}/%C`,
    "-o", "ControlPersist=120",
    `${transport.user}@${ip}`,
    "--",
    verb,
    ...args,
  ];
}

/**
 * A private directory for ssh's control sockets. A socket path must stay under 108 bytes, so it is
 * short and outside the state dir; it must be ours alone, since whoever can open the socket can
 * run helper verbs as radoub.
 */
function controlDir(): string {
  const base = process.env.XDG_RUNTIME_DIR?.trim() || tmpdir();
  const dir = join(base, `radoub-xnu-${createHash("sha256").update(stateDir()).digest("hex").slice(0, 10)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) {
    throw new Error(`${dir} is not a private directory of this user; refusing to put ssh control sockets there.`);
  }
  return dir;
}

export function makeHelper(config: Pick<XnuConfig, "transport">): Helper {
  const transport = config.transport;
  // Only what ssh needs; nothing of radoub's environment reaches the helper.
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/" };
  return {
    spawn(ip, verb, args, stdin) {
      const stdio: ["pipe" | "ignore", "pipe", "pipe"] = [stdin ? "pipe" : "ignore", "pipe", "pipe"];
      if (transport.kind === "local") {
        const [command, ...rest] = transport.command;
        return spawn(command!, rest, { env: { ...env, SSH_ORIGINAL_COMMAND: [verb, ...args].join(" ") }, stdio });
      }
      return spawn("ssh", sshArgv(transport, controlDir(), ip, verb, args), { env, stdio });
    },
  };
}

/** Runs one helper verb to its end. */
export function runHelper(helper: Helper, ip: string, verb: string, args: string[], input?: Uint8Array, timeoutMs = 600_000): Promise<HelperResult> {
  return new Promise((resolve, reject) => {
    const child = helper.spawn(ip, verb, args, input !== undefined);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on("data", (b: Buffer) => out.push(b));
    child.stderr!.on("data", (b: Buffer) => err.push(b));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 137, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8").slice(-4000) });
    });
    if (input !== undefined) {
      child.stdin!.on("error", () => {});
      child.stdin!.end(Buffer.from(input));
    }
  });
}

function helperError(verb: string, r: HelperResult): Error {
  return new Error(`xnu helper ${verb} exited ${r.code}: ${r.stderr.trim().slice(-300) || "(no output)"}`);
}

// --- the VM and its guests, shared by every session of this process ---

export interface XnuManagerOptions {
  config: XnuConfig;
  vm: Vm;
  helper: Helper;
  log?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Poll interval while waiting for the VM or a slot. */
  pollMs?: number;
}

export class XnuManager {
  private ip: string | undefined;
  private vmUp: Promise<string> | undefined;
  /** Set once this process has started or used the VM: only then does it stop it when idle. */
  private ours = false;
  private stopping: Promise<void> | undefined;
  private readonly guests = new Map<string, { lastUse: number; running: number; onLost: Set<() => void> }>();
  private starting = 0;
  private idleSince: number;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollMs: number;
  private readonly options: XnuManagerOptions;

  constructor(options: XnuManagerOptions) {
    this.options = options;
    this.log = options.log ?? ((line) => console.error(`xnu: ${line}`));
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.pollMs = options.pollMs ?? 5_000;
    this.idleSince = this.now();
  }

  get config(): XnuConfig {
    return this.options.config;
  }

  /** The VM's address, starting the VM if it is off. Waits until the helper answers. */
  private ensureVm(): Promise<string> {
    if (this.ip) return Promise.resolve(this.ip);
    this.vmUp ??= this.bootVm().finally(() => {
      this.vmUp = undefined;
    });
    return this.vmUp;
  }

  private async bootVm(): Promise<string> {
    if (this.stopping) await this.stopping.catch(() => {});
    const { vm, helper } = this.options;
    const deadline = this.now() + 10 * 60_000;
    let asked = 0;
    let last = "";
    for (;;) {
      if (this.now() > deadline) throw new Error(`the macOS VM did not come up within 10 minutes${last ? ` (helper: ${last})` : ""}`);
      const { status, ip } = await vm.get();
      if (status === "RUNNING" && ip) {
        this.ours = true;
        const r = await runHelper(helper, ip, "status", [], undefined, 60_000).catch((error: Error) => ({ code: -1, stdout: Buffer.alloc(0), stderr: error.message }));
        if (r.code === 0) {
          this.ip = ip;
          return ip;
        }
        last = `exit ${r.code} ${r.stderr.trim().slice(-200)}`;
      } else if ((status === "TERMINATED" || status === "STOPPED") && !asked) {
        this.log("starting the VM");
        await vm.start();
        asked = this.now();
        this.ours = true;
      } else if ((status === "TERMINATED" || status === "STOPPED") && asked && this.now() - asked > 90_000) {
        // GCP took the start but the VM fell back (no capacity in the zone, a quota): say so now.
        throw new Error("the macOS VM was asked to start but is still stopped after 90 s");
      } else if (status === "SUSPENDED" || status === "SUSPENDING" || status === "REPAIRING") {
        throw new Error(`the macOS VM is ${status}; radoub may only start and stop it`);
      }
      await this.sleep(this.pollMs);
    }
  }

  /** A fresh guest for `id`, booted on the VM. Waits for a slot up to the configured time. */
  async acquire(id: string): Promise<void> {
    const deadline = this.now() + this.config.slotWaitMs;
    while (!this.guests.has(id) && this.guests.size + this.starting >= this.config.maxGuests) {
      if (this.now() >= deadline) throw new Error(`all ${this.config.maxGuests} macOS guest slot(s) are busy`);
      await this.sleep(this.pollMs);
    }
    this.starting += 1;
    try {
      for (let attempt = 1; ; attempt++) {
        const ip = await this.ensureVm();
        const r = await runHelper(this.options.helper, ip, "start", [id], undefined, 15 * 60_000);
        if (r.code === 0) {
          const known = this.guests.get(id);
          this.guests.set(id, { lastUse: this.now(), running: known?.running ?? 0, onLost: known?.onLost ?? new Set() });
          this.log(`guest up for ${id.slice(0, 8)}: ${r.stdout.toString().trim().slice(0, 200)}`);
          return;
        }
        // Someone else's guest (another radoub, or one this process forgot after a restart): it
        // ends when its session does or by the VM's idle teardown. Wait for it like for a slot.
        if (r.code === BUSY && this.now() < deadline) {
          await this.sleep(this.pollMs);
          continue;
        }
        if (r.code === 255 && attempt <= 2) {
          // ssh itself failed: the VM may have been stopped behind our back. Look again.
          this.ip = undefined;
          continue;
        }
        throw helperError("start", r);
      }
    } finally {
      this.starting -= 1;
    }
  }

  /** Records use, so the idle sweep leaves the guest alone. */
  touch(id: string): void {
    const guest = this.guests.get(id);
    if (guest) guest.lastUse = this.now();
  }

  /** A command started (+1) or ended (-1): a guest with a running command is never idle. */
  running(id: string, delta: 1 | -1): void {
    const guest = this.guests.get(id);
    if (guest) {
      guest.running = Math.max(0, guest.running + delta);
      guest.lastUse = this.now();
    }
  }

  /**
   * After an ambiguous failure (ssh exited 255, or a command exited 254): is the guest still
   * there? When it is not, it is forgotten, and the VM's address too if the VM is no longer up.
   */
  async stillThere(id: string): Promise<boolean> {
    try {
      const { status, ip } = await this.options.vm.get();
      if (status !== "RUNNING" || !ip) {
        this.ip = undefined;
        this.lost(id);
        return false;
      }
      this.ip = ip;
      const r = await runHelper(this.options.helper, ip, "status", [id], undefined, 60_000);
      const answer = r.code === 0 ? (JSON.parse(r.stdout.toString() || "{}") as { mine?: boolean; alive?: boolean }) : {};
      if (answer.mine && answer.alive) return true;
      this.lost(id);
      return false;
    } catch {
      // Cannot tell: leave it; the next command asks again.
      return true;
    }
  }

  /** Called when a session's guest is lost, by stop, idle teardown or death. */
  onLost(id: string, callback: () => void): void {
    const guest = this.guests.get(id);
    if (guest) guest.onLost.add(callback);
  }

  /** The address to reach `id`'s guest at, or undefined when it has no live guest. */
  async address(id: string): Promise<string | undefined> {
    if (this.guests.has(id) && this.ip) return this.ip;
    // After a restart this process knows nothing: ask the VM without starting it.
    const { status, ip } = await this.options.vm.get();
    if (status !== "RUNNING" || !ip) return undefined;
    const r = await runHelper(this.options.helper, ip, "status", [id], undefined, 60_000);
    if (r.code !== 0) return undefined;
    const answer = JSON.parse(r.stdout.toString() || "{}") as { mine?: boolean; alive?: boolean };
    if (!answer.mine || !answer.alive) return undefined;
    this.ip = ip;
    this.ours = true;
    if (!this.guests.has(id)) this.guests.set(id, { lastUse: this.now(), running: 0, onLost: new Set() });
    return ip;
  }

  /** The guest died under a command: forget it; the VM-side teardown already ran or will. */
  lost(id: string): void {
    this.forget(id, "lost");
  }

  private forget(id: string, why: string): void {
    const guest = this.guests.get(id);
    if (!guest) return;
    this.guests.delete(id);
    if (this.guests.size === 0) this.idleSince = this.now();
    this.log(`guest of ${id.slice(0, 8)} ${why}`);
    for (const callback of guest.onLost) callback();
  }

  /** Tears down `id`'s guest. Idempotent; never starts the VM. */
  async release(id: string): Promise<void> {
    const known = this.guests.has(id);
    this.forget(id, "released");
    const ip = this.ip;
    if (!ip) return;
    if (!known) {
      // Unknown here: it may still hold a guest from before a restart. Ask only if the VM is up.
      const r = await runHelper(this.options.helper, ip, "status", [id], undefined, 60_000).catch(() => undefined);
      if (!r || r.code !== 0 || !(JSON.parse(r.stdout.toString() || "{}") as { mine?: boolean }).mine) return;
    }
    const r = await runHelper(this.options.helper, ip, "stop", [id], undefined, 5 * 60_000);
    if (r.code !== 0) this.log(`stop for ${id.slice(0, 8)} failed: ${r.stderr.trim().slice(-200)}`);
  }

  /** Stops the VM if this process started or used it. Waits until GCP says TERMINATED. */
  async stopVm(why: string): Promise<void> {
    if (!this.ours) return;
    this.stopping ??= (async () => {
      this.log(`stopping the VM (${why})`);
      this.ip = undefined;
      const { vm } = this.options;
      await vm.stop();
      const deadline = this.now() + 5 * 60_000;
      while (this.now() < deadline) {
        const { status } = await vm.get();
        if (status === "TERMINATED" || status === "STOPPED") {
          this.ours = false;
          this.log("VM stopped");
          return;
        }
        await this.sleep(this.pollMs);
      }
      throw new Error("the VM did not reach TERMINATED within 5 minutes");
    })().finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  /** One pass of the idle rules. Run every half minute. */
  async sweep(): Promise<void> {
    const now = this.now();
    for (const [id, guest] of [...this.guests]) {
      if (guest.running === 0 && now - guest.lastUse >= this.config.guestIdleMs) await this.release(id).catch((error: Error) => this.log(`idle release: ${error.message}`));
    }
    if (this.ours && this.guests.size === 0 && this.starting === 0 && !this.vmUp && now - this.idleSince >= this.config.idleMs) {
      await this.stopVm(`no guest for ${Math.round((now - this.idleSince) / 60_000)} min`).catch((error: Error) => this.log(`stop: ${error.message}`));
    }
  }

  /** For tests and the doctor. */
  snapshot(): { ip?: string; guests: string[]; ours: boolean } {
    return { ...(this.ip ? { ip: this.ip } : {}), guests: [...this.guests.keys()], ours: this.ours };
  }

  helper(): Helper {
    return this.options.helper;
  }

  currentIp(): string | undefined {
    return this.ip;
  }
}

const MANAGER = Symbol.for("radoub.xnu.manager");
const shared = globalThis as unknown as Record<symbol, XnuManager | undefined>;

/** One manager per process, whatever the number of module instances (server and workflow bundles). */
export function xnuManager(config: XnuConfig): XnuManager {
  let manager = shared[MANAGER];
  if (!manager) {
    manager = new XnuManager({ config, vm: computeVm(config), helper: makeHelper(config) });
    shared[MANAGER] = manager;
    const timer = setInterval(() => void manager!.sweep(), 30_000);
    timer.unref();
  }
  return manager;
}

// --- one session's connection to its guest ---

const RESTARTED =
  "radoub: the macOS guest of this session stopped, so everything in it is gone. A fresh guest is up with an empty workspace. Call checkout_commit again before anything else.";
const UNAVAILABLE =
  "radoub: the macOS guest stopped and could not be replaced. Continue from the log alone and report the fix as unverified-macos.";

function textStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(`${text}\n`));
      controller.close();
    },
  });
}

function failed(message: string): Awaited<ReturnType<SandboxConnection["spawn"]>> {
  return { stdout: textStream(""), stderr: textStream(message), wait: async () => ({ exitCode: 255 }), kill: async () => {} };
}

/**
 * The byte-level connection eve drives for one session's guest. A guest that dies is replaced on
 * next use (at most twice a session), and the first command after that is answered with a notice
 * instead of running in a workspace that lost its checkout.
 */
export function xnuConnection(manager: XnuManager, id: string, options: { replaced?: boolean } = {}): SandboxConnection<{ radoubXnu: true }> {
  let alive = true;
  let restarts = 0;
  let notice: string | undefined = options.replaced ? RESTARTED : undefined;
  const lost = () => {
    alive = false;
  };
  manager.onLost(id, lost);

  const ensure = async (): Promise<string> => {
    if (alive) {
      const ip = manager.currentIp() ?? (await manager.address(id));
      if (ip) return ip;
      alive = false;
    }
    if (restarts >= MAX_RESTARTS) throw new Error(UNAVAILABLE);
    restarts += 1;
    await manager.acquire(id);
    manager.onLost(id, lost);
    alive = true;
    notice = RESTARTED;
    return manager.currentIp()!;
  };

  const call = async (verb: string, args: string[], input?: Uint8Array): Promise<HelperResult> => {
    const ip = await ensure();
    manager.touch(id);
    const r = await runHelper(manager.helper(), ip, verb, [id, ...args], input);
    if (r.code === GUEST_GONE || (r.code === 255 && !(await manager.stillThere(id)))) {
      manager.lost(id);
      throw new Error("radoub: the macOS guest stopped. Run the command again to get a fresh guest (its workspace starts empty).");
    }
    return r;
  };

  return {
    workspaceRoot: GUEST_WORKSPACE,
    extensions: { radoubXnu: true },
    async spawn({ command, env, workingDirectory, signal, stdin }) {
      let ip: string;
      try {
        ip = await ensure();
      } catch (error) {
        return failed((error as Error).message);
      }
      if (notice) {
        const text = notice;
        notice = undefined;
        return failed(text);
      }
      manager.touch(id);
      const execId = randomBytes(8).toString("hex");
      let cmd = command;
      const fullEnv = { CI: "true", ...SANDBOX_AGENT_ENV, ...env };
      let data = b64url(JSON.stringify({ id: execId, cwd: workingDirectory, cmd, env: fullEnv, timeout: EXEC_TIMEOUT_S }));
      if (command.length > MAX_INLINE_COMMAND) {
        // Too long for one SSH command line: ship the script as a file and run that.
        const path = `/Users/xnu/.radoub-exec/${execId}.sh`;
        const put = await runHelper(manager.helper(), ip, "put", [id, b64url(path)], new TextEncoder().encode(command));
        if (put.code !== 0) return failed(`radoub: could not hand the command to the guest (${put.code})`);
        // $HOME is /Users/xnu in the guest; the stand-in helper maps it the same way.
        cmd = `bash "$HOME/.radoub-exec/${execId}.sh"; _rc=$?; rm -f "$HOME/.radoub-exec/${execId}.sh"; exit $_rc`;
        data = b64url(JSON.stringify({ id: execId, cwd: workingDirectory, cmd, env: fullEnv, timeout: EXEC_TIMEOUT_S }));
      }
      const child = manager.helper().spawn(ip, "exec", [id, data], Boolean(stdin));
      manager.running(id, 1);
      const exit = new Promise<{ exitCode: number }>((resolve, reject) => {
        child.once("error", (error) => {
          manager.running(id, -1);
          reject(error);
        });
        child.once("close", (code) => {
          manager.running(id, -1);
          const exitCode = code ?? 137;
          // 254 is the helper's "no guest", 255 may be ssh failing to reach the VM; both are also
          // exit codes a command can return, so ask before declaring the guest gone.
          if (exitCode === GUEST_GONE || exitCode === 255) {
            void manager.stillThere(id).then(() => resolve({ exitCode }));
            return;
          }
          resolve({ exitCode });
        });
      });
      exit.catch(() => {});
      const kill = async () => {
        if (child.exitCode !== null) return;
        await runHelper(manager.helper(), ip, "kill", [id, execId], undefined, 60_000).catch(() => undefined);
        child.kill("SIGKILL");
      };
      signal?.addEventListener("abort", () => void kill(), { once: true });
      return {
        ...(child.pid !== undefined ? { pid: child.pid } : {}),
        ...(stdin && child.stdin ? { stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array> } : {}),
        stdout: Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
        stderr: Readable.toWeb(child.stderr!) as ReadableStream<Uint8Array>,
        wait: () => exit,
        kill,
      };
    },
    async readFile({ path }) {
      const r = await call("get", [b64url(path)]);
      if (r.code === 3) return null;
      if (r.code === 4) throw new Error(`${path} is a directory.`);
      if (r.code !== 0) throw helperError("get", r);
      return new Uint8Array(r.stdout);
    },
    async writeFiles({ files }) {
      for (const file of files) {
        const content = typeof file.content === "string" ? new TextEncoder().encode(file.content) : file.content;
        const r = await call("put", [b64url(file.path)], content as Uint8Array);
        if (r.code !== 0) throw helperError("put", r);
      }
      // The caller is filling the fresh workspace: no notice needed.
      notice = undefined;
    },
    async removePath({ path, force, recursive }) {
      const flags = `${force ? "f" : ""}${recursive ? "r" : ""}` || "-";
      const r = await call("rm", [b64url(path), flags]);
      if (r.code !== 0 && !force) throw helperError("rm", r);
    },
    async stop() {
      // A guest cannot keep its files without running: stopping it ends it.
      alive = false;
      await manager.release(id);
    },
  };
}
