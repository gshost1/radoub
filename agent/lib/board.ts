// Vercel Board: one thread per run in one channel of the team's board, as radoub, with labels that
// say where the run is (state=investigating, fix-pushed, needs-approval, …; ci=green/red). Off unless
// RADOUB_BOARD_CHANNEL is set.
//
// Board is a window, like Slack: the GitHub issue stays the record, a write that fails is logged and
// dropped, and nothing on the board is read back. Decisions on held fixes stay in Slack and with the
// operator: the board shows them, it does not take them.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { board as openBoard, type Board } from "@vercel/board";

import { github, reportRepo } from "./config.ts";
import type { RunEvent } from "./notify.ts";
import type { Outage } from "./outage.ts";
import { serial } from "./serial.ts";
import type { Decision } from "./slack.ts";
import { loadState, updateState, type RunRecord } from "./state.ts";

type Env = Record<string, string | undefined>;

export interface BoardConfig {
  channel: string;
  team: string;
  /** One of the team's boards by name; unset is the team's default board. */
  name?: string;
  token: () => string;
}

const CHANNEL = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The Board settings, or null when Board is off. A half-done setting is an error, not "off". */
export function boardConfig(env: Env = process.env, read: (path: string) => string = (p) => readFileSync(p, "utf8")): BoardConfig | null {
  const channel = env.RADOUB_BOARD_CHANNEL?.trim();
  if (!channel) return null;
  // The SDK would send every notice to the board at BOARD_URL instead, with whatever credentials it finds there.
  if (env.BOARD_URL?.trim()) throw new Error("BOARD_URL is set: radoub writes only to the team's board in Vercel's API. Unset BOARD_URL.");
  if (!CHANNEL.test(channel)) throw new Error("RADOUB_BOARD_CHANNEL must be a channel name: lowercase letters, digits, - and _.");
  const tokenPath = env.RADOUB_BOARD_TOKEN_PATH?.trim();
  if (!tokenPath) throw new Error("RADOUB_BOARD_CHANNEL is set but RADOUB_BOARD_TOKEN_PATH is not.");
  const team = env.RADOUB_BOARD_TEAM?.trim() || env.RADOUB_VERCEL_TEAM_ID?.trim();
  if (!team) throw new Error("RADOUB_BOARD_CHANNEL is set but neither RADOUB_BOARD_TEAM nor RADOUB_VERCEL_TEAM_ID is.");
  const name = env.RADOUB_BOARD_NAME?.trim() || undefined;
  let token: string | undefined;
  return {
    channel,
    team,
    ...(name ? { name } : {}),
    token: () => (token ??= read(tokenPath).trim()),
  };
}

const HANDLE = Symbol.for("radoub.board.handle");
const shared = globalThis as unknown as Record<symbol, { key: string; board: Board } | undefined>;

/** The board, acting as the profile "radoub" of whoever the token is. Tests put a local board here. */
export function boardHandle(cfg: BoardConfig): Board {
  const key = `${cfg.team}/${cfg.name ?? ""}`;
  const cached = shared[HANDLE];
  if (cached && (cached.key === key || cached.key === "test")) return cached.board;
  const withToken: typeof fetch = (input, init = {}) => {
    // The token goes to Vercel's API and nowhere else, whatever URL the SDK is asked to reach.
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== "https://api.vercel.com") return Promise.reject(new Error(`board: refusing to send the token to ${url.origin}`));
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${cfg.token()}`);
    const timeout = AbortSignal.timeout(15_000);
    return fetch(input, { ...init, headers, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  };
  const handle = openBoard({ team: cfg.team, ...(cfg.name ? { name: cfg.name } : {}), fetch: withToken }).as("radoub");
  shared[HANDLE] = { key, board: handle };
  return handle;
}

/** For tests: every board call goes to `board` (a `local()` one) until reset with undefined. */
export function useBoardForTests(board: Board | undefined): void {
  shared[HANDLE] = board ? { key: "test", board } : undefined;
}

function configOrNull(): BoardConfig | null {
  try {
    return boardConfig();
  } catch (error) {
    console.error("board settings invalid; not posting", (error as Error).message);
    return null;
  }
}

// --- Text ----------------------------------------------------------------------------------------

/**
 * Text from the model or a repository, shown as text: Markdown's own characters escaped (no links,
 * emphasis, headings, lists or rules), a zero-width space after each "." and ":" so a URL or domain
 * is never auto-linked and "1." starts no list, and one after each "@" so it mentions nobody.
 */
export function plain(text: string): string {
  return text
    .replace(/([\\`*_[\]()<>#!|~+=-])/g, "\\$1")
    .replace(/^(\s*\d+)\./gm, "$1\\.")
    .replace(/([.:])(?=\S)/g, "$1\u200b")
    .replace(/@/g, "@\u200b");
}

const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

function code(text: string): string {
  return `\`${text.replace(/`/g, "'").replace(/@/g, "@\u200b")}\``;
}

const web = () => github().webUrl;
const runUrl = (run: RunRecord) => `${web()}/${run.repo}/actions/runs/${run.runId}`;
const commitUrl = (run: RunRecord, sha: string) => `${web()}/${run.repo}/commit/${sha}`;
const issueUrl = (run: RunRecord) => (run.issueNumber ? `${web()}/${reportRepo()}/issues/${run.issueNumber}` : undefined);
const commit = (run: RunRecord, sha: string) => `[${sha.slice(0, 7)}](${commitUrl(run, sha)})`;

