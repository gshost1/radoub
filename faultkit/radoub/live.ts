// One fault-free run with a REAL model in place of the scripted one, to see whether a model can do
// the whole job: read the failure, fix it, push, report.
//
//   node --experimental-strip-types faultkit/radoub/live.ts \
//     --label <name> --model <id> --base-url <https url> --key-file <path> [--body '<json>']
//
// THIS CALLS A REAL MODEL AND MAY COST MONEY. Everything else is still a stand-in: no Docker, no
// real GitHub, and the repository the model sees is the kit's sample project, not anyone's code.
// The key is read by the agent from the file; it is never an argument and never printed.
// A local proxy sits between the agent and the model only to count requests and statuses.
// Results go to faultkit/out/live-<label>/result.json (not committed).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";

import { runScenarios, type Scenario } from "../scenario.ts";
import { checkSharedInvariants, createWorld, eveVersion, PROJECT_DIR, STUBS } from "./world.ts";

interface Seen {
  at: string;
  status: number;
  ms: number;
}

async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

/** Forwards every request to `upstream` unchanged and records its status and time to first byte. */
async function startCountingProxy(upstream: string): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const started = Date.now();
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string" && !["host", "connection", "content-length", "accept-encoding"].includes(name)) headers.set(name, value);
      }
      const body = await bodyOf(req);
      const answer = await fetch(`${upstream}${req.url ?? ""}`, { method: req.method, headers, body: body.length ? new Uint8Array(body) : undefined });
      seen.push({ at: new Date(started).toISOString(), status: answer.status, ms: Date.now() - started });
      const out: Record<string, string> = {};
      answer.headers.forEach((value, name) => {
        if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(name)) out[name] = value;
      });
      res.writeHead(answer.status, out);
      if (answer.body) Readable.fromWeb(answer.body as never).pipe(res);
      else res.end();
    } catch (error) {
      seen.push({ at: new Date(started).toISOString(), status: 0, ms: Date.now() - started });
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `proxy: ${(error as Error).message}` } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i]?.replace(/^--/, "");
    const value = argv[i + 1];
    if (!name || value === undefined) throw new Error("Use --label, --model, --base-url, --key-file and optionally --body.");
    args[name] = value;
  }
  for (const need of ["label", "model", "base-url", "key-file"]) if (!args[need]) throw new Error(`--${need} is required.`);
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const label = args.label!.replace(/[^a-z0-9.-]/gi, "-");
  const upstream = args["base-url"]!.replace(/\/+$/, "");
  if (!upstream.startsWith("https://")) throw new Error("--base-url must be an https URL.");
  if (!existsSync(args["key-file"]!)) throw new Error("--key-file does not exist.");
  if (!existsSync(join(PROJECT_DIR, ".output", "server"))) throw new Error("The agent is not built. Run `npm run build:stub` first.");

  const name = `live-${label}`;
  const scenario: Scenario = {
    name,
    title: `One fault-free run on ${args.model}`,
    fault: "none",
    invariants: ["the model fixes the sample failure, pushes once and writes the report"],
    // The model is real here; the sandbox and GitHub are still stand-ins.
    stubs: STUBS.filter((stub) => stub.what !== "model"),
    timeoutMs: 20 * 60_000,
    async run(ctx) {
      const proxy = await startCountingProxy(upstream);
      ctx.onCleanup(() => proxy.close());
      const world = await createWorld(ctx, name, {
        env: {
          RADOUB_MODEL: args.model!,
          RADOUB_MODEL_BASE_URL: proxy.url,
          RADOUB_MODEL_PROVIDER: label,
          RADOUB_MODEL_API_KEY: "",
          RADOUB_MODEL_API_KEY_PATH: args["key-file"]!,
          ...(args.body ? { RADOUB_MODEL_BODY: args.body } : {}),
        },
      });
      const address = world.address(world.gh.addFailedRun());
      const started = Date.now();
      const facts = () => {
        const run = world.run(address);
        const byStatus: Record<string, number> = {};
        for (const s of proxy.seen) byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
        ctx.note("model", args.model);
        ctx.note("requests", proxy.seen.length);
        ctx.note("requestsByStatus", byStatus);
        ctx.note("secondsToEnd", Math.round((Date.now() - started) / 1000));
        ctx.note("tokens", run?.tokens ?? null);
        ctx.note("turns", run?.turns ?? null);
        ctx.note("outcome", run?.outcome ?? null);
        ctx.note("error", run?.error ?? run?.pendingError ?? null);
        ctx.note("heldForApproval", run?.approval !== undefined);
        ctx.note("outage", world.state().outage ? "open" : "none");
        ctx.note("reportLabels", world.reportsFor(address).map((issue) => issue.labels));
        ctx.note("fixCommits", world.fixCommits().length);
      };
      try {
        await world.poll();
        // Any report ends the wait: the model's, a held fix, or the host's error report.
        const run = await world.waitFor(
          "a report for the run",
          () => {
            const now = world.run(address);
            return now?.issueNumber && (now.reported || now.approval || now.outcome) && !now.pendingError ? now : null;
          },
          15 * 60_000,
          2_000,
        );
        const labels = world.reportsFor(address)[0]?.labels ?? [];
        ctx.check("the report is the model's, not an agent-error", run.reported === true && !labels.includes("agent-error"), `labels: ${labels.join(",")}`);
        ctx.check("one fix commit was pushed", run.fixShas.length === 1 && world.fixCommits().length === 1, `${run.fixShas.length} recorded, ${world.fixCommits().length} in the remote`);
        const sum = run.fixShas.length ? world.gh.remoteFile("sum.sh") : "";
        ctx.check("the fix makes the sum add", /\+/.test(sum) && !/\$1 - \$2/.test(sum), sum.trim().split("\n").at(-1) ?? "");
        ctx.check("the fix was verified in the sandbox", labels.includes("verified-locally"), `labels: ${labels.join(",")}`);
        if (run.fixShas.length === 1 && !run.approval) {
          world.gh.addBotRun(run.fixShas[0]!, "success");
          await world.poll();
          await world.waitFor("the green CI result to be recorded", () => world.run(address)?.outcome === "fix-green", 5 * 60_000);
          ctx.check("the green CI result is recorded as fix-green", world.run(address)?.outcome === "fix-green");
        }
        checkSharedInvariants(ctx, world);
      } finally {
        facts();
      }
    },
  };

  const [result] = await runScenarios([scenario], { eveVersion: eveVersion(), log: (line) => console.error(line) });
  const dir = join(PROJECT_DIR, "faultkit", "out", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({ ok: result!.ok, error: result!.error ?? null, notes: result!.notes, failed: result!.checks.filter((c) => !c.ok) }, null, 2));
  return result!.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error((error as Error).message);
    process.exit(2);
  },
);
