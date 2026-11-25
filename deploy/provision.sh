#!/usr/bin/env bash
# One-time host setup. Run as root on the agent host, from the app directory. Idempotent.
# Reads its choices from the environment; nothing about a particular host is written here.
#   RADOUB_USER         system user that runs the agent   (default: radoub)
#   RADOUB_APP_DIR      where the app is deployed          (default: /opt/radoub)
#   RADOUB_STATE_DIR    state, ledger, work trees          (default: /var/lib/radoub)
#   RADOUB_CONFIG_DIR   settings file and key files        (default: /etc/radoub)
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=versions.env
source ./versions.env

user="${RADOUB_USER:-radoub}"
app="${RADOUB_APP_DIR:-/opt/radoub}"
state="${RADOUB_STATE_DIR:-/var/lib/radoub}"
config="${RADOUB_CONFIG_DIR:-/etc/radoub}"
network="${RADOUB_SANDBOX_NETWORK:-radoub-sandbox}"
subnet="${RADOUB_SANDBOX_SUBNET:-172.31.250.0/24}"

log() { printf '== %s\n' "$*"; }
fetch() { curl -fsSL --retry 3 -o "$2" "$1"; }

log "user $user"
id "$user" >/dev/null 2>&1 || useradd --system --create-home --home-dir "$state" --shell /usr/sbin/nologin "$user"
# The agent starts sandbox containers. Membership in the docker group is root-equivalent on this
# host: nothing else should run as this user.
usermod -aG docker "$user"

log "directories"
install -d -m 700 -o "$user" -g "$user" "$state"
install -d -m 750 -o root -g "$user" "$config"
install -d -o "$user" -g "$user" "$app" "$app/.eve"
for f in "$config"/*; do [ -f "$f" ] && chown "$user:$user" "$f" && chmod 600 "$f"; done

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
log "node $NODE_VERSION"
if [ "$(/opt/node/bin/node --version 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  tarball="node-$NODE_VERSION-linux-x64.tar.xz"
  fetch "https://nodejs.org/dist/$NODE_VERSION/$tarball" "$TMP/$tarball"
  fetch "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" "$TMP/SHASUMS256.txt"
  (cd "$TMP" && grep " $tarball\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf /opt/node && mkdir -p /opt/node
  tar -xJf "$TMP/$tarball" -C /opt/node --strip-components=1
fi

# The sandbox network: containers on it reach the internet (tests install packages) but not each
# other, not this host, and not private or link-local ranges (other machines, cloud metadata).
log "sandbox network $network ($subnet)"
docker network inspect "$network" >/dev/null 2>&1 ||
  docker network create --driver bridge --subnet "$subnet" -o com.docker.network.bridge.enable_icc=false "$network" >/dev/null
rule() { iptables -C "$@" 2>/dev/null || iptables -I "$@"; }
for range in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10; do
  rule DOCKER-USER -s "$subnet" -d "$range" -j DROP
done
# Traffic to the host itself does not pass DOCKER-USER: block it on INPUT. DNS goes to Docker's
# embedded resolver, which is not affected.
rule INPUT -s "$subnet" -j DROP
echo "   Rules are in place now. Persist them across reboots with the host's own firewall tooling."

log "done. Next: put the settings file at $config/radoub.env (see deploy/settings.example), then deploy."
