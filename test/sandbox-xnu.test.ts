import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { DockerSandbox } from "eve/sandbox/docker";

import { xnuConfig, type XnuConfig } from "../agent/lib/config.ts";
import { effectiveVerification, holdReasons } from "../agent/lib/guards.ts";
import { baseRuntime, failingJobsNeedMacos } from "../agent/lib/sandbox-router.ts";
import { computeVm, guestId, makeHelper, sshArgv, XnuManager, xnuConnection, type Vm, type VmStatus } from "../agent/lib/sandbox-xnu.ts";
import { startFakeGcp } from "../faultkit/radoub/fake-gcp.ts";

const FAKE_HELPER = resolve(import.meta.dirname, "..", "faultkit", "radoub", "fake-xnu-helper.ts");

const SSH_ENV = {
  RADOUB_XNU_INSTANCE: "my-project/us-central1-a/my-vm",
  RADOUB_XNU_GCP_KEY_PATH: "/k/gcp.json",
  RADOUB_XNU_SSH_KEY_PATH: "/k/ssh",
  RADOUB_XNU_KNOWN_HOSTS_PATH: "/k/known_hosts",
};

test("xnuConfig: off unless RADOUB_XNU_INSTANCE is set; defaults and validation", () => {
  assert.equal(xnuConfig({}), undefined);
  const c = xnuConfig(SSH_ENV)!;
  assert.equal(c.instanceUrl, "https://compute.googleapis.com/compute/v1/projects/my-project/zones/us-central1-a/instances/my-vm");
  assert.equal(c.tokenUrl, "https://oauth2.googleapis.com/token");
  assert.deepEqual(c.transport, { kind: "ssh", user: "george", keyPath: "/k/ssh", knownHostsPath: "/k/known_hosts", hostKeyAlias: "xnu-runner" });
  assert.equal(c.idleMs, 15 * 60_000);
  assert.equal(c.maxGuests, 1);
  assert.throws(() => xnuConfig({ ...SSH_ENV, RADOUB_XNU_INSTANCE: "my-vm" }), /<project>\/<zone>\/<instance>/);
  assert.throws(() => xnuConfig({ ...SSH_ENV, RADOUB_XNU_SSH_KEY_PATH: "" }), /RADOUB_XNU_SSH_KEY_PATH is not set/);
  assert.throws(() => xnuConfig({ ...SSH_ENV, RADOUB_XNU_IDLE_MINUTES: "-1" }), /RADOUB_XNU_IDLE_MINUTES/);
  assert.throws(() => xnuConfig({ ...SSH_ENV, RADOUB_XNU_SSH_USER: "x;rm" }), /Unix user name/);
  // Credentials travel there: plain http only to loopback, and only in test mode.
  assert.throws(() => xnuConfig({ ...SSH_ENV, RADOUB_XNU_COMPUTE_URL: "http://example.com" }), /https URL/);
  assert.throws(() => xnuConfig({ ...SSH_ENV, RADOUB_XNU_HELPER: "node fake.ts" }), /RADOUB_TEST_MODE=1/);
  const t = xnuConfig({ ...SSH_ENV, RADOUB_TEST_MODE: "1", RADOUB_XNU_HELPER: "node fake.ts /d", RADOUB_XNU_COMPUTE_URL: "http://127.0.0.1:9/compute/v1" })!;
  assert.deepEqual(t.transport, { kind: "local", command: ["node", "fake.ts", "/d"] });
});

