// The radoub fault scenarios. Each builds its own world (see world.ts), injects one fault, asserts
// its own invariant and then the three shared ones.
//
// ALL OF THESE RUN AGAINST STUBS: no Docker, no real GitHub, no real model. See STUBS in world.ts.
import type { Scenario, ScenarioContext } from "../scenario.ts";
import { checkSharedInvariants, createWorld, STUBS, waitForReport, type World } from "./world.ts";

const SHARED = ["one report per run", "no fix pushed twice", "every dispatched run reached an outcome"];

function scenario(spec: Omit<Scenario, "stubs" | "invariants"> & { asserts: string[] }): Scenario {
  const { asserts, ...rest } = spec;
  return { ...rest, invariants: [...asserts, ...SHARED], stubs: STUBS };
}

/** The checks for a run that ended the good way: one fix commit that makes the test pass, one model report. */
function checkFixedOnce(ctx: ScenarioContext, world: World, address: string, branch = world.gh.branch): void {
  const run = world.run(address);
  const log = world.gh.remoteLog(branch);
  ctx.check("one fix commit on the branch", run?.fixShas.length === 1 && log[0]?.startsWith(run.fixShas[0]!) === true && log.length === 3, `remote ${branch}: ${log.map((l) => l.slice(0, 7)).join(" <- ")}`);
  ctx.check("the fix is the right one", world.gh.remoteFile("sum.sh", branch).includes("$1 + $2"), "sum.sh adds at the branch tip");
  const reports = world.reportsFor(address);
  ctx.check(
    "the report is the model's, not an agent-error",
    reports.length === 1 && reports[0]!.labels.includes("verified-locally") && !reports[0]!.labels.includes("agent-error"),
    `labels: ${reports.map((r) => r.labels.join(",")).join(" | ")}`,
  );
}

const baseline = scenario({
  name: "baseline",
  title: "No fault: fix pushed, report written, green CI recorded",
  fault: "none",
  asserts: ["the fix is pushed once and the report written", "a green CI run on the fix commit is recorded as fix-green and closes the issue"],
  async run(ctx) {
    const world = await createWorld(ctx, "baseline");
    const run = world.gh.addFailedRun();
    const address = world.address(run);

    const first = await world.poll();
    ctx.check("the poll dispatches the red run", first.dispatched.includes(address) || world.run(address) !== undefined, JSON.stringify(first));
    const reported = await waitForReport(world, address);
    checkFixedOnce(ctx, world, address);
    ctx.check("the issue is open while CI on the fix is pending", world.reportsFor(address)[0]?.state === "open");

    // GitHub runs CI on the pushed fix; it comes back green.
    world.gh.addBotRun(reported.fixShas[0]!, "success");
    await world.poll();
    await world.waitFor("the green CI result to be recorded", () => world.run(address)?.outcome === "fix-green");
    const issue = world.reportsFor(address)[0];
    ctx.check("the issue is closed and labelled fix-green", issue?.state === "closed" && issue.labels.includes("fix-green"), `state ${issue?.state}, labels ${issue?.labels.join(",")}`);
    ctx.check("the ledger's last line for the run is fix-green", world.ledger().at(-1)?.outcome === "fix-green", world.ledger().map((l) => l.outcome).join(", "));
    ctx.check("one session did all of it", world.sessionsAtModel().length === 1, `${world.sessionsAtModel().length} session(s) at the model`);
    checkSharedInvariants(ctx, world);
  },
});

export const scenarios: Scenario[] = [baseline];
