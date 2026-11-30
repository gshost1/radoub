// Preflight check for a radoub installation. Validates settings, key file permissions, GitHub App
// auth and repository access, model endpoint reachability (zero token spend), and sandbox setup.
//
//   npm run doctor
//   npm run doctor -- --env /etc/radoub/radoub.env
//
// Never prints any secret value.
import { execFileSync } from "node:child_process";
import { createPrivateKey, createSign } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { appId, appPrivateKey, appSlug, botIdentity, github, owner, reportRepo, rerunCancelledEnabled, USER_AGENT, xnuConfig, type XnuConfig } from "../agent/lib/config.ts";
import { parseModelConfig, requestHeaders, userAgent } from "../agent/lib/model.ts";
import { sandboxLimits } from "../agent/lib/sandbox-limits.ts";
import { boardConfig, boardHandle, type BoardConfig } from "../agent/lib/board.ts";
import { slackConfig, slackSigningSecret } from "../agent/lib/slack.ts";
import { parseVercelSandboxConfig, resolveSandboxKind } from "../agent/lib/sandbox-vercel.ts";
import { computeVm, type Vm } from "../agent/lib/sandbox-xnu.ts";

type Env = Record<string, string | undefined>;
type Level = "PASS" | "WARN" | "FAIL";

/** The settings an env file sets to something: an empty `KEY=` leaves what the shell set. */
export function nonEmpty(settings: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(settings).filter(([, v]) => v.trim() !== ""));
}

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function makeJwt(id: string, pem: string): string {
  const b64u = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ iat: now - 30, exp: now + 300, iss: id })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(pem).toString("base64url");
  return `${unsigned}.${sig}`;
}

export interface Check {
  level: Level;
  detail: string;
}

const TIMEOUT = 15_000;

/** Why a provider refused: the start of its error body, never anything that was sent. */
async function refusal(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  return text ? `: ${text.slice(0, 160).replace(/\s+/g, " ")}` : "";
}

/**
 * Checks that the configured model answers and accepts the key, without spending a token: Anthropic
 * by GET /models/{id}, the AI Gateway by its credits and model list, an OpenAI-compatible endpoint
 * by GET /models. Exported for tests.
 */
