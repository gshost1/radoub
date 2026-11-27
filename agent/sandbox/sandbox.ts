// One sandbox per failed run. Only the owner's own commits ever reach it (see lib/filter.ts).
//
// RADOUB_SANDBOX picks the provider, at build time and at run time (the two must match):
//   docker      (default) a container built from ./Dockerfile, with CPU, memory, process and
//               network limits applied right after it is created (see lib/sandbox-limits.ts)
//   vercel      a remote Linux microVM on Vercel Sandbox (see lib/sandbox-vercel.ts); requires no
//               local Docker daemon or host firewall rules
//   local-stub  host processes in a temp directory, NO isolation; tests and the fault kit only.
//               Refused unless RADOUB_TEST_MODE=1.
import { readFileSync } from "node:fs";

import { defineSandbox } from "eve/sandbox";
import { DockerSandbox } from "eve/sandbox/docker";
import { VercelSandbox } from "eve/sandbox/vercel";

import { applyLimits, sandboxLimits } from "../lib/sandbox-limits.ts";
import { LocalStubSandbox } from "../lib/sandbox-local.ts";
import { parseVercelSandboxConfig, resolveSandboxKind } from "../lib/sandbox-vercel.ts";

const kind = resolveSandboxKind(process.env);

// Bounded by `timeout`: a stuck command here must not hold the session's start.
const VERCEL_BOOTSTRAP = `timeout 20 sh -c '${[
  'command -v python >/dev/null || sudo -n ln -sf "$(command -v python3)" /usr/local/bin/python',
  'command -v pip >/dev/null || sudo -n ln -sf "$(command -v pip3)" /usr/local/bin/pip',
].join("; ")}'`;
const vercel = kind === "vercel" ? parseVercelSandboxConfig(process.env, (path) => readFileSync(path, "utf8")) : undefined;

export const environment =
  kind === "local-stub"
    ? LocalStubSandbox.environment({})
    : kind === "vercel"
      ? VercelSandbox.environment(vercel!.environment)
      : DockerSandbox.dockerfile();

export default defineSandbox(async () => {
  if (kind === "local-stub") return (environment as ReturnType<typeof LocalStubSandbox.environment>).open();
  if (kind === "vercel") {
    const sandbox = await (environment as ReturnType<typeof VercelSandbox.environment>).open(vercel!.open);
    // The image has python3 and pip3 but no `python` or `pip`; a model that tries those first
    // concludes Python tooling is missing. Best effort: a failure here leaves the sandbox usable.
    await Promise.resolve(sandbox.run({ command: VERCEL_BOOTSTRAP })).catch(() => undefined);
    return sandbox;
  }
  // The network stays open so tests can install dependencies; the limits narrow where it reaches.
  const sandbox = await (environment as ReturnType<typeof DockerSandbox.dockerfile>).open({ networkPolicy: "allow-all" });
  const hostname = await sandbox.run({ command: "cat /etc/hostname" });
  if (hostname.exitCode !== 0) throw new Error(`Could not identify the sandbox container: ${hostname.stderr.slice(0, 300)}`);
  await applyLimits(hostname.stdout, sandboxLimits());
  return sandbox;
});
