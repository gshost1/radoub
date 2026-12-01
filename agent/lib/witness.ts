// The host's own rerun of the failing test, before and after a proposed fix.
//
// The model says how it verified a fix, but saying is not running. propose_fix takes the command
// that reruns the failing test and the host runs it itself, in the sandbox, three ways:
//   - on the commit the fix goes on, without the fix: it must fail;
//   - with the fix: it must pass;
//   - when the fix changes test files and other files, with only the test changes: if that passes,
//     the edited test no longer needs the code change to go green, and a person looks.
// The host only ever lowers the model's claim: a model that says `unverified` stays unverified.
// What the command tests is still the model's choice; the report shows it, so a person can judge.
import { isTestPath } from "./guards.ts";

export const WITNESS_TIMEOUT_MS = 10 * 60_000;
const TAIL = 1500;
const DIR = ".radoub/witness";

export interface WitnessStep {
  /** null when the command did not finish in time. */
  exitCode: number | null;
  tail: string;
}

export interface Witness {
  command: string;
  before: WitnessStep;
  after: WitnessStep;
  /** Only the test changes applied: run when the fix changes test files and other files. */
  testsOnly?: WitnessStep;
  at: string;
}

/** Undoes git's C-style quoting of a path ("b/t\\303\\251st.py"). Pure. */
export function unquotePath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes: number[] = [];
  const body = raw.slice(1, -1);
  const named: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "\\") {
      bytes.push(...new TextEncoder().encode(c));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      bytes.push(named[body[i + 1]!] ?? body.charCodeAt(i + 1));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/**
 * Splits a `git diff` into its per-file sections, with each section's path (the new one; the old
 * one for a deleted file) and whether the section creates the file. Read from the `+++`/`---` and
 * `rename to` lines, which name one file each, not from the header, which names two. An empty path
 * means it could not be read. Pure.
 */
export function patchSections(patch: string): { path: string; created: boolean; text: string }[] {
  const sections: { path: string; created: boolean; text: string }[] = [];
  for (const chunk of patch.split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith("diff --git ")) continue;
    // Only the section's header lines: a content line can start with "+++ " too.
    const at = chunk.search(/^(@@ |GIT binary patch)/m);
    const head = (at < 0 ? chunk : chunk.slice(0, at)).split("\n");
    const line = (prefix: string) => head.find((l) => l.startsWith(prefix))?.slice(prefix.length);
    const side = (raw: string | undefined, prefix: string) => {
      if (raw === undefined || raw === "/dev/null") return undefined;
      const path = unquotePath(raw.replace(/\t$/, ""));
      return path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
    };
    // A section with no content lines (a mode change, a pure rename) names its file only in the header.
    const header = /^diff --git a\/(\S+) b\/(\S+)$/.exec(chunk.split("\n")[0]!.trim());
    const path =
      side(line("+++ "), "b/") ??
      (line("rename to ") !== undefined ? unquotePath(line("rename to ")!) : undefined) ??
      side(line("--- "), "a/") ??
      (header && header[1] === header[2] ? header[2] : undefined) ??
      "";
    sections.push({ path, created: /^new file mode /m.test(chunk), text: chunk.endsWith("\n") ? chunk : `${chunk}\n` });
  }
  return sections;
}

const isTestSection = (s: { path: string }) => !s.path || isTestPath(s.path);

/**
 * The test-file part of a patch that changes both test files and other files, or null when it
 * changes only one kind (then a tests-only run would be the fix itself, or nothing). Pure.
 */
export function testsOnlyPatch(patch: string): string | null {
  const sections = patchSections(patch);
  // A section whose file cannot be read counts as a test: if that is wrong, the tests-only run gets
  // more of the fix and can only hold it, never let it through.
  const tests = sections.filter(isTestSection);
  if (tests.length === 0 || tests.length === sections.length) return null;
  return tests.map((s) => s.text).join("");
}

