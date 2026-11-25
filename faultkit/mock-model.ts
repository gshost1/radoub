// A scripted OpenAI-compatible chat completions server that can also misbehave on purpose.
// No dependencies. The script decides each reply from the request, so a test owns the whole
// conversation and can inject a fault at an exact point.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface ModelRequest {
  /** 1-based, in arrival order across the whole server. */
  seq: number;
  at: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: {
    model?: string;
    stream?: boolean;
    messages?: ChatMessage[];
    tools?: { function?: { name?: string } }[];
    [key: string]: unknown;
  };
  /** Filled in when the reply is done: what the server did. */
  outcome?: string;
}

export interface ToolCall {
  name: string;
  args: unknown;
}

/** Something wrong the server does instead of, or part-way through, a reply. */
export type Fault =
  /** Answer with an HTTP error. */
  | { type: "status"; status: number; body?: unknown; headers?: Record<string, string> }
  /** Start streaming, then drop the connection. */
  | { type: "cut"; after: "headers" | "partial" }
  /** Accept the request and never answer. */
  | { type: "hang" };

export interface Reply {
  text?: string;
  toolCalls?: ToolCall[];
  /** Reasoning text, sent as `reasoning_content` before the answer. */
  reasoning?: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
  /** Wait this long before answering. */
  delayMs?: number;
  fault?: Fault;
}

export type Script = (request: ModelRequest, history: readonly ModelRequest[]) => Reply | Promise<Reply>;

export interface MockModel {
  /** Base URL to give the provider, ending in /v1. */
  url: string;
  port: number;
  requests: ModelRequest[];
  setScript(script: Script): void;
  /** Resolves once a request matching `match` has arrived. */
  waitFor(match: (request: ModelRequest) => boolean, timeoutMs?: number): Promise<ModelRequest>;
  close(): Promise<void>;
}

/** The last message of a request, for scripts that branch on it. */
export function lastMessage(request: ModelRequest): ChatMessage | undefined {
  return request.body.messages?.at(-1);
}

export function textOf(message: ChatMessage | undefined): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
  }
  return "";
}

/** Names of the tools the model has already called in this request's conversation. */
export function toolsCalled(request: ModelRequest): string[] {
  return (request.body.messages ?? []).flatMap((m) => (m.tool_calls ?? []).map((c) => c.function.name));
}

export function toolNames(request: ModelRequest): string[] {
  return (request.body.tools ?? []).map((t) => t.function?.name ?? "").filter(Boolean);
}

function sse(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`);
}

function chunk(model: string, delta: unknown, finish: string | null = null): unknown {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

async function answer(request: ModelRequest, reply: Reply, res: ServerResponse): Promise<string> {
  if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
  const fault = reply.fault;
  if (fault?.type === "hang") return "hang";
  if (fault?.type === "status") {
    const body = fault.body ?? { error: { message: `mock ${fault.status}`, type: "mock_error" } };
    res.writeHead(fault.status, { "content-type": "application/json", ...fault.headers });
    res.end(JSON.stringify(body));
    return `status ${fault.status}`;
  }

  const model = request.body.model ?? "mock";
  const calls = (reply.toolCalls ?? []).map((call, index) => ({
    index,
    id: `call_${request.seq}_${index}`,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
  }));
  const finish = calls.length ? "tool_calls" : "stop";
  const usage = reply.usage ?? { prompt_tokens: 100, completion_tokens: 10 };
  const usageBody = { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens };

  // Streaming is opt-in in the chat completions API: no `stream` field means one JSON answer.
  if (request.body.stream !== true) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-mock",
        object: "chat.completion",
        created: 0,
        model,
        choices: [
          {
            index: 0,
            finish_reason: finish,
            message: {
              role: "assistant",
              content: reply.text ?? null,
              ...(reply.reasoning ? { reasoning_content: reply.reasoning } : {}),
              ...(calls.length ? { tool_calls: calls.map(({ index: _i, ...call }) => call) } : {}),
            },
          },
        ],
        usage: usageBody,
      }),
    );
    return "ok";
  }

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  res.flushHeaders();
  if (fault?.type === "cut" && fault.after === "headers") {
    res.destroy();
    return "cut after headers";
  }
  sse(res, chunk(model, { role: "assistant", content: "" }));
  if (reply.reasoning) sse(res, chunk(model, { reasoning_content: reply.reasoning }));
  const text = reply.text ?? "";
  const half = Math.ceil(text.length / 2);
  if (text) sse(res, chunk(model, { content: text.slice(0, half) }));
  if (fault?.type === "cut") {
    // Half the text is out; a tool call, if any, is left unfinished.
    if (calls[0]) {
      const first = calls[0];
      sse(res, chunk(model, { tool_calls: [{ ...first, function: { name: first.function.name, arguments: first.function.arguments.slice(0, 1) } }] }));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    res.destroy();
    return "cut mid-stream";
  }
  if (text.length > half) sse(res, chunk(model, { content: text.slice(half) }));
  for (const call of calls) sse(res, chunk(model, { tool_calls: [call] }));
  sse(res, chunk(model, {}, finish));
  sse(res, { id: "chatcmpl-mock", object: "chat.completion.chunk", created: 0, model, choices: [], usage: usageBody });
  sse(res, "[DONE]");
  res.end();
  return "ok";
}

async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

export async function startMockModel(script?: Script, port = 0): Promise<MockModel> {
  const requests: ModelRequest[] = [];
  const waiters: { match: (r: ModelRequest) => boolean; resolve: (r: ModelRequest) => void }[] = [];
  let current: Script = script ?? (() => ({ text: "ok" }));
  const open = new Set<ServerResponse>();

  const server: Server = createServer(async (req, res) => {
    open.add(res);
    res.on("close", () => open.delete(res));
    try {
      const raw = await readBody(req);
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `mock model: no route ${req.method} ${req.url}` } }));
        return;
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        headers[name] = Array.isArray(value) ? value.join(", ") : (value ?? "");
      }
      // Never keep a credential in the record.
      if (headers.authorization) headers.authorization = headers.authorization.replace(/\s.*/, " <redacted>");
      const request: ModelRequest = {
        seq: requests.length + 1,
        at: Date.now(),
        method: req.method,
        path: req.url,
        headers,
        body: raw ? JSON.parse(raw) : {},
      };
      requests.push(request);
      for (const waiter of [...waiters]) {
        if (waiter.match(request)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(request);
        }
      }
      const reply = await current(request, requests);
      request.outcome = await answer(request, reply, res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `mock model script failed: ${(error as Error).message}` } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const bound = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${bound}/v1`,
    port: bound,
    requests,
    setScript(next) {
      current = next;
    },
    waitFor(match, timeoutMs = 60_000) {
      const seen = requests.find(match);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("mock model: no matching request arrived in time")), timeoutMs);
        waiters.push({
          match,
          resolve: (request) => {
            clearTimeout(timer);
            resolve(request);
          },
        });
      });
    },
    async close() {
      for (const res of open) res.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
