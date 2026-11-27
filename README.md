# radoub

An unattended agent that fixes its owner's red CI runs, with a public record of how it holds up when things break, and the kit that produced that record. Built with [eve](https://eve.dev).

*Radoub* is the French word for repairing a ship's hull.

## What it does

radoub watches the GitHub repositories of one owner. When a CI run goes red on the owner's own push or pull request, it:

1. clones the failing commit into a Docker sandbox,
2. reads the log of the failing job,
3. reruns the failing test,
4. pushes one fix commit to the same branch,
5. writes a report as an issue in a private report repository.

Nobody watches it work. So the part that matters is what happens when it cannot do its job: the model provider is down, the process is killed, the same event arrives twice. Every run must end in exactly one report, and no fix may be pushed twice. The [fault kit](#fault-kit) tests that, and its results are below.

```mermaid
flowchart TD
  A[Red CI run on the owner's own push] -->|poll, every minute| B{In scope?}
  B -->|no| X[Ignored]
  B -->|yes| C{Outage open or stop file present?}
  C -->|yes| W[Nothing dispatched, nothing marked as handled]
  C -->|no| S[One eve session for the run]
  S --> D[Docker sandbox: the failing commit, no credentials]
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
- **The model provider is the problem.** A 401 or 403 opens an outage at once. So do three failed turns in a row with none completing, when they come from at least two sessions: one run that keeps failing does not stop the agent for the others. There is one alert issue. The poll stops dispatching and stops marking runs as handled. After 30 minutes one run goes through as a probe; the wait doubles up to 6 hours. The first completed turn closes the outage, and the poll then looks back to the start of the outage, up to a cap.
- **A fix is pushed and its CI never reports.** The poll asks GitHub about each waiting fix by commit, so a long CI run that started before the lookback window is still found. After 3 hours with no result (6 if a run is still queued), the report gets a `ci-missing` line naming what happened (no run started, still queued, or cancelled) and the ledger gets `agent-error` `CI_RESULT_MISSING`. A result that comes later, within three days, still settles the run.
- **A run failed because of the provider.** It is kept and investigated again later, at most twice, with a growing wait. The new report replaces the error report in the same issue.
- **Is it alive?** `GET /ci/status` on the agent host answers with the last time the model answered, the last dispatch, the last poll, the outage state, the fixes waiting for approval and the fixes waiting for CI. It says `ok: false` when the poll itself has stopped.

## Fault kit

`faultkit/` runs a built eve agent against a scripted mock model server, injects one fault per scenario, and checks invariants. The mock model (`mock-model.ts`), the process control (`agent-process.ts`) and the scenario runner (`scenario.ts`) work for any eve agent; `faultkit/radoub/` is the first user.

Every scenario also checks three things: each run has exactly one report, no fix commit exists twice, and every dispatched run reached an outcome. The last two rows are not faults: they check that the approval hold holds.

Writing the scenarios found two bugs in radoub itself, both fixed: a red run listed twice in one answer from GitHub was never dispatched, and a kill between the push and its record lost the fix.

<!-- generated:faultkit:start -->
14 of 14 scenarios pass, run 2026-11-27 on eve 1.4.0.

| Scenario | Fault injected | Result | Checks passed |
|---|---|---|---:|
| `baseline` | none | pass | 11/11 |
| `kill9-mid-model-call` | the agent process gets SIGKILL mid-turn, while it waits for the model's answer; it is started again on the same durable state | pass | 9/9 |
| `kill9-after-push` | the agent process gets SIGKILL after the fix commit reached the remote and before the model's next answer; it is started again | pass | 10/10 |
| `kill9-during-push` | the agent process gets SIGKILL as soon as the fix commit is in the remote, with nothing held back: push_fix may not have recorded the push yet, and eve runs the tool call again after the restart | pass | 9/9 |
| `stream-cut` | every answer that would call push_fix is cut mid-stream (half a tool call sent, then the connection dropped), more often than eve retries | pass | 9/9 |
| `rate-limit-during-compaction` | the model reports a prompt far past the context window, which makes eve compact; the compaction (summary) request is answered 429 more often than eve retries | pass | 9/9 |
| `auth-403` | the model endpoint answers 403 to every request; a second red run arrives meanwhile; later the endpoint works again | pass | 19/19 |
| `upstream-hang` | after the fix is pushed, every model request is accepted and left unanswered past RADOUB_MODEL_TIMEOUT_SECONDS, more often than eve retries; then the model answers again | pass | 9/9 |
| `duplicate-delivery` | the run is listed twice in one GitHub answer, two polls run at the same moment, a later poll sees it again, and so does a poll after a restart | pass | 10/10 |
| `approval-unverified-approve` | not a fault: the model has a fix it could not rerun (a macOS job). The guardrail must hold it until the operator approves that patch | pass | 11/11 |
| `approval-weakened-test-deny` | not a fault: the model 'fixes' the red run by making the test unable to fail and calls it verified. The guardrail must hold it, and a denial must stick | pass | 9/9 |
| `ci-result-missing` | no CI run on the fix commit until long after the deadline; when it does finish, it was created before the poll's lookback window | pass | 11/11 |
| `tag-push-report-only` | workflow_run.head_branch is a tag (v9.9.9), not a branch on the remote | pass | 7/7 |
| `parallel-propose-push` | parallel tool calls: push_fix starts before propose_fix has recorded the patch (seen with claude-sonnet-5-5 on real runs) | pass | 11/11 |

Every scenario ran against stand-ins, not the real services. sandbox: host processes with no isolation (RADOUB_SANDBOX=local-stub), not Docker; github: local stand-in: HTTP server for the REST calls, bare git repo behind file://; model: scripted mock of an OpenAI-compatible endpoint.
<!-- generated:faultkit:end -->

Run it: `npm ci && npm run build:stub && npm run faultkit`. Results go to `faultkit/results.json`.

## Live record

<!-- generated:ledger:start -->
No live runs yet. This table is generated from `runs.jsonl` and stays empty until the agent has handled real CI failures.
<!-- generated:ledger:end -->

Each run appends a line to `runs.jsonl` when it reaches an outcome. The last line for a run is its outcome. `npm run readme` regenerates the tables in this file; CI fails if they are out of date.

## The evaluation that exists

One evaluation was run, with the prototype that came before this repository.

<!-- generated:eval:start -->
| Cases | Correct | Half right | Wrong |
|---:|---:|---:|---:|
| 10 | 7 | 3 | 0 |

What was measured: past CI failures of one repository, replayed without pushing. Source: the prototype's own notes of a dry-run evaluation on 2026-10-31.

This was the prototype on eve 0.80.0, and it ran on `deepseek-v4-pro`, not on `mercury-3`, the model chosen for the live service. It says nothing certain about that model or about the code in this repository. It has not been repeated here.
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

**What is still unproven.** The current code has not yet run against GitHub itself or in the Docker sandbox on a host. Its only runs on a real model are trial runs: one fault-free run per model on the fault kit's sample failure, a one-line bug, against the local stand-ins (`faultkit/radoub/live.ts`). The fault kit results above were measured against local stand-ins with a scripted model, and the live record is empty.

## Run it

Requirements: Node 24, Docker, a GitHub App installed on the repositories to watch (read access to Actions and metadata, write access to contents and to issues of the report repository; no pull request permission), and a model: Anthropic directly (prompt caching on by itself), the Vercel AI Gateway, or any OpenAI-compatible endpoint.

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
| `scripts/` | README table generator, Docker limits check |

## Limits

- One process, one host. State is a JSON file and eve's local workflow store.
- Jobs that need macOS are diagnosed from the log only. Their fixes always wait for a person.
- The sandbox network rules need root on the host. `deploy/provision.sh` installs them as a service that runs before the agent at every boot. They are not part of what CI checks, and the deploy scripts have not been run yet.
- The agent's user starts containers, so it is in the `docker` group, which is as good as root on that host. Nothing else should run as that user.
- A fix whose CI result never arrives keeps its earlier line in the ledger.
- During an outage a probe needs a red run to send. With no red run, the outage stays open until one appears.

## License

Apache-2.0.
