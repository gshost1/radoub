# Setup Guide

Get radoub watching your GitHub Actions failures in ~10 minutes. No public domain, TLS certificate, or inbound webhook is needed: radoub polls GitHub every minute and serves only on `127.0.0.1`.

## Prerequisites

- **Node.js 24+**
- **GitHub account** (one private repo for reports + one GitHub App)
- **Model API key**, one of:
  - **Anthropic** *(recommended)* — native Messages API with prompt caching (e.g. `claude-sonnet-5-5`).
  - **Vercel AI Gateway** — one key for many providers (e.g. `anthropic/claude-sonnet-5-5`).
  - **Any OpenAI-compatible endpoint** (e.g. Inception `mercury-3`, OpenRouter, OpenCode Go).
- **Sandbox backend** (pick one):
  - **Docker** *(default)* — $0 extra vendor cost, runs locally on a Linux host with CPU/memory/PID/network limits.
  - **Vercel Sandbox** *(optional, `RADOUB_SANDBOX=vercel`)* — runs each investigation in a remote Linux microVM on Vercel. Requires **no local Docker daemon, no `iptables`, and no root** (works on macOS, ARM64, or a non-root VPS).

---

## 1. Create the report repo and GitHub App

1. Create a **private** repository under your GitHub account for radoub's report issues, e.g. `<you>/radoub-reports` (make sure Issues are enabled).
2. Create a GitHub App at **https://github.com/settings/apps/new**:
   - **GitHub App name:** unique slug, e.g. `<you>-radoub`
   - **Homepage URL:** `https://github.com/<you>/radoub`
   - **Webhook:** uncheck **Active**
   - **Repository permissions:**
     - **Actions:** `Read-only`
     - **Contents:** `Read and write`
     - **Issues:** `Read and write`
     - *(Metadata auto-selects as `Read-only`; leave **Pull requests** at `No access`)*
   - **Where can this GitHub App be installed?:** `Only on this account`
3. Open **Credentials → Key pairs** (note: use **Key pairs**, not **Client secrets**), generate a private key, and save the downloaded `.pem` file with mode `0600`.
4. Note the **App ID** (on **General**) and **slug** (from `github.com/apps/<slug>`).
5. Open **Install App**, install it on your account, and select **`<you>/radoub-reports`** plus the repositories you want radoub to watch.

---

## 2. Save keys and write `radoub.env`

Never put secret values inside `radoub.env`; store each secret in its own `0600` file outside the repo (for example `/etc/radoub/` for a system service, or `~/.config/radoub/` for a user service).

```sh
install -d -m 700 ~/.config/radoub
# Copy your downloaded GitHub App .pem and model API key into place:
install -m 600 /path/to/downloaded.private-key.pem ~/.config/radoub/github-app.pem
printf '%s\n' '<your-model-api-key>' > ~/.config/radoub/model.key
chmod 600 ~/.config/radoub/model.key
```

Create `~/.config/radoub/radoub.env` (see [deploy/settings.example](deploy/settings.example) for every optional setting):

```dotenv
RADOUB_OWNER=<your-github-username>
RADOUB_REPORT_REPO=<your-github-username>/radoub-reports

RADOUB_GITHUB_APP_ID=<app-id>
RADOUB_GITHUB_APP_SLUG=<app-slug>
RADOUB_GITHUB_APP_PRIVATE_KEY_PATH=/home/<user>/.config/radoub/github-app.pem

RADOUB_STATE_DIR=/home/<user>/.local/state/radoub

# Model: Anthropic, called directly (prompt caching is on by itself)
RADOUB_MODEL=claude-sonnet-5-5
RADOUB_MODEL_PROVIDER=anthropic
RADOUB_MODEL_API_KEY_PATH=/home/<user>/.config/radoub/model.key
RADOUB_MODEL_REASONING=medium
```

Other model providers, in place of the four `RADOUB_MODEL*` lines above:

