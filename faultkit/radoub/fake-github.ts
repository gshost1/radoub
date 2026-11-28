// A stand-in for the parts of GitHub that radoub talks to: the REST endpoints it calls and a git
// remote it can fetch from and push to. Everything is local; nothing here reaches github.com.
//
// The REST side is an in-process HTTP server that accepts any credential. The git side is a bare
// repository on disk, reached through a file:// URL.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

export interface FakeRun {
  id: number;
  run_attempt: number;
  name: string;
  event: string;
  status: string;
  conclusion: string | null;
  head_branch: string;
  head_sha: string;
  workflow_id: number;
  created_at: string;
  updated_at: string;
  actor: { login: string };
  triggering_actor: { login: string };
  head_repository: { full_name: string };
  /** Log text of the failing job. */
  log?: string;
  runner?: string;
  /** The failing job's conclusion, when not the run's own (a cancelled job in a failed run). */
  jobConclusion?: string;
  /** The failing job has no log (a lost runner): its log answers 404. */
  noLog?: boolean;
  /** What a rerun of the failed jobs ends as. Default: success. */
  rerunConclusion?: string;
}

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: string;
  /** Every write to this issue, oldest first. */
  writes: { at: number; method: string; title?: string; labels?: string[]; state?: string }[];
}

export interface ApiCall {
  at: number;
  method: string;
  path: string;
}

export interface FakeGitHub {
  apiUrl: string;
  /** Base for git remotes: `${gitUrl}/${owner}/${repo}.git`. */
  gitUrl: string;
  owner: string;
  repo: string;
  fullName: string;
  reportRepo: string;
  botLogin: string;
  /** Path of a throwaway App private key, generated for this instance. */
  privateKeyPath: string;
  runs: FakeRun[];
  issues: FakeIssue[];
  calls: ApiCall[];
  /** Whether a rerun request is allowed (the App has actions:write). Default: true. */
  rerunAllowed: boolean;
  /** Run ids whose failed jobs a rerun was accepted for, in order. */
  reruns: number[];
  /** The commit on `branch` that has the failing test. */
  failingSha: string;
  branch: string;
  /** A second red branch with its own failing commit, so two runs can each push a fix. */
  secondBranch: string;
  secondFailingSha: string;
  /** Adds a completed failed run on the failing commit and returns it. */
  addFailedRun(overrides?: Partial<FakeRun>): FakeRun;
  /** Adds a completed failed run on the second red branch. */
  addFailedRunOnSecondBranch(overrides?: Partial<FakeRun>): FakeRun;
  /** Adds the CI run GitHub would start for a commit the bot pushed, already completed. */
  addBotRun(sha: string, conclusion: "success" | "failure", overrides?: Partial<FakeRun>): FakeRun;
  /** Commits on a branch in the remote (default: `branch`), newest first, as `sha subject`. */
  remoteLog(branch?: string): string[];
  remoteTip(branch?: string): string;
  /** A file's content at the remote branch tip. */
  remoteFile(path: string, branch?: string): string;
  /** Every commit reachable from any branch of the remote, with its full message. */
  remoteCommits(): { sha: string; message: string }[];
  close(): Promise<void>;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "owner",
      GIT_AUTHOR_EMAIL: "owner@example.invalid",
      GIT_COMMITTER_NAME: "owner",
      GIT_COMMITTER_EMAIL: "owner@example.invalid",
    },
  }).trim();
}

/** The sample project: one function with a bug and one test that catches it. */
export const SAMPLE = {
  "sum.sh": '#!/usr/bin/env bash\n# Prints the sum of its two arguments.\necho $(( $1 - $2 ))\n',
  "test.sh": '#!/usr/bin/env bash\nset -e\nout=$(bash sum.sh 2 3)\nif [ "$out" != "5" ]; then echo "FAIL: sum 2 3 = $out, want 5"; exit 1; fi\necho "ok"\n',
  ".github/workflows/ci.yml": "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: bash test.sh\n",
};

export const SAMPLE_LOG = [
  "2026-01-01T00:00:00.0000000Z ##[group]Run bash test.sh",
  "2026-01-01T00:00:01.0000000Z FAIL: sum 2 3 = -1, want 5",
  "2026-01-01T00:00:01.0000000Z ##[error]Process completed with exit code 1.",
].join("\n");

