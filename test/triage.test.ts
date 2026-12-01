import assert from "node:assert/strict";
import { test } from "node:test";

import { codeErrors, hostDiagnosis, refusalForPeople, triage, type ReadLog } from "../agent/lib/triage.ts";

const job = (id: number, conclusion: string | null, name = `job${id}`) => ({ id, name, conclusion });
const CANCELLED = "2026-01-01T00:00:00.0000000Z Run npm test\n> jest\n##[error]The operation was canceled.\n";

/** A log reader over fixed logs that remembers which it was asked for. */
function logs(entries: [number, string | null | undefined][]): ReadLog & { read: number[] } {
  const map = new Map(entries);
  const read: number[] = [];
  return Object.assign(async (id: number) => {
    read.push(id);
    return map.get(id);
  }, { read });
}

test("cancelled jobs with only GitHub's cancel lines, or with no log, are settled on the host", async () => {
  const verdict = await triage([job(1, "cancelled"), job(2, "cancelled"), job(3, "success")], logs([[1, CANCELLED], [2, null]]));
  assert.deepEqual(verdict, {
    kind: "host",
    jobs: [
      { name: "job1", conclusion: "cancelled", why: "cancelled, no error in its log" },
      { name: "job2", conclusion: "cancelled", why: "no log" },
    ],
  });
});

test("a failed job goes to the model even with no log: GitHub can answer 404 before the log is ready", async () => {
  const read = logs([[1, null]]);
  assert.deepEqual(await triage([job(1, "failure")], read), { kind: "model", reason: "job1 failed (failure)" });
  assert.deepEqual(read.read, [], "decided from the conclusions, no log read");
});

test("anything with something to read goes to the model, at the first job that says so", async () => {
  const read = logs([[1, `npm ERR! code ELIFECYCLE\n${CANCELLED}`], [2, CANCELLED]]);
  assert.deepEqual(await triage([job(1, "cancelled"), job(2, "cancelled")], read), { kind: "model", reason: "job1 was cancelled, but its log shows errors" });
  assert.deepEqual(read.read, [1], "stops at the first job that needs the model");
  // A time limit: a hang can be a bug.
  assert.equal((await triage([job(1, "cancelled")], logs([[1, "##[error]The job running on runner X has exceeded the maximum execution time of 30 minutes."]]))).kind, "model");
  // A log that could not be read (a 410 past retention, a failed download) is a doubt.
  assert.equal((await triage([job(1, "cancelled")], logs([[1, undefined]]))).kind, "model");
  assert.equal((await triage([job(1, "success")], logs([]))).kind, "model");
  // A big matrix: the model looks, rather than the host reading every log.
  const many = Array.from({ length: 21 }, (_, i) => job(i, "cancelled"));
  assert.deepEqual(await triage(many, logs([])), { kind: "model", reason: "21 failed jobs" });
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

test("rerun refusals lose the instructions meant for the model", () => {
  assert.equal(refusalForPeople("Rerunning is off on this install (RADOUB_RERUN_CANCELLED is not 1). Suggest a rerun in the report."), "Rerunning is off on this install (RADOUB_RERUN_CANCELLED is not 1).");
  assert.equal(refusalForPeople("Dry run: radoub never reruns a past run. Say in the report that a live run would rerun it."), "Dry run: radoub never reruns a past run.");
  assert.equal(refusalForPeople("Could not read the log of job build (timeout): diagnose it, or suggest a rerun."), "Could not read the log of job build (timeout).");
  assert.equal(
    refusalForPeople("GitHub refused the rerun: POST /x failed: 403. The GitHub App likely lacks actions:write (run npm run doctor). Suggest a rerun in the report."),
    "GitHub refused the rerun: POST /x failed: 403. The GitHub App likely lacks actions:write (run npm run doctor).",
  );
});

test("the host's diagnosis lists the jobs and the rerun, or why there was none", () => {
  const jobs = [{ name: "macos `build`", conclusion: "cancelled", why: "no log" as const }];
  assert.match(hostDiagnosis(jobs, { requested: true, attempt: 2 }), /- `macos 'build'` \(cancelled\): no log\n\nradoub reran the failed jobs as attempt 2/);
  const refused = hostDiagnosis(jobs, { requested: false, reason: "Rerunning is off. Suggest a rerun in the report." });
  assert.match(refused, /A rerun is suggested\. radoub did not start one: Rerunning is off\.$/);
  assert.match(refused, /without a model session \(0 tokens\)/);
});
