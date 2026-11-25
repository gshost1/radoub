// Every minute: one poll tick (see lib/poll.ts). The lookback covers runs that finished while the
// agent was down, and stretches back to the start of an outage once the model answers again.
import { defineSchedule } from "eve/schedules";

import ci from "../channels/ci.ts";
import { runPoll } from "../lib/poll.ts";

export default defineSchedule({
  cron: "* * * * *",
  async run({ to, waitUntil, appAuth }) {
    waitUntil(
      runPoll(async (address, message) => {
        await to(ci, { address }).send(message, { auth: appAuth });
      })
        .then((summary) => {
          if (summary.mode !== "all" && summary.mode !== "busy") console.log("poll:", summary.mode);
          if (summary.errors.length) console.error("poll: errors", summary.errors.join("; "));
        })
        .catch((error) => console.error("poll failed", error)),
    );
  },
});
