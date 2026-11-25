// Regenerates the tables in README.md from runs.jsonl, faultkit/results.json and
// records/history.json.
//   node --experimental-strip-types scripts/readme.ts          rewrite README.md
//   node --experimental-strip-types scripts/readme.ts --check  exit 1 if README.md is out of date
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { evalSection, faultKitSection, incidentSection, ledgerSection, replaceSection, type FaultKitResults, type History } from "./tables.ts";

const root = join(import.meta.dirname, "..");
const readmePath = join(root, "README.md");
const ledgerPath = join(root, "runs.jsonl");
const resultsPath = join(root, "faultkit", "results.json");

const ledger = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "";
const results = existsSync(resultsPath) ? (JSON.parse(readFileSync(resultsPath, "utf8")) as FaultKitResults) : undefined;

const history = JSON.parse(readFileSync(join(root, "records", "history.json"), "utf8")) as History;

const before = readFileSync(readmePath, "utf8");
const sections: [string, string][] = [
  ["ledger", ledgerSection(ledger)],
  ["faultkit", faultKitSection(results)],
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