export async function checkModel(env: Env, http: typeof fetch = fetch): Promise<Check> {
  let model;
  try {
    model = parseModelConfig(env, (p) => readFileSync(p, "utf8"));
  } catch (error) {
    return { level: "FAIL", detail: (error as Error).message };
  }
  try {
    if (model.anthropic) {
      const { anthropic } = model;
      const key = anthropic.apiKey ?? env.ANTHROPIC_API_KEY?.trim();
      if (!key) return { level: "FAIL", detail: "anthropic selected, but neither RADOUB_MODEL_API_KEY_PATH nor ANTHROPIC_API_KEY is set" };
      const url = `${anthropic.baseUrl}/models/${encodeURIComponent(model.model)}`;
      const res = await http(url, {
        headers: { ...anthropic.headers, "x-api-key": key, "anthropic-version": "2023-06-01", "user-agent": userAgent(anthropic, null) },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (res.status === 401 || res.status === 403) return { level: "FAIL", detail: `Anthropic refused the key (HTTP ${res.status})${await refusal(res)}` };
      if (res.status === 404) return { level: "FAIL", detail: `Anthropic does not know model "${model.model}" (HTTP 404)` };
      if (!res.ok) return { level: "FAIL", detail: `${url} returned HTTP ${res.status}${await refusal(res)}` };
      const info = (await res.json().catch(() => ({}))) as { display_name?: string; max_input_tokens?: number };
      const window = info.max_input_tokens ? `, ${info.max_input_tokens.toLocaleString("en-US")}-token window` : "";
      const over = info.max_input_tokens !== undefined && model.contextTokens > info.max_input_tokens;
      const note = over ? `; RADOUB_MODEL_CONTEXT_TOKENS=${model.contextTokens} exceeds the model's window` : "";
      return {
        level: over ? "WARN" : "PASS",
        detail: `anthropic/${model.model} (${info.display_name ?? "?"}${window}) at ${anthropic.baseUrl}, prompt cache ${anthropic.cacheTtl}${note}`,
      };
    }

    if (model.gateway) {
      const { gateway } = model;
      const key = gateway.apiKey ?? env.AI_GATEWAY_API_KEY?.trim();
      if (!key) {
        return env.VERCEL_OIDC_TOKEN?.trim()
          ? { level: "WARN", detail: `AI Gateway model "${model.model}" with VERCEL_OIDC_TOKEN only (short-lived; not checked here)` }
          : { level: "FAIL", detail: "AI Gateway selected, but neither RADOUB_MODEL_API_KEY_PATH, AI_GATEWAY_API_KEY nor VERCEL_OIDC_TOKEN is set" };
      }
      const headers = {
        ...gateway.headers,
        authorization: `Bearer ${key}`,
        "ai-gateway-auth-method": "api-key",
        "ai-gateway-protocol-version": "0.0.1",
        "user-agent": userAgent(gateway, null),
      };
      const credits = await http(new URL("/v1/credits", gateway.baseUrl).toString(), { headers, signal: AbortSignal.timeout(TIMEOUT) });
      if (credits.status === 401 || credits.status === 403) return { level: "FAIL", detail: `AI Gateway refused the key (HTTP ${credits.status})${await refusal(credits)}` };
      if (!credits.ok) return { level: "FAIL", detail: `AI Gateway credits check returned HTTP ${credits.status}${await refusal(credits)}` };
      const { balance } = (await credits.json().catch(() => ({}))) as { balance?: string };
      const money = balance !== undefined ? `, balance $${balance}` : "";
      const list = await http(`${gateway.baseUrl}/config`, { headers, signal: AbortSignal.timeout(TIMEOUT) });
      if (!list.ok) return { level: "WARN", detail: `AI Gateway key accepted${money}, but the model list returned HTTP ${list.status}` };
      const listed = ((await list.json().catch(() => null)) as { models?: { id?: string }[] } | null)?.models ?? [];
      if (!listed.some((m) => m.id === model.model)) {
        return { level: "FAIL", detail: `AI Gateway key accepted${money}, but "${model.model}" is not among its ${listed.length} models` };
      }
      if (balance !== undefined && Number(balance) <= 0) return { level: "WARN", detail: `gateway/${model.model} listed, but the credit balance is $${balance}` };
      return { level: "PASS", detail: `gateway/${model.model} at ${gateway.baseUrl}${money}` };
    }

    const endpoint = model.endpoint!;
    const headers: Record<string, string> = { ...requestHeaders(endpoint, "doctor-check"), "user-agent": userAgent(endpoint, null) };
    if (endpoint.apiKey) headers.authorization = `Bearer ${endpoint.apiKey}`;
    const res = await http(`${endpoint.baseUrl}/models`, { headers, signal: AbortSignal.timeout(TIMEOUT) });
    if (res.status === 401 || res.status === 403) return { level: "FAIL", detail: `${endpoint.baseUrl}/models refused credentials (HTTP ${res.status})` };
    if (!res.ok) return { level: "WARN", detail: `${endpoint.baseUrl}/models returned HTTP ${res.status} (provider may not expose /models; verify manually)` };
    const body = (await res.json().catch(() => null)) as { data?: { id?: string }[] } | null;
    const ids = (body?.data ?? []).map((m) => m.id).filter(Boolean);
    if (ids.length > 0 && !ids.includes(model.model)) {
      return { level: "WARN", detail: `endpoint reachable, but "${model.model}" was not listed among ${ids.length} model(s)` };
    }
    return { level: "PASS", detail: `${endpoint.provider}/${model.model} reachable at ${endpoint.baseUrl}` };
  } catch (error) {
    return { level: "FAIL", detail: `model check failed: ${(error as Error).message}` };
  }
}

/**
 * Checks the optional Slack setup: the settings, the signing secret (without it every click is
 * refused), the approver list, and that the bot token is a bot's and is accepted (auth.test, which
 * posts nothing). Exported for tests.
 */
export async function checkSlack(env: Env, http: typeof fetch = fetch): Promise<Check> {
  let cfg;
  try {
    cfg = slackConfig(env, (p) => readFileSync(p, "utf8"));
  } catch (error) {
    return { level: "FAIL", detail: (error as Error).message };
  }
  if (!cfg) return { level: "PASS", detail: "off (RADOUB_SLACK_CHANNEL not set)" };
  let token: string;
  try {
    token = cfg.botToken();
  } catch (error) {
    return { level: "FAIL", detail: (error as Error).message };
  }
  if (!slackSigningSecret(env, (p) => readFileSync(p, "utf8"))) {
    return { level: "FAIL", detail: "RADOUB_SLACK_SIGNING_SECRET_PATH is unset or does not hold the app's signing secret: every button click and /radoub would be refused" };
  }
  try {
    const res = await http(`${cfg.apiUrl}/auth.test`, { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT) });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; user?: string; team?: string; bot_id?: string };
    if (!body.ok) return { level: "FAIL", detail: `Slack refused the bot token (${body.error ?? `HTTP ${res.status}`})` };
    if (!body.bot_id) return { level: "FAIL", detail: "the token is not a bot's (no bot_id); use the app's Bot User OAuth Token" };
    const who = `bot "${body.user ?? "?"}" in ${body.team ?? "?"}, channel ${cfg.channel}`;
    if (cfg.approvers.size === 0) return { level: "WARN", detail: `${who}; RADOUB_SLACK_APPROVERS is empty, so nobody can approve from Slack (ask \`/radoub whoami\`)` };
    return { level: "PASS", detail: `${who}, ${cfg.approvers.size} approver(s); invite the bot to the channel (/invite) or posts fail with not_in_channel` };
  } catch (error) {
    return { level: "FAIL", detail: `Slack check failed: ${(error as Error).message}` };
  }
}

