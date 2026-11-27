// Slack, inbound: the Approve/Deny buttons on a held push, and the /radoub command. Every request is
// checked against the signing secret (RADOUB_SLACK_SIGNING_SECRET_PATH); without one, all are refused.
// Nothing here starts a model turn: mentions, DMs, messages and edits are dropped, so Slack can't be
// used to talk the agent into anything. A click is decided by the operator route, with its checks.
import { slackChannel, type SlackInteractionAction, type SlackSlashCommand } from "eve/channels/slack";

import { operatorToken } from "../lib/operator.ts";
import { decideFromSlack, esc, parseHeldClick, slackConfig, slackSigningSecret, statusText, type SlackConfig } from "../lib/slack.ts";

function config(): SlackConfig | null {
  try {
    return slackConfig();
  } catch (error) {
    console.error("slack settings invalid", (error as Error).message);
    return null;
  }
}

/** An ephemeral answer to the person who clicked or typed, through Slack's response URL. */
async function tell(responseUrl: string | undefined, text: string): Promise<void> {
  // Only Slack's own hook host: the URL comes in a signed payload, but radoub posts nowhere else.
  if (!responseUrl || !/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return;
  await fetch(responseUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
    signal: AbortSignal.timeout(10_000),
  });
}

export async function onHeldClick(action: SlackInteractionAction, channelId: string | undefined, cfg: SlackConfig | null = config(), decide = decideFromSlack, reply = tell): Promise<void> {
  if (action.actionId !== "radoub_approve" && action.actionId !== "radoub_deny") return;
  const who = action.user.id;
  if (!cfg) return reply(action.responseUrl, "Slack decisions are off on this radoub.");
  // Only radoub's own cards, in radoub's channel: a copy of a card elsewhere (or another workspace's) decides nothing.
  if (channelId !== cfg.channel) return reply(action.responseUrl, "Decisions are taken only in radoub's channel.");
  if (!cfg.approvers.has(who)) {
    console.error("slack decision refused: not an approver", who);
    return reply(action.responseUrl, `Only the people in RADOUB_SLACK_APPROVERS can decide on a push. Your id is \`${esc(who)}\`.`);
  }
  const click = parseHeldClick(action.value);
  if (!click) return reply(action.responseUrl, "That button is not one radoub made.");
  const decision = action.actionId === "radoub_approve" ? "approve" : "deny";
  console.error("slack decision", click.run, decision, who);
  const result = await decide(click, decision, who, operatorToken());
  await reply(action.responseUrl, result.message);
}

export async function onRadoubCommand(command: SlackSlashCommand, cfg: SlackConfig | null = config(), reply = tell): Promise<void> {
  if (command.command !== "/radoub") return;
  const what = command.text.trim().toLowerCase();
  // Needed to set radoub up, so open to anyone in the workspace: it tells only their own ids.
  if (what === "whoami") return reply(command.responseUrl, `Your Slack user id: \`${esc(command.user.id)}\`. This channel: \`${esc(command.channelId)}\`.`);
  if (what !== "" && what !== "status") return reply(command.responseUrl, "Usage: `/radoub` or `/radoub status`, `/radoub whoami`.");
  if (!cfg?.approvers.has(command.user.id)) return reply(command.responseUrl, "Only the people in RADOUB_SLACK_APPROVERS see radoub's status.");
  return reply(command.responseUrl, statusText());
}

export default slackChannel({
  botName: "radoub",
  credentials: {
    botToken: () => {
      const cfg = config();
      if (!cfg) throw new Error("Slack is off: RADOUB_SLACK_CHANNEL is not set.");
      return cfg.botToken();
    },
    signingSecret: slackSigningSecret(),
  },
  onAppMention: () => null,
  onDirectMessage: () => null,
  onMessage: () => null,
  onMessageEdited: () => null,
  onEvent: () => {},
  // No eve question or approval is ever asked in Slack; refuse any answer that claims to be one.
  onAnswers: () => null,
  onInteraction: (action, ctx) => onHeldClick(action, ctx.slack.channelId),
  onSlashCommand: (command) => onRadoubCommand(command),
});
