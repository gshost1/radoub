// CPU, memory, process and network limits for the Docker sandbox container.
//
// eve's Docker sandbox takes a network policy of all or nothing and sets no resource limits. The
// container runs code from the repository under investigation (the owner's own commits, but also
// whatever their dependencies do), so radoub bounds it right after eve creates it:
//   - `docker update` sets CPUs, memory (no extra swap) and a process count cap;
//   - when a sandbox network is configured, the container is moved from Docker's default bridge
//     to it. The deploy script creates that network without container-to-container traffic and
//     with firewall rules that block the host and private address ranges, so a test run can still
//     install packages from the internet but cannot reach services on the agent's machine.
// The limits are part of the container's configuration: they survive stop and restart.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

type Env = Record<string, string | undefined>;

export interface SandboxLimits {
  cpus: number;
  memoryMb: number;
  pids: number;
  /** A Docker network to move the container to, replacing the default bridge. */
  network?: string;
}

function number(env: Env, name: string, fallback: number, min: number, max: number, integer: boolean): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be a number from ${min} to ${max}.`);
  }
  return value;
}

export function sandboxLimits(env: Env = process.env): SandboxLimits {
  const network = env.RADOUB_SANDBOX_NETWORK?.trim() || undefined;
  if (network && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(network)) throw new Error("RADOUB_SANDBOX_NETWORK must be a Docker network name.");
  // Left on Docker's default bridge a container can reach the host and its private network. That
  // has to be asked for by name; forgetting the setting must not be enough.
  if (!network && env.RADOUB_SANDBOX_OPEN_NETWORK !== "1") {
    throw new Error("Set RADOUB_SANDBOX_NETWORK to the sandbox network (deploy/provision.sh creates it), or RADOUB_SANDBOX_OPEN_NETWORK=1 to accept the default bridge.");
  }
  return {
    cpus: number(env, "RADOUB_SANDBOX_CPUS", 2, 0.25, 64, false),
    memoryMb: number(env, "RADOUB_SANDBOX_MEMORY_MB", 4096, 256, 262_144, true),
    pids: number(env, "RADOUB_SANDBOX_PIDS", 1024, 64, 65_536, true),
    ...(network ? { network } : {}),
  };
}

/** Pure: the docker commands that apply `limits` to `container`, in order. */
export function limitCommands(container: string, limits: SandboxLimits): string[][] {
  if (!/^[0-9a-f]{12,64}$/.test(container)) throw new Error("Not a container id.");
  const commands = [
    [
      "update",
      "--cpus",
      String(limits.cpus),
      "--memory",
      `${limits.memoryMb}m`,
      // Equal to the memory limit: no swap on top of it.
      "--memory-swap",
      `${limits.memoryMb}m`,
      "--pids-limit",
      String(limits.pids),
      container,
    ],
  ];
  if (limits.network) {
    commands.push(["network", "connect", limits.network, container], ["network", "disconnect", "bridge", container]);
  }
  return commands;
}

/**
 * Applies the limits to the container a sandbox runs in. `hostname` is what the container reports
 * as its hostname, which Docker sets to the container's short id. Throws when a limit cannot be
 * applied: a sandbox without limits is not used.
 */
export async function applyLimits(hostname: string, limits: SandboxLimits): Promise<void> {
  const container = hostname.trim();
  for (const args of limitCommands(container, limits)) {
    try {
      await exec("docker", args, { timeout: 60_000 });
    } catch (error) {
      const text = String((error as { stderr?: string }).stderr ?? (error as Error).message);
      // Moving networks twice is fine: the selector can run again for the same container.
      if (args[0] === "network" && /already exists|is not connected/i.test(text)) continue;
      throw new Error(`Could not apply sandbox limits (docker ${args.slice(0, 2).join(" ")}): ${text.slice(0, 300)}`);
    }
  }
}
