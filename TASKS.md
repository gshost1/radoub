# Tasks

Status of the radoub build. v1 = A to F, H, I done, G as far as it gets (due Sun Nov 29). Final Dec 8.

## A. Repo
- [x] `git init`, private `gshost1/radoub`
- [x] LICENSE Apache-2.0 (to confirm with the owner)
- [x] CI on GitHub-hosted runners: typecheck, unit tests, build
- [ ] `main` ruleset: refused while the repo is private on this plan; add it when the repo goes public

## B. Port to eve 1.4.0
- [x] Copy agent from the prototype (no history), pin eve 1.4.0
- [x] All host-specific values read from the environment
- [x] Tests green, `eve build` OK
- [x] Re-test the prototype's eve workarounds; drop the ones eve fixed (model-failure ones measured; see Found)

## C. No run may vanish
- [x] Host-written `agent-error` report on terminal session/turn failure or exhausted retries
- [x] Outage breaker (auth failure or repeated failures; probe with backoff; lookback extends)
- [x] Heartbeat on the status route
- [x] Unit tests as pure logic

## D. Model provider
- [x] Provider, base URL, model, extra headers from config
- [x] OpenCode Go: session header and thinking parameter fixed per docs
- [x] Request-shape test against a local fake OpenAI-compatible server
- [x] Native Anthropic (`@ai-sdk/anthropic` 4.0.104) with eve's prompt-cache breakpoints; AI Gateway as a model instance; both through `observedFetch`
- [x] Wire tests against local Anthropic and gateway stand-ins; doctor checks both without spending a token

## E. Fault kit
- [x] Scripted mock model server and runner, usable against any eve agent
- [x] kill -9 mid-turn, then restart
- [x] Stream cut mid-response
- [x] 429 during compaction
- [x] 401/403 from the provider
- [x] Upstream hang past the timeout
- [x] Same red run delivered twice
- [x] Machine-readable result per scenario, stubs marked

## F. Ledger
- [x] `runs.jsonl`, one line per outcome, fixed outcome set (last line per run wins)
- [x] Script generates README tables from ledger and fault-kit results

## G. Guardrails
- [x] Hold weakened-test diffs and unverified fixes for approval
- [x] Attempt cap per branch
- [x] Sandbox CPU, memory and network limits
- [x] Kill-switch file

## H. README
- [x] README with generated tables

## I. Security
- [x] `/security-review`, findings fixed
- [x] Secret, hostname and IP scan of tree and history

## J. Slack
- [x] One thread per run in one channel (failure, report, held fix, CI result); outage notices; never fails a run
- [x] Approve/Deny buttons on a held fix, decided through `/ci/approve` on loopback; approver allowlist; `/radoub` status and whoami
- [x] No Slack message starts a model turn; only `POST /eve/v1/slack` is public (Cloudflare tunnel, path-restricted)
- [x] Unit tests, doctor check, fault-kit scenario `slack-approve` (signed, unsigned, forged and outsider clicks)
- [x] Live: approvers and channel id set after `/radoub whoami`; first real held fix decided from Slack (2026-11-27, approved, pushed, CI green)

## K. Vercel Board
- [x] `@vercel/board` 0.56.1: one thread per run in a channel of the team's board, as "radoub", labels for state and CI
- [x] One notifier (`notify.ts`) feeds Slack and Board the same events; a run's thread opens when it is dispatched
- [x] Model text can't link, mention or format on the board; posts are idempotent; a failing board never reaches the run
- [x] Unit tests against the SDK's in-memory board; doctor check (read-only)
- [x] Live: `RADOUB_BOARD_CHANNEL=radoub` on the General board

