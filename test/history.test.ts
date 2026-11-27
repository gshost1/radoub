import assert from "node:assert/strict";
import { test } from "node:test";

import {
  comparesNeeded,
  flakeEvidence,
  flakeFor,
  flakeProbes,
  isDocsOnly,
  mergeRuns,
  MAX_COMPARES,
  MAX_JOB_FETCHES,
  nextRunOnBranch,
  type JobConclusion,
  type PastRun,
} from "../agent/lib/history.ts";

const r = (id: number, sha: string, conclusion: string, hour: number, branch = "main", attempt = 1): PastRun => ({
  id,
  sha,
  branch,
  conclusion,
  createdAt: `2026-11-20T${String(hour).padStart(2, "0")}:00:00Z`,
  attempt,
});

test("flakeProbes: failed runs and the failed attempt hidden behind a green rerun, bounded", () => {
  const runs = [r(5, "e", "success", 5), r(4, "d", "success", 4, "main", 2), r(3, "c", "failure", 3), r(2, "b", "cancelled", 2), r(1, "a", "timed_out", 1)];
  const probes = flakeProbes(runs);
  assert.deepEqual(
    probes.map((p) => [p.run.id, p.attempt, p.rerunPassed]),
    [
      [4, 1, true],
      [3, 1, false],
      [1, 1, false],
    ],
  );
  const many = Array.from({ length: 20 }, (_, i) => r(100 - i, `s${i}`, "failure", 23 - i));
  assert.equal(flakeProbes(many).length, MAX_JOB_FETCHES);
});

test("nextRunOnBranch takes the earliest later run on the same branch only", () => {
  const runs = [r(4, "d", "success", 4, "feat"), r(3, "c", "success", 3), r(2, "b", "failure", 2, "feat"), r(1, "a", "failure", 1)];
  assert.equal(nextRunOnBranch(runs[3]!, runs)?.id, 3);
  assert.equal(nextRunOnBranch(runs[2]!, runs)?.id, 4);
  assert.equal(nextRunOnBranch(runs[0]!, runs), null);
});

test("flakeEvidence: rerun pass, docs-only next commit, code change, stayed red, per job", () => {
  const runs = [
    r(7, "g", "success", 7), // after 6: code change
    r(6, "f", "failure", 6),
    r(5, "e", "failure", 5), // after 4: stayed red on "unit"
    r(4, "d", "failure", 4),
    r(3, "c", "success", 3), // after 2: docs-only commit
    r(2, "b", "failure", 2),
    r(1, "a", "success", 1, "main", 2), // a rerun turned attempt 1 green
  ];
  const probes = flakeProbes(runs);
  const jobs = new Map<string, JobConclusion[]>([
    ["1.1", [{ name: "unit", conclusion: "failure" }, { name: "lint", conclusion: "success" }]],
    ["2.1", [{ name: "unit", conclusion: "failure" }]],
    ["4.1", [{ name: "unit", conclusion: "failure" }]],
    ["5.1", [{ name: "unit", conclusion: "failure" }, { name: "e2e", conclusion: "timed_out" }]],
    ["6.1", [{ name: "e2e", conclusion: "failure" }]],
  ]);
  const compares = comparesNeeded(probes, runs);
  assert.deepEqual(compares, [
    { base: "f", head: "g" },
    { base: "b", head: "c" },
  ]);
  const changes = new Map([
    ["f...g", ["src/app.ts"]],
    ["b...c", ["README.md", "docs/guide.md"]],
  ]);
  const ev = flakeEvidence(runs, probes, jobs, changes);
  assert.equal(ev.failuresInspected, 5);
  const unit = ev.jobs.find((j) => j.job === "unit")!;
  assert.deepEqual(
    unit.history.map((h) => [h.runId, h.then]),
    [
      [5, "unknown"], // next is 6, which failed but not on "unit"
      [4, "stayed-red"],
      [2, "passed-next-commit-no-code"],
      [1, "passed-on-rerun"],
    ],
  );
  assert.equal(unit.earlierFailures, 4);
  assert.equal(unit.passedWithoutCodeChange, 2);
  assert.equal(unit.stayedRed, 1);
  const e2e = ev.jobs.find((j) => j.job === "e2e")!;
  assert.deepEqual(
    e2e.history.map((h) => [h.runId, h.then, h.changedFiles]),
    [
      [6, "passed-next-commit", ["src/app.ts"]],
      [5, "stayed-red", undefined],
    ],
  );
  assert.equal(e2e.passedAfterCodeChange, 1);
});

