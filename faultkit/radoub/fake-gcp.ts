// STAND-IN for the two Google endpoints radoub uses for the xnulinux VM: the OAuth token exchange
// (a service-account JWT, whose signature it checks) and the Compute instance get/start/stop.
// The instance goes TERMINATED -> STAGING -> RUNNING on start and STOPPING -> TERMINATED on stop.
import { createVerify, generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

export interface FakeGcp {
  /** The instance path radoub is configured with (RADOUB_XNU_INSTANCE). */
  instance: string;
  computeUrl: string;
  tokenUrl: string;
  keyPath: string;
  status(): string;
  /** Every request, as `METHOD path`. */
  calls: string[];
  /** Answer start with HTTP 500 (a VM that cannot be started). */
  failStart: boolean;
  close(): Promise<void>;
}

const INSTANCE = "fake-project/us-central1-a/fake-vm";
const STEP_MS = 300;

export async function startFakeGcp(dir: string): Promise<FakeGcp> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyPath = join(dir, "gcp-key.json");
  writeFileSync(keyPath, JSON.stringify({ type: "service_account", client_email: "vm@fake.iam", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }), { mode: 0o600 });
  let status = "TERMINATED";
  const token = "fake-access-token";
  const timers = new Set<NodeJS.Timeout>();
  const later = (next: string) => {
    const t = setTimeout(() => {
      timers.delete(t);
      status = next;
    }, STEP_MS);
    timers.add(t);
  };
  const fake: FakeGcp = {
    instance: INSTANCE,
    computeUrl: "",
    tokenUrl: "",
    keyPath,
    status: () => status,
    calls: [],
    failStart: false,
    close: () => new Promise((done) => server.close(() => done())),
  };
  const server = createServer((req, res) => {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? "/", "http://x");
    fake.calls.push(`${req.method} ${url.pathname}`);
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      if (url.pathname === "/token") {
        const assertion = new URLSearchParams(body).get("assertion") ?? "";
        const [head, claims, sig] = assertion.split(".");
        const ok = Boolean(head && claims && sig) && createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(publicKey, Buffer.from(sig!, "base64url"));
        return ok ? json(200, { access_token: token, expires_in: 3600 }) : json(401, { error: "invalid_grant" });
      }
      if (req.headers.authorization !== `Bearer ${token}`) return json(401, { error: { message: "no token" } });
      const base = `/compute/v1/projects/fake-project/zones/us-central1-a/instances/fake-vm`;
      if (req.method === "GET" && url.pathname === base) {
        return json(200, { status, networkInterfaces: [{ accessConfigs: [status === "RUNNING" ? { natIP: "127.0.0.1" } : {}] }] });
      }
      if (req.method === "POST" && url.pathname === `${base}/start`) {
        if (fake.failStart) return json(500, { error: { message: "ZONE_RESOURCE_POOL_EXHAUSTED" } });
        if (status === "TERMINATED") {
          status = "STAGING";
          later("RUNNING");
        }
        return json(200, { status: "RUNNING" });
      }
      if (req.method === "POST" && url.pathname === `${base}/stop`) {
        if (status === "RUNNING" || status === "STAGING") {
          status = "STOPPING";
          later("TERMINATED");
        }
        return json(200, { status: "RUNNING" });
      }
      json(404, { error: { message: "not found" } });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as AddressInfo).port;
  fake.computeUrl = `http://127.0.0.1:${port}/compute/v1`;
  fake.tokenUrl = `http://127.0.0.1:${port}/token`;
  const close = fake.close;
  fake.close = async () => {
    for (const t of timers) clearTimeout(t);
    await close();
  };
  return fake;
}
