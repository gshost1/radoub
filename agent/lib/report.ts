// Builds report issue text. Pure, so it is unit-tested.
import { github } from "./config.ts";
import { recordedFix, type RerunRecord, type RunRecord } from "./state.ts";
import { witnessLines } from "./witness.ts";

export const VERIFICATION = {
  "verified-locally": "Verified: the real failing test failed before the fix and passes after it, in a Linux container.",
  "verified-macos-hosted":
    "Verified on hosted macOS: the real failing test failed before the fix and passes after it, in a macOS 27.2 guest on xnulinux. That is not GitHub's macOS runner; CI on the fix decides.",
  "unverified-macos": "Unverified: macOS job. The fix is based on the log only; nothing was rerun.",
  unverified: "Unverified: the failure could not be rerun in the container, or only against a stand-in.",
  "no-fix": "No fix pushed.",
} as const;

export type Verification = keyof typeof VERIFICATION;

/** Stops log excerpts and model text from pinging GitHub users. */
export function defang(text: string): string {
  return text.replace(/@(?=[A-Za-z0-9-])/g, "@​");
}

export function reportTitle(run: RunRecord, summary: string): string {
  const repo = run.repo.split("/")[1];
  return defang(`${repo}@${run.branch}: ${summary}`).slice(0, 200);
}

/** One failing test (or job, when the log names no test) and whether the fix addresses it. */
export interface FailingTest {
  name: string;
  addressed: boolean;
  note?: string;
}

/** A fix is partial when the run failed in more than one place and some failure is left as it was. */
export function isPartial(run: Pick<RunRecord, "fixShas" | "dryPatch">, failing: FailingTest[] | undefined): boolean {
  const fixed = run.fixShas.length > 0 || run.dryPatch !== undefined;
  return fixed && (failing ?? []).some((t) => !t.addressed);
}

/** Issue labels for a run report. A live run that pushed nothing is always labeled `no-fix`. */
export function reportLabels(
  run: Pick<RunRecord, "dryRun" | "fixShas"> & Partial<Pick<RunRecord, "dryPatch" | "rerun">>,
  verification: Verification,
  flake?: boolean,
  failing?: FailingTest[],
): string[] {
  const effective: Verification = !run.dryRun && run.fixShas.length === 0 ? "no-fix" : verification;
  return [
    "ci-failure",
    effective,
    ...(flake && run.fixShas.length === 0 ? ["flake"] : []),
    ...(isPartial(run, failing) ? ["partial"] : []),
    ...(run.rerun?.conclusion && !run.rerun.error && !run.dryRun ? [rerunLabel(run.rerun.conclusion)] : []),
  ];
}

function failingSection(run: RunRecord, failing: FailingTest[] | undefined): string[] {
  if (!failing?.length) return [];
  const partial = isPartial(run, failing);
  const open = failing.filter((t) => !t.addressed).length;
  return [
    "## Failing tests",
    ...(partial ? [`**Partial fix:** ${open} of ${failing.length} failures are not addressed by this fix and ${run.dryRun ? "would" : "will"} stay red.`, ""] : []),
    ...failing.map((t) => `- ${t.addressed ? "addressed" : "**not addressed**"}: \`${t.name.replace(/`/g, "'").replace(/\s+/g, " ").trim()}\`${t.note ? ` — ${defang(t.note.replace(/\s+/g, " ").trim())}` : ""}`),
    "",
  ];
}

export function reportBody(
  run: RunRecord,
  input: { diagnosis: string; verification: Verification; verificationNotes?: string; workflow?: string; failingTests?: FailingTest[] },
): string {
  const web = github().webUrl;
  const fixes = run.fixShas.map((sha) => `- ${web}/${run.repo}/commit/${sha}`);
  return [
    `**Run:** ${web}/${run.repo}/actions/runs/${run.runId} (attempt ${run.attempt})`,
    `**Commit:** \`${run.sha.slice(0, 12)}\` on \`${run.branch}\``,
    "",
    "## Diagnosis",
    defang(input.diagnosis.trim()),
    "",
    ...failingSection(run, input.failingTests),
    "## Fix",
    fixes.length
      ? fixes.join("\n")
      : run.dryPatch
        ? "Dry run: the patch was saved on the agent host, not pushed."
        : run.dryRun
          ? "Dry run: no patch."
          : run.reportOnly
          ? "None: default branch, report only."
          : "None pushed.",
    "",
    "## Verification",
    VERIFICATION[input.verification],
    ...(input.verification === "no-fix" ? [] : witnessLines(recordedFix(run)?.witness).map(defang)),
    input.verificationNotes ? defang(input.verificationNotes.trim()) : "",
    "",
    "## CI on the fix",
    fixes.length ? "Pending." : "n/a",
    "",
    ...(run.rerun && !run.rerun.error && !run.dryRun
      ? [RERUN_HEADING, rerunIntro(run.rerun), run.rerun.conclusion ? rerunLine(run.rerun) : "Pending.", ""]
      : []),
    `<!-- radoub run=${run.address} -->`,
  ]
    .filter((line, index, all) => !(line === "" && all[index - 1] === ""))
    .join("\n");
}

