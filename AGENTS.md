# AGENTS.md

radoub is an unattended agent, built on [eve](https://eve.dev), that fixes its owner's red CI runs: it reruns the failing test in a sandbox, pushes a fix commit to the failing branch and writes one report issue per run. The fault kit next to it checks that this holds when things break (kill -9, provider down, duplicate events).

## Layout

- `agent/agent.ts`: the eve agent (model, tools, sandbox). `agent/instructions.md`: what the model is told.
- `agent/channels/`: `ci.ts` (the `/ci/*` operator routes and the run lifecycle events), `slack.ts` (Approve/Deny buttons, `/radoub`).
- `agent/schedules/`: the every-minute poll, the daily sandbox cleanup.
- `agent/tools/`: what the model can call (`get_failure`, `checkout_commit`, `propose_fix`, `push_fix`, `record_ci_result`, `rerun_failed_jobs`, `write_report`).
- `agent/lib/`, by job:
  - intake and poll: `poll`, `intake`, `filter` (scope), `history`, `ci-wait`, `rerun`, `logs`, `github`, `git`, `config`
  - sandbox: `sandbox-router`, `sandbox-local` (stub, tests only), `sandbox-vercel`, `sandbox-xnu` (macOS), `sandbox-limits`
  - model: `model`, `provider`, `outage` (breaker), `probe`, `observe`, `prices`
  - guards and bookkeeping: `guards`, `lifecycle`, `ledger`, `state`, `run-lock`, `serial`, `decide` (held-fix decisions), `operator` (token)
  - reporting: `report`, `reports`, `notify`, `slack`, `board`
- `faultkit/`: mock model, fake GitHub/Slack/GCP, scenarios (`faultkit/radoub/scenarios.ts`).
- `test/`: unit tests (`node --test`). `scripts/`: doctor, README generator, `held` CLI. `deploy/`: units, settings template.

## Commands

| Command | When |
|---|---|
| `npm test` | Every change. |
| `npm run typecheck` | Every change. |
| `npm run readme:check` | Every change; fails if a generated README table is stale. `npm run readme` regenerates them. |
| `npm run build:stub` then `npm run faultkit` | After any change under `agent/` (the kit runs the built server). Every run rewrites `faultkit/results.json`; commit it only from a full run (then `npm run readme`), never from `-- --only <name>`. |
| `npm run doctor -- --env <settings file>` | Before starting or deploying: checks settings, key modes, GitHub App, model, sandbox. Spends no tokens. |
| `npm run build` / `npm run build:vercel` | Docker sandbox / Vercel Sandbox build. `RADOUB_SANDBOX` must be the same at build time and run time. |
| `npm run held -- list\|approve\|deny` | Decide a held fix on the agent host without Slack (see README). |

CI runs typecheck, test, readme:check, build:stub + faultkit, build:vercel and build.

## Hard rules (enforced in code; keep them)

- Only the owner's own runs: actor and triggering actor are the owner, the head commit is in the same repo, no forks (`lib/filter.ts`).
- One fix commit at a time, as a fast-forward to the failing branch; at most two fixes per run and three a day per branch. Never the default branch, a tag, `.github/`, or a force-push (`tools/push_fix.ts`, `lib/guards.ts`).
- Never push the same fix twice: each push carries a `Radoub-Fix:` marker, and a push that landed but was not recorded is found on the remote and adopted, not repeated (`lib/git.ts`).
- Every run ends in exactly one report; if the model can't write it, the host does (`lib/lifecycle.ts`). The fault kit checks both invariants in every scenario.
- A fix that weakens a test or wasn't verified waits for a person, who approves one exact patch hash. Slack, `npm run held` and `deploy/approve.sh` all go through `POST /ci/approve` (`lib/decide.ts`): loopback only, operator token, one answer per held fix.
- No pull requests, no comments outside its own reports, no secrets in output. The sandbox has no credentials.
- This repo is public: no hostnames, IPs, environment IDs or private repo names in files.