export function rootMarkdown(run: RunRecord): string {
  return `**${plain(run.repo)}** ${code(run.branch)}: [${plain(run.workflow ?? `run ${run.runId}`)}](${runUrl(run)}) failed. radoub is investigating.`;
}

export interface Step {
  /** The reply, or none: a label change only. */
  text?: string;
  set: Record<string, string>;
  /** The idempotency key's last part: the same step for the same run posts once. */
  key: string;
}

function decided(decision: Decision): string {
  if (decision.outcome === "accepted") return "Approved: radoub pushes the fix.";
  if (decision.outcome === "declined") return "Denied: radoub pushes nothing.";
  return "No longer waiting: nothing was decided.";
}

/** What a run's event does on the board: a reply in its thread, and labels on the thread. */
export function boardStep(run: RunRecord, event: RunEvent): Step | null {
  const issue = issueUrl(run);
  const report = issue ? ` [Report](${issue}).` : "";
  switch (event.kind) {
    case "started":
      return null;
    case "report": {
      const fix = run.fixShas.at(-1);
      const what = fix ? `Pushed ${commit(run, fix)} to ${code(run.branch)}.` : run.flake ? "No fix: a flake." : "No fix pushed.";
      const state = fix ? "fix-pushed" : run.flake ? "flake" : "no-fix";
      // Keyed by what it says: a rewritten report is posted, the same one again is not.
      return { text: `${what} ${plain(event.summary.slice(0, 2_000))}${run.verification ? ` (${code(run.verification)})` : ""}${report}`, set: { state, ...(run.verification ? { verification: run.verification } : {}) }, key: `report:${fix ?? "none"}:${short(`${run.verification}:${event.summary}`)}` };
    }
    case "held": {
      const reasons = run.proposal?.reasons.map((r) => `- ${plain(r)}`).join("\n") || "- unknown";
      const patch = run.approval?.patchSha256 ?? run.proposal?.patchSha256 ?? "";
      return {
        text: `A fix waits for a person. Held because:\n${reasons}\n\nPatch ${code(patch.slice(0, 12))}.${issue ? ` [Report with the diff](${issue}).` : ""} Approve or deny it in Slack, or with \`deploy/approve.sh\`.`,
        set: { state: "needs-approval" },
        key: `held:${patch.slice(0, 16)}`,
      };
    }
    case "decided": {
      // A request that ended undecided changes no label: the run goes on, and its next step says where it is.
      const set: Record<string, string> = event.decision.outcome === "accepted" ? { state: "approved" } : event.decision.outcome === "declined" ? { state: "denied" } : {};
      return { text: decided(event.decision), set, key: `decided:${event.interactionId}` };
    }
    case "ci": {
      const green = event.conclusion === "success";
      return {
        text: `CI on the fix ${commit(run, event.sha)}: ${green ? "green" : plain(event.conclusion)}${event.url ? ` ([run](${event.url}))` : ""}.`,
        set: green ? { ci: "green", state: "fixed" } : { ci: "red" },
        key: `ci:${event.sha}`,
      };
    }
    case "ci-missing":
      return { text: `No CI result for the fix ${commit(run, event.sha)}. ${plain(event.message.slice(0, 400))}`, set: { ci: "missing" }, key: `ci-missing:${event.sha}` };
    case "error":
      return { text: `radoub could not finish this run (${code(event.code)}).${report}`, set: { state: "agent-error" }, key: `error:${event.code}` };
  }
}

// --- Writing -------------------------------------------------------------------------------------

/** Opens the run's thread if it has none, then applies the event's step. Live runs only. Never throws. */
export function boardRunEvent(address: string, event: RunEvent): Promise<void> {
  const cfg = configOrNull();
  if (!cfg) return Promise.resolve();
  return serial(`board:${address}`, "board write", async () => {
    const run = loadState().runs[address];
    if (!run || run.dryRun) return;
    const board = boardHandle(cfg);
    let thread = run.board?.channel === cfg.channel ? run.board.id : undefined;
    if (!thread) {
      const root = await board.post(cfg.channel, { text: rootMarkdown(run), labels: { repo: run.repo, branch: run.branch.slice(0, 100), state: "investigating" }, id: `radoub:${address}` });
      thread = root.id;
      const made = thread;
      await updateState((s) => {
        const r = s.runs[address];
        if (r) r.board = { channel: cfg.channel, id: made };
      });
    }
    const step = boardStep(run, event);
    if (!step) return;
    if (step.text) await board.reply(thread, { text: step.text, id: `radoub:${address}:${step.key}` });
    if (Object.keys(step.set).length > 0) await board.label(thread, { set: step.set });
  });
}

/** An outage opened or closed: a thread of its own. Never throws. */
export function boardOutage(outage: Outage, closedAt?: string): Promise<void> {
  const cfg = configOrNull();
  if (!cfg) return Promise.resolve();
  return serial("board:outage", "board write", async () => {
    const board = boardHandle(cfg);
    const since = outage.since.slice(0, 16).replace("T", " ");
    const text = closedAt
      ? `The model answers again. It was down since ${since} UTC; runs that waited go out now.`
      : `radoub paused: the model provider fails (${code(outage.failure.code)}${outage.failure.status ? `, HTTP ${outage.failure.status}` : ""}). New runs wait; radoub probes it again by itself.`;
    await board.post(cfg.channel, { text, labels: { kind: "outage", state: closedAt ? "over" : "open" }, id: `radoub:outage:${outage.since}:${closedAt ? "closed" : "opened"}` });
  });
}
