// radoub's own timeout on model requests is an idle limit: a long answer that keeps streaming is
// never cut, a stream that stops mid-answer is, and so is one that never starts.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { lastSeen, observedFetch } from "../agent/lib/observe.ts";

let server: Server;
let url = "";
before(async () => {
  server = createServer((req, res) => {
    const chunks = req.url === "/steady" ? 8 : 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    let sent = 0;
    const tick = () => {
      if (req.url === "/never") return void res.flushHeaders(); // headers only, then nothing
      if (req.url === "/silent") return; // not even headers
      res.write(`data: ${sent}\n\n`);
      sent += 1;
      if (sent < chunks) setTimeout(tick, 100);
      else if (req.url === "/steady") res.end();
      // "/stall": one chunk, then silence with the connection open
    };
    tick();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test("a stream that keeps sending is read to the end, even past the timeout in total", async () => {
  const started = Date.now();
  const res = await observedFetch("obs_steady", 300)(`${url}/steady`);
  const text = await res.text();
  assert.equal(text.split("data:").length - 1, 8);
  assert.ok(Date.now() - started >= 700, "it ran longer than the 300 ms limit");
  assert.equal(lastSeen("obs_steady")?.status, 200);
});

test("a stream that stops mid-answer is aborted, and the stall is recorded for the breaker", async () => {
  const res = await observedFetch("obs_stall", 300)(`${url}/stall`);
  const started = Date.now();
  await assert.rejects(res.text());
  assert.ok(Date.now() - started < 3000);
  assert.equal(lastSeen("obs_stall")?.status, undefined, "a stall is not a status the provider gave");
  assert.match(lastSeen("obs_stall")?.detail ?? "", /no new data in the answer for 0 s/);
});

test("an answer whose body never starts is aborted, and so is one that never sends headers", async () => {
  const res = await observedFetch("obs_never", 300)(`${url}/never`);
  await assert.rejects(res.text());
  assert.match(lastSeen("obs_never")?.detail ?? "", /no new data/);
  await assert.rejects(observedFetch("obs_silent", 300)(`${url}/silent`));
  assert.match(lastSeen("obs_silent")?.detail ?? "", /aborted/i);
});

test("a reader that stops early ends the watch: no stall is recorded over the status seen", async () => {
  const res = await observedFetch("obs_cancel", 200)(`${url}/stall`);
  const reader = res.body!.getReader();
  await reader.read();
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(lastSeen("obs_cancel")?.status, 200, "the 200 stays; no 'no new data' record after the reader left");
});
