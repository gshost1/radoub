// Polls the App's repos every minute for completed runs; intake drops ones already handled.
// The lookback also covers runs that finished while the agent was down.
import { defineSchedule } from "eve/schedules";

import ci from "../channels/ci.ts";
import type { WorkflowRunEvent } from "../lib/filter.ts";
import { botLogin, poll } from "../lib/config.ts";
import { appInstallations, installationTokenById, raw } from "../lib/github.ts";
import { forget, intake, takePendingNudges } from "../lib/intake.ts";

let running = false;

function api<T>(token: string, path: string): Promise<T> {
  return raw<T>("GET", path, token);
}

type Repo = NonNullable<WorkflowRunEvent["repository"]>;
type Run = NonNullable<WorkflowRunEvent["workflow_run"]> & { updated_at: string };

export default defineSchedule({
  cron: "* * * * *",
  async run({ to, waitUntil, appAuth }) {
    if (running) return;
    running = true;
    const since = new Date(Date.now() - poll().lookbackMs).toISOString();
    const bot = botLogin();
    const work = (async () => {
      for (const { address, message } of await takePendingNudges()) {
        console.log("poll: nudging", address);
        await to(ci, { address })
          .send(message, { auth: appAuth })
          .catch((error: unknown) => console.error("poll nudge failed", address, error));
      }
      for (const id of await appInstallations()) {
        const token = await installationTokenById(id);
        const { repositories } = await api<{ repositories: Repo[] }>(token, "/installation/repositories?per_page=100");
        for (const repository of repositories) {
          const { workflow_runs } = await api<{ workflow_runs: Run[] }>(
            token,
            `/repos/${repository.full_name}/actions/runs?status=completed&per_page=50&created=%3E%3D${since}`,
          );
          for (const run of workflow_runs) {
            const result = await intake({ action: "completed", workflow_run: run, repository }, bot);
            if ("ignored" in result) continue;
            console.log("poll: dispatching", result.address);
            await to(ci, { address: result.address })
              .send(result.message, { auth: appAuth })
              .catch(async (error: unknown) => {
                console.error("poll dispatch failed", result.address, error);
                await forget(result.address);
              });
          }
        }
      }
    })()
      .catch((error) => console.error("poll failed", error))
      .finally(() => {
        running = false;
      });
    waitUntil(work);
  },
});
