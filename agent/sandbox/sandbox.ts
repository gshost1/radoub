// One sandbox per failed run. Only the owner's own commits ever reach it (see lib/filter.ts).
//
// RADOUB_SANDBOX picks the provider, at build time and at run time (the two must match):
//   docker      (default) a container built from ./Dockerfile
//   local-stub  host processes in a temp directory, NO isolation; tests and the fault kit only.
//               Refused unless RADOUB_TEST_MODE=1.
import { defineSandbox } from "eve/sandbox";
import { DockerSandbox } from "eve/sandbox/docker";

import { testMode } from "../lib/config.ts";
import { LocalStubSandbox } from "../lib/sandbox-local.ts";

const kind = process.env.RADOUB_SANDBOX?.trim() || "docker";
if (kind !== "docker" && kind !== "local-stub") {
  throw new Error("RADOUB_SANDBOX must be docker or local-stub.");
}
if (kind === "local-stub" && !testMode()) {
  throw new Error("RADOUB_SANDBOX=local-stub isolates nothing and needs RADOUB_TEST_MODE=1. Never set either in production.");
}

export const environment = kind === "local-stub" ? LocalStubSandbox.environment({}) : DockerSandbox.dockerfile();

// The network stays open so tests can install dependencies.
export default defineSandbox(() =>
  kind === "local-stub"
    ? (environment as ReturnType<typeof LocalStubSandbox.environment>).open()
    : (environment as ReturnType<typeof DockerSandbox.dockerfile>).open({ networkPolicy: "allow-all" }),
);
