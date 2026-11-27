// Path checks for fix commits. Pure, so it is unit-tested.

// Build output and caches a test run leaves behind; they never belong in a fix commit.
const ARTIFACT = /(^|\/)(__pycache__|node_modules|\.build|\.pytest_cache|\.mypy_cache|DerivedData)\/|\.py[co]$|(^|\/)\.DS_Store$/;

export function checkFixPaths(files: string[]): void {
  if (files.length === 0) throw new Error("No changes in the checked-out repo to push.");
  if (files.length > 50) throw new Error(`The fix touches ${files.length} files; keep it minimal.`);
  const artifacts = files.filter((f) => ARTIFACT.test(f));
  if (artifacts.length) {
    throw new Error(
      `The fix includes build output (${artifacts.slice(0, 5).join(", ")}). Delete it from the checked-out repo (git status shows it) and call push_fix again.`,
    );
  }
  const blocked = files.filter((f) => f === ".github" || f.startsWith(".github/"));
  if (blocked.length) {
    throw new Error(`Fixes may not change files under .github/ (${blocked.slice(0, 5).join(", ")}). Describe the change in the report instead.`);
  }
}

// --- Fixes that must not go out without a person looking: a diff that weakens a test ---

const TEST_PATH =
  /(^|\/)(tests?|__tests__|specs?|e2e|UITests?)\/|(^|\/)(tests?|conftest)\.[A-Za-z]+$|(^|\/)test[_-][^/]*$|[._-](test|spec)\.[A-Za-z]+$|_test\.(go|py|rb|rs|exs?)$|Tests?\.(swift|java|kt|cs)$/;

// A line that can make the test fail: an assertion call, or the plain ways a script fails.
const ASSERTION =
  /\b(assert\w*!?|expect|XCTAssert\w*|XCTFail|XCTUnwrap|should\w*|require\.\w+|t\.(Error|Fatal)\w*|verify)\s*[.(]|\bassert\s+\S|#expect\s*\(|#require\s*\(|\bexit\s+[1-9]|\bset\s+-[a-z]*e[a-z]*\b|\b(raise|throw|panic!?|fail)\b/;

const SKIP =
  /\b(it|test|describe|context)\.(skip|todo|fixme)\b|\b(xit|xdescribe|xtest|xcontext)\s*\(|@(unittest\.)?skip\w*|pytest\.mark\.(skip|skipif|xfail)|pytest\.skip\s*\(|\bXCTSkip\w*\s*\(|\bt\.Skip\w*\s*\(|@Ignore\b|@Disabled\b|#\[ignore\]|\.disabled\s*\(|\|\|\s*true\s*$/;

const COMMENT = /^\s*(\/\/|#(?!\[|expect|require)|--|\/\*|\*|;|<!--)/;

export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/**
 * Reads a unified diff (as `git diff` prints it) and says, per test file, how it weakens the test:
 * assertions removed without replacement, a skip marker added, or the file deleted. A heuristic on
 * purpose: it decides only whether a person must look before the push, never whether to push.
 */
export function weakenedTests(patch: string): string[] {
  const reasons: string[] = [];
  let path = "";
  let removed = 0;
  let added = 0;
  let skips = 0;
  let deleted = false;
  const flush = () => {
    if (path && isTestPath(path)) {
      if (deleted) reasons.push(`${path}: test file deleted`);
      else {
        if (removed > added) reasons.push(`${path}: ${removed} checking line${removed === 1 ? "" : "s"} removed, ${added} added`);
        if (skips > 0) reasons.push(`${path}: adds a skip or always-pass marker`);
      }
    }
    path = "";
    removed = added = skips = 0;
    deleted = false;
  };
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      const match = / b\/(.+)$/.exec(line);
      // A header this function cannot read must not pass as "no test touched".
      if (!match) reasons.push("a file header in the patch could not be read");
      path = match?.[1] ?? "";
      continue;
    }
    // A test file renamed away is gone as a test, whatever the new name is.
    if (line.startsWith("deleted file mode") || (line.startsWith("rename from ") && isTestPath(line.slice(12)))) deleted = true;
    // A test file with no readable lines cannot be judged, so a person judges it.
    if (/^(Binary files .* differ|GIT binary patch)$/.test(line) && isTestPath(path)) reasons.push(`${path}: changed as a binary file, its content is not shown`);
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("-")) {
      if (ASSERTION.test(line.slice(1))) removed += 1;
    } else if (line.startsWith("+")) {
      const text = line.slice(1);
      // A commented-out check is not a check.
      if (ASSERTION.test(text) && !COMMENT.test(text)) added += 1;
      if (SKIP.test(text)) skips += 1;
    }
  }
  flush();
  return reasons;
}

/** Files that change how git itself reads the repository. A fix has no business in them unseen. */
const GIT_CONTROL = /(^|\/)\.git(attributes|modules|ignore)$/;

/**
 * Verifications that mean the real failing test failed before the fix and passes after it:
 * in the Linux sandbox, or in a hosted macOS guest (xnulinux, not GitHub's macOS runner).
 */
export const VERIFIED = new Set(["verified-locally", "verified-macos-hosted"]);

/**
 * The verification a fix is recorded with, given where the run's commands ran. Only a run whose
 * sandbox was a macOS guest may claim `verified-macos-hosted`; a rerun there is recorded as such
 * even when the model says `verified-locally`, so the report says where it ran.
 */
export function effectiveVerification(claimed: string, sandbox: "xnu" | undefined): string {
  if (sandbox === "xnu" && claimed === "verified-locally") return "verified-macos-hosted";
  if (sandbox !== "xnu" && claimed === "verified-macos-hosted") {
    throw new Error("verified-macos-hosted is only for a fix rerun in this run's macOS guest, and this run's sandbox is Linux. Use verified-locally, unverified-macos or unverified.");
  }
  return claimed;
}

/** Why this fix must wait for a person: empty when it may go out by itself. */
export function holdReasons(patch: string, verification: string, files: string[] = []): string[] {
  const reasons = weakenedTests(patch);
  for (const file of files) {
    if (GIT_CONTROL.test(file)) reasons.push(`${file}: changes how git treats files`);
  }
  if (!VERIFIED.has(verification)) {
    reasons.push(
      verification === "unverified-macos"
        ? "unverified: the failing job needs macOS, so the fix was not rerun"
        : "unverified: the failing test was not rerun against this fix",
    );
  }
  return reasons;
}
