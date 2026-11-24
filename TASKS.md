# Tasks

Status of the radoub build. v1 = A to F, H, I done, G as far as it gets (due Sun Nov 29). Final Dec 8.

## A. Repo
- [x] `git init`, private `gshost1/radoub`
- [x] LICENSE Apache-2.0 (flag for George)
- [x] CI on GitHub-hosted runners: typecheck, unit tests, build
- [ ] `main` ruleset, if the plan allows

## B. Port to eve 1.4.0
- [x] Copy agent from vps-ci (no history), pin eve 1.4.0
- [x] All host-specific values read from the environment
- [ ] Tests green, `eve build` OK
- [ ] Re-test vps-ci's eve workarounds; drop the ones eve fixed

## C. No run may vanish
- [ ] Host-written `agent-error` report on terminal session/turn failure or exhausted retries
- [ ] Outage breaker (auth failure or repeated failures; probe with backoff; lookback extends)
- [ ] Heartbeat on the status route
- [ ] Unit tests as pure logic

## D. Model provider
- [x] Provider, base URL, model, extra headers from config
- [ ] OpenCode Go: session header and thinking parameter fixed per docs
- [ ] Request-shape test against a local fake OpenAI-compatible server

## E. Fault kit
- [ ] Scripted mock model server and runner, usable against any eve agent
- [ ] kill -9 mid-turn, then restart
- [ ] Stream cut mid-response
- [ ] 429 during compaction
- [ ] 401/403 from the provider
- [ ] Upstream hang past the timeout
- [ ] Same red run delivered twice
- [ ] Machine-readable result per scenario, stubs marked

## F. Ledger
- [ ] `runs.jsonl`, one line per run, fixed outcome set
- [ ] Script generates README tables from ledger and fault-kit results

## G. Guardrails
- [ ] Hold weakened-test diffs and unverified fixes for approval
- [ ] Attempt cap per branch
- [ ] Sandbox CPU, memory and network limits
- [ ] Kill-switch file

## H. README
- [ ] README with generated tables

## I. Security
- [ ] `/security-review`, findings fixed
- [ ] Secret, hostname and IP scan of tree and history

## Found

- eve 1.4.0 needs `ai` `^7.0.172`, published Nov 13. No release that satisfies it is two weeks old
  yet. Pinned `ai` 7.0.172 and `@ai-sdk/openai-compatible` 3.0.92 (same day), the oldest that work.
- `eve build` needs a Docker daemon for the Docker sandbox. Not available to the build user here, so
  local builds use `RADOUB_SANDBOX=local-stub`; CI on GitHub runs the real Docker build.
- The settings template is `deploy/settings.example` (a local permission rule blocks `.env*` names).