/**
 * Checks the optional Vercel Board setup: the settings, and that the token reaches the team's board
 * (who it acts as, read-only). Posts nothing. Exported for tests, which pass their own handle.
 */
export async function checkBoard(env: Env, open: (cfg: BoardConfig) => { me(): Promise<unknown> } = boardHandle): Promise<Check> {
  let cfg;
  try {
    cfg = boardConfig(env, (p) => readFileSync(p, "utf8"));
  } catch (error) {
    return { level: "FAIL", detail: (error as Error).message };
  }
  if (!cfg) return { level: "PASS", detail: "off (RADOUB_BOARD_CHANNEL not set)" };
  try {
    cfg.token();
  } catch (error) {
    return { level: "FAIL", detail: `RADOUB_BOARD_TOKEN_PATH unreadable: ${(error as Error).message}` };
  }
  try {
    const me = (await open(cfg).me()) as { handle?: string; actor?: { handle?: string } };
    return { level: "PASS", detail: `board${cfg.name ? ` "${cfg.name}"` : ""} of team ${cfg.team}, channel ${cfg.channel}, writing as ${me.actor?.handle ?? me.handle ?? "?"}` };
  } catch (error) {
    return { level: "FAIL", detail: `the board refused or did not answer: ${(error as Error).message.slice(0, 200)}` };
  }
}

/**
 * Whether each installation of the App has actions:write, which RADOUB_RERUN_CANCELLED=1 needs to
 * rerun failed jobs. Reads the permissions GitHub lists per installation; writes nothing.
 */
export function checkRerunPermission(env: Env, installations: { account?: { login?: string }; permissions?: Record<string, string> }[]): Check {
  let enabled: boolean;
  try {
    enabled = rerunCancelledEnabled(env);
  } catch (error) {
    return { level: "FAIL", detail: (error as Error).message };
  }
  const name = (i: (typeof installations)[number]) => i.account?.login ?? "?";
  const without = installations.filter((i) => i.permissions?.actions !== "write");
  const withWrite = installations.filter((i) => i.permissions?.actions === "write");
  if (enabled) {
    if (installations.length === 0) return { level: "FAIL", detail: "RADOUB_RERUN_CANCELLED=1, but no App installation was readable to check actions:write" };
    if (without.length) {
      return {
        level: "FAIL",
        detail: `RADOUB_RERUN_CANCELLED=1 needs actions:write; installation(s) ${without.map((i) => `${name(i)} (actions:${i.permissions?.actions ?? "none"})`).join(", ")} lack it. Grant Actions: read and write in the App settings and accept it on the installation, or set RADOUB_RERUN_CANCELLED=0`,
      };
    }
    return { level: "PASS", detail: `rerun of cancelled jobs on; actions:write present on ${withWrite.map(name).join(", ")}` };
  }
  if (withWrite.length) return { level: "WARN", detail: `actions:write granted on ${withWrite.map(name).join(", ")} but RADOUB_RERUN_CANCELLED is off: radoub then needs only actions:read` };
  return { level: "PASS", detail: "rerun of cancelled jobs off (RADOUB_RERUN_CANCELLED=1 would need actions:write, not granted)" };
}

