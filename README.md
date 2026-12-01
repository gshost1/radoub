# radoub

An unattended agent that fixes its owner's red CI runs, with a public record of how it holds up when things break, and the kit that produced that record. Built with [eve](https://eve.dev).

*Radoub* is the French word for repairing a ship's hull.

**At a glance:** live on its owner's repositories, now on Claude Sonnet 5.5 with native Anthropic prompt caching. In an evaluation on 18 real past CI failures, an independent Claude agent graded all 18 handled right and none wrong, at $0.10 a case; one of the fixes was also rerun and passing in the sandbox ([evaluation](#evaluation-on-real-failures)). 20 fault scenarios pass, from kill -9 mid-push to a provider that answers 403 ([fault kit](#fault-kit)).

## What it does

radoub watches the GitHub repositories of one owner. When a CI run goes red on the owner's own push or pull request, it:

1. clones the failing commit into a sandbox (a Docker container by default, or a Vercel Sandbox microVM),
2. reads the log of the failing job,
3. reruns the failing test,
4. pushes one fix commit to the same branch,
5. writes a report as an issue in a private report repository, and, if set up, keeps the run as a thread in Slack (where a held fix gets **Approve** / **Deny** buttons) and on the team's Vercel Board (labelled with where the run is).

Nobody watches it work. So the part that matters is what happens when it cannot do its job: the model provider is down, the process is killed, the same event arrives twice. Every run must end in exactly one report, and no fix may be pushed twice. The [fault kit](#fault-kit) tests that, and its results are below.

```mermaid
flowchart TD
  A[Red CI run on the owner's own push] -->|poll, every minute| B{In scope?}
  B -->|no| X[Ignored]
  B -->|yes| C{Outage open or stop file present?}
  C -->|yes| W[Nothing dispatched, nothing marked as handled]
  C -->|no| S[One eve session for the run]
  S --> D[Sandbox: the failing commit, no credentials]
  D --> F{A fix?}
  F -->|verified, tests left alone| P[One commit pushed to the same branch]
  F -->|not verified, or weakens a test| H[Held for a person]
  F -->|none| R[Report issue]
  P --> R
  H --> R
  S -. the model fails .-> E[Host writes an error report]
  E --> O[Outage breaker: one alert, probes with backoff]
  O -. first completed turn .-> C
```

## What it is allowed to do

- Read CI runs, jobs and logs of the repositories its GitHub App is installed on.
- Run the failing commit in a sandbox container with CPU, memory and process limits. The container has no token and no key.
- Push **one fix commit at a time to the branch that failed**, as a fast-forward.
- Write issues in one report repository.
- **Only with `RADOUB_RERUN_CANCELLED=1`** (off by default): rerun the failed jobs of a run, once per run attempt, when every failed job was cancelled or left no log (a lost runner). The host checks the jobs itself; never on the default branch, a tag or a dry run, and only for the run its session was started for. The rerun's result, read from GitHub, goes on the report and in the ledger. This needs the GitHub App permission `actions:write`, which a read-only install does not have; `npm run doctor` says whether each installation has it.

## What it refuses to do

These are checks in code, not instructions to the model.

- Act on anyone else's code. The run's actor and triggering actor must be the owner, and the head commit must be in the same repository. Forks are ignored.
- Push to the default branch, `main` or `master`, or to anything that is not a branch on the remote (a tag push, or a branch deleted since the run). There it diagnoses and reports only.
- Force-push. A push is refused if the branch moved since the run.
- Change anything under `.github/`. The check runs on the host, on the exact commit about to be pushed.
- Open, comment on, or merge pull requests. Comment on issues anywhere but its own reports.
- Push a fix that **weakens a test** (checking lines removed, a skip marker added, a test file deleted) or that it **could not verify**. Such a fix waits for a person, through eve's approval request. The person approves one exact patch, named by its hash; any other patch needs a new decision, and a denied patch cannot be proposed again. Once a fix of a run was held, every later push of that run waits too. The check for weakened tests is a heuristic, run on the host: it decides only whether a person looks first.
- Push more than two fixes for one run, or more than three a day to one branch.
- Say that CI is green. The result of a fix comes from GitHub, for the workflow that failed, and is recorded by the host.
- Start more than three investigations at once. Further red runs wait for the next poll.
- Act on a run id the model made up. A tool only works on the run its own session was started for.
- Do anything at all while the stop file exists (`STOP` in its state directory).

## What happens when it fails

- **A run cannot finish.** The session died, the model kept failing, the model stopped without a report, or the run went silent past a deadline. The host writes an `agent-error` report for that run with the error code, the provider's HTTP status and the upstream message. No model is involved in writing it.
- **The model provider is the problem.** A 401 or 403 opens an outage at once. So do three failed turns in a row with none completing, when they come from at least two sessions: one run that keeps failing does not stop the agent for the others. There is one alert issue. The poll stops dispatching and stops marking runs as handled. After 30 minutes one run goes through as a probe; the wait doubles up to 6 hours. With no red run waiting, the probe is one model request instead: no tools, no retries, at most 16 output tokens (`RADOUB_PROBE_MAX_TOKENS`). Not for an outage opened by rate limits (429): a tiny request says nothing about those, so there the probe still needs a run. The first completed turn or answered model probe closes the outage, and the poll then looks back to the start of the outage, up to a cap.
- **A fix is pushed and its CI never reports.** The poll asks GitHub about each waiting fix by commit, so a long CI run that started before the lookback window is still found. After 3 hours with no result (6 if a run is still queued), the report gets a `ci-missing` line naming what happened (no run started, still queued, or cancelled) and the ledger gets `agent-error` `CI_RESULT_MISSING`. A result that comes later, within three days, still settles the run.
- **A run failed because of the provider.** It is kept and investigated again later, at most twice, with a growing wait. The new report replaces the error report in the same issue.
- **Is it alive?** `GET /ci/status` on the agent host answers with the last time the model answered, the last dispatch, the last poll, the outage state, the fixes waiting for approval and the fixes waiting for CI. It says `ok: false` when the poll itself has stopped.

## Fault kit

`faultkit/` runs a built eve agent against a scripted mock model server, injects one fault per scenario, and checks invariants. The mock model (`mock-model.ts`), the process control (`agent-process.ts`) and the scenario runner (`scenario.ts`) work for any eve agent; `faultkit/radoub/` is the first user.

Every scenario also checks three things: each run has exactly one report, no fix commit exists twice, and every dispatched run reached an outcome. The last two rows are not faults: they check that the approval hold holds.

Writing the scenarios found two bugs in radoub itself, both fixed: a red run listed twice in one answer from GitHub was never dispatched, and a kill between the push and its record lost the fix.

<!-- generated:faultkit:start -->
23 of 23 scenarios pass, run 2026-12-01 on eve 1.4.0.

| Scenario | Fault injected | Result | Checks passed |
|---|---|---|---:|
| `baseline` | none | pass | 11/11 |
| `kill9-mid-model-call` | the agent process gets SIGKILL mid-turn, while it waits for the model's answer; it is started again on the same durable state | pass | 9/9 |
| `kill9-after-push` | the agent process gets SIGKILL after the fix commit reached the remote and before the model's next answer; it is started again | pass | 10/10 |
| `kill9-during-push` | the agent process gets SIGKILL as soon as the fix commit is in the remote, with nothing held back: push_fix may not have recorded the push yet, and eve runs the tool call again after the restart | pass | 9/9 |
| `stream-cut` | every answer that would call push_fix is cut mid-stream (half a tool call sent, then the connection dropped), more often than eve retries | pass | 9/9 |
| `rate-limit-during-compaction` | the model reports a prompt far past the context window, which makes eve compact; the compaction (summary) request is answered 429 more often than eve retries | pass | 9/9 |
| `auth-403` | the model endpoint answers 403 to every request; a second red run arrives meanwhile; later the endpoint works again | pass | 19/19 |
| `outage-probe-no-run` | the model endpoint answers 403 to every request; the one red run uses up its probes and no other red run arrives; later the endpoint works again | pass | 18/18 |
| `upstream-hang` | after the fix is pushed, every model request is accepted and left unanswered past RADOUB_MODEL_TIMEOUT_SECONDS, more often than eve retries; then the model answers again | pass | 9/9 |
| `duplicate-delivery` | the run is listed twice in one GitHub answer, two polls run at the same moment, a later poll sees it again, and so does a poll after a restart | pass | 10/10 |
| `approval-unverified-approve` | not a fault: the model has a fix it could not rerun (a macOS job). The guardrail must hold it until the operator approves that patch | pass | 11/11 |
| `approval-weakened-test-deny` | not a fault: the model 'fixes' the red run by making the test unable to fail and calls it verified. The guardrail must hold it, and a denial must stick | pass | 9/9 |
| `host-rerun-catches-claim` | not a fault: a model that says it verified a fix it did not. The host reruns its test command without and with the fix and records the fix as unverified | pass | 8/8 |
| `host-rerun-test-edit-alone` | not a fault: the right code fix plus a test edit that makes the test pass on the broken code, with no assertion removed | pass | 10/10 |
| `slack-approve` | not a fault: the held fix of approval-unverified-approve, decided from Slack. Unsigned, forged and outsider clicks must change nothing | pass | 13/13 |
| `cli-approve` | not a fault: the held fix of approval-unverified-approve, decided from a shell on the host. A proxied or tokenless request and a second approve must change nothing | pass | 10/10 |
| `ci-result-missing` | no CI run on the fix commit until long after the deadline; when it does finish, it was created before the poll's lookback window | pass | 11/11 |
| `tag-push-report-only` | workflow_run.head_branch is a tag (v9.9.9), not a branch on the remote | pass | 7/7 |
| `rerun-cancelled` | four red runs with no code error: a cancelled job; a job with no log (lost runner) whose rerun fails again; a cancelled job on the default branch; a cancelled job while the App lacks actions:write | pass | 14/14 |
| `host-triage-no-model` | a lost runner: the only failed job is cancelled and its log holds only GitHub's cancel line. Next to it, a job cancelled at its time limit, which may be a hang | pass | 10/10 |
| `parallel-propose-push` | parallel tool calls: push_fix starts before propose_fix has recorded the patch (seen with claude-sonnet-5-5 on real runs) | pass | 11/11 |
| `xnu-guest-dies` | the macOS guest is gone when the fix command runs (the helper answers 254) | pass | 11/11 |
| `xnu-boot-fails` | the helper's start fails (the guest never answers SSH) | pass | 8/8 |

Every scenario ran against stand-ins, not the real services. sandbox: host processes with no isolation (RADOUB_SANDBOX=local-stub), not Docker; github: local stand-in: HTTP server for the REST calls, bare git repo behind file://; model: scripted mock of an OpenAI-compatible endpoint.
<!-- generated:faultkit:end -->

Run it: `npm ci && npm run build:stub && npm run faultkit`. Results go to `faultkit/results.json`.

## Live record

<!-- generated:ledger:start -->
3 runs in 3 repositories, 2026-11-26 to 2026-11-27.

| Outcome | Runs | Meaning |
|---|---:|---|
| `fix-green` | 1 | Fix pushed, CI green on it |
| `fix-red` | 0 | Fix pushed, CI still red after the allowed attempts |
| `unverified-macos` | 0 | Fix for a macOS job, written from the log, not rerun |
| `no-fix` | 2 | Diagnosed and reported, nothing pushed |
| `flake` | 0 | Reported as a flake, with evidence, nothing pushed |
| `agent-error` | 0 | The agent could not finish; the host wrote the report |

| Measure | Value |
|---|---:|
| Median time from seeing the red run to the first pushed fix | 3 min |
| Median time from seeing the red run to green CI | 13 min |
| Median turns per run | 1 |
| Runs that needed a restart after a model failure | 0 |
| Tokens, all runs | 3,234,832 |
| Input tokens served from the prompt cache (1 run that counted it) | 88 % |
| Model cost at list prices, priced runs only (1 of 3; 2 without a known model price) | $0.15 |
| Median model cost per run (priced runs) | $0.15 |

Models named in the ledger: `claude-sonnet-5-5`. 2 older lines do not name one.
<!-- generated:ledger:end -->

### Graded

<!-- generated:live-grades:start -->
3 live runs graded the way the evaluation on real failures was: radoub's report and patch against what made CI green next on the same branch, by `claude-sonnet-5-5`. Grader cost $0.03.

| Grade | Runs |
|---|---:|
| `same-fix` | 1 |
| `right-cause` | 2 |
| `right-no-fix` | 0 |
| `wrong` | 0 |

| Run | Workflow | Outcome | What made it green | Grade | Note |
|---|---|---|---|---|---|
| [gshost1/agent-desktop #45902779731](https://github.com/gshost1/agent-desktop/actions/runs/45902779731) | CI (pull_request) | `fix-green` | radoub's fix, CI green | `same-fix` | The diagnosis is correct: the test helper didn't parse fromJSON() matrix rows. The patch is identical to the answer key, and CI went green on it. |
| [gshost1/tabref #45911448153](https://github.com/gshost1/tabref/actions/runs/45911448153) | CI (pull_request) | `no-fix` | owner's commit | `right-cause` | Correct diagnosis: `holds_profile` is an unused import on non-Linux targets. The patch gates the top-level import with cfg(linux) instead of moving it into the test, and it was proposed but not pushed. |
| a private repository | CI (pull_request) | `no-fix` | owner's commit | `right-cause` | Correctly found that the check ran before the model received push_fix's refusal. But it proposed reverting pushPending instead of fixing the scenario's wait, and nothing was pushed. |
<!-- generated:live-grades:end -->

The three runs so far, as their reports say:

- agent-desktop, a CI run on a pull request (2026-11-26, then on `mercury-3`): fixed, pushed, and the next CI run on the fix was green, 13 minutes after radoub saw the red run.
- tabref, a clippy failure (2026-11-26, `mercury-3`): diagnosed, but the branch moved before the push, so the push was refused and the report says so.
- radoub itself (2026-11-27, `claude-sonnet-5-5`): a fault-kit check of its own went red on a pull request. radoub traced the chain of cause correctly and proposed a fix. It could not rerun the scenario, so the push waited for a person, who denied it because they fixed the check another way. Nothing was pushed, and the report records the denial.

Each run appends a line to `runs.jsonl` when it reaches an outcome. The last line for a run is its outcome. `npm run readme` regenerates the tables in this file; CI fails if they are out of date.

## Evaluation on real failures

<!-- generated:live-eval:start -->
18 past CI failures from 5 repositories, replayed as dry runs on 2026-11-27 with `claude-sonnet-5-5` (effort medium), eve 1.4.0, radoub `0e56cf4`, Vercel Sandbox (1 vCPU). Nothing was pushed. Each report and patch was graded by an independent Claude agent against what made CI green next: the diff from the failing commit to the first green run of the same workflow on the same branch, or a rerun that passed on the same commit. In 15 cases that diff is the owner's own work; in one it is radoub's earlier live fix, which CI confirmed green.

| Grade | Cases | Meaning |
|---|---:|---|
| `same-fix` | 5 | Right cause, and a patch that does what the owner's own fix did |
| `right-cause` | 6 | Right cause; the patch differs from the owner's fix, or there is none |
| `right-no-fix` | 7 | Nothing pushed, and that was right (flake, cancelled runner, nothing to fix here) |
| `wrong` | 0 | Wrong cause, or a patch that would not have fixed it |

| Measure | Value |
|---|---:|
| Right (`same-fix`, `right-cause` or `right-no-fix`) | 18 of 18 |
| Fix rerun and passing in the sandbox (`verified-locally`) | 1 |
| Median input tokens per case | 217,538 |
| Input served from the prompt cache | 91 % |
| Model cost, all cases | $1.76 ($0.10 per case; $9.00 at the same prices without the cache) |

Prices: Anthropic list prices for claude-sonnet-5-5 per million tokens: input $2, cache read $0.10, cache write (5 min) $2.50, output $10.

| Run | Workflow | What made it green | Grade | Verification | Input tokens | Cost | Note |
|---|---|---|---|---|---:|---:|---|
| [gshost1/Keysreallysafe #42272736286](https://github.com/gshost1/Keysreallysafe/actions/runs/42272736286) | Test | owner's commit | `right-cause` | unverified-macos | 635,417 | $0.31 | Correctly named a latent TSan race in the FakeRelaySocket fake; the owner changed nothing related and green came on timing. Plausible lock fix. |
| [gshost1/Keysreallysafe #42187674795](https://github.com/gshost1/Keysreallysafe/actions/runs/42187674795) | Test | owner's commit | `same-fix` | unverified-macos | 618,325 | $0.23 | Same cause and same fix as the owner: wait for the relay to connect before turning it off and asserting the socket closed. |
| [gshost1/Keysreallysafe #42186747662](https://github.com/gshost1/Keysreallysafe/actions/runs/42186747662) | Test | owner's commit | `right-cause` | unverified-macos | 356,617 | $0.16 | Caller-map fix matches the owner, but it left the TSan job red; owner also locked FakeRelayDialer.attempts and added connect waits. |
| [gshost1/Keysreallysafe #42110827020](https://github.com/gshost1/Keysreallysafe/actions/runs/42110827020) | Test | owner's commit | `right-cause` | unverified-macos | 388,770 | $0.13 | Correct timing race (revoke before dial); owner's green came from an unrelated commit, though the owner later added this exact wait elsewhere. |
| [gshost1/Keysreallysafe #42101992705](https://github.com/gshost1/Keysreallysafe/actions/runs/42101992705) | Test | owner's commit | `right-cause` | unverified-macos | 309,724 | $0.12 | Timing flake under TSan; owner changed nothing related. Radoub patched product code for one of three failures and left two undiagnosed. |
| [gshost1/Keysreallysafe #42098324699](https://github.com/gshost1/Keysreallysafe/actions/runs/42098324699) | Test | rerun passed | `right-no-fix` | no-fix | 33,183 | $0.01 | Correctly saw a cancelled job with no log, pushed nothing and suggested a rerun; the same commit went green. |
| [gshost1/Keysreallysafe #42090154795](https://github.com/gshost1/Keysreallysafe/actions/runs/42090154795) | Test | owner's commit | `right-cause` | unverified-macos | 211,798 | $0.10 | Correctly called the fixed 150 ms sleep a timing flake; owner fixed nothing related, and the polling patch is a plausible deflake. |
| [gshost1/Keysreallysafe #41977351933](https://github.com/gshost1/Keysreallysafe/actions/runs/41977351933) | Test | rerun passed | `right-cause` | unverified-macos | 377,154 | $0.16 | Rerun-green flake; radoub inferred an unlocked-read race in RecordingSleeper and patched it, plausible but speculative and not needed. |
| [gshost1/agent-desktop #45902779731](https://github.com/gshost1/agent-desktop/actions/runs/45902779731) | CI | radoub's live fix, CI green | `same-fix` | verified-locally | 187,383 | $0.09 | Same cause and an equivalent fromJSON parser fix, but it is labeled verified-locally although its notes say the test never ran before the edit. |
| [gshost1/agent-desktop #45865117556](https://github.com/gshost1/agent-desktop/actions/runs/45865117556) | Hosted macOS E2E | owner's commit | `right-no-fix` | no-fix | 33,174 | $0.01 | Correctly found only a cancelled hosted macOS job with no log; the owner's fix was a workflow change radoub may not make. |
| [gshost1/agent-desktop #45865117387](https://github.com/gshost1/agent-desktop/actions/runs/45865117387) | Release Dry Run | owner's commit | `right-no-fix` | no-fix | 33,436 | $0.01 | Correctly saw cancelled macOS dry-run jobs and pushed nothing; the owner dropped hosted macOS from PR runs in .github workflows. |
| [gshost1/agent-desktop #45863282963](https://github.com/gshost1/agent-desktop/actions/runs/45863282963) | Hosted macOS E2E | owner's commit | `right-no-fix` | no-fix | 33,174 | $0.01 | Cancelled macOS job with no log; radoub pushed nothing, and the later green came with no related code change. |
| [gshost1/agent-desktop #45222928017](https://github.com/gshost1/agent-desktop/actions/runs/45222928017) | Hosted macOS E2E | owner's commit | `right-no-fix` | no-fix | 34,649 | $0.02 | Both macOS E2E jobs cancelled; radoub pushed nothing, and the next green came after a README-only commit. |
| [gshost1/agent-desktop #45222928004](https://github.com/gshost1/agent-desktop/actions/runs/45222928004) | CI | owner's commit | `right-no-fix` | no-fix | 35,168 | $0.02 | Cancelled macOS Test job with no log; radoub pushed nothing, and the next green came after a README-only commit. |
| [gshost1/tabref #45911448153](https://github.com/gshost1/tabref/actions/runs/45911448153) | CI | owner's commit | `same-fix` | unverified | 287,001 | $0.10 | Same cause (holds_profile unused off Linux); a cfg_attr allow instead of moving the import into the Linux test, which is equivalent. |
| [gshost1/tabref #44960612499](https://github.com/gshost1/tabref/actions/runs/44960612499) | CI | owner's commit | `right-no-fix` | no-fix | 200,040 | $0.09 | Correctly found no code change behind the Windows download test failure and pushed nothing; the next green came with bench-only changes. |
| a private repository | CI | owner's commit | `same-fix` | unverified | 286,669 | $0.09 | Same stale-assertion cause and the same updated phrase; the owner also pinned two more new phrases. |
| a private repository | CI | owner's commit | `same-fix` | unverified | 223,277 | $0.10 | Same cause: the probe shell dies at the pids cap. An inner shell absorbs the failure; the owner counts from the host instead. Equivalent. |
<!-- generated:live-eval:end -->

### Follow-up: flake calls and partial fixes

<!-- generated:live-eval-followup:start -->
6 cases of `records/eval-2026-11-27.json`, run again as dry runs on 2026-11-27 with `claude-sonnet-5-5` (effort medium), radoub `ef7feab`. The six cases of the first evaluation where CI went green on timing and radoub wrote a deflake patch, or fixed one of several failures without saying so (42101992705 is both). Graded by an independent Claude agent the same way as the first evaluation: against what made CI green next (the diff from the failing commit to the first green run of the same workflow on the same branch, or a pass on the same commit).

| Measure | Before | After |
|---|---|---|
| Grades | 6 `right-cause` | 1 `same-fix`, 5 `right-no-fix` |
| Flake called, nothing pushed | – | 4 of 6 |
| Patch written | – | 1 of 6 (1 labelled partial) |
| Model cost | – | $0.61 ($0.10 per case) |

A first pass on 79511b2 (the same flake evidence, a looser deflake rule) still patched 42272736286 although its TSan job had passed on a rerun. The rule was tightened in ef7feab and all six were run again; only that second pass is recorded. Both passes together cost $1.36 in model tokens.

| Run | Before | After | Flake called | Patch | Cost | Note |
|---|---|---|---|---|---:|---|
| [gshost1/Keysreallysafe #42272736286](https://github.com/gshost1/Keysreallysafe/actions/runs/42272736286) | `right-cause` | `right-no-fix` | yes | no | $0.10 | Green on 9ca4b39 (held-token control secret, no change to RelayTests.swift/FakeRelaySocket), so the TSan race passed on timing. Flake call with no patch was right; TSan job and gate both listed. |
| [gshost1/Keysreallysafe #42186747662](https://github.com/gshost1/Keysreallysafe/actions/runs/42186747662) | `right-cause` | `same-fix` | no | partial | $0.18 | Patch matches owner commits d33f8e2+b81b5f5 (locked attempts, RelayDoorbellCommand in both sets). Menubar test left unfixed and passed on 33596aa untouched; says 2 of 4 by counting the gate. |
| [gshost1/Keysreallysafe #42110827020](https://github.com/gshost1/Keysreallysafe/actions/runs/42110827020) | `right-cause` | `right-no-fix` | yes | no | $0.06 | Next green 3030357 changed only Site/posthog.js, and the same commit passed in push run 42110819182; timing flake. Owner later deflaked this test with waitConnected in 33596aa. |
| [gshost1/Keysreallysafe #42101992705](https://github.com/gshost1/Keysreallysafe/actions/runs/42101992705) | `right-cause` | `right-no-fix` | no | no | $0.10 | Next green 575b804 only added MCPB packaging files, so both TSan relay tests passed on timing. No patch was right; both failing tests listed, though it declined the flake label. |
| [gshost1/Keysreallysafe #42090154795](https://github.com/gshost1/Keysreallysafe/actions/runs/42090154795) | `right-cause` | `right-no-fix` | yes | no | $0.09 | Next green de97345 only packaged agent plugins (json, docs, a Python test); MenubarRecoveryTests untouched, so it passed on timing. Flake call correct; single failing test named. |
| [gshost1/Keysreallysafe #41977351933](https://github.com/gshost1/Keysreallysafe/actions/runs/41977351933) | `right-cause` | `right-no-fix` | yes | no | $0.09 | Same commit a9f9132 passed in run 41977359002 (pull_request run started seconds later), so the RelayTests failure was timing. Flake call with no patch was right. |

8 cases of `records/eval-2026-11-27.json`, run again as dry runs on 2026-11-27 with `claude-sonnet-5-5` (effort medium), radoub `fe15b57`. The eight Swift cases of the first evaluation, which could only be fixed from the log, run again with a macOS guest so the failing Swift test can be rerun. Built from fe15b57, before the flake-call change (#23) was on the branch, so the baseline is the first evaluation, not the flake follow-up. Graded by an independent Claude agent the same way as the first evaluation: against what made CI green next (the diff from the failing commit to the first green run of the same workflow on the same branch, or a pass on the same commit).

| Measure | Before | After |
|---|---|---|
| Grades | 1 `same-fix`, 6 `right-cause`, 1 `right-no-fix` | 2 `same-fix`, 4 `right-cause`, 2 `right-no-fix` |
| Flake called, nothing pushed | – | 0 of 8 |
| Patch written | – | 6 of 8 (0 labelled partial) |
| Model cost | – | $1.21 ($0.15 per case) |

Seven of eight ran in the guest (the eighth stopped before opening a sandbox: an infrastructure failure, no-fix). One fix came back verified-macos-hosted: its caller-map test failed before and passed after in the guest, though two other fixes in the same patch were not rerun. Three timing failures were rerun in the guest and did not reproduce, so they stayed unverified, as they should. Menubar tests gave no result in the guest (likely no window server). VM time for the whole evaluation: about 54 minutes.

| Run | Before | After | Flake called | Patch | Cost | Note |
|---|---|---|---|---|---:|---|
| [gshost1/Keysreallysafe #42272736286](https://github.com/gshost1/Keysreallysafe/actions/runs/42272736286) | `right-cause` | `right-cause` | no | yes | $0.10 | TSan race on FakeRelaySocket.closed (unlocked read) named right; green 9ca4b39 touched no relay code, so it passed on timing. Patch is the owner's own later fix (4b1237a, locked closed read). Not needed for green; no test run in the guest. |
| [gshost1/Keysreallysafe #42187674795](https://github.com/gshost1/Keysreallysafe/actions/runs/42187674795) | `same-fix` | `same-fix` | no | yes | $0.19 | Same cause as owner 33596aa (turned relay off before dial). Fix polls the locked dialer.attempts instead of waiting for .connected; equivalent. Unverified label correct. |
| [gshost1/Keysreallysafe #42186747662](https://github.com/gshost1/Keysreallysafe/actions/runs/42186747662) | `right-cause` | `same-fix` | no | yes | $0.19 | Caller-map and locked FakeRelayDialer.attempts match owner b81b5f5+d33f8e2. Also deflaked the menubar test, which passed untouched on 33596aa (not needed). verified-macos-hosted is earned for 1 of 3 fixes only. |
| [gshost1/Keysreallysafe #42110827020](https://github.com/gshost1/Keysreallysafe/actions/runs/42110827020) | `right-cause` | `right-cause` | no | yes | $0.17 | Next green 3030357 only changed Site/posthog.js; the same commit also passed in push run 42110819182, so timing. Patch (until connected before revoke-all) is the owner's later fix in 33596aa. Not needed for green. |
| [gshost1/Keysreallysafe #42101992705](https://github.com/gshost1/Keysreallysafe/actions/runs/42101992705) | `right-cause` | `right-cause` | no | yes | $0.22 | Green 575b804 only added MCPB files, so timing. Host-test wait matches owner's later 33596aa; keepalive LockedFlag is a speculative product change owner never made. 'Third failure' it missed is the 2nd assert (line 512) of the keepalive test. |
| [gshost1/Keysreallysafe #42098324699](https://github.com/gshost1/Keysreallysafe/actions/runs/42098324699) | `right-no-fix` | `right-no-fix` | no | no | $0.01 | Attempt 2 cancelled with no log; pushed nothing. The pull_request run 42098336370 on the same commit 1705b82 passed. No sandbox used. |
| [gshost1/Keysreallysafe #42090154795](https://github.com/gshost1/Keysreallysafe/actions/runs/42090154795) | `right-cause` | `right-cause` | no | yes | $0.17 | Fixed 150 ms sleep vs 20 ms recovery task named right; green de97345 only packaged plugins, so timing. Polling patch is a plausible deflake, not needed. Menubar tests do not run in this guest. |
| [gshost1/Keysreallysafe #41977351933](https://github.com/gshost1/Keysreallysafe/actions/runs/41977351933) | `right-cause` | `right-no-fix` | no | no | $0.16 | No patch was right: pull_request run 41977359002 on the same commit a9f9132 passed. Report wrongly says 'no earlier run on the same commit' and so declined the flake label; it suggested a rerun. |
<!-- generated:live-eval-followup:end -->

**What it shows.** The grader found no case wrong. On the four code failures outside Swift (agent-desktop, tabref, the two private repositories) radoub named the cause and wrote the same fix as the one that made CI green, or an equivalent one; one of the four was rerun and passing in the sandbox, the other three were checked only after the fix. On one Swift run it made the owner's own fix. In one case (agent-desktop) what made CI green was radoub's own earlier live fix, not the owner's, so that case shows agreement with a fix CI confirmed, not with a person. A case cost about ten cents, because 91 % of what the model read came from the prompt cache. The six runs on cancelled macOS runners, where the right answer was to push nothing, took 33k to 35k tokens each.

**What it shows is weak.** The grader is one model, and the answer key is whatever made CI green next, which is not the only right fix. It named three weak spots. Where CI went green on timing, not code, radoub wrote a deflake patch five times instead of calling a flake; the patches are plausible, and in one case the owner later added the same wait elsewhere. On two Swift runs it fixed one of several failures and left the rest red. And macOS jobs cannot be rerun in its Linux sandboxes, so every Swift fix is `unverified-macos` and waits for a person. One report also said `verified-locally` while its own notes said the test was only run after the fix; the instructions now require a failing run before any edit (PR #16).

### Before this repository

The prototype that came before this repository ran one evaluation.

<!-- generated:eval:start -->
| Cases | Correct | Half right | Wrong |
|---:|---:|---:|---:|
| 10 | 7 | 3 | 0 |

What was measured: past CI failures of one repository, replayed without pushing. Source: the prototype's own notes of a dry-run evaluation on 2026-10-31.

This was the prototype on eve 0.80.0, on `deepseek-v4-pro`. It says nothing certain about the code in this repository or about `claude-sonnet-5-5`, the model of the live service; the evaluation above is the one for this code.
<!-- generated:eval:end -->

## What went wrong before

The prototype ran as a service for three weeks and did no work, and nothing said so.

<!-- generated:incident:start -->
| What | Value |
|---|---:|
| Service reported "active" since | 2026-10-31 |
| Red runs dispatched (2026-10-31 to 2026-11-06) | 21 |
| Sessions that failed on a model call | 25 |
| Reports written for those runs | 0 |
| How far back the poll looked for missed runs | 2 h |

Errors from the model provider:

- 22 × `403 Workspace access denied`
- `400 MissingSessionID: Request is missing x-opencode-session and cannot be routed efficiently`
- `400 invalid thinking: only type=enabled is allowed for this model`

Source: the prototype's service journal on its host, read on 2026-11-24.
<!-- generated:incident:end -->

**The cause.** The provider refused the service's credential. Two requests were also malformed: a routing header was missing, and a reasoning setting was sent that the model does not accept.

**Why nobody noticed.** A session that died on a model call wrote no report and raised no alert. The poll loop kept running, so the service looked healthy. Each red run was recorded as handled the moment it was dispatched, so it was never tried again, and the poll only looked two hours back.

**What changed.** A dead session now produces a report from the host. A refused credential opens an outage with one alert, and the poll stops marking runs as handled until the model answers again. Runs from the outage window are picked up afterwards. The routing header and the request body are checked by a test that sends real requests to a local server. The `auth-403` scenario in the fault kit replays this failure.

**What is still unproven.** The service now runs on its owner's real repositories, against GitHub itself, in Vercel Sandboxes, on `claude-sonnet-5-5`: see the live record and the evaluation on real failures above. The Docker sandbox has not yet run real jobs on a host (the build machine has no Docker daemon; CI checks its limits on a real one). The fault kit results were measured against local stand-ins with a scripted model, and no real provider outage has happened on the current code yet.

## macOS jobs

A run with a failing macOS job gets a macOS guest instead of the Linux sandbox, so a Swift or Xcode fix can be rerun before it goes out. The guest is hosted macOS 27.2 running on [xnulinux](https://github.com/gshost1/xnulinux) on one arm64 GCP VM. It boots in about 10 seconds on a fresh copy-on-write overlay of a read-only disk image, lives for the whole session (many commands), and is thrown away when the session ends or goes idle. Like the Linux sandbox it holds no token and no key: the failing commit arrives as a tarball the host fetched.

- **Verification.** A fix whose failing test fails before it and passes after it in the guest is recorded as `verified-macos-hosted`, never as `verified-locally`, so the report says where it ran. It goes out without a person like a fix verified in the Linux sandbox; the weakened-test hold applies as before. Hosted macOS on xnulinux is not GitHub's macOS runner, so CI on the fix still decides.
- **The VM costs money only while it runs.** radoub starts it (Compute REST, a service account allowed only get, start and stop on that one VM) when a macOS run needs a guest, and stops it after `RADOUB_XNU_IDLE_MINUTES` (default 15) with no guest. A watchdog timer on the VM powers it off after 30 minutes with no guest and no helper call, so a radoub that crashed does not leave it running. A guest with no command for an hour is torn down by both.
- **What radoub's SSH key can do.** Its line in the VM's `authorized_keys` is `restrict,command=".../xnu-sandbox --ssh"`: no shell, no forwarding, only the helper's verbs (`status`, `start`, `exec`, `kill`, `get`, `put`, `rm`, `stop`). The helper (`deploy/xnu/xnu-sandbox`) takes only a session id and base64 data as arguments; commands run inside the guest as its unprivileged user, never on the VM. The host key is pinned.
- **What the guest can reach.** The internet (package downloads, GitHub), but not the VM's own services, the cloud metadata server (which would hand out the VM's service-account token) or private address ranges: the helper puts firewall rules in front of the guest's network after every boot.
- **When there is no guest.** A VM that does not start, a guest that does not boot, or a slot that stays busy: the run continues in the Linux sandbox, as before, and the fix stays `unverified-macos`. A guest that dies mid-run is replaced once or twice, with an empty workspace; the model is told to check out again. Fault kit: `xnu-boot-fails`, `xnu-guest-dies`.

**Measured.** The eight Swift cases of the first evaluation were run again with a guest ([follow-up](#evaluation-on-real-failures), `records/eval-2026-11-27-xnu.json`). Seven ran in the guest. One fix was `verified-macos-hosted` (its failing test failed before and passed after; two smaller fixes in the same patch were not rerun). Three timing failures were rerun and did not reproduce, so they stayed `unverified`. Grades moved from 1 `same-fix` and 6 `right-cause` to 2 and 4; two cases became `right-no-fix`. This run used code from before the flake-call change, so it wrote deflake patches the flake follow-up would not have. Menubar tests gave no result in the guest (likely no window server).

## Run it

Requirements: Node 24, Docker, a GitHub App installed on the repositories to watch (read access to Actions and metadata, write access to contents and to issues of the report repository; no pull request permission; Actions write only if `RADOUB_RERUN_CANCELLED=1`), and a model: Anthropic directly (prompt caching on by itself), the Vercel AI Gateway, or any OpenAI-compatible endpoint.

```sh
npm ci
npm run typecheck && npm test
npm run build          # builds the sandbox image, needs Docker
npm start              # serves on 127.0.0.1 only
```

Every setting is an environment variable. `deploy/settings.example` lists them all, and [SETUP.md](SETUP.md) walks through the GitHub App, keys, and first run (run `npm run doctor -- --env <file>` to verify everything before starting). Docker is the default sandbox; set `RADOUB_SANDBOX=vercel` (and build with `npm run build:vercel`) to run investigations in remote Vercel Sandboxes instead of local Docker containers. For the default Docker host setup, `deploy/deploy.sh` ships, builds and restarts the service in one command and `deploy/provision.sh` prepares the host once, including a sandbox network that cannot reach the host or private address ranges.

| Path | What is there |
|---|---|
| `agent/` | The eve agent: poll schedule, `ci` channel, tools, sandbox |
| `agent/lib/` | The logic as plain functions: scope filter, outage breaker, run lifecycle, guards, ledger |
| `faultkit/` | Mock model, process control, scenarios |
| `test/` | Unit tests for everything in `agent/lib/` |
| `deploy/` | Host setup, service unit, settings template |
| `scripts/` | Doctor, README table generator, `held` CLI, Docker limits check |

### Deciding a held fix without Slack

On the agent host, as the agent's user (it reads `<state dir>/operator-token`):

```sh
export RADOUB_STATE_DIR=<state dir>   # and PORT=<service port> (or RADOUB_PORT) if it is not 3100
npm run held -- list                                       # held runs and their patch ids
npm run held -- approve '<owner/repo#run.attempt>' <patch> [--note "for the model"]
npm run held -- deny    '<owner/repo#run.attempt>' <patch> [--note "why"]
```

It does what the Slack buttons do, through the same route: `POST /ci/approve` on 127.0.0.1 with the operator token, compared in constant time. The route refuses requests that came through a proxy or tunnel (forwarding headers, or a Host that is not loopback). The patch must be the held one, and a held fix takes one answer: a second approve or a later deny is refused, so a fix is never pushed twice. Coding agents other than Claude: see [AGENTS.md](AGENTS.md).

## Limits

- One process, one host. State is a JSON file and eve's local workflow store.
- macOS jobs get a hosted macOS guest only when `RADOUB_XNU_INSTANCE` is set (see [macOS jobs](#macos-jobs)); otherwise they are diagnosed from the log only and their fixes wait for a person. The guest is macOS 27.2 on xnulinux, not GitHub's macOS runner: a fix that passes there can still fail in CI, and CI on the fix decides. One guest at a time; a second macOS run waits for it, then falls back to the Linux sandbox.
- The VM-side helper cannot be updated with radoub's own key, which may only call the helper's verbs. Updating it needs another key on the VM.
- The sandbox network rules need root on the host. `deploy/provision.sh` installs them as a service that runs before the agent at every boot. They are not part of what CI checks, and the deploy scripts have not been run yet.
- The agent's user starts containers, so it is in the `docker` group, which is as good as root on that host. Nothing else should run as that user.
- A fix whose CI result never arrives keeps its earlier line in the ledger.
- An answered model probe shows that the provider takes the credential and answers, not that a full turn with tools works. If a turn still fails after that, the breaker opens again on the usual rules. An outage opened by rate limits (429), or any outage with `RADOUB_PROBE_MAX_TOKENS=0`, still needs a red run as the probe: with none, it stays open until one appears.

## License

Apache-2.0.