test("sshArgv pins the host key, never prompts, and ends options before the verb", () => {
  const transport = { kind: "ssh" as const, user: "george", keyPath: "/k/ssh", knownHostsPath: "/k/kh", hostKeyAlias: "xnu-runner" };
  const argv = sshArgv(transport, "/run/x", "34.1.2.3", "exec", ["aa", "bb"]);
  const opts = argv.filter((_, i) => argv[i - 1] === "-o");
  for (const want of ["StrictHostKeyChecking=yes", "BatchMode=yes", "HostKeyAlias=xnu-runner", "UserKnownHostsFile=/k/kh", "IdentitiesOnly=yes", "ClearAllForwardings=yes"]) {
    assert.ok(opts.includes(want), want);
  }
  assert.deepEqual(argv.slice(-5), ["george@34.1.2.3", "--", "exec", "aa", "bb"]);
  assert.deepEqual(argv.slice(0, 2), ["-F", "/dev/null"]);
  assert.throws(() => sshArgv(transport, "/run/x", "-oProxyCommand=x", "status", []), /IPv4/);
});

test("guestId is a stable 24-hex name that does not reveal the session id", () => {
  assert.match(guestId("wrun_abc"), /^[0-9a-f]{24}$/);
  assert.equal(guestId("wrun_abc"), guestId("wrun_abc"));
  assert.notEqual(guestId("wrun_abc"), guestId("wrun_abd"));
});

test("failingJobsNeedMacos: a failing macOS job picks the guest, also next to a failing Linux gate", () => {
  const job = (conclusion: string, label: string) => ({ conclusion, labels: [label] });
  assert.equal(failingJobsNeedMacos([job("failure", "macos-latest"), job("failure", "ubuntu-latest")]), true);
  assert.equal(failingJobsNeedMacos([job("success", "macos-latest"), job("failure", "ubuntu-latest")]), false);
  assert.equal(failingJobsNeedMacos([job("cancelled", "macos-15")]), true);
  assert.equal(failingJobsNeedMacos([]), false);
});

test("verified-macos-hosted: only from a macOS guest, and counts as verified for the hold", () => {
  assert.equal(effectiveVerification("verified-locally", "xnu"), "verified-macos-hosted");
  assert.equal(effectiveVerification("verified-macos-hosted", "xnu"), "verified-macos-hosted");
  assert.equal(effectiveVerification("unverified-macos", "xnu"), "unverified-macos");
  assert.equal(effectiveVerification("verified-locally", undefined), "verified-locally");
  assert.throws(() => effectiveVerification("verified-macos-hosted", undefined), /sandbox is Linux/);
  assert.deepEqual(holdReasons("", "verified-macos-hosted"), []);
  // The weakened-test hold stays whatever the verification.
  const weakened = "diff --git a/Tests/FooTests.swift b/Tests/FooTests.swift\n--- a/Tests/FooTests.swift\n+++ b/Tests/FooTests.swift\n-    XCTAssertEqual(a, b)\n";
  assert.equal(holdReasons(weakened, "verified-macos-hosted").length, 1);
});

test("baseRuntime reads a real eve environment and refuses anything else", () => {
  const runtime = baseRuntime(DockerSandbox.dockerfile());
  assert.equal(typeof runtime.implementation.start, "function");
  assert.throws(() => baseRuntime({}), /does not expose/);
});

test("computeVm signs a JWT the token endpoint accepts, then gets, starts and stops the instance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "radoub-xnu-gcp-"));
  const gcp = await startFakeGcp(dir);
  try {
    const config = xnuConfig({ RADOUB_TEST_MODE: "1", RADOUB_XNU_INSTANCE: gcp.instance, RADOUB_XNU_GCP_KEY_PATH: gcp.keyPath, RADOUB_XNU_COMPUTE_URL: gcp.computeUrl, RADOUB_XNU_TOKEN_URL: gcp.tokenUrl, RADOUB_XNU_HELPER: "true" })!;
    const vm = computeVm(config);
    assert.deepEqual(await vm.get(), { status: "TERMINATED" });
    await vm.start();
    await new Promise((done) => setTimeout(done, 400));
    assert.deepEqual(await vm.get(), { status: "RUNNING", ip: "127.0.0.1" });
    await vm.stop();
    assert.deepEqual(gcp.calls.filter((c) => c.startsWith("POST /token")).length, 1, "the token is cached");
    // A key the endpoint does not know is refused, and the error says only the code.
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
    writeFileSync(join(dir, "other.json"), JSON.stringify({ client_email: "x@y", private_key: other }));
    await assert.rejects(computeVm({ ...config, keyPath: join(dir, "other.json") }).get(), /HTTP 401 invalid_grant/);
  } finally {
    await gcp.close();
  }
});