export const RERUN_HEADING = "## Rerun";

function rerunIntro(rerun: RerunRecord): string {
  return `radoub reran the failed jobs (${rerun.jobs.map((j) => `\`${j.replace(/`/g, "'")}\``).join(", ")}) as attempt ${rerun.attempt}.`;
}

/** The report line for a settled rerun. */
export function rerunLine(rerun: RerunRecord): string {
  const where = rerun.url ? ` (${rerun.url})` : "";
  if (rerun.conclusion === "success") return `- Attempt ${rerun.attempt} passed${where}. Nothing in the code needed fixing.`;
  if (rerun.conclusion === "no-result") return `- Attempt ${rerun.attempt}: no result within the deadline${where}.`;
  return `- Attempt ${rerun.attempt} ended \`${String(rerun.conclusion).replace(/[^a-z_-]/g, "")}\`${where}. A person needs to look.`;
}

/** A settled rerun's report label. */
export function rerunLabel(conclusion: string): "rerun-green" | "rerun-red" | "rerun-missing" {
  return conclusion === "success" ? "rerun-green" : conclusion === "no-result" ? "rerun-missing" : "rerun-red";
}

/** Adds `line` to the report's rerun section, replacing "Pending.". */
export function rerunSection(body: string, line: string): string {
  return sectionLine(body, RERUN_HEADING, line);
}

export function ciSection(body: string, line: string): string {
  return sectionLine(body, "## CI on the fix", line);
}

/** Adds `line` to the paragraph under `heading`, or to its last line "Pending." in place. */
function sectionLine(body: string, heading: string, line: string): string {
  const marker = `${heading}\n`;
  const at = body.indexOf(marker);
  if (at === -1) {
    // Before the run marker, which stays the body's last line.
    const end = body.lastIndexOf("\n\n<!-- radoub run=");
    return end === -1 ? `${body}\n\n${marker}${line}` : `${body.slice(0, end)}\n\n${marker}${line}${body.slice(end)}`;
  }
  const rest = body.slice(at + marker.length);
  const end = rest.indexOf("\n\n");
  const current = end === -1 ? rest : rest.slice(0, end);
  const replaced = current === "Pending." ? line : current.endsWith("\nPending.") ? `${current.slice(0, -"Pending.".length)}${line}` : `${current}\n${line}`;
  return body.slice(0, at + marker.length) + replaced + (end === -1 ? "" : rest.slice(end));
}

/** Upstream text is untrusted: one line, bounded, no mentions, no code-fence breakout. */
export function quoteUpstream(text: string, max = 600): string {
  const flat = defang(text.replace(/\s+/g, " ").trim()).replace(/`/g, "'");
  return flat.length > max ? `${flat.slice(0, max)} …` : flat;
}

const ERROR_HELP: Record<string, string> = {
  NO_REPORT: "The model ended its turn without writing a report, also after being asked to finish.",
  RUN_TIMED_OUT: "The run produced no report within the deadline. The session may have been lost.",
  CI_RESULT_MISSING: "A fix was pushed, but no CI result for it was seen within the deadline.",
};

/** The report the host writes, with no model involved, when a run cannot finish. */
export function agentErrorReport(
  run: RunRecord,
  failure: { code: string; status?: number; message: string; at: string },
  opts: { willRetry: boolean },
): { title: string; body: string; labels: string[] } {
  const web = github().webUrl;
  const fixes = run.fixShas.map((sha) => `- ${web}/${run.repo}/commit/${sha}`);
  const body = [
    `**Run:** ${web}/${run.repo}/actions/runs/${run.runId} (attempt ${run.attempt})`,
    `**Commit:** \`${run.sha.slice(0, 12)}\` on \`${run.branch}\``,
    "",
    "## Agent error",
    "The agent could not finish this run. This report was written by the host, not by the model.",
    "",
    `- Code: \`${failure.code.replace(/[^A-Za-z0-9_.-]/g, "")}\``,
    `- Provider HTTP status: ${failure.status ?? "not seen"}`,
    `- Message: \`${quoteUpstream(failure.message)}\``,
    `- At: ${failure.at}`,
    `- Turns: ${run.turns ?? 0}, restarts after a model failure: ${run.modelRetries ?? 0}`,
    ERROR_HELP[failure.code] ? `\n${ERROR_HELP[failure.code]}` : "",
    "",
    opts.willRetry
      ? "The run is kept and will be investigated again when the model answers. This report is then replaced."
      : "The run will not be retried.",
    "",
    "## Fix",
    fixes.length ? fixes.join("\n") : "None pushed.",
    "",
    `<!-- radoub run=${run.address} -->`,
  ]
    .filter((line, index, all) => !(line === "" && all[index - 1] === ""))
    .join("\n");
  return {
    title: reportTitle(run, `agent error (${failure.code})`),
    body,
    labels: ["ci-failure", "agent-error"],
  };
}

