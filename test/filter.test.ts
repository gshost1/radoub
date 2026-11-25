import assert from "node:assert/strict";
import { test } from "node:test";

import { decide, supersededRuns, type WorkflowRunEvent } from "../agent/lib/filter.ts";

const BOT = "radoub-test[bot]";

function event(over: Partial<NonNullable<WorkflowRunEvent["workflow_run"]>> = {}, repo = "acme/widgets"): WorkflowRunEvent {
  return {
    action: "completed",
    repository: { full_name: repo, default_branch: "main", owner: { login: repo.split("/")[0]! } },
    workflow_run: {
      id: 42,
      run_attempt: 1,
      event: "push",
      conclusion: "failure",
      head_branch: "feature",
      head_sha: "a".repeat(40),
      actor: { login: "acme" },
      triggering_actor: { login: "acme" },
      head_repository: { full_name: repo },
      ...over,
    },
  };
}

test("investigates a failed push by the owner", () => {
  const d = decide(event(), { owner: "acme", botLogin: BOT, fixes: {} });
  assert.equal(d.kind, "investigate");
  assert.equal(d.kind === "investigate" && d.reportOnly, false);
});

test("report-only on the default branch", () => {
  const d = decide(event({ head_branch: "main" }), { owner: "acme", botLogin: BOT, fixes: {} });
  assert.equal(d.kind === "investigate" && d.reportOnly, true);
});

test("ignores other actors, forks, other owners, non-failures, other events", () => {
  const cases: WorkflowRunEvent[] = [
    event({ actor: { login: "stranger" } }),
    event({ triggering_actor: { login: "stranger" } }),
    event({ head_repository: { full_name: "stranger/widgets" } }),
    event({}, "someone-else/thing"),
    event({ conclusion: "success" }),
    event({ conclusion: "cancelled" }),
    event({ event: "pull_request_target" }),
    event({ event: "schedule" }),
    { ...event(), action: "requested" },
  ];
  for (const c of cases) assert.equal(decide(c, { owner: "acme", botLogin: BOT, fixes: {} }).kind, "ignore");
});

test("routes CI results on our own fix commits to the original session", () => {
  const sha = "b".repeat(40);
  const fixes = { [sha]: { address: "acme/widgets#42.1", repo: "acme/widgets", branch: "feature", attempt: 1 } };
  for (const conclusion of ["success", "failure"]) {
    const d = decide(event({ head_sha: sha, conclusion, actor: { login: BOT }, triggering_actor: { login: BOT } }), {
      owner: "acme",
      botLogin: BOT,
      fixes,
    });
    assert.equal(d.kind, "followup");
  }
  // A stranger pushing the same sha does not count.
  const d = decide(event({ head_sha: sha, actor: { login: "stranger" } }), { owner: "acme", botLogin: BOT, fixes });
  assert.equal(d.kind, "ignore");
});

test("bot runs that are not our fixes are ignored", () => {
  const d = decide(event({ actor: { login: BOT }, triggering_actor: { login: BOT } }), { owner: "acme", botLogin: BOT, fixes: {} });
  assert.equal(d.kind, "ignore");
});

function listed(id: number, branch: string, createdAt: string): NonNullable<WorkflowRunEvent["workflow_run"]> {
  return { id, event: "push", conclusion: "failure", head_branch: branch, head_sha: "a".repeat(40), workflow_id: 77, created_at: createdAt };
}

test("a newer run of the same workflow on the same branch replaces an older one", () => {
  const old = supersededRuns([listed(2, "feature", "2026-01-01T00:02:00Z"), listed(1, "feature", "2026-01-01T00:01:00Z"), listed(3, "other", "2026-01-01T00:00:00Z")]);
  assert.deepEqual([...old], [1]);
});

// GitHub can return one run on two pages when a new run lands between the page requests. A run
// listed twice must not count as replaced by itself: it would never be investigated.
test("a run listed twice is not replaced by its own duplicate", () => {
  const run = listed(2000, "feature", "2026-01-01T00:01:00Z");
  assert.deepEqual([...supersededRuns([run, { ...run }])], []);
  // An older run under a duplicated newer one is still replaced.
  const old = supersededRuns([run, { ...run }, listed(1999, "feature", "2026-01-01T00:00:00Z")]);
  assert.deepEqual([...old], [1999]);
});
