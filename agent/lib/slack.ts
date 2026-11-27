// Slack: one thread per run in one channel (the report, a held push with Approve/Deny buttons, the
// CI result of the fix), plus outage notices. Off unless RADOUB_SLACK_CHANNEL is set.
//
// Slack is a window, not a source of truth: the GitHub issue stays the record, and a post that fails
// is logged and dropped, never retried and never allowed to fail the run. A click on a button is
// handed to the operator route (/ci/approve) over loopback, so it gets exactly the checks a decision
// made with the operator token gets, and only people named in RADOUB_SLACK_APPROVERS may click.
import { readFileSync } from "node:fs";

import { github, reportRepo } from "./config.ts";
import type { Outage } from "./outage.ts";
import type { RunEvent } from "./notify.ts";
import { serial } from "./serial.ts";
import { loadState, updateState, type RunRecord } from "./state.ts";

type Env = Record<string, string | undefined>;

export interface SlackConfig {
  channel: string;
  /** Slack user ids (U…/W…) who may approve or deny a held push and see /radoub status. */
  approvers: ReadonlySet<string>;
  botToken: () => string;
  /** Slack's Web API base, for tests. */
  apiUrl: string;
}

const CHANNEL = /^[CG][A-Z0-9]{6,}$/;
const USER = /^[UW][A-Z0-9]{6,}$/;