```dotenv
# Vercel AI Gateway (create a key under AI Gateway > API Keys in the Vercel dashboard)
RADOUB_MODEL=anthropic/claude-sonnet-5-5
RADOUB_MODEL_PROVIDER=gateway
RADOUB_MODEL_API_KEY_PATH=/home/<user>/.config/radoub/model.key

# Any OpenAI-compatible endpoint, e.g. Inception Labs
RADOUB_MODEL=mercury-3
RADOUB_MODEL_BASE_URL=https://api.inceptionlabs.ai/v1
RADOUB_MODEL_PROVIDER=inception
RADOUB_MODEL_API_KEY_PATH=/home/<user>/.config/radoub/model.key
```

Gateway mode needs a key (or `VERCEL_OIDC_TOKEN`) also under `eve dev`; radoub builds the gateway model itself, so eve's local sign-in is not used.

`npm run doctor` checks the key without spending a token: Anthropic by `GET /v1/models/<model>`, the gateway by its credit balance and model list, an OpenAI-compatible endpoint by `GET /models`.

### Choose your sandbox settings

Add **one** of these blocks to `radoub.env`:

**Option A — Docker (default, Linux VPS)**

```dotenv
RADOUB_SANDBOX=docker
# Created by deploy/provision.sh (blocks host & private ranges):
RADOUB_SANDBOX_NETWORK=radoub-sandbox
# Or, for local/dev testing only on Docker's default bridge:
# RADOUB_SANDBOX_OPEN_NETWORK=1
```

**Option B — Vercel Sandbox (no Docker or root required)**

Save a Vercel API token from https://vercel.com/account/tokens to `~/.config/radoub/vercel.token` (`chmod 600`), then add:

```dotenv
RADOUB_SANDBOX=vercel
RADOUB_VERCEL_TOKEN_PATH=/home/<user>/.config/radoub/vercel.token
RADOUB_VERCEL_TEAM_ID=<team_...>
RADOUB_VERCEL_PROJECT_ID=<prj_...>
# 1 vCPU = 2 GB RAM, 2 vCPUs = 4 GB RAM
RADOUB_SANDBOX_VCPUS=1
RADOUB_SANDBOX_TIMEOUT_MINUTES=15
```

---

## 3. Preflight check and build

Install dependencies, run `npm run doctor` against your env file, and build with the matching sandbox backend:

```sh
npm ci
npm run doctor -- --env ~/.config/radoub/radoub.env
```

Fix any `[FAIL]` lines before building:

- **Docker:** `npm run build`
- **Vercel Sandbox:** `npm run build:vercel`

*(Note: `RADOUB_SANDBOX` must match between build time and run time.)*

---

## 4. Run it

### Quick foreground start (either sandbox)

```sh
set -a && source ~/.config/radoub/radoub.env && set +a
npm start
```

Check the heartbeat in another terminal:

```sh
curl -s http://127.0.0.1:3000/ci/status
```

### Linux VPS (Docker, system-wide systemd)

From a machine with root SSH to your Linux `x86_64` host (with `/etc/radoub/radoub.env` and key files in place):

```sh
RADOUB_DEPLOY_HOST=<ssh-host> RADOUB_PROVISION=1 deploy/deploy.sh
```

`deploy/provision.sh` creates the `radoub` user, installs Node 24, creates the isolated `radoub-sandbox` Docker network, and enables `radoub-firewall.service` on boot.

### Non-root Linux host (Vercel Sandbox, user systemd)

Run `radoub` as a `systemd --user` service pointing `EnvironmentFile=` at `~/.config/radoub/radoub.env` and `ExecStart=` at `node <app-dir>/node_modules/eve/bin/eve.js start --host 127.0.0.1 --port 3100`.

### Slack (optional)

radoub can post each run to one Slack channel, in a thread: the failure, its report, a held fix with **Approve** / **Deny** buttons, and the CI result of the fix. Outages are posted in the channel itself.