/** The one-line fix for the sample project, as a shell command run in the checked-out repo. */
export const SAMPLE_FIX_COMMAND = "sed -i 's/\\$1 - \\$2/$1 + $2/' sum.sh && bash test.sh";

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  const raw = Buffer.concat(parts).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

export async function startFakeGitHub(dir: string, opts: { owner?: string; repo?: string; appSlug?: string } = {}): Promise<FakeGitHub> {
  const owner = opts.owner ?? "acme";
  const repo = opts.repo ?? "widgets";
  const fullName = `${owner}/${repo}`;
  const reportRepo = `${owner}/reports`;
  const botLogin = `${opts.appSlug ?? "radoub-test"}[bot]`;
  const branch = "feature";

  // --- git remote: a bare repo with a green main and a red feature branch ---
  const gitRoot = join(dir, "git");
  const bare = join(gitRoot, owner, `${repo}.git`);
  const seed = join(dir, "seed");
  mkdirSync(bare, { recursive: true });
  mkdirSync(seed, { recursive: true });
  git(bare, ["init", "-q", "--bare", "-b", "main"]);
  // Lets a client fetch a commit by its sha, as GitHub does.
  git(bare, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  git(seed, ["init", "-q", "-b", "main"]);
  for (const [path, content] of Object.entries(SAMPLE)) {
    mkdirSync(join(seed, path, ".."), { recursive: true });
    writeFileSync(join(seed, path), path === "sum.sh" ? content.replace("$1 - $2", "$1 + $2") : content);
  }
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-q", "-m", "Add sum and its test"]);
  const greenSha = git(seed, ["rev-parse", "HEAD"]);
  git(seed, ["checkout", "-q", "-b", branch]);
  writeFileSync(join(seed, "sum.sh"), SAMPLE["sum.sh"]);
  git(seed, ["commit", "-q", "-am", "Rework sum"]);
  const failingSha = git(seed, ["rev-parse", "HEAD"]);
  // The second red branch: the same bug in a commit of its own.
  const secondBranch = "feature-2";
  git(seed, ["checkout", "-q", "-b", secondBranch, "main"]);
  writeFileSync(join(seed, "sum.sh"), SAMPLE["sum.sh"]);
  git(seed, ["commit", "-q", "-am", "Rework sum once more"]);
  const secondFailingSha = git(seed, ["rev-parse", "HEAD"]);
  git(seed, ["remote", "add", "origin", bare]);
  git(seed, ["push", "-q", "origin", "main", branch, secondBranch]);

  const keyPath = join(dir, "app-key.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });

  const runs: FakeRun[] = [];
  /** Earlier attempts of a rerun run, by run id: what GitHub keeps per attempt. */
  const attempts = new Map<number, FakeRun[]>();
  const rerunState = { allowed: true, accepted: [] as number[] };
  const issues: FakeIssue[] = [];
  const calls: ApiCall[] = [];
  const stamp = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString().replace(/\.\d+Z$/, "Z");

  // A green run on main, so history has a last green commit to diff against.
  runs.push({
    id: 1000,
    run_attempt: 1,
    name: "CI",
    event: "push",
    status: "completed",
    conclusion: "success",
    head_branch: "main",
    head_sha: greenSha,
    workflow_id: 77,
    created_at: stamp(-3_600_000),
    updated_at: stamp(-3_590_000),
    actor: { login: owner },
    triggering_actor: { login: owner },
    head_repository: { full_name: fullName },
  });

  const repository = { full_name: fullName, default_branch: "main", owner: { login: owner } };
  const json = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const publicRun = ({ log: _log, runner: _runner, jobConclusion: _job, noLog: _noLog, rerunConclusion: _rerun, ...run }: FakeRun) => run;
  /** The run as it was at `attempt`. */
  const atAttempt = (run: FakeRun, attempt: number) => (attempt === run.run_attempt ? run : attempts.get(run.id)?.find((a) => a.run_attempt === attempt));

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const path = url.pathname;
    const method = req.method ?? "GET";
    calls.push({ at: Date.now(), method, path });
    try {
      let m: RegExpMatchArray | null;
      if (method === "GET" && path === "/app/installations") return json(res, 200, [{ id: 1, account: { login: owner } }]);
      if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
        await readJson(req);
        return json(res, 201, { token: "fake-installation-token", expires_at: stamp(3_600_000) });
      }
      if (method === "GET" && path === "/installation/repositories") return json(res, 200, { repositories: [repository] });
      if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/installation$/.test(path)) return json(res, 200, { id: 1 });
      if (method === "GET" && path === `/repos/${fullName}`) return json(res, 200, repository);
      if (method === "GET" && (m = path.match(new RegExp(`^/repos/${fullName}/git/ref/heads/(.+)$`)))) {
        const name = decodeURIComponent(m[1]!);
        try {
          const sha = git(bare, ["rev-parse", "--verify", "-q", `refs/heads/${name}`]).trim();
          return json(res, 200, { ref: `refs/heads/${name}`, object: { sha, type: "commit" } });
        } catch {
          return json(res, 404, { message: "Not Found" });
        }
      }

      if (method === "GET" && path === `/repos/${fullName}/actions/runs`) {
        const created = url.searchParams.get("created") ?? "";
        const since = created.startsWith(">=") ? created.slice(2) : "";
        const list = runs.filter((r) => r.status === "completed" && (!since || r.created_at >= since));
        return json(res, 200, { workflow_runs: list.map(publicRun).reverse() });
      }
      if (method === "GET" && (m = path.match(/^\/repos\/[^/]+\/[^/]+\/actions\/workflows\/\d+\/runs$/))) {
        const created = url.searchParams.get("created") ?? "";
        const before = created.startsWith("<") ? created.slice(1) : "";
        const wantBranch = url.searchParams.get("branch");
        const wantSha = url.searchParams.get("head_sha");
        const list = runs.filter(
          (r) => (!before || r.created_at < before) && (!wantBranch || r.head_branch === wantBranch) && (!wantSha || r.head_sha === wantSha),
        );
        return json(res, 200, { workflow_runs: list.map(publicRun).reverse() });
      }
      if (method === "GET" && (m = path.match(/^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)$/))) {
        const run = runs.find((r) => r.id === Number(m![1]));
        return run ? json(res, 200, { ...publicRun(run), repository }) : json(res, 404, { message: "Not Found" });
      }
      if (method === "GET" && (m = path.match(/^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/attempts\/(\d+)$/))) {
        const found = runs.find((r) => r.id === Number(m![1]));
        const run = found && atAttempt(found, Number(m[2]));
        return run ? json(res, 200, { ...publicRun(run), html_url: `https://github.invalid/${fullName}/actions/runs/${run.id}/attempts/${run.run_attempt}` }) : json(res, 404, { message: "Not Found" });
      }
      if (method === "POST" && (m = path.match(/^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/rerun-failed-jobs$/))) {
        await readJson(req);
        const run = runs.find((r) => r.id === Number(m![1]));
        if (!run) return json(res, 404, { message: "Not Found" });
        if (!rerunState.allowed) return json(res, 403, { message: "Resource not accessible by integration" });
        attempts.set(run.id, [...(attempts.get(run.id) ?? []), { ...run }]);
        rerunState.accepted.push(run.id);
        // The new attempt: the failed jobs ran again and finished at once.
        run.run_attempt += 1;
        run.conclusion = run.rerunConclusion ?? "success";
        run.updated_at = stamp();
        delete run.jobConclusion;
        delete run.noLog;
        res.writeHead(201);
        return res.end();
      }
      if (method === "GET" && (m = path.match(/^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/))) {
        const found = runs.find((r) => r.id === Number(m![1]));
        const run = found && atAttempt(found, Number(m[2]));
        if (!run) return json(res, 404, { message: "Not Found" });
        return json(res, 200, {
          jobs: [
            {
              id: run.id * 10,
              name: "test",
              conclusion: run.jobConclusion ?? run.conclusion,
              labels: [run.runner ?? "ubuntu-latest"],
              html_url: `https://github.invalid/${fullName}/actions/runs/${run.id}/job/${run.id * 10}`,
              steps: [
                { name: "Checkout", number: 1, conclusion: "success" },
                { name: "Run bash test.sh", number: 2, conclusion: run.jobConclusion ?? run.conclusion },
              ],
            },
          ],
        });
      }
      if (method === "GET" && (m = path.match(/^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)\/logs$/))) {
        const run = runs.find((r) => r.id * 10 === Number(m![1]));
        if (run?.noLog) return json(res, 404, { message: "Not Found" });
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end(run?.log ?? SAMPLE_LOG);
      }

      if (method === "POST" && path === `/repos/${reportRepo}/issues`) {
        const body = await readJson(req);
        const issue: FakeIssue = {
          number: issues.length + 1,
          title: String(body.title ?? ""),
          body: String(body.body ?? ""),
          labels: (body.labels as string[] | undefined) ?? [],
          state: "open",
          writes: [{ at: Date.now(), method, title: String(body.title ?? ""), labels: (body.labels as string[] | undefined) ?? [] }],
        };
        issues.push(issue);
        return json(res, 201, { number: issue.number, html_url: `https://github.invalid/${reportRepo}/issues/${issue.number}` });
      }
      if ((m = path.match(new RegExp(`^/repos/${reportRepo}/issues/(\\d+)$`)))) {
        const issue = issues.find((i) => i.number === Number(m![1]));
        if (!issue) return json(res, 404, { message: "Not Found" });
        if (method === "PATCH") {
          const body = await readJson(req);
          if (typeof body.title === "string") issue.title = body.title;
          if (typeof body.body === "string") issue.body = body.body;
          if (Array.isArray(body.labels)) issue.labels = body.labels as string[];
          if (typeof body.state === "string") issue.state = body.state;
          issue.writes.push({ at: Date.now(), method, labels: issue.labels, state: issue.state });
        }
        return json(res, 200, { number: issue.number, title: issue.title, body: issue.body, state: issue.state, labels: issue.labels.map((name) => ({ name })) });
      }
      if (method === "GET" && path === `/repos/${reportRepo}/issues`) {
        return json(res, 200, issues.map((i) => ({ number: i.number, title: i.title, body: i.body, state: i.state, labels: i.labels.map((name) => ({ name })) })));
      }
      json(res, 404, { message: `fake GitHub: no route ${method} ${path}` });
    } catch (error) {
      json(res, 500, { message: (error as Error).message });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  let nextRunId = 2000;
  const addRun = (overrides: Partial<FakeRun>): FakeRun => {
    const run: FakeRun = {
      id: nextRunId++,
      run_attempt: 1,
      name: "CI",
      event: "push",
      status: "completed",
      conclusion: "failure",
      head_branch: branch,
      head_sha: failingSha,
      workflow_id: 77,
      created_at: stamp(-60_000),
      updated_at: stamp(-30_000),
      actor: { login: owner },
      triggering_actor: { login: owner },
      head_repository: { full_name: fullName },
      ...overrides,
    };
    runs.push(run);
    return run;
  };
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    gitUrl: `file://${gitRoot}`,
    owner,
    repo,
    fullName,
    reportRepo,
    botLogin,
    privateKeyPath: keyPath,
    runs,
    issues,
    calls,
    get rerunAllowed() {
      return rerunState.allowed;
    },
    set rerunAllowed(value: boolean) {
      rerunState.allowed = value;
    },
    reruns: rerunState.accepted,
    failingSha,
    branch,
    secondBranch,
    secondFailingSha,
    addFailedRun: (overrides = {}) => addRun(overrides),
    addFailedRunOnSecondBranch: (overrides = {}) => addRun({ head_branch: secondBranch, head_sha: secondFailingSha, ...overrides }),
    addBotRun(sha, conclusion, overrides = {}) {
      const onBranch = [branch, secondBranch].find((b) => git(bare, ["rev-list", b]).split("\n").includes(sha)) ?? branch;
      return addRun({
        conclusion,
        head_branch: onBranch,
        head_sha: sha,
        created_at: stamp(),
        updated_at: stamp(),
        actor: { login: botLogin },
        triggering_actor: { login: botLogin },
        ...overrides,
      });
    },
    remoteLog: (of = branch) => git(bare, ["log", "--format=%H %s", of]).split("\n").filter(Boolean),
    remoteTip: (of = branch) => git(bare, ["rev-parse", of]),
    remoteFile: (path, of = branch) => git(bare, ["show", `${of}:${path}`]),
    remoteCommits: () =>
      git(bare, ["log", "--all", "--format=%H%x1f%B%x1e"])
        .split("\x1e")
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => {
          const [sha = "", message = ""] = entry.split("\x1f");
          return { sha, message };
        }),
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
