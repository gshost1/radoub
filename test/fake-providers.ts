// Local stand-ins for Anthropic's Messages API and the Vercel AI Gateway, for wire-level tests.
// Each records what arrived (credentials redacted) and answers with a scripted reply or fault.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, any>;
}

export type FakeReply =
  | { text: string; usage?: { input: number; cacheRead?: number; cacheWrite?: number; output: number } }
  | { status: number; body: unknown }
  | { hang: true };

export interface FakeServer {
  url: string;
  requests: Recorded[];
  reply(next: FakeReply): void;
  /** A fixed answer to GET <path> (the full path, query included), for metadata endpoints. */
  route(path: string, status: number, body: unknown): void;
  close(): Promise<void>;
}

const SECRET_HEADERS = ["authorization", "x-api-key"];

async function record(req: IncomingMessage): Promise<Recorded> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value !== "string") continue;
    // Keep the scheme so a test can tell a bearer key from none; never keep the key.
    headers[name] = SECRET_HEADERS.includes(name) ? value.replace(/^(\S+\s)?.*$/, (_m, scheme) => `${scheme ?? ""}<redacted>`) : value;
  }
  return { method: req.method ?? "", path: req.url ?? "", headers, body: raw ? JSON.parse(raw) : {} };
}

async function start(handle: (req: Recorded, res: ServerResponse, reply: FakeReply) => void, basePath: string): Promise<FakeServer> {
  const requests: Recorded[] = [];
  let next: FakeReply = { text: "ok" };
  const hung: ServerResponse[] = [];
  const routes = new Map<string, { status: number; body: unknown }>();
  const server: Server = createServer(async (req, res) => {
    const recorded = await record(req);
    requests.push(recorded);
    const fixed = recorded.method === "GET" ? routes.get(recorded.path) : undefined;
    if (recorded.method === "GET") {
      res.writeHead(fixed?.status ?? 404, { "content-type": "application/json" });
      res.end(JSON.stringify(fixed?.body ?? { error: "not found" }));
      return;
    }
    if ("hang" in next) {
      hung.push(res);
      return;
    }
    if ("status" in next) {
      res.writeHead(next.status, { "content-type": "application/json" });
      res.end(JSON.stringify(next.body));
      return;
    }
    handle(recorded, res, next);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${basePath}`,
    requests,
    reply(value) {
      next = value;
    },
    route(path, status, body) {
      routes.set(path, { status, body });
    },
    close: () =>
      new Promise((resolve) => {
        for (const res of hung) res.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function sse(res: ServerResponse, events: { event?: string; data: unknown }[]): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const { event, data } of events) res.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
  res.end();
}

/** Anthropic's Messages API: POST /v1/messages, streaming or not. */
export function startFakeAnthropic(): Promise<FakeServer> {
  return start((req, res, reply) => {
    if (!("text" in reply)) return;
    const usage = reply.usage ?? { input: 10, output: 2 };
    const wireUsage = {
      input_tokens: usage.input,
      cache_read_input_tokens: usage.cacheRead ?? 0,
      cache_creation_input_tokens: usage.cacheWrite ?? 0,
    };
    const model = req.body.model;
    if (!req.body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_fake",
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: reply.text }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { ...wireUsage, output_tokens: usage.output },
        }),
      );
      return;
    }
    sse(res, [
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: { id: "msg_fake", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { ...wireUsage, output_tokens: 1 } },
        },
      },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply.text } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
  }, "/v1");
}

/** The AI Gateway's language-model protocol: POST <base>/language-model, the SDK's own call shape. */
export function startFakeGateway(): Promise<FakeServer> {
  return start((req, res, reply) => {
    if (!("text" in reply)) return;
    const u = reply.usage ?? { input: 10, output: 2 };
    const usage = {
      inputTokens: { total: u.input, noCache: u.input - (u.cacheRead ?? 0), cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0 },
      outputTokens: { total: u.output, text: u.output, reasoning: 0 },
    };
    const finishReason = { unified: "stop", raw: "stop" };
    if (req.headers["ai-language-model-streaming"] !== "true") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: reply.text }], finishReason, usage, warnings: [] }));
      return;
    }
    sse(res, [
      { data: { type: "text-start", id: "t0" } },
      { data: { type: "text-delta", id: "t0", delta: reply.text } },
      { data: { type: "text-end", id: "t0" } },
      { data: { type: "finish", finishReason, usage } },
    ]);
  }, "/v4/ai");
}
