import assert from "node:assert/strict";
import { test } from "node:test";

import { codeErrors, hostDiagnosis, triage } from "../agent/lib/triage.ts";

const job = (id: number, conclusion: string | null, name = `job${id}`) => ({ id, name, conclusion });
const CANCELLED = "2026-01-01T00:00:00.0000000Z Run npm test\n> jest\n##[error]The operation was canceled.\n";

test("cancelled jobs with only GitHub's cancel lines, and jobs with no log, are settled on the host", () => {
  const verdict = triage([job(1, "cancelled"), job(2, "cancelled"), job(3, "success")], new Map([[1, CANCELLED], [2, null]]));
  assert.deepEqual(verdict, {
    kind: "host",
    jobs: [
      { name: "job1", conclusion: "cancelled", why: "cancelled, no error in its log" },
      { name: "job2", conclusion: "cancelled", why: "no log" },
    ],
  });
});

test("a failed job with no log is settled on the host too (a runner that never started)", () => {
  assert.equal(triage([job(1, "failure")], new Map([[1, ""]])).kind, "host");
});

test("anything with something to read goes to the model", () => {
  // A real failure next to a cancelled job: only the failure counts, and it has a log.
  assert.equal(triage([job(1, "failure"), job(2, "cancelled")], new Map([[1, "FAIL src/a.test.ts"], [2, CANCELLED]])).kind, "model");
  // Cancelled, but the log shows an error before the cancel.
  assert.deepEqual(triage([job(1, "cancelled")], new Map([[1, `npm ERR! code ELIFECYCLE\n${CANCELLED}`]])), { kind: "model", reason: "job1 was cancelled, but its log shows errors" });
  // A time limit: a hang can be a bug.
  assert.equal(triage([job(1, "cancelled")], new Map([[1, "##[error]The job running on runner X has exceeded the maximum execution time of 30 minutes."]])).kind, "model");
  // A log that could not be read is a doubt.
  assert.equal(triage([job(1, "cancelled")], new Map([[1, undefined]])).kind, "model");
  assert.equal(triage([job(1, "success")], new Map()).kind, "model");
});

test("GitHub's cancel and shutdown lines are not code errors", () => {
  const log = [
    "##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped.",
    "##[error]The self-hosted runner: mac-1 lost communication with the server.",
    "Canceling since a higher priority waiting request for 'ci-main' exists",
    "##[error]Process completed with exit code 143.",
    "Error: The operation was canceled.",
  ].join("\n");
  assert.deepEqual(codeErrors(log), []);
  assert.equal(codeErrors(`${log}\nerror[E0425]: cannot find value \`x\``).length, 1);
});

test("the host's diagnosis lists the jobs and the rerun, or why there was none", () => {
  const jobs = [{ name: "macos `build`", conclusion: "cancelled", why: "no log" as const }];
  assert.match(hostDiagnosis(jobs, { requested: true, attempt: 2 }), /- `macos 'build'` \(cancelled\): no log\n\nradoub reran the failed jobs as attempt 2/);
  assert.match(hostDiagnosis(jobs, { requested: false, reason: "Rerunning is off." }), /A rerun is suggested\. radoub did not start one: Rerunning is off\./);
  assert.match(hostDiagnosis(jobs, { requested: false, reason: "x" }), /without a model session \(0 tokens\)/);
});