const ran = (step: WitnessStep) => (step.exitCode === null ? `did not finish within ${WITNESS_TIMEOUT_MS / 60_000} minutes` : `exit ${step.exitCode}`);

/** Exit codes that mean the command could not run its test, not that the test failed. */
function couldNotRun(command: string, exitCode: number): boolean {
  // 126, 127: the shell could not run the command. pytest 4 and 5: usage error, no tests collected.
  return exitCode === 126 || exitCode === 127 || (/\bpytest\b/.test(command) && (exitCode === 4 || exitCode === 5));
}

/** Whether a "without the fix" step showed a failure the fix can answer. */
export function failedForReal(command: string, step: WitnessStep): boolean {
  return step.exitCode !== null && step.exitCode !== 0 && !couldNotRun(command, step.exitCode);
}

/**
 * What the reruns prove. `verified` is true only for fail-before, pass-after, by a command that
 * does not run a file the fix creates (without the fix such a file is missing, which proves
 * nothing). `reasons` say why not, and whether the test changes alone make the test pass; each one
 * holds the fix. Pure.
 */
export function judgeWitness(witness: Witness, patch: string): { verified: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const { command, before, after, testsOnly } = witness;
  if (before.exitCode === 0) reasons.push("host rerun: the test command passed without the fix, so it does not show the failure");
  else if (before.exitCode === null) reasons.push(`host rerun: the test command ${ran(before)} without the fix`);
  else if (couldNotRun(command, before.exitCode)) reasons.push(`host rerun: the test command could not run its test without the fix (${ran(before)})`);
  const created = patchSections(patch).filter((s) => s.created && s.path && command.includes(s.path));
  if (created.length) reasons.push(`host rerun: the test command runs ${created[0]!.path}, which the fix creates, so failing without the fix shows nothing`);
  if (after.exitCode !== 0) reasons.push(`host rerun: the test command still fails with the fix (${ran(after)})`);
  const verified = reasons.length === 0;
  if (testsOnly?.exitCode === 0) reasons.push("host rerun: the test changes alone make the test pass, without the code change");
  return { verified, reasons };
}

/** Report lines for a witness. Pure. */
export function witnessLines(witness: Witness | undefined): string[] {
  if (!witness) return [];
  const code = `\`${witness.command.replace(/`/g, "'").replace(/\s+/g, " ").slice(0, 300)}\``;
  const word = (step: WitnessStep) => (step.exitCode === 0 ? "passed" : step.exitCode === null ? "timed out" : `failed (exit ${step.exitCode})`);
  return [
    `Host rerun of ${code}: without the fix it ${word(witness.before)}; with the fix it ${word(witness.after)}.`,
    ...(witness.testsOnly ? [`With only the fix's test changes it ${word(witness.testsOnly)}.`] : []),
  ];
}

interface Sandbox {
  run(input: { command: string; signal?: AbortSignal }): PromiseLike<{ exitCode: number; stdout: string; stderr: string }>;
  writeBinaryFile(input: { path: string; content: Uint8Array }): PromiseLike<unknown>;
}

async function must(sandbox: Sandbox, command: string, what: string): Promise<string> {
  const result = await sandbox.run({ command });
  if (result.exitCode !== 0) throw new Error(`${what}: ${(result.stderr || result.stdout).slice(-1000)}`);
  return result.stdout;
}

async function step(sandbox: Sandbox, timeoutMs: number): Promise<WitnessStep> {
  const signal = AbortSignal.timeout(timeoutMs);
  // A process the test leaves behind can keep the output open after the abort, and run() with it:
  // the deadline is kept here, not left to the sandbox.
  const deadline = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
  try {
    const result = await Promise.race([sandbox.run({ command: `cd repo && bash ../${DIR}/test.sh`, signal }), deadline]);
    if (!result || signal.aborted) return { exitCode: null, tail: "" };
    return { exitCode: result.exitCode, tail: `${result.stdout}${result.stderr}`.slice(-TAIL) };
  } catch (error) {
    if (signal.aborted) return { exitCode: null, tail: "" };
    throw error;
  }
}

