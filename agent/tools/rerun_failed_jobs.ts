import { defineTool } from "eve/tools";
import { z } from "zod";

import { killSwitchOn } from "../lib/lifecycle.ts";
import { requestRerun } from "../lib/rerun.ts";
import { getRunFor } from "../lib/state.ts";

export default defineTool({
  description:
    "Rerun the failed jobs of this run on GitHub, once. Only for a failure that is not about code: every failed job was cancelled (runner timeout, lost runner, manual cancel) or has no log. The host checks that itself, and refuses on the default branch, a tag, a dry run, CI on your own fix, or a second time. Returns whether the rerun was requested; its result is added to your report by the host later. Then write the report (no-fix) and say the jobs were rerun; do not suggest a rerun.",
  inputSchema: z.object({
    run: z.string().describe("The run id from the task message"),
  }),
  async execute({ run: address }, ctx) {
    getRunFor(address, ctx.session.id);
    return requestRerun(address, killSwitchOn());
  },
});