/** The Slack settings, or null when Slack is off. A half-done setting is an error, not "off". */
export function slackConfig(env: Env = process.env, read: (path: string) => string = (p) => readFileSync(p, "utf8")): SlackConfig | null {
  const channel = env.RADOUB_SLACK_CHANNEL?.trim();
  if (!channel) return null;
  if (!CHANNEL.test(channel)) throw new Error("RADOUB_SLACK_CHANNEL must be a channel id (C… or G…), not a name.");
  const tokenPath = env.RADOUB_SLACK_BOT_TOKEN_PATH?.trim();
  if (!tokenPath) throw new Error("RADOUB_SLACK_CHANNEL is set but RADOUB_SLACK_BOT_TOKEN_PATH is not.");
  const approvers = (env.RADOUB_SLACK_APPROVERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const bad = approvers.find((id) => !USER.test(id));
  if (bad) throw new Error(`RADOUB_SLACK_APPROVERS must be Slack user ids (U…), got "${bad}".`);
  let token: string | undefined;
  return {
    channel,
    approvers: new Set(approvers),
    botToken: () => {
      token ??= read(tokenPath).trim();
      if (!token.startsWith("xoxb-")) throw new Error("RADOUB_SLACK_BOT_TOKEN_PATH must hold a bot token (xoxb-…).");
      return token;
    },
    apiUrl: env.RADOUB_TEST_MODE === "1" && env.RADOUB_SLACK_API_URL ? env.RADOUB_SLACK_API_URL : "https://slack.com/api",
  };
}

/** Slack config, or null when off or broken (a broken one is logged once per call site's use). */
function configOrNull(): SlackConfig | null {
  try {
    return slackConfig();
  } catch (error) {
    console.error("slack settings invalid; not posting", (error as Error).message);
    return null;
  }
}

/** The Slack signing secret, read from RADOUB_SLACK_SIGNING_SECRET_PATH, or undefined (inbound refused). */
export function slackSigningSecret(env: Env = process.env, read: (path: string) => string = (p) => readFileSync(p, "utf8")): string | undefined {
  const path = env.RADOUB_SLACK_SIGNING_SECRET_PATH?.trim();
  if (!path) return undefined;
  try {
    const secret = read(path).trim();
    return /^[0-9a-f]{32,}$/.test(secret) ? secret : undefined;
  } catch {
    return undefined;
  }
}

/** Calls one Slack Web API method. Throws on a transport error or `ok: false`. */
export async function slackApi(cfg: SlackConfig, method: string, body: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<Record<string, unknown>> {
  const response = await fetchImpl(`${cfg.apiUrl}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${cfg.botToken()}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || json.ok !== true) throw new Error(`slack ${method}: ${response.status} ${String(json.error ?? "")}`.trim());
  return json;
}

// --- Message text --------------------------------------------------------------------------------

/** Escapes text for Slack mrkdwn: what a repo, branch or model summary says is shown, not parsed. */
export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Text inside a code span: a backtick in a branch name must not close it. */
function code(text: string): string {
  return `\`${esc(text).replace(/`/g, "'")}\``;
}

/**
 * What the model wrote, shown as text: escaped, and with a zero-width space after each "." and ":"
 * so a URL or domain in it is never made a clickable link in the channel.
 */
export function modelText(text: string): string {
  return esc(text).replace(/([.:])(?=\S)/g, "$1\u200b");
}

function link(url: string, text: string): string {
  return `<${url.replace(/[<>|]/g, "")}|${esc(text).replace(/\|/g, "¦")}>`;
}

function runUrl(run: Pick<RunRecord, "repo" | "runId">): string {
  return `${github().webUrl}/${run.repo}/actions/runs/${run.runId}`;
}

export function issueUrl(run: Pick<RunRecord, "issueNumber">): string | undefined {
  return run.issueNumber ? `${github().webUrl}/${reportRepo()}/issues/${run.issueNumber}` : undefined;
}

function commitUrl(run: Pick<RunRecord, "repo">, sha: string): string {
  return `${github().webUrl}/${run.repo}/commit/${sha}`;
}

/** The thread's root line: which run failed, where. */
export function rootText(run: RunRecord): string {
  return `:red_circle: ${esc(run.repo)} ${code(run.branch)}: ${link(runUrl(run), run.workflow ?? `run ${run.runId}`)} failed`;
}

export interface Block {
  type: string;
  [key: string]: unknown;
}

const section = (text: string): Block => ({ type: "section", text: { type: "mrkdwn", text: text.slice(0, 2900) } });
const context = (text: string): Block => ({ type: "context", elements: [{ type: "mrkdwn", text: text.slice(0, 2900) }] });

/** What the model reported. */
export function reportBlocks(run: RunRecord, summary: string): { text: string; blocks: Block[] } {
  const fix = run.fixShas.at(-1);
  const what = fix ? `:wrench: Pushed ${link(commitUrl(run, fix), fix.slice(0, 7))} to ${code(run.branch)}` : run.flake ? ":game_die: No fix: a flake" : ":memo: No fix pushed";
  const issue = issueUrl(run);
  const text = `${what}. ${modelText(summary)}`;
  return {
    text,
    blocks: [section(text), context([run.verification ? code(run.verification) : "", issue ? link(issue, "report") : ""].filter(Boolean).join(" · "))],
  };
}

/** How a held card ends: approved, denied, or no longer waiting (cancelled, expired, superseded). */
export type Decision = { outcome: "accepted" | "declined" | "closed"; by?: string };

function decisionLine(decision: Decision): string {
  const who = decision.by && USER.test(decision.by) ? ` by <@${decision.by}>` : decision.by ? ` by ${esc(decision.by)}` : "";
  if (decision.outcome === "accepted") return `:white_check_mark: Approved${who}`;
  if (decision.outcome === "declined") return `:no_entry_sign: Denied${who}`;
  return ":heavy_minus_sign: No longer waiting: nothing was decided here";
}

/** A push held for a person, with the buttons, or with the decision once made. */
export function heldBlocks(run: RunRecord, decision?: Decision): { text: string; blocks: Block[] } {
  const proposal = run.proposal;
  const patch = run.approval?.patchSha256 ?? proposal?.patchSha256 ?? "";
  const reasons = proposal?.reasons.length ? proposal.reasons.map((r) => `• ${esc(r)}`).join("\n") : "• unknown";
  const issue = issueUrl(run);
  const text = `:raised_hand: A fix for ${esc(run.repo)} ${code(run.branch)} waits for a person`;
  const files = proposal?.files.length ? `Files: ${proposal.files.slice(0, 8).map(code).join(", ")}${proposal.files.length > 8 ? ", …" : ""}` : "";
  const blocks: Block[] = [
    section(`${text}. Held because:\n${reasons}`),
    context([files, `patch \`${patch.slice(0, 12)}\``, issue ? link(issue, "report with the diff") : ""].filter(Boolean).join(" · ")),
  ];
  if (decision) {
    blocks.push(context(decisionLine(decision)));
  } else {
    const value = JSON.stringify({ run: run.address, patch: patch.slice(0, 16) });
    blocks.push({
      type: "actions",
      block_id: "radoub_held",
      elements: [
        { type: "button", action_id: "radoub_approve", text: { type: "plain_text", text: "Approve push" }, style: "primary", value },
        { type: "button", action_id: "radoub_deny", text: { type: "plain_text", text: "Deny" }, style: "danger", value },
      ],
    });
  }
  return { text, blocks };
}

export function ciText(run: RunRecord, sha: string, conclusion: string, url?: string): string {
  const green = conclusion === "success";
  const commit = link(commitUrl(run, sha), sha.slice(0, 7));
  return `${green ? ":large_green_circle:" : ":red_circle:"} CI on the fix ${commit}: ${green ? "green" : esc(conclusion)}${url ? ` (${link(url, "run")})` : ""}`;
}

export function ciMissingText(run: RunRecord, sha: string, message: string): string {
  return `:hourglass: No CI result for the fix ${link(commitUrl(run, sha), sha.slice(0, 7))}. ${esc(message.slice(0, 400))}`;
}

export function errorText(run: RunRecord, failureCode: string): string {
  const issue = issueUrl(run);
  return `:warning: radoub could not finish this run (${code(failureCode)})${issue ? `: ${link(issue, "report")}` : ""}`;
}

export function outageText(outage: Outage, closedAt?: string): string {
  if (closedAt) return `:large_green_circle: The model answers again. It was down since ${outage.since.slice(0, 16).replace("T", " ")} UTC; runs that waited go out now.`;
  return `:rotating_light: radoub paused: the model provider fails (\`${esc(outage.failure.code)}\`${outage.failure.status ? `, HTTP ${outage.failure.status}` : ""}). New runs wait; radoub probes it again by itself.`;
}

/** The answer to `/radoub` (status): what is going on, in a few lines. */
export function statusText(now = new Date()): string {
  const state = loadState();
  const runs = Object.values(state.runs).filter((r) => !r.dryRun);
  const inFlight = runs.filter((r) => !r.outcome && !r.reported && !r.pendingError);
  const held = runs.filter((r) => r.approval);
  const lines = [
    state.outage ? `:rotating_light: Paused since ${state.outage.since.slice(0, 16).replace("T", " ")} UTC (\`${esc(state.outage.failure.code)}\`)` : ":large_green_circle: Running",
    `Last poll: ${state.health.lastPollAt ? `${Math.round((now.getTime() - Date.parse(state.health.lastPollAt)) / 60_000)} min ago` : "never"}`,
    `Runs: ${runs.length} in all, ${inFlight.length} being investigated, ${held.length} waiting for a person`,
    ...held.map((r) => `• ${esc(r.repo)} ${code(r.branch)}${issueUrl(r) ? ` ${link(issueUrl(r)!, "report")}` : ""}`),
  ];
  return lines.join("\n");
}

// --- Posting -------------------------------------------------------------------------------------

/** One post at a time per run, so the first one makes the thread and the rest land in it. */
function inOrder(key: string, work: () => Promise<void>): Promise<void> {
  return serial(`slack:${key}`, "slack post", work);
}

export type Message = { text: string; blocks?: Block[] };

/**
 * Posts in the run's thread, making the thread first. Live runs only. Never throws: the message is
 * built inside the guard, from the run as it is when the post goes out.
 */
export function postToRun(address: string, build: ((run: RunRecord) => Message) | null, opts: { held?: boolean; fetchImpl?: typeof fetch } = {}): Promise<void> {
  const cfg = configOrNull();
  if (!cfg) return Promise.resolve();
  return inOrder(address, async () => {
    const run = loadState().runs[address];
    if (!run || run.dryRun) return;
    const message = build?.(run);
    let thread = run.slack?.channel === cfg.channel ? run.slack.ts : undefined;
    if (!thread) {
      const root = await slackApi(cfg, "chat.postMessage", { channel: cfg.channel, text: rootText(run), unfurl_links: false }, opts.fetchImpl);
      thread = String(root.ts);
      const made = thread;
      await updateState((s) => {
        const r = s.runs[address];
        if (r) r.slack = { channel: cfg.channel, ts: made };
      });
    }
    // Only the thread: the run was picked up.
    if (!message) return;
    // A newer held card replaces an older one: the old one loses its buttons first.
    if (opts.held && run.slack?.heldTs && run.slack.channel === cfg.channel) await closeCard(cfg, run.slack, { outcome: "closed" }, opts.fetchImpl);
    const posted = await slackApi(cfg, "chat.postMessage", { channel: cfg.channel, thread_ts: thread, unfurl_links: false, ...message }, opts.fetchImpl);
    if (opts.held) {
      const ts = String(posted.ts);
      // What the card says without its buttons, so the settled card can be drawn after the run moved on.
      const shown = (message.blocks ?? []).filter((b) => b.type !== "actions");
      await updateState((s) => {
        const r = s.runs[address];
        if (r?.slack) Object.assign(r.slack, { heldTs: ts, heldBlocks: shown, heldText: message.text });
      });
    }
  });
}

async function closeCard(cfg: SlackConfig, slack: NonNullable<RunRecord["slack"]>, decision: Decision, fetchImpl?: typeof fetch): Promise<void> {
  const blocks = [...((slack.heldBlocks as Block[] | undefined) ?? []), context(decisionLine(decision))];
  await slackApi(cfg, "chat.update", { channel: cfg.channel, ts: slack.heldTs, text: slack.heldText ?? "A held fix", blocks }, fetchImpl);
}

/** Rewrites the held card with how it ended, buttons gone. Once per card. Never throws. */
export function settleHeldCard(address: string, decision: Decision, fetchImpl?: typeof fetch): Promise<void> {
  const cfg = configOrNull();
  if (!cfg) return Promise.resolve();
  return inOrder(address, async () => {
    const run = loadState().runs[address];
    if (!run?.slack?.heldTs || run.slack.channel !== cfg.channel) return;
    const ts = run.slack.heldTs;
    await closeCard(cfg, run.slack, decision, fetchImpl);
    await updateState((s) => {
      const r = s.runs[address];
      if (r?.slack?.heldTs === ts) {
        delete r.slack.heldTs;
        delete r.slack.heldBlocks;
        delete r.slack.heldText;
      }
    });
  });
}

/** A post in the channel itself, not in a run's thread. Never throws. */
export function postToChannel(build: () => string, fetchImpl?: typeof fetch): Promise<void> {
  const cfg = configOrNull();
  if (!cfg) return Promise.resolve();
  return inOrder("channel", async () => {
    await slackApi(cfg, "chat.postMessage", { channel: cfg.channel, text: build(), unfurl_links: false }, fetchImpl);
  });
}

// --- Decisions from Slack ------------------------------------------------------------------------

export interface HeldClick {
  run: string;
  patch: string;
}

/** Reads a button's value. Anything else than what heldBlocks wrote is refused. */
export function parseHeldClick(value: string | undefined): HeldClick | null {
  if (!value || value.length > 500) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (typeof parsed.run !== "string" || typeof parsed.patch !== "string" || !/^[0-9a-f]{12,64}$/.test(parsed.patch) || parsed.run.length > 200) return null;
    return { run: parsed.run, patch: parsed.patch };
  } catch {
    return null;
  }
}

