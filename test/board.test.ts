// Vercel Board: settings, one thread per run with labels for where it is, model text that can't
// link or mention, posts that happen once, and a failing board that never reaches the run. Against
// @vercel/board's own in-memory board (local), so the SDK's real handle is what is exercised.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";

process.env.RADOUB_STATE_DIR = mkdtempSync(join(tmpdir(), "radoub-board-"));
process.env.RADOUB_OWNER = "acme";
process.env.RADOUB_REPORT_REPO = "acme/reports";

const lib = await import("../agent/lib/board.ts");
const { updateState, loadState } = await import("../agent/lib/state.ts");
type RunRecord = import("../agent/lib/state.ts").RunRecord;

const read = (path: string) => (path === "/k/token" ? "vercel-token\n" : (() => { throw new Error("ENOENT"); })());

test("Board is off without a channel; a half-done setting is an error, not quietly off", () => {
  assert.equal(lib.boardConfig({}, read), null);
  assert.throws(() => lib.boardConfig({ RADOUB_BOARD_CHANNEL: "Radoub Runs" }, read), /channel name/);
  assert.throws(() => lib.boardConfig({ RADOUB_BOARD_CHANNEL: "radoub" }, read), /TOKEN_PATH/);
  assert.throws(() => lib.boardConfig({ RADOUB_BOARD_CHANNEL: "radoub", RADOUB_BOARD_TOKEN_PATH: "/k/token" }, read), /TEAM/);
  const cfg = lib.boardConfig({ RADOUB_BOARD_CHANNEL: "radoub", RADOUB_BOARD_TOKEN_PATH: "/k/token", RADOUB_VERCEL_TEAM_ID: "team_1" }, read)!;
  assert.equal(cfg.team, "team_1", "the Vercel Sandbox team is the default");
  assert.equal(cfg.token(), "vercel-token");
  assert.equal(lib.boardConfig({ RADOUB_BOARD_CHANNEL: "radoub", RADOUB_BOARD_TOKEN_PATH: "/k/token", RADOUB_BOARD_TEAM: "team_2", RADOUB_VERCEL_TEAM_ID: "team_1" }, read)!.team, "team_2");
});

