#!/usr/bin/env bash
# Creates the sandbox network and the rules that keep it away from this host and from private
# address ranges. Run as root by radoub-firewall.service before the agent starts, at every boot:
# firewall rules do not survive a reboot by themselves. Idempotent.
#   radoub-firewall <network> <subnet>
set -euo pipefail
network="${1:?docker network name}"
subnet="${2:?subnet in CIDR form}"

# Containers on it reach the internet (tests install packages) but not each other.
docker network inspect "$network" >/dev/null 2>&1 ||
  docker network create --driver bridge --subnet "$subnet" -o com.docker.network.bridge.enable_icc=false "$network" >/dev/null

rule() { iptables -C "$@" 2>/dev/null || iptables -I "$@"; }
# Other machines, link-local (cloud metadata) and carrier-grade ranges.
for range in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10; do
  rule DOCKER-USER -s "$subnet" -d "$range" -j DROP
done
# Traffic to this host itself does not pass DOCKER-USER: block it on INPUT. DNS goes to Docker's
# embedded resolver, which is not affected.
rule INPUT -s "$subnet" -j DROP
# Fail loudly if a rule is missing: the agent must not start without them.
iptables -C INPUT -s "$subnet" -j DROP
iptables -C DOCKER-USER -s "$subnet" -d 10.0.0.0/8 -j DROP
