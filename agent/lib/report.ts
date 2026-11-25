// Builds report issue text. Pure, so it is unit-tested.
import { github } from "./config.ts";
import type { RunRecord } from "./state.ts";

export const VERIFICATION = {
  "verified-locally": "Verified: the real failing test failed before the fix and passes after it, in a Linux container.",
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

export function reportBody(
  run: RunRecord,
  input: { diagnosis: string; verification: Verification; verificationNotes?: string; workflow?: string },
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
    input.verificationNotes ? defang(input.verificationNotes.trim()) : "",
    "",
    "## CI on the fix",
    fixes.length ? "Pending." : "n/a",
    "",
    `<!-- radoub run=${run.address} -->`,
  ].join("\n");
}

export function ciSection(body: string, line: string): string {
  const marker = "## CI on the fix\n";
  const at = body.indexOf(marker);
  if (at === -1) return `${body}\n\n${marker}${line}`;
  const rest = body.slice(at + marker.length);
  const end = rest.indexOf("\n\n");
  const current = end === -1 ? rest : rest.slice(0, end);
  const replaced = current === "Pending." ? line : `${current}\n${line}`;
  return body.slice(0, at + marker.length) + replaced + (end === -1 ? "" : rest.slice(end));
}