export const OUTAGE_MARKER = "<!-- radoub outage -->";

/** The single alert for an outage. The same issue is updated on each probe and closed on recovery. */
export function outageReport(
  outage: { since: string; kind: string; failure: { code: string; status?: number; message: string }; probes: number; nextProbeAt: string },
  recoveredAt?: string,
): { title: string; body: string; labels: string[] } {
  const cause =
    outage.kind === "auth"
      ? "The model provider refuses the agent's credential. This does not fix itself."
      : "Model calls keep failing.";
  const body = [
    recoveredAt ? `**Recovered** at ${recoveredAt}.` : "**The agent is not investigating CI failures.**",
    "",
    `- Since: ${outage.since}`,
    `- Cause: ${cause}`,
    `- Code: \`${outage.failure.code.replace(/[^A-Za-z0-9_.-]/g, "")}\``,
    `- Provider HTTP status: ${outage.failure.status ?? "not seen"}`,
    `- Message: \`${quoteUpstream(outage.failure.message)}\``,
    `- Probes sent: ${outage.probes}`,
    recoveredAt ? "" : `- Next probe: ${outage.nextProbeAt}`,
    "",
    recoveredAt
      ? "Red runs from the outage window are being picked up now, as far back as the lookback cap allows."
      : "While this is open the poll dispatches nothing and marks no run as handled. After each backoff one run is let through as a probe, or, with no red run waiting, one tiny model request (no tools). The first completed turn or answered model probe closes this.",
    "",
    OUTAGE_MARKER,
  ]
    .filter((line, index, all) => !(line === "" && all[index - 1] === ""))
    .join("\n");
  return {
    title: recoveredAt ? `Outage over: model answers again (down since ${outage.since})` : `Outage: model calls failing since ${outage.since}`,
    body,
    labels: ["outage"],
  };
}

/** The longest patch a held report shows. A larger fix that needs approval is refused instead. */
export const MAX_SHOWN_PATCH = 30_000;

/** The report the host writes while a proposed fix waits for a person. */
export function heldReport(
  run: RunRecord,
  proposal: { message: string; verification: string; files: string[]; reasons: string[]; patchSha256: string },
  patch: string,
): { title: string; body: string; labels: string[] } {
  const web = github().webUrl;
  const max = MAX_SHOWN_PATCH;
  const fence = (text: string) => defang(text).replace(/~~~~/g, "~~~ ~");
  const id = proposal.patchSha256.slice(0, 12);
  // The patch is repository text: fenced with a fence it cannot contain.
  const shown = (patch.length > max ? `${patch.slice(0, max)}\n… patch cut at ${max} characters` : patch).replace(/~~~~/g, "~~~ ~");
  const body = [
    `**Run:** ${web}/${run.repo}/actions/runs/${run.runId} (attempt ${run.attempt})`,
    `**Commit:** \`${run.sha.slice(0, 12)}\` on \`${run.branch}\``,
    "",
    "## Held for approval",
    "The agent has a fix but did not push it. This report was written by the host, not by the model.",
    "",
    "Why it waits:",
    ...proposal.reasons.map((reason) => `- ${defang(reason)}`),
    "",
    "To decide, on the agent host:",
    "",
    "```",
    `deploy/approve.sh '${run.address}' approve ${id}`,
    `deploy/approve.sh '${run.address}' deny ${id}`,
    "```",
    "",
    "The last word is the start of the patch's SHA-256. The decision applies to that patch only.",
    "",
    "## Proposed commit",
    "The commit message and the patch below are the model's text, shown as written.",
    "",
    "~~~~text",
    fence(proposal.message.trim()),
    "~~~~",
    "",
    `Files: ${proposal.files.map((f) => `\`${f.replace(/\`/g, "'")}\``).join(", ")}`,
    "",
    "~~~~diff",
    defang(shown),
    "~~~~",
    "",
    `<!-- radoub run=${run.address} -->`,
  ].join("\n");
  return { title: reportTitle(run, "fix held for approval"), body, labels: ["ci-failure", "needs-approval"] };
}
