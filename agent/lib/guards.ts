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
  const blocked = files.filter((f) => f.startsWith(".github/workflows/") || f.startsWith(".github/actions/"));
  if (blocked.length) {
    throw new Error(`Fixes may not change workflow files (${blocked.join(", ")}). Describe the change in the report instead.`);
  }
}