test("a later run on the same commit that passed counts as a rerun pass, no compare needed", () => {
  const runs = [r(2, "a", "success", 2), r(1, "a", "failure", 1)];
  const probes = flakeProbes(runs);
  assert.deepEqual(comparesNeeded(probes, runs), []);
  const ev = flakeEvidence(runs, probes, new Map([["1.1", [{ name: "t", conclusion: "failure" }]]]), new Map());
  assert.equal(ev.jobs[0]!.history[0]!.then, "passed-on-rerun");
});

test("comparesNeeded is bounded", () => {
  const runs: PastRun[] = [];
  for (let i = 9; i >= 0; i--) runs.push(r(2 * i + 2, `g${i}`, "success", 2 * i + 2, `b${i}`), r(2 * i + 1, `f${i}`, "failure", 2 * i + 1, `b${i}`));
  const probes = flakeProbes(runs);
  assert.equal(probes.length, MAX_JOB_FETCHES);
  assert.equal(comparesNeeded(probes, runs).length, MAX_COMPARES);
});

test("isDocsOnly: prose yes, code and workflows no", () => {
  assert.ok(isDocsOnly("README.md"));
  assert.ok(isDocsOnly("docs/setup.swift"));
  assert.ok(isDocsOnly("LICENSE"));
  assert.ok(!isDocsOnly(".github/workflows/test.yml"));
  assert.ok(!isDocsOnly("Sources/Relay.swift"));
});

test("flakeFor keeps the jobs that failed now, zeros for one never seen failing", () => {
  const ev = flakeEvidence([r(1, "a", "success", 1, "main", 2)], flakeProbes([r(1, "a", "success", 1, "main", 2)]), new Map([["1.1", [{ name: "unit", conclusion: "failure" }]]]), new Map());
  const out = flakeFor(ev, ["unit", "new"]);
  assert.ok(out && !("unavailable" in out));
  assert.deepEqual(
    out.jobs.map((j) => [j.job, j.earlierFailures, j.passedWithoutCodeChange]),
    [
      ["unit", 1, 1],
      ["new", 0, 0],
    ],
  );
  assert.deepEqual(flakeFor({ unavailable: "boom" }, ["x"]), { unavailable: "boom" });
  assert.equal(flakeFor(undefined, ["x"]), undefined);
});

test("mergeRuns drops fork runs, runs whose latest attempt started after the failure, and the failure itself", () => {
  const failure = { id: 9, createdAt: "2026-11-20T09:00:00Z" };
  const runs = [
    r(9, "x", "failure", 9),
    { ...r(8, "h", "success", 8, "main", 2), startedAt: "2026-11-21T00:00:00Z" }, // rerun green a day later
    { ...r(7, "g", "success", 7), fork: true },
    r(6, "f", "failure", 6),
  ];
  assert.deepEqual(mergeRuns(failure, [runs, [r(6, "f", "failure", 6)]]).map((x) => x.id), [6]);
});

test("a compare with no files is no evidence: the entry stays unknown", () => {
  const runs = [r(2, "b", "success", 2), r(1, "a", "failure", 1)];
  const probes = flakeProbes(runs);
  const ev = flakeEvidence(runs, probes, new Map([["1.1", [{ name: "t", conclusion: "failure" }]]]), new Map([["a...b", []]]));
  assert.equal(ev.jobs[0]!.history[0]!.then, "unknown");
  assert.equal(ev.jobs[0]!.passedWithoutCodeChange, 0);
});
