// Daily: stops session sandboxes created more than a day ago and removes stopped ones older than
// three days.
// Each run leaves a container (up to ~1 GB with dependencies); a run's follow-ups finish within
// hours, so older containers only hold disk.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { defineSchedule } from "eve/schedules";

const exec = promisify(execFile);
const LABEL = "label=eve.sandbox.role=session";

async function docker(args: string[]): Promise<string> {
  const { stdout } = await exec("docker", args, { timeout: 120_000 });
  return stdout.trim();
}

export default defineSchedule({
  cron: "17 4 * * *",
  async run({ waitUntil }) {
    // Only Docker containers need local pruning; Vercel Sandboxes stop on idle and expire remotely.
    if ((process.env.RADOUB_SANDBOX?.trim() || "docker") !== "docker") return;
    const work = (async () => {
      const running = await docker(["ps", "--filter", LABEL, "--format", "{{.ID}} {{.CreatedAt}}"]);
      const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
      const stale = running
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [id, ...created] = line.split(" ");
          return { id: id!, created: Date.parse(created.slice(0, 3).join(" ")) };
        })
        .filter((c) => Number.isFinite(c.created) && c.created < dayAgo)
        .map((c) => c.id);
      if (stale.length) await docker(["stop", ...stale]);
      const pruned = await docker(["container", "prune", "--force", "--filter", LABEL, "--filter", "until=72h"]);
      console.log("cleanup: stopped", stale.length, "sandboxes;", pruned.split("\n").pop());
    })().catch((error) => console.error("cleanup failed", error));
    waitUntil(work);
  },
});
