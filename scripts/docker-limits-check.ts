// Checks on a real Docker daemon that the sandbox limits end up on the container. Run in CI,
// where Docker is available: `node --experimental-strip-types scripts/docker-limits-check.ts`.
// Exits 0 with a note when no Docker daemon is reachable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { applyLimits } from "../agent/lib/sandbox-limits.ts";

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

try {
  docker("version", "--format", "{{.Server.Version}}");
} catch {
  console.log("docker-limits-check: no Docker daemon reachable, skipped");
  process.exit(0);
}

const network = `radoub-check-${process.pid}`;
const id = docker("run", "-d", "busybox:1.36.1", "sleep", "300");
docker("network", "create", network);
try {
  // The agent learns the container from inside it, through its hostname.
  const hostname = docker("exec", id, "cat", "/etc/hostname");
  await applyLimits(hostname, { cpus: 1.5, memoryMb: 512, pids: 128, network });
  // Applying twice must be harmless: the sandbox selector can run again for the same container.
  await applyLimits(hostname, { cpus: 1.5, memoryMb: 512, pids: 128, network });
  const host = JSON.parse(docker("inspect", "--format", "{{json .HostConfig}}", id)) as Record<string, number>;
  assert.equal(host.NanoCpus, 1_500_000_000, "cpus");
  assert.equal(host.Memory, 512 * 1024 * 1024, "memory");
  assert.equal(host.MemorySwap, 512 * 1024 * 1024, "no swap on top of memory");
  assert.equal(host.PidsLimit, 128, "pids");
  const networks = Object.keys(JSON.parse(docker("inspect", "--format", "{{json .NetworkSettings.Networks}}", id)) as object);
  assert.deepEqual(networks, [network], "moved off the default bridge");
  // The process cap holds: far more than 128 sleeps cannot all start.
  const started = docker("exec", id, "sh", "-c", "n=0; for i in $(seq 1 400); do sleep 30 & n=$((n+1)); done 2>/dev/null; echo $(ls /proc | grep -c '^[0-9]')");
  assert.ok(Number(started) <= 140, `process count ${started} stays near the cap`);
  await assert.rejects(applyLimits("not-a-container", { cpus: 1, memoryMb: 256, pids: 64 }), /container id/);
  console.log("docker-limits-check: ok", JSON.stringify({ NanoCpus: host.NanoCpus, Memory: host.Memory, PidsLimit: host.PidsLimit, networks }));
} finally {
  try {
    docker("rm", "-f", id);
    docker("network", "rm", network);
  } catch {
    // best effort
  }
}
