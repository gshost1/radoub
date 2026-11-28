import assert from "node:assert/strict";
import { test } from "node:test";

import { botIdentity, github, isRepoName, modelProbeMaxTokens, owner, reportRepo } from "../agent/lib/config.ts";
import { checkFixPaths } from "../agent/lib/guards.ts";
import { parseEnvFile } from "../scripts/doctor.ts";

test("owner and report repo are required and must match", () => {
  assert.throws(() => owner({}), /RADOUB_OWNER is not set/);
  assert.throws(() => owner({ RADOUB_OWNER: "a/b" }), /RADOUB_OWNER/);
  assert.equal(reportRepo({ RADOUB_OWNER: "acme", RADOUB_REPORT_REPO: "acme/reports" }), "acme/reports");
  assert.throws(() => reportRepo({ RADOUB_OWNER: "acme", RADOUB_REPORT_REPO: "other/reports" }), /RADOUB_REPORT_REPO/);
  assert.throws(() => reportRepo({ RADOUB_OWNER: "acme", RADOUB_REPORT_REPO: "acme/.." }), /RADOUB_REPORT_REPO/);
});

test("repository names cannot walk the API path", () => {
  assert.ok(isRepoName("acme/widgets"));
  assert.ok(isRepoName("acme/.github"));
  for (const bad of ["acme/..", "acme/.", "acme", "acme/a/b", "../x", "acme/a b"]) assert.equal(isRepoName(bad), false, bad);
});

test("GitHub URLs are https unless test mode allows a local stand-in", () => {
  assert.deepEqual(github({}), { apiUrl: "https://api.github.com", webUrl: "https://github.com" });
  assert.throws(() => github({ RADOUB_GITHUB_API_URL: "http://api.example" }), /RADOUB_GITHUB_API_URL/);
  assert.throws(() => github({ RADOUB_GITHUB_API_URL: "http://127.0.0.1:9" }), /https/);
  assert.throws(() => github({ RADOUB_GITHUB_URL: "file:///tmp/git" }), /RADOUB_GITHUB_URL/);
  const test = { RADOUB_TEST_MODE: "1" };
  assert.equal(github({ ...test, RADOUB_GITHUB_API_URL: "http://127.0.0.1:9/" }).apiUrl, "http://127.0.0.1:9");
  assert.equal(github({ ...test, RADOUB_GITHUB_URL: "file:///tmp/git" }).webUrl, "file:///tmp/git");
  assert.throws(() => github({ ...test, RADOUB_GITHUB_API_URL: "http://api.example" }), /https/);
  assert.throws(() => github({ ...test, RADOUB_GITHUB_API_URL: "file:///tmp/x" }), /https/);
  assert.throws(() => github({ ...test, RADOUB_GITHUB_API_URL: "http://127.0.0.1.evil.example" }), /https/);
});

test("the bot email cannot carry shell or header characters", () => {
  const base = { RADOUB_GITHUB_APP_SLUG: "radoub-test" };
  assert.deepEqual(botIdentity(base), { name: "radoub-test[bot]", email: "radoub-test[bot]@users.noreply.github.com" });
  assert.equal(botIdentity({ ...base, RADOUB_BOT_EMAIL: "1+radoub-test[bot]@users.noreply.github.com" }).email, "1+radoub-test[bot]@users.noreply.github.com");
  assert.throws(() => botIdentity({ ...base, RADOUB_BOT_EMAIL: "a'; rm -rf x #@b.c" }), /RADOUB_BOT_EMAIL/);
});

test("no path under .github/ is ever part of a fix", () => {
  for (const path of [".github/workflows/ci.yml", ".github/actions/a/action.yml", ".github/dependabot.yml", ".github/CODEOWNERS", ".github/workflows/é.yml"]) {
    assert.throws(() => checkFixPaths([path]), /\.github/, path);
  }
  assert.doesNotThrow(() => checkFixPaths(["src/.github-notes.md", "docs/github/x.md"]));
});

test("doctor parseEnvFile reads KEY=VALUE lines, ignores comments, and strips matching quotes", () => {
  const parsed = parseEnvFile(`
    # comment
    RADOUB_OWNER=acme
    RADOUB_MODEL="mercury-3"
    RADOUB_MODEL_HEADERS='{"x-a":"1"}'
    SINGLE_QUOTE="
    EMPTY=
    not-a-key=ignored
  `);
  assert.deepEqual(parsed, {
    RADOUB_OWNER: "acme",
    RADOUB_MODEL: "mercury-3",
    RADOUB_MODEL_HEADERS: '{"x-a":"1"}',
    SINGLE_QUOTE: '"',
    EMPTY: "",
  });
});

test("the model probe's output tokens are bounded, and 0 turns it off", () => {
  assert.equal(modelProbeMaxTokens({}), 16);
  assert.equal(modelProbeMaxTokens({ RADOUB_PROBE_MAX_TOKENS: "0" }), 0);
  assert.equal(modelProbeMaxTokens({ RADOUB_PROBE_MAX_TOKENS: "64" }), 64);
  assert.throws(() => modelProbeMaxTokens({ RADOUB_PROBE_MAX_TOKENS: "65" }), /RADOUB_PROBE_MAX_TOKENS/);
  assert.throws(() => modelProbeMaxTokens({ RADOUB_PROBE_MAX_TOKENS: "-1" }), /RADOUB_PROBE_MAX_TOKENS/);
});
