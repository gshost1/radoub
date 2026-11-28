// GitHub App auth and REST helper. Credentials stay in this process; nothing here reaches the sandbox.
import { createSign } from "node:crypto";

import { appId, appPrivateKey, github, USER_AGENT } from "./config.ts";

function api(): string {
  return github().apiUrl;
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

function appJwt(): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId() }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(appPrivateKey()))}`;
}

const tokenCache = new Map<string, { token: string; expires: number }>();

export async function installationToken(repo: string): Promise<string> {
  const cached = tokenCache.get(repo);
  if (cached && cached.expires - Date.now() > 5 * 60_000) return cached.token;
  const jwt = appJwt();
  const inst = await raw<{ id: number }>("GET", `/repos/${repo}/installation`, jwt);
  const tok = await raw<{ token: string; expires_at: string }>(
    "POST",
    `/app/installations/${inst.id}/access_tokens`,
    jwt,
    { repositories: [repo.split("/")[1]] },
  );
  tokenCache.set(repo, { token: tok.token, expires: Date.parse(tok.expires_at) });
  return tok.token;
}

export async function appInstallations(): Promise<number[]> {
  const list = await raw<{ id: number; account: { login: string } }[]>("GET", "/app/installations", appJwt());
  return list.map((i) => i.id);
}

export async function installationTokenById(id: number): Promise<string> {
  const key = `installation:${id}`;
  const cached = tokenCache.get(key);
  if (cached && cached.expires - Date.now() > 5 * 60_000) return cached.token;
  const tok = await raw<{ token: string; expires_at: string }>(
    "POST",
    `/app/installations/${id}/access_tokens`,
    appJwt(),
  );
  tokenCache.set(key, { token: tok.token, expires: Date.parse(tok.expires_at) });
  return tok.token;
}

/** One REST call with a bearer token. `path` starts with `/`; the host is always the configured API. */
export async function raw<T>(method: string, path: string, bearer: string, body?: unknown): Promise<T> {
  const res = await fetch(`${api()}${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${bearer}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": USER_AGENT,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    throw new Error(`GitHub ${method} ${path} failed: ${res.status}`);
  }
  if (res.status === 204) return undefined as T;
  // Some writes (a rerun request) answer 201 with an empty body.
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** REST call scoped to one repository's installation token. */
export async function gh<T>(repo: string, method: string, path: string, body?: unknown): Promise<T> {
  return raw<T>(method, path, await installationToken(repo), body);
}

/** Fetches a job's plain-text log (GitHub redirects to a short-lived blob URL). */
export async function jobLog(repo: string, jobId: number): Promise<string> {
  const res = await fetch(`${api()}/repos/${repo}/actions/jobs/${jobId}/logs`, {
    headers: {
      authorization: `Bearer ${await installationToken(repo)}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": USER_AGENT,
    },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`log for job ${jobId}: ${res.status}`);
  return res.text();
}

/** Env that authenticates one git command; the token stays off disk and out of argv. */
export async function gitAuthEnv(repo: string): Promise<Record<string, string>> {
  const base = github().webUrl;
  // A non-HTTP remote (a local test remote) takes no credential.
  if (!/^https?:\/\//.test(base)) return {};
  const basic = Buffer.from(`x-access-token:${await installationToken(repo)}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${base}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}
