// STAND-IN for deploy/xnu/xnu-sandbox, the helper on the xnulinux VM: the same verbs, exit codes and
// argument encoding, but the "guest" is a directory on this host and commands are host processes.
// It isolates nothing; tests and the fault kit only (radoub accepts it only with RADOUB_TEST_MODE=1).
//
//   node --experimental-strip-types fake-xnu-helper.ts <dir>     verb from SSH_ORIGINAL_COMMAND
//
// Faults, as files in <dir>:  fail-start     the next start exits 1 (a guest that does not boot)
//                             die-at-exec-N  the Nth exec finds the guest dead (exit 254)
//                             die-on         the first exec whose command contains this file's text does
// Every call is appended to <dir>/calls.log.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const dir = process.argv[2]!;
const words = (process.env.SSH_ORIGINAL_COMMAND ?? "").split(" ").filter(Boolean);
const [verb, sid, ...args] = words;
const statePath = join(dir, "state.json");
const guest = join(dir, "guest");
mkdirSync(dir, { recursive: true });
appendFileSync(join(dir, "calls.log"), `${words.slice(0, 2).join(" ")}\n`);

const decode = (token: string) => Buffer.from(token, "base64url").toString("utf8");
const inGuest = (path: string) => join(guest, path);
const state = (): { sid: string } | null => (existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as { sid: string }) : null);
const done = (code: number, err?: string): never => {
  if (err) process.stderr.write(`radoub-xnu: ${err}\n`);
  process.exit(code);
};
const live = () => {
  if (state()?.sid !== sid) done(254, "no guest for this session");
};

async function main(): Promise<void> {
  if (verb !== "status" && !/^[0-9a-f]{24}$/.test(sid ?? "")) done(2, "bad session id");
  switch (verb) {
    case "status": {
      const s = state();
      process.stdout.write(JSON.stringify({ guest: s ? "up" : "none", mine: Boolean(sid && s?.sid === sid), ...(s && s.sid === sid ? { alive: true } : {}) }));
      return done(0);
    }
    case "start": {
      if (existsSync(join(dir, "fail-start"))) {
        unlinkSync(join(dir, "fail-start"));
        return done(1, "boot failed: 2 attempt(s): no SSH within 120s");
      }
      const s = state();
      if (s && s.sid !== sid) return done(75, "busy: the guest belongs to another session");
      if (!s) {
        rmSync(guest, { recursive: true, force: true });
        mkdirSync(inGuest("/Users/xnu/workspace"), { recursive: true });
        writeFileSync(statePath, JSON.stringify({ sid }));
      }
      process.stdout.write(JSON.stringify({ ok: true, bootSeconds: 0.1 }));
      return done(0);
    }
    case "exec": {
      live();
      const req = JSON.parse(decode(args[0]!)) as { id: string; cwd: string; cmd: string; env: Record<string, string> };
      const n = Number(readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter((l) => l.startsWith("exec ")).length);
      const onPath = join(dir, "die-on");
      const dieOn = existsSync(onPath) && req.cmd.includes(readFileSync(onPath, "utf8"));
      const die = dieOn ? "die-on" : readdirSync(dir).find((f) => f === `die-at-exec-${n}`);
      if (die) {
        unlinkSync(join(dir, die));
        rmSync(statePath, { force: true });
        rmSync(guest, { recursive: true, force: true });
        return done(254, "the guest is gone");
      }
      mkdirSync(join(dir, "exec"), { recursive: true });
      const child = spawn("bash", ["-lc", req.cmd], {
        cwd: inGuest(req.cwd),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: inGuest("/Users/xnu"), ...req.env },
        stdio: "inherit",
        detached: true,
      });
      writeFileSync(join(dir, "exec", req.id), String(child.pid));
      child.on("close", (code) => {
        rmSync(join(dir, "exec", req.id), { force: true });
        done(code ?? 137);
      });
      return;
    }
    case "kill": {
      live();
      const file = join(dir, "exec", args[0]!);
      if (existsSync(file)) {
        try {
          process.kill(-Number(readFileSync(file, "utf8")), "SIGKILL");
        } catch {
          // already gone
        }
      }
      return done(0);
    }
    case "get": {
      live();
      const path = inGuest(decode(args[0]!));
      if (!existsSync(path)) return done(3);
      if (statSync(path).isDirectory()) return done(4);
      process.stdout.write(readFileSync(path));
      return done(0);
    }
    case "put": {
      live();
      const path = inGuest(decode(args[0]!));
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.concat(chunks));
      return done(0);
    }
    case "rm": {
      live();
      const flags = args[1] ?? "-";
      try {
        rmSync(inGuest(decode(args[0]!)), { force: flags.includes("f"), recursive: flags.includes("r") });
      } catch (error) {
        return done(1, (error as Error).message);
      }
      return done(0);
    }
    case "stop": {
      if (state()?.sid === sid) {
        rmSync(statePath, { force: true });
        rmSync(guest, { recursive: true, force: true });
      }
      process.stdout.write(JSON.stringify({ ok: true }));
      return done(0);
    }
    default:
      return done(2, "unknown verb");
  }
}

void main();
