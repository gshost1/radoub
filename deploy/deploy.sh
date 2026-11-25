#!/usr/bin/env bash
# Ship this checkout to the agent host, build it there as the agent user, restart the service and
# check that it answers. One command; run it from a machine with root ssh to the host.
#   RADOUB_DEPLOY_HOST=<ssh host> deploy/deploy.sh
# Optional, with the defaults provision.sh uses: RADOUB_USER, RADOUB_APP_DIR, RADOUB_STATE_DIR,
# RADOUB_CONFIG_DIR, RADOUB_PORT (default 3100).
# First deploy only: add RADOUB_PROVISION=1 to run deploy/provision.sh on the host first.
set -euo pipefail
cd "$(dirname "$0")/.."
host="${RADOUB_DEPLOY_HOST:?set RADOUB_DEPLOY_HOST to the ssh host of the agent machine}"
user="${RADOUB_USER:-radoub}"
app="${RADOUB_APP_DIR:-/opt/radoub}"
state="${RADOUB_STATE_DIR:-/var/lib/radoub}"
config="${RADOUB_CONFIG_DIR:-/etc/radoub}"
port="${RADOUB_PORT:-3100}"

ssh "$host" "mkdir -p '$app'"
rsync -az --delete --exclude node_modules --exclude .eve --exclude .output --exclude .git --exclude state \
  ./ "$host:$app/"

ssh "$host" "RADOUB_USER='$user' RADOUB_APP_DIR='$app' RADOUB_STATE_DIR='$state' RADOUB_CONFIG_DIR='$config' PORT='$port' PROVISION='${RADOUB_PROVISION:-0}' bash -s" <<'REMOTE'
set -euo pipefail
if [ "$PROVISION" = 1 ]; then bash "$RADOUB_APP_DIR/deploy/provision.sh"; fi
test -f "$RADOUB_CONFIG_DIR/radoub.env" || { echo "missing $RADOUB_CONFIG_DIR/radoub.env (see deploy/settings.example)"; exit 1; }
chown -R "$RADOUB_USER:$RADOUB_USER" "$RADOUB_APP_DIR"
cd "$RADOUB_APP_DIR"
as_agent() { sudo -u "$RADOUB_USER" -H env PATH=/opt/node/bin:/usr/bin:/bin HOME="$RADOUB_STATE_DIR" "$@"; }
as_agent npm ci --no-audit --no-fund
# The build prepares the sandbox image, so it needs Docker and the same RADOUB_SANDBOX as at run time.
as_agent npx eve build >"$RADOUB_STATE_DIR/build.log" 2>&1 || { tail -40 "$RADOUB_STATE_DIR/build.log"; exit 1; }
sed -e "s|@USER@|$RADOUB_USER|g" -e "s|@APP_DIR@|$RADOUB_APP_DIR|g" -e "s|@STATE_DIR@|$RADOUB_STATE_DIR|g" \
    -e "s|@CONFIG_DIR@|$RADOUB_CONFIG_DIR|g" -e "s|@PORT@|$PORT|g" deploy/radoub.service.in >/etc/systemd/system/radoub.service
systemctl daemon-reload
systemctl enable radoub >/dev/null
systemctl restart radoub
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/eve/v1/health" >/dev/null 2>&1; then break; fi
  sleep 1
done
systemctl is-active radoub
curl -fsS "http://127.0.0.1:$PORT/ci/status"; echo
REMOTE