// Back to the commit the fix goes on: the fix's changes and anything a test run left are removed.
// Untracked files that git ignores (installed dependencies, build caches) stay, so the reruns are
// as quick as the model's own. Everything else was staged into the patch by propose_fix.
const CLEAN = "cd repo && git reset -q --hard && git clean -fdq";

/**
 * Reruns `command` in the sandbox's `repo` without the fix, with it, and with only its test
 * changes. Leaves the repo as it found it: the fix staged on top of HEAD, checked by its hash.
 */
export async function runWitness(
  sandbox: Sandbox,
  input: { patch: string; patchSha256: string; command: string; hash: (patch: string) => string; timeoutMs?: number },
): Promise<Witness> {
  const timeoutMs = input.timeoutMs ?? WITNESS_TIMEOUT_MS;
  const encode = (text: string) => new TextEncoder().encode(text);
  const testsOnly = testsOnlyPatch(input.patch);
  await sandbox.writeBinaryFile({ path: `${DIR}/fix.patch`, content: encode(input.patch) });
  // pipefail: `pytest ... | tail` must fail when pytest does, as it does in a GitHub Actions bash step.
  await sandbox.writeBinaryFile({ path: `${DIR}/test.sh`, content: encode(`set -o pipefail\n${input.command}\n`) });
  if (testsOnly) await sandbox.writeBinaryFile({ path: `${DIR}/tests.patch`, content: encode(testsOnly) });

  // Before the repo is touched: both patches must apply to HEAD, checked in a scratch index. A fix
  // that cannot be put back would be lost by the reset below.
  const check = (file: string) =>
    `cd repo && export GIT_INDEX_FILE="$PWD/../${DIR}/index" && git read-tree HEAD && git apply --cached --check ../${DIR}/${file}; status=$?; rm -f "$GIT_INDEX_FILE"; exit $status`;
  await must(sandbox, check("fix.patch"), "The host rerun was skipped: the fix does not apply cleanly to HEAD");
  if (testsOnly) await must(sandbox, check("tests.patch"), "The host rerun was skipped: the fix's test changes do not apply on their own");

  let witness: Witness | undefined;
  let failure: unknown;
  try {
    await must(sandbox, CLEAN, "Could not set the repo back to the commit");
    const before = await step(sandbox, timeoutMs);
    await must(sandbox, `${CLEAN} && git apply --index ../${DIR}/fix.patch`, "Could not apply the fix for the host rerun");
    const after = await step(sandbox, timeoutMs);
    let only: WitnessStep | undefined;
    if (testsOnly) {
      await must(sandbox, `${CLEAN} && git apply --index ../${DIR}/tests.patch`, "Could not apply the test changes alone");
      only = await step(sandbox, timeoutMs);
    }
    witness = { command: input.command, before, after, ...(only ? { testsOnly: only } : {}), at: new Date().toISOString() };
  } catch (error) {
    failure = error;
  }
  // Whatever happened above, the model's work goes back where it was, and is checked.
  await must(sandbox, `${CLEAN} && git apply --index ../${DIR}/fix.patch`, `Could not put the fix back in the repo after the host rerun; it is saved in ${DIR}/fix.patch next to repo (cd repo && git apply --index ../${DIR}/fix.patch)`);
  const back = await must(sandbox, "cd repo && git diff --cached --binary HEAD", "Could not read the repo after the host rerun");
  if (input.hash(back.endsWith("\n") ? back : `${back}\n`) !== input.patchSha256) {
    throw new Error(`After the host rerun the repo does not hold the proposed fix any more; it is saved in ${DIR}/fix.patch next to repo (cd repo && git reset -q --hard && git apply --index ../${DIR}/fix.patch).`);
  }
  if (failure) throw failure;
  return witness!;
}
