// One cheap end-to-end run against a REAL Vercel Sandbox, with the local GitHub stand-in and
// scripted mock model ($0 LLM cost, 1 vCPU / 5 min timeout by default).
//
//   npm run build:vercel
//   VERCEL_TOKEN=... VERCEL_TEAM_ID=... VERCEL_PROJECT_ID=... \
//     node --experimental-strip-types faultkit/radoub/vercel-check.ts
//
// Or use RADOUB_VERCEL_TOKEN_PATH (+ RADOUB_VERCEL_TEAM_ID / RADOUB_VERCEL_PROJECT_ID) or
// VERCEL_OIDC_TOKEN. Results go to faultkit/out/vercel-sandbox/result.json (not committed).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { runScenarios, type Scenario } from "../scenario.ts";
import { checkSharedInvariants, createWorld, eveVersion, PROJECT_DIR, STUBS } from "./world.ts";

const PASSTHROUGH_KEYS = [
  "VERCEL_TOKEN",
  "VERCEL_OIDC_TOKEN",
  "VERCEL_TEAM_ID",
  "VERCEL_ORG_ID",
  "VERCEL_PROJECT_ID",
  "RADOUB_VERCEL_TOKEN_PATH",
  "RADOUB_VERCEL_TEAM_ID",
  "RADOUB_VERCEL_PROJECT_ID",
  "RADOUB_VERCEL_REGION",
  "RADOUB_VERCEL_IMAGE",
  "RADOUB_VERCEL_NETWORK_POLICY",
] as const;

async function main(): Promise<number> {
  if (!existsSync(join(PROJECT_DIR, ".output", "server"))) {
    throw new Error("The agent is not built. Run `npm run build:vercel` first.");
  }

  const vercelEnv: Record<string, string> = {
    RADOUB_SANDBOX: "vercel",
    RADOUB_SANDBOX_VCPUS: process.env.RADOUB_SANDBOX_VCPUS?.trim() || "1",
    RADOUB_SANDBOX_TIMEOUT_MINUTES: process.env.RADOUB_SANDBOX_TIMEOUT_MINUTES?.trim() || "5",
  };
  for (const key of PASSTHROUGH_KEYS) {
    const value = process.env[key]?.trim();
    if (!value) continue;
    if (key === "RADOUB_VERCEL_TOKEN_PATH") {
      // The agent starts with cwd set to a temp appDir, so relative paths must be resolved here.
      const abs = resolve(value);
      if (!existsSync(abs)) throw new Error(`RADOUB_VERCEL_TOKEN_PATH does not exist: ${abs}`);
      vercelEnv[key] = abs;
    } else {
      vercelEnv[key] = value;
    }
  }

  const name = "vercel-sandbox";
  const scenario: Scenario = {
    name,
    title: "One fault-free run on a real Vercel Sandbox (scripted mock model)",
    fault: "none",
    invariants: ["radoub checks out, fixes, pushes and reports using a real Vercel Sandbox"],
    stubs: STUBS.filter((stub) => stub.what !== "sandbox"),
    timeoutMs: 10 * 60_000,
    async run(ctx) {
      const started = Date.now();
      const world = await createWorld(ctx, name, { env: vercelEnv });
      const address = world.address(world.gh.addFailedRun());
      try {
        await world.poll();
        // Any report ends the wait: the model's, a held fix, or the host's error report.
        const run = await world.waitFor(
          "a report for the run",
          () => {
            const now = world.run(address);
            return now?.issueNumber && (now.reported || now.approval || now.outcome) && !now.pendingError ? now : null;
          },
          5 * 60_000,
        );
        const labels = world.reportsFor(address)[0]?.labels ?? [];
        ctx.check("the report is the model's, not an agent-error", run.reported === true && !labels.includes("agent-error"), `labels: ${labels.join(",")}`);
        ctx.check("one fix commit was pushed", run.fixShas.length === 1 && world.fixCommits().length === 1, `${run.fixShas.length} recorded`);
        const sum = run.fixShas.length ? world.gh.remoteFile("sum.sh") : "";
        ctx.check("the fix makes the sum add", /\+/.test(sum) && !/\$1 - \$2/.test(sum), sum.trim().split("\n").at(-1) ?? "");
        if (run.fixShas.length === 1 && !run.approval) {
          world.gh.addBotRun(run.fixShas[0]!, "success");
          await world.poll();
          await world.waitFor("the green CI result to be recorded", () => world.run(address)?.outcome === "fix-green", 2 * 60_000);
          ctx.check("the green CI result is recorded as fix-green", world.run(address)?.outcome === "fix-green");
        }
        checkSharedInvariants(ctx, world);
      } finally {
        ctx.note("vcpus", Number(vercelEnv.RADOUB_SANDBOX_VCPUS));
        ctx.note("timeoutMinutes", Number(vercelEnv.RADOUB_SANDBOX_TIMEOUT_MINUTES));
        ctx.note("secondsToEnd", Math.round((Date.now() - started) / 1000));
        ctx.note("outcome", world.run(address)?.outcome ?? null);
        ctx.note("error", world.run(address)?.error ?? world.run(address)?.pendingError ?? null);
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
