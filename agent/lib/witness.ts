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

/** Splits a `git diff` into its per-file sections, with each section's (new) path. Pure. */
export function patchSections(patch: string): { path: string; text: string }[] {
  const sections: { path: string; text: string }[] = [];
  for (const chunk of patch.split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith("diff --git ")) continue;
    const end = chunk.indexOf("\n");
    const header = end < 0 ? chunk : chunk.slice(0, end);
    sections.push({ path: / b\/(.+)$/.exec(header)?.[1] ?? "", text: chunk.endsWith("\n") ? chunk : `${chunk}\n` });
  }
  return sections;
}

/**
 * The test-file part of a patch that changes both test files and other files, or null when it
 * changes only one kind (then a tests-only run would be the fix itself, or nothing). Pure.
 */
export function testsOnlyPatch(patch: string): string | null {
  const sections = patchSections(patch);
  const tests = sections.filter((s) => s.path && isTestPath(s.path));
  if (tests.length === 0 || tests.length === sections.length) return null;
  return tests.map((s) => s.text).join("");
}

const ran = (step: WitnessStep) => (step.exitCode === null ? `did not finish within ${WITNESS_TIMEOUT_MS / 60_000} minutes` : `exit ${step.exitCode}`);

/**
 * What the reruns prove. `verified` is true only for fail-before, pass-after. `reasons` say why
 * not, and whether the test changes alone make the test pass; each one holds the fix. Pure.
 */
export function judgeWitness(witness: Witness): { verified: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const { before, after, testsOnly } = witness;
  if (before.exitCode === 0) reasons.push("host rerun: the test command passed without the fix, so it does not show the failure");
  else if (before.exitCode === null) reasons.push(`host rerun: the test command ${ran(before)} without the fix`);
  // 126 and 127: the shell could not run the command at all. That is not the failure either.
  else if (before.exitCode === 126 || before.exitCode === 127) reasons.push(`host rerun: the test command could not run without the fix (${ran(before)})`);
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
  try {
    const result = await sandbox.run({ command: `cd repo && bash ../${DIR}/test.sh`, signal });
    if (signal.aborted) return { exitCode: null, tail: "" };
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
  await sandbox.writeBinaryFile({ path: `${DIR}/test.sh`, content: encode(`${input.command}\n`) });
  if (testsOnly) await sandbox.writeBinaryFile({ path: `${DIR}/tests.patch`, content: encode(testsOnly) });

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
  await must(sandbox, `${CLEAN} && git apply --index ../${DIR}/fix.patch`, "Could not put the fix back in the repo after the host rerun; make the change again and call propose_fix again");
  const back = await must(sandbox, "cd repo && git diff --cached --binary HEAD", "Could not read the repo after the host rerun");
  if (input.hash(back.endsWith("\n") ? back : `${back}\n`) !== input.patchSha256) {
    throw new Error("After the host rerun the repo does not hold the proposed fix any more; make the change again and call propose_fix again.");
  }
  if (failure) throw failure;
  return witness!;
}
