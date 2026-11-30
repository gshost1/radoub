# radoub

For layout, commands and the hard rules, read [AGENTS.md](AGENTS.md). This file adds only how merging and deploying work here.

## Merging
Agents on the VPS don't merge PRs (a managed policy blocks `gh pr merge` there). Open the PR, then hand it to the merge host with T3 `delegate_task` (its environment ID is in the untracked `CLAUDE.local.md`). The agent there checks the gates before a squash merge: CI green on the head SHA, code review done and its findings fixed, not a draft, rebased on main. Then it deletes the branch.

## Deploying
Only when the owner says so. The live service is the user unit `radoub.service` on the VPS (loopback port 3100). Its app directory `~/.local/share/radoub/app` is a `git archive` of main, not a checkout; `.deployed-sha` in it names the commit. Settings: `~/.config/radoub/radoub.env`; state: `~/.local/state/radoub`.

1. `curl -s 127.0.0.1:3100/ci/status`: wait until `inFlight` is 0.
2. Build next to the live app: `git archive HEAD | tar -x -C ~/.local/share/radoub/app.new`, then in it `npm ci` and `npm run build:vercel` (`RADOUB_SANDBOX` must match at build and run time). Write the short SHA to `.deployed-sha`.
3. From `app.new`: `npm run doctor -- --env ~/.config/radoub/radoub.env`. Stop on any failure.
4. Back up a settings file before you change it (`radoub.env.bak-<what>-<date>`).
5. Swap: `systemctl --user stop radoub.service`, `mv app app.bak-<date>`, `mv app.new app`, `systemctl --user start radoub.service`.
6. Check: the service is active and `/ci/status` shows `ok: true` with a fresh `lastPollAt`.

Rollback: stop, move the backup app (and the matching settings backup) back, start.