## L. After v1 (2026-11-28)
- [x] Cost per run in the ledger and README (PR 22)
- [x] Flake calls with per-job flake history; partial fixes labelled (PR 23)
- [x] Live runs graded automatically (`npm run grade:live`, PR 24)
- [x] macOS jobs in a hosted macOS guest on the xnulinux VM, started on demand (PR 25)
- [x] Outage probe that needs no red run (PR 26)
- [x] Rerun of cancelled or log-less jobs, off by default (PR 27)
- [x] Deployed main 624d130 with the macOS sandbox on (2026-11-28)
- [ ] Turn on `RADOUB_RERUN_CANCELLED`: needs actions:write on the GitHub App (owner's call)
- [ ] Rerun the Swift eval on main (flake rules and macOS guest together), about $2
- [ ] Gate jobs ("all green") are still counted as failing tests in one partial-fix report

## M. Dec 8 push (plan from 2026-12-01)
- [x] Host-checked fixes (PR 32): `propose_fix` takes `testCommand`; the host reruns it without the fix (must fail), with it (must pass), and with only the test changes (must not pass). It only lowers the model's claim; the report shows the rerun (`lib/witness.ts`, faultkit `host-rerun-*`)
- [x] No model session for runs whose failed jobs are all cancelled with only GitHub's cancel lines, or log-less: the host reruns (when allowed) and writes the no-fix report, label `host-triaged`, 0 tokens (`lib/triage.ts`, faultkit `host-triage-no-model`). A job cancelled at its time limit still goes to the model
- [ ] Hostile-model scenarios in faultkit (`.github/` or `.gitattributes` smuggling, patch changed after approval, made-up run id)
- [ ] Rerun the Swift eval on main after the above, about $2 (same item as in L)
- [ ] Static results page (numbers, the 18 cases, one kill -9 timeline); publishing is the owner's call

## Found

- eve 1.4.0 needs `ai` `^7.0.172`, published Nov 13. No release that satisfies it is two weeks old
  yet. Pinned `ai` 7.0.172 and `@ai-sdk/openai-compatible` 3.0.92 (same day), the oldest that work.
- `eve build` needs a Docker daemon for the Docker sandbox. Not available to the build user here, so
  local builds use `RADOUB_SANDBOX=local-stub`; CI on GitHub runs the real Docker build.
- The settings template is `deploy/settings.example` (a local permission rule blocks `.env*` names).
- eve 1.4.0 on model failures (measured with a mock model): 403 ends the whole session at once; 429,
  a cut stream and a hang are retried 3 times within seconds and then fail the turn, leaving the
  session open. So the prototype's "restart the turn" workaround stays (bounded), and the host now
  writes the report when it runs out.
- eve's failure events carry no HTTP status. radoub records the status in its own fetch wrapper.
- PRs #1 to #6 are squash-merged into `main` (2026-11-25).
- Done (PR 14): a pushed fix whose CI result never arrives. The poll looks each waiting fix up by commit (the listing only sees runs created inside the lookback window), and past `RADOUB_CI_DEADLINE_MINUTES` (default 180; twice that for a run still queued) writes `agent-error` `CI_RESULT_MISSING` to the ledger and a line to the report. A late result still settles the run. Fault kit: `ci-result-missing`.
- The network limit needs root once: `deploy/provision.sh` creates the sandbox network and firewall
  rules. Not run here (no root). The CPU, memory and process limits are checked on a real Docker
  daemon in CI (`scripts/docker-limits-check.ts`).
- `deploy/` is written but untested: no root and no Docker on the build machine.
- Review of PRs #2 and #3 (independent agent) found 15 issues. Fixed in PR #5: approval bound to the
  exact patch; denied patches and "held once" remembered; the patch is inspected on the host; CI
  results come from GitHub only and only from the workflow that failed; one failing run can no
  longer open the breaker or be the probe forever; a failed follow-up turn no longer replaces the
  report; one report writer per run; poll timeouts, truncated pages and an in-flight cap; https for
  the model URL; the sandbox network is required unless opted out; firewall rules re-applied at boot.
- Security review: one finding (medium), fixed. A patch could add `.gitattributes` or a NUL byte so
  git showed a test file as binary, hiding a weakened test from the check and from the person
  approving. The host now diffs every file as text, a binary change to a test is held, and a change
  to `.gitattributes` or `.gitmodules` is held.
- Scan of tree and history: no secrets, hostnames or IPs. Early commits of this file contain the
  owner's first name; the tree does not any more.
- Fault kit: 11 scenarios (9 faults, 2 approval holds), all against stand-ins. Writing them found two
  radoub bugs, fixed with tests: a run listed twice in one GitHub answer was never dispatched; a
  kill between the push and its record lost the fix.
- eve 1.4.0, measured by the kit: after kill -9 mid model call a session resumes by itself about
  3 s after restart; a 429 on the compaction request is retried 3 times, then the turn fails and
  the session stays open (as documented). No eve bug found.
- First runs on real models (2026-11-25), with `faultkit/radoub/live.ts`: one fault-free run each,
  against the GitHub stand-in, the stub sandbox and the kit's sample project. All four fixed the
  failure, pushed once and reported: `mercury-3` (11 requests, 12 s), and on OpenRouter's free tier
  `ernie-5.5-flash-preview` (11, 21 s), `particle-1` (19 of which seven 429s, 38 s),
  `nemotron-3.5-super-vl` (12 of which one 503, 228 s). About 72k to 86k input tokens per run.
  The sample failure is one line; this says nothing yet about real failures.
- Model for the live service: `mercury-3` (owner's choice, 2026-11-25). Example settings are in
  `deploy/settings.example`. Not deployed yet.
- Live service switched to native Anthropic `claude-sonnet-5-5`, effort medium (2026-11-27). Doctor 9/9.
- First Sonnet 5.5 dry runs on real failures (2026-11-27, 9 runs on Keysreallysafe, agent-desktop,
  tabref, a private repo): 5 diagnoses right with a good patch, 3 correct `no-fix` on cancelled or flaky macOS
  jobs, 1 plausible patch on a tag release. Prompt cache, measured from eve's usage events: 86 % of
  input read from cache on a 622k-token run ($0.30 instead of $1.28), 65 % on a short one.
- Audit of those runs found three issues, fixed in PR 15: a tag push (`v0.2.0`) was treated as a
  branch (now report-only from intake; push_fix would have refused anyway); the model ran `python`
  and `pip`, which the Vercel image lacks, and concluded Python tooling was missing (bootstrap links
  them; the instructions now list what is installed and how to install Rust, a C toolchain and
  more, measured at 10 s and 2 min); `get_failure` showed only the log tail, so a failing test named
  far above the summary was missed (it now also returns the failure-looking lines above the tail).
- Watching the 18-case eval (2026-11-27) found two more, fixed in PR 16: Sonnet sends propose_fix,
  push_fix and write_report in one step and eve runs them at once, so push_fix found no proposal
  (4 of 6 runs in one batch lost a round trip) and a report could describe a push not made yet.
  The run's state-changing tools now take effect in call order; the approval check still runs on
  the patch as recorded, so a weakened test sent the same way is refused (fault kit:
  `parallel-propose-push`). And the model timeout was a total limit that also covered reading a
  streamed answer; it is now an idle limit (no headers, or no new bytes, for that long).
- Evaluation on real failures (2026-11-27, `records/eval-2026-11-27.json`, README section): 18 past
  failures from 5 repositories with a known later outcome, dry runs on `claude-sonnet-5-5` at
  `0e56cf4`, graded by an independent agent against what made CI green next (the owner's commit in 15 cases, a rerun in 2, radoub's own earlier live fix in 1): 5 same-fix, 6
  right-cause, 7 right-no-fix, 0 wrong. $1.76 in all ($9.00 without the cache), 91 % of input
  from the prompt cache. Weak spots named by the grader: deflake patches where a flake call was
  right (5), one of several failures fixed (2), macOS unverifiable, one overstated
  `verified-locally` (instructions tightened in PR 16).