/**
 * Checks the optional macOS guests: the settings, the key files, and that the service account can
 * read the VM (one REST get). Never starts the VM and never connects to it.
 */
export async function checkXnu(env: Env, vmFor: (cfg: XnuConfig) => Vm = (cfg) => computeVm(cfg)): Promise<Check> {
  let cfg;
  try {
    cfg = xnuConfig(env);
  } catch (error) {
    return { level: "FAIL", detail: (error as Error).message };
  }
  if (!cfg) return { level: "PASS", detail: "off (RADOUB_XNU_INSTANCE not set): macOS jobs are diagnosed from the log only" };
  const files = [cfg.keyPath, ...(cfg.transport.kind === "ssh" ? [cfg.transport.keyPath, cfg.transport.knownHostsPath] : [])];
  const missing = files.filter((f) => !existsSync(f));
  if (missing.length) return { level: "FAIL", detail: `missing: ${missing.join(", ")}` };
  const open = [cfg.keyPath, ...(cfg.transport.kind === "ssh" ? [cfg.transport.keyPath] : [])].filter((f) => (statSync(f).mode & 0o077) !== 0);
  try {
    const { status } = await vmFor(cfg).get();
    const detail = `VM ${cfg.instanceUrl.split("/instances/")[1]} is ${status}; idle stop after ${cfg.idleMs / 60_000} min, ${cfg.maxGuests} guest(s) at once`;
    if (open.length) return { level: "WARN", detail: `${detail}; ${open.join(", ")} readable by others (recommended: 0600)` };
    return { level: "PASS", detail };
  } catch (error) {
    return { level: "FAIL", detail: `the VM could not be read: ${(error as Error).message.slice(0, 200)}` };
  }
}

