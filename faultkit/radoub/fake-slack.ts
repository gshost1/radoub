// A Slack stand-in for the fault kit: the two Web API methods radoub calls, recorded, and a way to
// send the agent a signed button click as Slack would. Nothing here reaches the real Slack.
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface SlackCall {
  method: string;
  auth: string;
  body: Record<string, unknown>;
  ts?: string;
}

export interface FakeSlack {
  channel: string;
  approver: string;
  /** The agent's Slack settings: channel, token file, signing secret file, approvers, API URL. */
  env: Record<string, string>;
  calls: SlackCall[];
  /** Posts of a block-kit card with the Approve/Deny buttons. */
  heldCards(): SlackCall[];
  /** POSTs a click on a held card's button to the agent. `sign` false sends no signature; "wrong" a bad one. */
  click(agentUrl: string, opts: { user: string; actionId: "radoub_approve" | "radoub_deny"; value: string; messageTs: string; sign?: true | false | "wrong" }): Promise<number>;
  close(): Promise<void>;
}

const BOT_TOKEN = "xoxb-faultkit";
const SECRET = "faultkit0123456789abcdef01234567";

export async function startFakeSlack(): Promise<FakeSlack> {
  const dir = mkdtempSync(join(tmpdir(), "radoub-fake-slack-"));
  writeFileSync(join(dir, "bot.token"), BOT_TOKEN, { mode: 0o600 });
  writeFileSync(join(dir, "signing.secret"), SECRET.replace(/[^0-9a-f]/g, "0"), { mode: 0o600 });
  const secret = SECRET.replace(/[^0-9a-f]/g, "0");
  const calls: SlackCall[] = [];
  let ts = 1000;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const method = (req.url ?? "").split("/").pop() ?? "";
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // Form posts are recorded empty.
      }
      const call: SlackCall = { method, auth: String(req.headers.authorization ?? ""), body };
      calls.push(call);
      res.setHeader("content-type", "application/json");
      if (call.auth !== `Bearer ${BOT_TOKEN}`) return res.end(JSON.stringify({ ok: false, error: "invalid_auth" }));
      call.ts = method === "chat.update" ? String(body.ts) : `${++ts}.000100`;
      res.end(JSON.stringify({ ok: true, ts: call.ts, channel: body.channel }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const channel = "C0FAKE001";
  const approver = "U0APPROVER";
  return {
    channel,
    approver,
    env: {
      RADOUB_SLACK_CHANNEL: channel,
      RADOUB_SLACK_BOT_TOKEN_PATH: join(dir, "bot.token"),
      RADOUB_SLACK_SIGNING_SECRET_PATH: join(dir, "signing.secret"),
      RADOUB_SLACK_APPROVERS: approver,
      RADOUB_SLACK_API_URL: `http://127.0.0.1:${port}/api`,
    },
    calls,
    heldCards: () => calls.filter((c) => c.method === "chat.postMessage" && JSON.stringify(c.body.blocks ?? []).includes("radoub_approve")),
    async click(agentUrl, { user, actionId, value, messageTs, sign = true }) {
      const payload = {
        type: "block_actions",
        user: { id: user, username: user.toLowerCase(), team_id: "T0FAKE001" },
        team: { id: "T0FAKE001" },
        api_app_id: "A0FAKE001",
        channel: { id: channel },
        container: { type: "message", message_ts: messageTs, channel_id: channel, is_ephemeral: false },
        message: { type: "message", ts: messageTs, blocks: [] },
        trigger_id: "1.2.3",
        // No response_url: the agent would post its ephemeral answer to hooks.slack.com.
        actions: [{ type: "button", action_id: actionId, block_id: "radoub_held", value, action_ts: "1", text: { type: "plain_text", text: actionId } }],
      };
      const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
      const stamp = String(Math.floor(Date.now() / 1000));
      const signature = `v0=${createHmac("sha256", sign === "wrong" ? "0".repeat(32) : secret).update(`v0:${stamp}:${body}`).digest("hex")}`;
      const res = await fetch(`${agentUrl}/eve/v1/slack`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...(sign ? { "x-slack-request-timestamp": stamp, "x-slack-signature": signature } : {}) },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      await res.text();
      return res.status;
    },
    close: () =>
      new Promise<void>((done) => {
        server.close(() => {
          rmSync(dir, { recursive: true, force: true });
          done();
        });
      }),
  };
}
