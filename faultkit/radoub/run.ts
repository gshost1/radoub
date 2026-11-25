// The fault kit's command line.
//   npm run faultkit                    run every scenario
//   npm run faultkit -- --only <name>   run one (repeat --only for several)
//   npm run faultkit -- --list          print the scenario names
// Prints a short table, writes faultkit/results.json, exits non-zero if any scenario failed.
//
// Every scenario runs against stubs: no Docker, no real GitHub, no real model. The results file
// says so at the top level and on each scenario.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { formatTable, runScenarios, totals } from "../scenario.ts";
import { scenarios } from "./scenarios.ts";
import { eveVersion, PROJECT_DIR, STUBS } from "./world.ts";

/** Each scenario has its own world, so they can run side by side; more than this only adds load. */
const MAX_CONCURRENCY = 3;

function parseArgs(argv: string[]): { only: string[]; list: boolean; concurrency: number } {
  const only: string[] = [];
  let list = false;
  let concurrency = MAX_CONCURRENCY;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--only") only.push(...(argv[++i] ?? "").split(",").filter(Boolean));
    else if (arg === "--list") list = true;
    else if (arg === "--concurrency") concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Number(argv[++i]) || 1));
    else throw new Error(`unknown argument ${arg}. Use --only <name>, --list or --concurrency <1-${MAX_CONCURRENCY}>.`);
  }
  return { only, list, concurrency };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.list) {
    for (const s of scenarios) console.log(`${s.name}\t${s.title}`);
    return 0;
  }
  const unknown = args.only.filter((name) => !scenarios.some((s) => s.name === name));
  if (unknown.length) {
    console.error(`No scenario named ${unknown.join(", ")}. Known: ${scenarios.map((s) => s.name).join(", ")}`);
    return 2;
  }
  if (!existsSync(join(PROJECT_DIR, ".output", "server"))) {
    console.error("The agent is not built. Run `npm run build:stub` first (and again after any change under agent/).");
    return 2;
  }
  const selected = args.only.length ? scenarios.filter((s) => args.only.includes(s.name)) : scenarios;
  const version = eveVersion();
  const startedAt = new Date();
  console.error(`fault kit: ${selected.length} scenario(s), eve ${version}, up to ${args.concurrency} at once. ALL STUBS: no Docker, no real GitHub, no real model.`);

  const results = await runScenarios(selected, {
    eveVersion: version,
    concurrency: args.concurrency,
    log: (line) => console.error(line),
    onResult: (r) => console.error(`[${r.name}] ${r.ok ? "PASS" : "FAIL"} in ${(r.durationMs / 1000).toFixed(1)}s`),
  });

  const sum = totals(results);
  const file = {
    date: startedAt.toISOString(),
    eveVersion: version,
    // Read this before reading anything below it.
    stubs: {
      note: "Every scenario ran against stubs. Nothing here was tested against Docker, real GitHub or a real model.",
      sandbox: "host processes with no isolation (RADOUB_SANDBOX=local-stub), not Docker",
      github: "local stand-in: HTTP server for the REST calls, bare git repo behind file://",
      model: "scripted mock of an OpenAI-compatible endpoint",
      list: STUBS,
    },
    complete: selected.length === scenarios.length,
    totals: sum,
    durationMs: Date.now() - startedAt.getTime(),
    scenarios: results,
  };
  const path = join(PROJECT_DIR, "faultkit", "results.json");
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);

  console.log(formatTable(results));
  console.log(`\n${sum.passed}/${sum.scenarios} scenarios passed, ${sum.checks - sum.checksFailed}/${sum.checks} checks. eve ${version}. Stubs: sandbox, GitHub, model.`);
  console.log(`results: ${path}`);
  return sum.failed === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(2);
  },
);
