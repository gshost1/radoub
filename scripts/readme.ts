// Regenerates the tables in README.md from runs.jsonl, faultkit/results.json and
// records/history.json.
//   node --experimental-strip-types scripts/readme.ts          rewrite README.md
//   node --experimental-strip-types scripts/readme.ts --check  exit 1 if README.md is out of date
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  evalSection,
  faultKitSection,
  followUpEvalSection,
  incidentSection,
  ledgerSection,
  liveEvalSection,
  liveGradesSection,
  replaceSection,
  type EvalRecord,
  type FaultKitResults,
  type History,
  type LiveGradeEntry,
} from "./tables.ts";

const root = join(import.meta.dirname, "..");
const readmePath = join(root, "README.md");
const ledgerPath = join(root, "runs.jsonl");
const resultsPath = join(root, "faultkit", "results.json");

const ledger = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "";
// Grades of live runs, from scripts/grade-live.ts.
const gradesPath = join(root, "records", "live-grades.json");
const liveGrades = existsSync(gradesPath) ? (JSON.parse(readFileSync(gradesPath, "utf8")) as { grades: LiveGradeEntry[] }) : undefined;
const results = existsSync(resultsPath) ? (JSON.parse(readFileSync(resultsPath, "utf8")) as FaultKitResults) : undefined;

const history = JSON.parse(readFileSync(join(root, "records", "history.json"), "utf8")) as History;
// The newest evaluation on real failures: records/eval-<date>.json.
// Newest by its own date field; a tie goes to the file name that sorts last.
const evals = readdirSync(join(root, "records"))
  .filter((f) => /^eval-.*\.json$/.test(f))
  .map((f) => ({ f, record: JSON.parse(readFileSync(join(root, "records", f), "utf8")) as EvalRecord }))
  .sort((a, b) => a.record.date.localeCompare(b.record.date) || a.f.localeCompare(b.f));
// A follow-up (a re-run of some cases after a change) gets its own section, not the live record's.
const liveEval = evals.filter((e) => !e.record.followUp).at(-1)?.record;
const followUps = evals.filter((e) => e.record.followUp).map((e) => followUpEvalSection(e.record));

const before = readFileSync(readmePath, "utf8");
const sections: [string, string][] = [
  ["ledger", ledgerSection(ledger)],
  ["live-grades", liveGradesSection(liveGrades, ledger)],
  ["faultkit", faultKitSection(results)],
  ["live-eval", liveEval ? liveEvalSection(liveEval) : "Not run yet. `records/eval-<date>.json` holds each evaluation once it exists."],
  ["live-eval-followup", followUps.length ? followUps.join("\n\n") : "None yet."],
  ["eval", evalSection(history)],
  ["incident", incidentSection(history)],
];
const after = sections.reduce((text, [name, content]) => replaceSection(text, name, content), before);

if (process.argv.includes("--check")) {
  if (after !== before) {
    console.error("README.md is out of date. Run: npm run readme");
    process.exit(1);
  }
  console.log("README.md tables are up to date.");
} else if (after !== before) {
  writeFileSync(readmePath, after);
  console.log("README.md updated.");
} else {
  console.log("README.md already up to date.");
}
