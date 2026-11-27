// What a run tells the people watching, wherever they watch: Slack and Vercel Board, each optional.
// The GitHub issue stays the record. Every sink is fire and forget: a notice that fails is logged
// and dropped, and nothing here can fail a run or hold it up.
import { boardOutage, boardRunEvent } from "./board.ts";
import type { Outage } from "./outage.ts";
import { outageText, postToChannel, slackRunEvent, type Decision } from "./slack.ts";

export type RunEvent =
  /** The run was dispatched: its thread opens. */
  | { kind: "started" }
  | { kind: "report"; summary: string }
  /** A fix waits for a person (after its report with the diff is written). */
  | { kind: "held" }
  | { kind: "decided"; decision: Decision; interactionId: string }
  | { kind: "ci"; sha: string; conclusion: string; url?: string }
  | { kind: "ci-missing"; sha: string; message: string }
  | { kind: "error"; code: string };

export function notifyRun(address: string, event: RunEvent): void {
  void slackRunEvent(address, event);
  void boardRunEvent(address, event);
}

export function notifyOutage(outage: Outage, closedAt?: string): void {
  void postToChannel(() => outageText(outage, closedAt));
  void boardOutage(outage, closedAt);
}