/** An in-memory VM: start takes two polls to come up. */
function memoryVm(initial: VmStatus = "TERMINATED"): Vm & { status: VmStatus; starts: number; stops: number } {
  let pending = 0;
  const vm = {
    status: initial,
    starts: 0,
    stops: 0,
    async get() {
      if (pending > 0 && --pending === 0) vm.status = vm.status === "STAGING" ? "RUNNING" : "TERMINATED";
      return { status: vm.status, ...(vm.status === "RUNNING" ? { ip: "127.0.0.1" } : {}) };
    },
    async start() {
      vm.starts += 1;
      vm.status = "STAGING";
      pending = 2;
    },
    async stop() {
      vm.stops += 1;
      vm.status = "STOPPING";
      pending = 1;
    },
  };
  return vm;
}

function managerWith(overrides: Partial<XnuConfig> = {}, vm = memoryVm()) {
  const dir = mkdtempSync(join(tmpdir(), "radoub-xnu-fake-"));
  const config: XnuConfig = {
    instanceUrl: "http://127.0.0.1:9/x",
    tokenUrl: "http://127.0.0.1:9/t",
    keyPath: "/none",
    transport: { kind: "local", command: [process.execPath, "--experimental-strip-types", "--no-warnings", FAKE_HELPER, dir] },
    idleMs: 0,
    maxGuests: 1,
    slotWaitMs: 0,
    guestIdleMs: 60 * 60_000,
    ...overrides,
  };
  let clock = 1_000_000;
  const manager = new XnuManager({ config, vm, helper: makeHelper(config), log: () => {}, now: () => clock, sleep: async (ms) => void (clock += ms), pollMs: 10 });
  return { manager, vm, dir, advance: (ms: number) => void (clock += ms), calls: () => readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") };
}

const text = (s: ReadableStream<Uint8Array>) => new Response(s).text();

async function run(connection: ReturnType<typeof xnuConnection>, command: string) {
  const p = await connection.spawn({ command, env: { FOO: "bar" }, workingDirectory: "/Users/xnu/workspace" });
  const [stdout, stderr, { exitCode }] = await Promise.all([text(p.stdout), text(p.stderr), p.wait()]);
  return { stdout, stderr, exitCode };
}

test("XnuManager starts a stopped VM for the first guest, runs commands, and stops the VM once idle", async () => {
  const { manager, vm } = managerWith();
  const id = guestId("s1");
  await manager.acquire(id);
  assert.equal(vm.starts, 1);
  const c = xnuConnection(manager, id);
  assert.deepEqual(await run(c, "echo $FOO $CI $AI_AGENT; exit 3"), { stdout: "bar true eve\n", stderr: "", exitCode: 3 });
  await c.writeFiles({ files: [{ path: "/Users/xnu/workspace/a/b.bin", content: new Uint8Array([0, 255]) }] });
  assert.deepEqual(await c.readFile({ path: "/Users/xnu/workspace/a/b.bin" }), new Uint8Array([0, 255]));
  assert.equal(await c.readFile({ path: "/Users/xnu/workspace/none" }), null);
  await assert.rejects(c.readFile({ path: "/Users/xnu/workspace/a" }), /is a directory/);
  await c.removePath({ path: "/Users/xnu/workspace/a", recursive: true, force: true });
  assert.equal(await c.readFile({ path: "/Users/xnu/workspace/a/b.bin" }), null);

  await manager.sweep();
  assert.equal(vm.stops, 0, "a VM with a guest is not stopped");
  await manager.release(id);
  await manager.sweep();
  assert.equal(vm.stops, 1);
  assert.equal(vm.status, "TERMINATED");
});

test("XnuManager leaves a VM it never used alone, and keeps one guest per slot", async () => {
  const idle = managerWith({}, memoryVm("RUNNING"));
  await idle.manager.sweep();
  assert.equal(idle.vm.stops, 0, "not started or used by this process");

  const { manager } = managerWith({ maxGuests: 1, slotWaitMs: 50 });
  await manager.acquire(guestId("a"));
  await assert.rejects(manager.acquire(guestId("b")), /slot\(s\) are busy/);
});

test("a guest that dies is replaced once per use, with a notice instead of the first command", async () => {
  const { manager, dir, calls } = managerWith();
  const id = guestId("s2");
  await manager.acquire(id);
  const c = xnuConnection(manager, id);
  assert.equal((await run(c, "true")).exitCode, 0);
  writeFileSync(join(dir, "die-at-exec-2"), "");
  const died = await run(c, "echo never");
  assert.equal(died.exitCode, 254);
  assert.match(died.stderr, /the guest is gone/);
  const notice = await run(c, "echo first after");
  assert.equal(notice.exitCode, 255);
  assert.match(notice.stderr, /Call checkout_commit again/);
  assert.equal((await run(c, "echo ok")).stdout, "ok\n");
  assert.equal(calls().filter((l) => l.startsWith("start ")).length, 2);
});

test("a guest that will not boot fails acquire, so the router can fall back", async () => {
  const { manager, dir } = managerWith();
  writeFileSync(join(dir, "fail-start"), "");
  await assert.rejects(manager.acquire(guestId("s3")), /start exited 1: radoub-xnu: boot failed/);
});

test("a stale guest is torn down by the idle sweep", async () => {
  const { manager, advance, calls } = managerWith({ guestIdleMs: 5 * 60_000 });
  const id = guestId("s4");
  await manager.acquire(id);
  advance(6 * 60_000);
  await manager.sweep();
  assert.ok(calls().includes(`stop ${id}`));
  assert.deepEqual(manager.snapshot().guests, []);
});

test("a command that itself exits 254 or 255 does not cost the guest", async () => {
  const { manager, calls } = managerWith();
  const id = guestId("s5");
  await manager.acquire(id);
  const c = xnuConnection(manager, id);
  assert.equal((await run(c, "exit 254")).exitCode, 254);
  assert.equal((await run(c, "exit 255")).exitCode, 255);
  assert.equal((await run(c, "echo still")).stdout, "still\n", "no restart notice");
  assert.equal(calls().filter((l) => l.startsWith("start ")).length, 1);
});

test("a long command goes to the guest as a file, and a running command keeps its guest", async () => {
  const { manager, advance, calls } = managerWith({ guestIdleMs: 5 * 60_000 });
  const id = guestId("s6");
  await manager.acquire(id);
  const c = xnuConnection(manager, id);
  const long = `echo ${"'q'".repeat(3000)} | wc -c`;
  assert.equal((await run(c, long)).stdout.trim(), "3001");
  assert.ok(calls().some((l) => l.startsWith("put ")));
  const p = await c.spawn({ command: "sleep 1; echo done", env: {}, workingDirectory: "/Users/xnu/workspace" });
  advance(10 * 60_000);
  await manager.sweep();
  assert.deepEqual(manager.snapshot().guests, [id], "not torn down under a running command");
  assert.equal(await text(p.stdout), "done\n");
  await p.wait();
});

test("a guest replaced after the session idled starts with the notice", async () => {
  const { manager } = managerWith();
  const id = guestId("s7");
  await manager.acquire(id);
  const c = xnuConnection(manager, id, { replaced: true });
  assert.match((await run(c, "true")).stderr, /Call checkout_commit again/);
  assert.equal((await run(c, "echo ok")).stdout, "ok\n");
});

test("a VM that GCP accepted a start for but stays stopped fails fast", async () => {
  const vm = memoryVm();
  vm.start = async () => void (vm.starts += 1);
  const { manager } = managerWith({}, vm);
  await assert.rejects(manager.acquire(guestId("s8")), /still stopped after 90 s/);
});