test("what the model wrote can't make a link, a heading or a mention", () => {
  const out = lib.plain("see [here](https://evil.example) @george # x `y`");
  assert.doesNotMatch(out, /\]\(https/);
  assert.match(out, /\\\[here\\\]\\\(https/);
  assert.doesNotMatch(out, /@george/);
  assert.match(out, /\\# x \\`y\\`/);
  // Bare URLs, domains and list markers stay text too.
  const bare = lib.plain("https://evil.example www.evil.example\n- item\n1. first");
  assert.doesNotMatch(bare, /https:\/\/|www\.evil|^- |^1\. /m);
});

test("a stray BOARD_URL is refused, and the token goes only to Vercel's API", async () => {
  assert.throws(() => lib.boardConfig({ RADOUB_BOARD_CHANNEL: "radoub", RADOUB_BOARD_TOKEN_PATH: "/k/token", RADOUB_VERCEL_TEAM_ID: "t", BOARD_URL: "https://elsewhere.example/api/board" }, read), /BOARD_URL/);
});

function run(over: Partial<RunRecord> = {}): RunRecord {
  return { address: "acme/x#7.1", repo: "acme/x", runId: 7, attempt: 1, branch: "feat", sha: "a".repeat(40), reportOnly: false, createdAt: "t", fixShas: [], workflow: "CI", issueNumber: 3, ...over };
}

test("a run is one thread: opened when dispatched, each step a reply once, labels saying where it is", async () => {
  const team = board({ backend: local({ memory: true }) });
  lib.useBoardForTests(team.as("radoub"));
  Object.assign(process.env, { RADOUB_BOARD_CHANNEL: "radoub", RADOUB_BOARD_TOKEN_PATH: "/unused", RADOUB_BOARD_TEAM: "team_1" });
  await updateState((s) => {
    s.runs["acme/x#7.1"] = run();
    s.runs["acme/x#8.1"] = run({ address: "acme/x#8.1", runId: 8, dryRun: true });
  });
  await lib.boardRunEvent("acme/x#7.1", { kind: "started" });
  const id = loadState().runs["acme/x#7.1"]!.board!.id;
  let thread = await team.thread(id);
  assert.match(thread.message.text, /\*\*acme\/x\*\* `feat`: \[CI\]\(.*\/acme\/x\/actions\/runs\/7\) failed/);
  assert.deepEqual(thread.message.labels, { repo: "acme/x", branch: "feat", state: "investigating" });

  await updateState((s) => {
    s.runs["acme/x#7.1"]!.proposal = { message: "m", files: ["a.ts"], patchPath: "/p", patchSha256: "b".repeat(64), reasons: ["unverified: the failing job needs macOS"], at: "t" } as RunRecord["proposal"];
  });
  await lib.boardRunEvent("acme/x#7.1", { kind: "held" });
  await lib.boardRunEvent("acme/x#7.1", { kind: "held" });
  thread = await team.thread(id);
  assert.equal(thread.replies.length, 1, "the same step posts once");
  assert.match(thread.replies[0]!.text, /waits for a person[\s\S]*needs macOS[\s\S]*Approve or deny it in Slack/);
  assert.equal(thread.message.labels?.state, "needs-approval");

  await lib.boardRunEvent("acme/x#7.1", { kind: "decided", interactionId: "i1", decision: { outcome: "accepted", by: "U0AAAAAA" } });
  await lib.boardRunEvent("acme/x#7.1", { kind: "decided", interactionId: "i1", decision: { outcome: "closed" } });
  await updateState((s) => {
    Object.assign(s.runs["acme/x#7.1"]!, { fixShas: ["c".repeat(40)], verification: "unverified-macos" });
  });
  await lib.boardRunEvent("acme/x#7.1", { kind: "report", summary: "escape & on macOS too, see [x](https://evil)" });
  await lib.boardRunEvent("acme/x#7.1", { kind: "ci", sha: "c".repeat(40), conclusion: "success", url: "https://gh/run/9" });
  thread = await team.thread(id);
  assert.deepEqual(thread.replies.map((r) => r.text.split(/[.:]/)[0]), ["A fix waits for a person", "Approved", "Pushed [ccccccc](https", "CI on the fix [ccccccc](https"]);
  assert.doesNotMatch(thread.replies[2]!.text, /\]\(https:\/\/evil/);
  assert.deepEqual(thread.message.labels, { repo: "acme/x", branch: "feat", state: "fixed", verification: "unverified-macos", ci: "green" });

  await lib.boardRunEvent("acme/x#8.1", { kind: "started" });
  assert.equal(loadState().runs["acme/x#8.1"]!.board, undefined, "dry runs stay off the board");
  const threads = await team.threads({ channel: "radoub" });
  assert.equal(threads.threads.length, 1);
});

test("a board that fails, or settings that are wrong, never reach the run", async () => {
  const broken = new Proxy({}, { get: () => () => Promise.reject(new Error("board down")) }) as never;
  lib.useBoardForTests(broken);
  await updateState((s) => {
    s.runs["acme/y#1.1"] = run({ address: "acme/y#1.1", repo: "acme/y", runId: 1 });
  });
  await lib.boardRunEvent("acme/y#1.1", { kind: "started" });
  assert.equal(loadState().runs["acme/y#1.1"]!.board, undefined);
  process.env.RADOUB_BOARD_CHANNEL = "Not A Channel";
  await lib.boardRunEvent("acme/y#1.1", { kind: "started" });
  delete process.env.RADOUB_BOARD_CHANNEL;
  await lib.boardRunEvent("acme/y#1.1", { kind: "started" });
  lib.useBoardForTests(undefined);
});

test("doctor: Board off passes; a board that answers passes; one that refuses fails", async () => {
  const { checkBoard } = await import("../scripts/doctor.ts");
  const { writeFileSync } = await import("node:fs");
  const tokenPath = join(process.env.RADOUB_STATE_DIR!, "board-token");
  writeFileSync(tokenPath, "t", { mode: 0o600 });
  const env = { RADOUB_BOARD_CHANNEL: "radoub", RADOUB_BOARD_TOKEN_PATH: tokenPath, RADOUB_BOARD_TEAM: "team_1" };
  assert.equal((await checkBoard({})).level, "PASS");
  const ok = await checkBoard(env, () => ({ me: async () => ({ handle: "gshost1/radoub" }) }));
  assert.equal(ok.level, "PASS");
  assert.match(ok.detail, /channel radoub, writing as gshost1\/radoub/);
  assert.equal((await checkBoard(env, () => ({ me: async () => Promise.reject(new Error("403 forbidden")) }))).level, "FAIL");
  assert.equal((await checkBoard({ ...env, RADOUB_BOARD_TOKEN_PATH: "/nope" })).level, "FAIL");
});