async function runDoctor(env: Env): Promise<number> {
  let passed = 0;
  let warned = 0;
  let failed = 0;

  const report = (level: Level, name: string, detail: string) => {
    if (level === "PASS") passed += 1;
    else if (level === "WARN") warned += 1;
    else failed += 1;
    console.log(`[${level}] ${name}: ${detail}`);
  };

  const checkKeyMode = (label: string, envName: string, path: string | undefined, required = false) => {
    if (!path?.trim()) {
      if (required) report("FAIL", label, `${envName} is not set. See deploy/settings.example.`);
      return;
    }
    const p = resolve(path.trim());
    if (!existsSync(p)) {
      report("FAIL", label, `file does not exist (${p})`);
      return;
    }
    const mode = statSync(p).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      report("WARN", label, `${p} has mode ${mode.toString(8).padStart(4, "0")} (recommended: 0600)`);
    } else {
      report("PASS", label, `${p} (mode ${mode.toString(8).padStart(4, "0")})`);
    }
  };

  // 1. Core scope & identity
  let ghOwner: string | undefined;
  let ghReportRepo: string | undefined;
  let ghAppId: string | undefined;
  let ghAppSlug: string | undefined;
  let ghApiUrl = "https://api.github.com";
  try {
    ghOwner = owner(env);
    ghReportRepo = reportRepo(env);
    ghAppId = appId(env);
    ghAppSlug = appSlug(env);
    ghApiUrl = github(env).apiUrl;
    const bot = botIdentity(env);
    report("PASS", "scope", `owner=${ghOwner}, reportRepo=${ghReportRepo}, bot=${bot.name}`);
  } catch (error) {
    report("FAIL", "scope", (error as Error).message);
  }

  // 2. Key file permissions
  checkKeyMode("key:github", "RADOUB_GITHUB_APP_PRIVATE_KEY_PATH", env.RADOUB_GITHUB_APP_PRIVATE_KEY_PATH, true);
  checkKeyMode("key:model", "RADOUB_MODEL_API_KEY_PATH", env.RADOUB_MODEL_API_KEY_PATH);
  checkKeyMode("key:vercel", "RADOUB_VERCEL_TOKEN_PATH", env.RADOUB_VERCEL_TOKEN_PATH);
  checkKeyMode("key:slack-bot", "RADOUB_SLACK_BOT_TOKEN_PATH", env.RADOUB_SLACK_BOT_TOKEN_PATH);
  checkKeyMode("key:slack-signing", "RADOUB_SLACK_SIGNING_SECRET_PATH", env.RADOUB_SLACK_SIGNING_SECRET_PATH);
  checkKeyMode("key:board", "RADOUB_BOARD_TOKEN_PATH", env.RADOUB_BOARD_TOKEN_PATH);

  // 3. GitHub App auth, permissions & installed repos
  if (ghAppId && ghAppSlug && ghReportRepo && env.RADOUB_GITHUB_APP_PRIVATE_KEY_PATH?.trim() && existsSync(env.RADOUB_GITHUB_APP_PRIVATE_KEY_PATH.trim())) {
    try {
      const pem = appPrivateKey(env);
      createPrivateKey(pem);
      const jwt = makeJwt(ghAppId, pem);
      const headers = { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "user-agent": USER_AGENT };
      const appRes = await fetch(`${ghApiUrl}/app`, { headers, signal: AbortSignal.timeout(15_000) });
      if (!appRes.ok) {
        report("FAIL", "github-app", `GET /app returned HTTP ${appRes.status}`);
      } else {
        const app = (await appRes.json()) as { slug?: string; permissions?: Record<string, string> };
        if (app.slug !== ghAppSlug) {
          report("FAIL", "github-app", `RADOUB_GITHUB_APP_SLUG=${ghAppSlug} does not match GitHub slug "${app.slug}"`);
        } else {
          const perms = app.permissions ?? {};
          const missing = [
            perms.actions ? null : "actions:read",
            perms.contents === "write" ? null : "contents:write",
            perms.issues === "write" ? null : "issues:write",
          ].filter(Boolean);
          if (missing.length) {
            report("FAIL", "github-app", `App "${app.slug}" is missing permissions: ${missing.join(", ")}`);
          } else if (perms.pull_requests) {
            report("WARN", "github-app", `App "${app.slug}" has pull_requests:${perms.pull_requests} (radoub needs no PR permission)`);
          } else {
            report("PASS", "github-app", `authenticated as "${app.slug}" (id ${ghAppId}) with minimal permissions`);
          }
        }

        const instRes = await fetch(`${ghApiUrl}/app/installations`, { headers, signal: AbortSignal.timeout(15_000) });
        const insts = instRes.ok ? ((await instRes.json()) as { id: number; account?: { login?: string }; permissions?: Record<string, string> }[]) : [];
        const rerunCheck = checkRerunPermission(env, insts);
        report(rerunCheck.level, "github-rerun", rerunCheck.detail);
        const repos: string[] = [];
        for (const inst of insts) {
          const tokRes = await fetch(`${ghApiUrl}/app/installations/${inst.id}/access_tokens`, { method: "POST", headers, signal: AbortSignal.timeout(15_000) });
          if (!tokRes.ok) continue;
          const { token } = (await tokRes.json()) as { token: string };
          for (let page = 1; page <= 10; page++) {
            const rRes = await fetch(`${ghApiUrl}/installation/repositories?per_page=100&page=${page}`, {
              headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": USER_AGENT },
              signal: AbortSignal.timeout(15_000),
            });
            if (!rRes.ok) break;
            const rData = (await rRes.json()) as { repositories?: { full_name: string }[] };
            const batch = rData.repositories ?? [];
            for (const repo of batch) repos.push(repo.full_name);
            if (batch.length < 100) break;
          }
        }
        if (!repos.includes(ghReportRepo)) {
          report("FAIL", "github-repos", `report repo "${ghReportRepo}" is NOT in the App installation (${repos.length} repo(s) installed: ${repos.join(", ") || "none"})`);
        } else {
          const ownerPrefix = `${ghOwner}/`;
          const watched = repos.filter((r) => r !== ghReportRepo && r.startsWith(ownerPrefix));
          if (watched.length === 0) {
            report("WARN", "github-repos", `installed only on report repo "${ghReportRepo}"; add at least one watched repo under ${ghOwner}`);
          } else {
            report("PASS", "github-repos", `report repo + ${watched.length} watched repo(s): ${watched.join(", ")}`);
          }
        }
      }
    } catch (error) {
      report("FAIL", "github-app", (error as Error).message);
    }
  }

  // 4. Model config & endpoint reachability (zero token spend)
  const modelCheck = await checkModel(env);
  report(modelCheck.level, "model", modelCheck.detail);

  // 5. Sandbox backend
  try {
    const kind = resolveSandboxKind(env);
    if (kind === "local-stub") {
      report("WARN", "sandbox", "local-stub (NO isolation; tests and fault kit only)");
    } else if (kind === "docker") {
      const limits = sandboxLimits(env);
      const version = execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      if (limits.network) {
        execFileSync("docker", ["network", "inspect", limits.network], { stdio: "ignore" });
        report("PASS", "sandbox", `docker ${version}, network=${limits.network}, cpus=${limits.cpus}, mem=${limits.memoryMb}MB, pids=${limits.pids}`);
      } else {
        report("WARN", "sandbox", `docker ${version} on default bridge (RADOUB_SANDBOX_OPEN_NETWORK=1); use deploy/provision.sh in production`);
      }
    } else {
      const cfg = parseVercelSandboxConfig(env, (p) => readFileSync(p, "utf8"));
      const token = cfg.environment.token ?? env.VERCEL_TOKEN?.trim() ?? env.VERCEL_OIDC_TOKEN?.trim();
      const teamId = cfg.environment.teamId ?? env.VERCEL_TEAM_ID?.trim() ?? env.VERCEL_ORG_ID?.trim();
      const projectId = cfg.environment.projectId ?? env.VERCEL_PROJECT_ID?.trim();
      if (!token) {
        report("FAIL", "sandbox", "vercel selected, but no RADOUB_VERCEL_TOKEN_PATH, VERCEL_TOKEN, or VERCEL_OIDC_TOKEN is set");
      } else if (!teamId || !projectId) {
        report("WARN", "sandbox", "vercel token present, but team/project id not in env (relying on OIDC claims or .vercel/project.json)");
      } else {
        const res = await fetch(`https://api.vercel.com/v9/projects/${encodeURIComponent(projectId)}?teamId=${encodeURIComponent(teamId)}`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          report("FAIL", "sandbox", `Vercel project check returned HTTP ${res.status} for ${projectId}`);
        } else {
          const proj = (await res.json()) as { name?: string };
          report("PASS", "sandbox", `vercel project "${proj.name ?? projectId}" (${cfg.open.resources?.vcpus ?? 2} vCPU, ${Math.round((cfg.open.timeout ?? 900_000) / 60_000)}m timeout)`);
        }
      }
    }
  } catch (error) {
    report("FAIL", "sandbox", (error as Error).message);
  }

  // 5b. macOS guests (optional)
  const xnuCheck = await checkXnu(env);
  report(xnuCheck.level, "sandbox:macos", xnuCheck.detail);

  // 6. Slack (optional)
  const slackCheck = await checkSlack(env);
  report(slackCheck.level, "slack", slackCheck.detail);

  // 7. Vercel Board (optional)
  const boardCheck = await checkBoard(env);
  report(boardCheck.level, "board", boardCheck.detail);

  // 8. Operator token: what the /ci/* POST routes, the Slack buttons and `npm run held` send.
  const tokenPath = resolve(env.RADOUB_STATE_DIR?.trim() || "state", "operator-token");
  if (!existsSync(tokenPath)) report("WARN", "operator-token", `${tokenPath} not found: the service writes it (mode 0600) on first start. Set RADOUB_STATE_DIR to the state directory radoub.service uses (its unit sets it) to check that one`);
  else checkKeyMode("operator-token", "RADOUB_STATE_DIR", tokenPath);

  // 9. Build output
  const built = existsSync(resolve(".output", "server"));
  if (built) report("PASS", "build", ".output/server exists (remember RADOUB_SANDBOX must match build time and run time)");
  else report("WARN", "build", ".output/server not found; run `npm run build` (Docker) or `npm run build:vercel` (Vercel)");

  console.log(`\ndoctor: ${passed} passed, ${warned} warning(s), ${failed} failed.`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  let envFile: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--env") {
      envFile = args[++i];
      if (!envFile) {
        console.error("Missing path after --env. Usage: npm run doctor [-- --env <path>]");
        process.exit(2);
      }
    } else {
      console.error(`Unknown argument: ${args[i]}. Usage: npm run doctor [-- --env <path>]`);
      process.exit(2);
    }
  }
  const env: Env = { ...process.env };
  if (envFile) {
    const abs = resolve(envFile);
    Object.assign(env, nonEmpty(parseEnvFile(readFileSync(abs, "utf8"))));
  }
  runDoctor(env).then(
    (code) => process.exit(code),
    (error) => {
      console.error((error as Error).message);
      process.exit(2);
    },
  );
}
