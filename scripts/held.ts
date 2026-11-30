// Held fixes, from a shell on the agent host: what the Slack Approve/Deny buttons do, without Slack.
//
//   npm run held -- list
//   npm run held -- approve '<owner/repo#run.attempt>' <patch> [--note "for the model"]
//   npm run held -- deny    '<owner/repo#run.attempt>' <patch> [--note "why"]
//
// It talks to the running service on 127.0.0.1 (PORT or RADOUB_PORT, default 3100) and sends the operator token
// from <RADOUB_STATE_DIR>/operator-token, so only a user who can read that file can decide. The
// decision goes through POST /ci/approve, the same route and checks as a Slack click: the patch
// must be the held one, and a held fix takes one answer. Never prints the token.
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { stateDir } from "../agent/lib/config.ts";
import { operatorUrl, postDecision } from "../agent/lib/decide.ts";
import { nonEmpty, parseEnvFile } from "./doctor.ts";

type Env = Record<string, string | undefined>;

export interface HeldDeps {
  env: Env;
  fetch: typeof fetch;
  readToken: (env: Env) => string;
  out: (line: string) => void;
  err: (line: string) => void;
  user: () => string;
}

const DEFAULT_PORT = "3100";
const USAGE = "Usage: npm run held -- list | approve <run> <patch> [--note text] | deny <run> <patch> [--note text]  [--env <settings file>]";

export function readOperatorToken(env: Env): string {
  return readFileSync(join(stateDir(env), "operator-token"), "utf8").trim();
}

interface HeldEntry {
  run: string;
  since: string;
  patch: string | null;
  reasons: string[];
}

export async function held(argv: string[], deps: HeldDeps): Promise<number> {
  const args = [...argv];
  let note: string | undefined;
  const env: Env = { ...deps.env };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--note" || args[i] === "--env") {
      const value = args[i + 1];
      if (value === undefined) {
        deps.err(USAGE);
        return 2;
      }
      if (args[i] === "--note") note = value;
      else Object.assign(env, nonEmpty(parseEnvFile(readFileSync(resolve(value), "utf8"))));
      args.splice(i, 2);
      i--;
    }
  }
  // The service's port: PORT, else RADOUB_PORT, else 3100 (the live service's port, as in deploy/approve.sh). Always a loopback address.
  const port = env.PORT?.trim() || env.RADOUB_PORT?.trim() || DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    deps.err("PORT (or RADOUB_PORT) must be a port number: the one radoub.service listens on (default 3100).");
    return 2;
  }
  env.PORT = port;
  const [command, run, patch, ...rest] = args;
  if (command === "list" && args.length === 1) return list(env, deps);
  if ((command !== "approve" && command !== "deny") || !run || !patch || rest.length) {
    deps.err(USAGE);
    return 2;
  }
  if (!/^[0-9a-fA-F]{12,64}$/.test(patch)) {
    deps.err("The patch is the start of the held patch's SHA-256 (12 hex characters or more), as `list` and the report show it.");
    return 2;
  }
  let token: string;
  try {
    token = deps.readToken(env);
  } catch (error) {
    deps.err(`Cannot read the operator token in ${stateDir(env)} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}). Run as the agent's user, with RADOUB_STATE_DIR set.`);
    return 1;
  }
  const who = deps.user().replace(/[^A-Za-z0-9._-]/g, "").slice(0, 56) || "operator";
  const result = await postDecision({ run, decision: command, patch: patch.toLowerCase(), by: `cli-${who}`, ...(note ? { note: note.slice(0, 500) } : {}) }, token, deps.fetch, env);
  (result.ok ? deps.out : deps.err)(result.message);
  return result.ok ? 0 : 1;
}

async function list(env: Env, deps: HeldDeps): Promise<number> {
  const url = operatorUrl(env).replace(/\/ci\/approve$/, "/ci/status");
  let body: { runs?: { heldForApproval?: HeldEntry[] } };
  try {
    const res = await deps.fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = (await res.json()) as typeof body;
  } catch (error) {
    deps.err(`radoub is not answering at ${url} (${(error as Error).message}). Is the service running, and is PORT (default 3100) its port?`);
    return 1;
  }
  const entries = body.runs?.heldForApproval ?? [];
  if (!entries.length) {
    deps.out("No fix is held.");
    return 0;
  }
  for (const e of entries) {
    deps.out(`${e.run}\tpatch ${e.patch ?? "?"}\tsince ${e.since}${e.reasons.length ? `\t${e.reasons.join("; ")}` : ""}`);
  }
  deps.out(`\nDecide with: npm run held -- approve|deny '<run>' <patch>`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  held(process.argv.slice(2), {
    env: process.env,
    fetch,
    readToken: readOperatorToken,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    user: () => userInfo().username,
  }).then(
    (code) => process.exit(code),
    (error) => {
      console.error((error as Error).message);
      process.exit(1);
    },
  );
}