/** The operator route on loopback, where eve listens. */
export function operatorUrl(env: Env = process.env): string {
  const port = Number(env.PORT);
  return `http://127.0.0.1:${Number.isInteger(port) && port > 0 && port < 65536 ? port : 3000}/ci/approve`;
}

/**
 * Hands a Slack click to /ci/approve, with the operator token, as the given Slack user. Returns
 * what to tell the clicker. Who may click is checked before this is called.
 */
export async function decideFromSlack(
  click: HeldClick,
  decision: "approve" | "deny",
  slackUser: string,
  operatorToken: string,
  fetchImpl: typeof fetch = fetch,
  env: Env = process.env,
): Promise<{ ok: boolean; message: string }> {
  const response = await fetchImpl(operatorUrl(env), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${operatorToken}` },
    body: JSON.stringify({ run: click.run, decision, patch: click.patch, by: slackUser, note: `${decision === "approve" ? "Approved" : "Denied"} in Slack by ${slackUser}` }),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 202) return { ok: true, message: decision === "approve" ? "Approved. radoub pushes the fix now." : "Denied. radoub pushes nothing and writes its report." };
  const why = (await response.text().catch(() => "")).slice(0, 200);
  if (response.status === 404) return { ok: false, message: "Nothing is held for that run any more (already decided, or the run ended)." };
  if (response.status === 409) return { ok: false, message: `Not taken: ${why || "the held patch changed"}. Look at the newest card for this run.` };
  return { ok: false, message: `Not taken (HTTP ${response.status}${why ? `: ${why}` : ""}).` };
}

/** A run's notice, as Slack shows it. Never throws. */
export function slackRunEvent(address: string, event: RunEvent, fetchImpl?: typeof fetch): Promise<void> {
  switch (event.kind) {
    case "started":
      return postToRun(address, null, { fetchImpl });
    case "report":
      return postToRun(address, (r) => reportBlocks(r, event.summary), { fetchImpl });
    case "held":
      return postToRun(address, (r) => heldBlocks(r), { held: true, fetchImpl });
    case "decided":
      return settleHeldCard(address, event.decision, fetchImpl);
    case "ci":
      return postToRun(address, (r) => ({ text: ciText(r, event.sha, event.conclusion, event.url) }), { fetchImpl });
    case "ci-missing":
      return postToRun(address, (r) => ({ text: ciMissingText(r, event.sha, event.message) }), { fetchImpl });
    case "error":
      return postToRun(address, (r) => ({ text: errorText(r, event.code) }), { fetchImpl });
  }
}