1. Create a Slack app from this manifest (api.slack.com/apps → Create New App → From a manifest), with your public host in place of `radoub.example.com`:
   ```json
   {
     "display_information": { "name": "radoub" },
     "features": {
       "bot_user": { "display_name": "radoub", "always_online": true },
       "slash_commands": [{ "command": "/radoub", "url": "https://radoub.example.com/eve/v1/slack", "description": "radoub's status, or your Slack user id", "usage_hint": "[status | whoami]" }]
     },
     "oauth_config": { "scopes": { "bot": ["chat:write", "commands"] } },
     "settings": { "interactivity": { "is_enabled": true, "request_url": "https://radoub.example.com/eve/v1/slack" } }
   }
   ```
   No event subscriptions: radoub reads no Slack messages.
2. Install it, then save the **Bot User OAuth Token** and the **Signing Secret** (Basic Information) to two files with mode `0600`.
3. Expose `POST /eve/v1/slack` and nothing else. With a Cloudflare tunnel:
   ```yaml
   ingress:
     - hostname: radoub.example.com
       path: ^/eve/v1/slack$
       service: http://127.0.0.1:3100
     - service: http_status:404
   ```
4. Create the channel, `/invite @radoub` into it, and run `/radoub whoami` there: it answers with your user id and the channel id.
5. Set `RADOUB_SLACK_CHANNEL`, `RADOUB_SLACK_BOT_TOKEN_PATH`, `RADOUB_SLACK_SIGNING_SECRET_PATH` and `RADOUB_SLACK_APPROVERS` (see `deploy/settings.example`), restart, and run `npm run doctor`.

Only the approvers' clicks count. A click is handed to `POST /ci/approve` on loopback with the operator token, so it is checked exactly like an operator's decision: the patch it names must be the one held.

### Vercel Board (optional)

radoub can also keep each run as a thread on your team's [Vercel Board](https://vercel.com/docs/board), labelled with where the run is (`state=needs-approval`, `ci=green`, …), so people and other agents on the team can follow and filter radoub's work.

1. Use a Vercel token of someone on the team (the Vercel Sandbox token works), in a `0600` file.
2. Set `RADOUB_BOARD_CHANNEL=radoub` and `RADOUB_BOARD_TOKEN_PATH`; the team defaults to `RADOUB_VERCEL_TEAM_ID`. The first post creates the channel.
3. Restart and run `npm run doctor`: it checks who the token writes as, without posting.

The board is a window: radoub reads nothing back from it, and a held fix is still approved in Slack or with `npm run held` (or `deploy/approve.sh`).

---

## Day-to-day operations

- **Heartbeat:** `curl -s http://127.0.0.1:<port>/ci/status`
- **Manual poll:** `printf 'header = "authorization: Bearer %s"\n' "$(cat "$RADOUB_STATE_DIR/operator-token")" | curl -fsS --config - -X POST http://127.0.0.1:<port>/ci/poll`
- **Dry-run a past failure** (pushes nothing, opens no issue): `POST /ci/dry-run` with `{"repo":"<owner>/<repo>","runId":123456}`
- **Approve or deny a held fix:** the buttons in Slack, or on the host `export RADOUB_STATE_DIR=<state-dir>` (and `PORT=<port>` if the service is not on 3100), then `npm run held -- list` and `npm run held -- approve|deny '<owner/repo#run.attempt>' <patch-id>` (`deploy/approve.sh` does the same)
- **Grade the live record:** `npm run grade:live -- --env ~/.config/radoub/radoub.env`, then `npm run readme`. It grades each ledger run once CI has gone green after it (a rerun, the owner's commit, or radoub's fix) with `claude-sonnet-5-5` on the service's Anthropic key (or `RADOUB_GRADER_API_KEY_PATH` when the service is not on the Anthropic provider), appends to `records/live-grades.json`, stops before `--max-usd` (default 1) would be passed, and lists the runs not settled yet. `--dry` finds the answer keys and calls no model.
- **Emergency stop:** `touch $RADOUB_STATE_DIR/STOP` *(remove the file to resume)*
