// Phase 14 (remote access), Task 13: hygiene. After a full pair / connect / revoke cycle no secret
// reaches a log, an output stream or a file outside its sealed store; quitting every instance or
// hard-killing the host leaves no listener, advert or proxy socket behind.
//
// How this can fail (written before the code):
// - a log line, an error message or a logged URL carries a secret the harness knows: the host's or
//   a device's private key (any encoding: DER, PEM body, raw seed, as base64, base64url or hex), a
//   Better Auth session token or attempt cookie, an ID token, an attempt id, a pairing nonce or a
//   request nonce, an account refresh token, a window's loopback token;
// - a quit leaves A's LAN listener bound, a `dns-sd` advert or its guard running, or a client's
//   proxy socket to the host open (B's or C's server keeps an ESTABLISHED socket to A's LAN port);
// - a quit leaves any process of an instance alive (a server, a PTY, a helper);
// - a SIGKILL of A's main (no JS runs) leaves A's server, its `dns-sd` guard and child, a shell it
//   spawned, or its LAN port behind; or B and C keep sockets to the dead host's port.
//
// The rig per test (each test ends its instances): A signed in as the owner with remote access on
// (loopback bind, the per-run `_aftermath-e2e-<id>._tcp` type, the LAN tap in a scratch dir outside
// every data dir), B (the owner's own Mac) and C (Ayşe's) really paired through the UI
// (`helpers/phase14-pairing`), both with their remote windows open. Evidence holds counts, ports,
// pids and timings only, never a secret.
import { spawnSync } from "node:child_process";
import { createDecipheriv, type KeyObject, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser } from "./helpers/auth-browser";
import { dnsSdProcessesFor, guardPidsFor, macNames, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { startFakeIssuer } from "./helpers/fake-oidc";
import { tapConnections, tapPairMessages, tapRequestHeads, wsTextMessages } from "./helpers/lan-tap";
import { rawRpc } from "./helpers/observe";
import { descendantsOf, psAll } from "./helpers/packaged";
import { appServerPid } from "./helpers/perf";
import {
  DATA_KEY_FILE,
  disposeInstances,
  type Instance,
  type InstanceName,
  KEYCHAIN_DIR,
  launchInstance,
  openStandIn,
  p14,
  scanForSecrets,
  STAND_IN_KEY_FILE,
  UI_MS,
} from "./helpers/phase14";
import {
  capturedUrls,
  deviceOf,
  type HostAddress,
  openRemoteWindow,
  type PairedDevice,
  type PairingAuth,
  pair,
  proxySession,
  signInAccount,
  turnOn,
} from "./helpers/phase14-pairing";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;

test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type (remote-packaged covers the probe)");

// ---------------------------------------------------------------- values

const DB_FILE = "aftermath.db";
const AYSE_DEVICE = "Ayşe's MacBook Air";
/** Three apps, three sign-ins, two account pairing rounds, two approvals, two remote windows. */
const TEST_MS = 300_000;
/** Spec: revoke reaches live sockets in ≤ 1 s; the scan waits a little past it. */
const REVOKE_SETTLE_MS = 1_500;
/** Phase 8's binding hard-kill budget (`HARD_KILL_REAP_MS`): everything gone within 5 s. */
const HARD_KILL_REAP_MS = 5_000;
/** A clean quit has the same bound (the app's own shutdown, then the kernel). */
const QUIT_REAP_MS = 10_000;
const POLL_MS = 100;
/** The pairing route on the LAN tap (spec, exact). */
const PAIR_PATH = "/pair";
const NONCE_HEADER = /^aftermath-nonce:\s*(\S+)\s*$/im;
/** ed25519 pkcs8 DER ends in the 32-byte private seed. */
const ED25519_SEED_BYTES = 32;
/** A positive control: a line every instance's server writes to its log as it starts. */
const CONTROL_LINE = "[server] agent claude";
/** The capture browser's executable (`helpers/auth-browser`: Playwright's headless shell). */
const CAPTURE_BROWSER_BINARY = "chrome-headless-shell";

// ---------------------------------------------------------------- the rig

type Rig = {
  a: Instance;
  b: Instance;
  c: Instance;
  host: HostAddress;
  type: string;
  tapFile: string;
  alpha: string;
  bDevice: PairedDevice;
  cDevice: PairedDevice;
  bWindow: Page;
  cWindow: Page;
};

let auth: PairingAuth | undefined;
let live: Instance[] = [];
let scratch: string[] = [];
let namesBefore: ReturnType<typeof macNames> | undefined;

test.beforeAll(() => {
  namesBefore = macNames();
});
test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeInstances(live);
  live = [];
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
  await auth?.browser.close().catch(() => undefined);
  await auth?.issuer.close().catch(() => undefined);
  auth = undefined;
  stopDnsSd();
});
test.afterAll(() => {
  // Owner ruling (2026-12-01): the run never renames this Mac.
  expect(macNames(), "ComputerName and LocalHostName unchanged by the run").toEqual(namesBefore);
  writeReport();
});

const query = (inst: Instance, sql: string, ...params: (string | number)[]): Record<string, unknown>[] => {
  const db = new DatabaseSync(join(inst.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  } finally {
    db.close();
  }
};

const launch = (name: InstanceName, type: string, extra: Record<string, string> = {}): Promise<Instance> =>
  launchInstance(name, {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: type,
      AFTERMATH_AUTH_URL: auth!.issuer.authUrl,
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
      ...extra,
    },
  }).then((inst) => {
    live.push(inst);
    return inst;
  });

async function rig(): Promise<Rig> {
  auth = { issuer: await startFakeIssuer(), browser: await captureBrowser() };
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const tapDir = mkdtempSync(join(tmpdir(), "aftermath-p14-tap-"));
  scratch.push(tapDir);
  const tapFile = join(tapDir, "lan.tap");
  const a = await launch("A", type, { AFTERMATH_TEST_LAN_TAP: tapFile });
  const b = await launch("B", type);
  const c = await launch("C", type, { AFTERMATH_TEST_DEVICE_NAME: AYSE_DEVICE });
  await signInAccount(auth, a, "owner");
  await signInAccount(auth, b, "owner");
  await signInAccount(auth, c, "ayse");
  const host = await turnOn(a);
  const alpha = String(query(a, `SELECT id FROM projects ORDER BY rowid LIMIT 1`)[0]!.id);
  await pair(auth, a, b, host, "owner", []);
  await pair(auth, a, c, host, "ayse", [alpha]);
  const bDevice = deviceOf(a, b, host.hostId);
  const cDevice = deviceOf(a, c, host.hostId);
  const bWindow = await openRemoteWindow(b, host.hostId);
  const cWindow = await openRemoteWindow(c, host.hostId);
  return { a, b, c, host, type, tapFile, alpha, bDevice, cDevice, bWindow, cWindow };
}

// ---------------------------------------------------------------- secrets the harness knows

/** Every encoding a private key could leak in: pkcs8 DER and the raw seed as base64/base64url/hex, and the PEM body's first line. */
const keyForms = (key: KeyObject): string[] => {
  const der = key.export({ format: "der", type: "pkcs8" });
  const seed = der.subarray(der.length - ED25519_SEED_BYTES);
  const pemLine = key.export({ format: "pem", type: "pkcs8" }).toString().split("\n")[1] ?? "";
  const unpadded = (b: Buffer) => b.toString("base64").replace(/=+$/, "");
  return [unpadded(der), der.toString("base64url"), der.toString("hex"), unpadded(seed), seed.toString("base64url"), seed.toString("hex"), pemLine];
};

/** A's host key, opened the way A's server opens it (the stand-in holds the data key; `v1.<iv>.<ct>.<tag>`). */
const hostKeyOf = async (a: Instance): Promise<KeyObject> => {
  const { createPrivateKey } = await import("node:crypto");
  const sealed = String(query(a, `SELECT private_key_sealed AS s FROM remote_host`)[0]?.s ?? "");
  const dataKey = Buffer.from(openStandIn(join(a.keychainDir, STAND_IN_KEY_FILE), join(a.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE)), "base64");
  const [version, iv, ct, tag] = sealed.split(".");
  if (version !== "v1") throw new Error(`A's sealed host key has version ${String(version)}`);
  const decipher = createDecipheriv("aes-256-gcm", dataKey, Buffer.from(iv!, "base64url"));
  decipher.setAuthTag(Buffer.from(tag!, "base64url"));
  const der = Buffer.concat([decipher.update(Buffer.from(ct!, "base64url")), decipher.final()]);
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
};

/** The pairing nonces (`hostNonce`, `clientNonce`) of every `/pair` socket, and every request nonce, from A's LAN tap. */
const tappedNonces = (tapFile: string): { pairing: string[]; requests: string[] } => {
  const pairing: string[] = [];
  // Both directions: the client's frames (`clientNonce`) and the host's answers (`hostNonce`).
  const pairConns = [...tapConnections(tapFile).values()].filter((c) => c.in.toString("latin1").startsWith(`GET ${PAIR_PATH}`));
  const messages = [...tapPairMessages(tapFile, PAIR_PATH), ...pairConns.map((c) => wsTextMessages(c.out))];
  for (const conn of messages) {
    for (const text of conn) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      for (const field of ["hostNonce", "clientNonce"]) {
        const v = (parsed as Record<string, unknown> | null)?.[field];
        if (typeof v === "string" && v.length > 0) pairing.push(v);
      }
    }
  }
  const requests = tapRequestHeads(tapFile)
    .map((h) => NONCE_HEADER.exec(h.head.toString("latin1"))?.[1])
    .filter((v): v is string => v !== undefined);
  return { pairing, requests };
};

/** Every `attempt=` value in the URLs an instance's main would have opened. */
const attemptIds = async (inst: Instance): Promise<string[]> =>
  (await capturedUrls(inst))
    .map((u) => {
      try {
        return new URL(u).searchParams.get("attempt") ?? "";
      } catch {
        return "";
      }
    })
    .filter((v) => v.length > 0);

const windowToken = (page: Page): Promise<string> => page.evaluate(() => (window as unknown as { aftermath: { token: string } }).aftermath.token);

// ---------------------------------------------------------------- sockets and processes

/**
 * `lsof` rows (`command pid … name`) for any TCP socket on `port`, in any state, held by our own
 * processes: the instances' trees (`own`, read before the quit, so an orphan still counts) and
 * this worker's descendants. Left out: the capture browser (it keeps sign-in sockets to the
 * instances' loopback servers in CLOSE_WAIT until it closes) and every other process on the Mac.
 * Once freed, the port is an ephemeral port like any other; another app can take it for its own
 * connection (seen: Tailscale's IPNExtension, `10.0.20.93:<port>->…:443 (CLOSED)`). That is not a
 * leak.
 */
const tcpOn = (port: number, own: readonly number[]): string[] => {
  const tree = descendantsOf(process.pid);
  const harness = new Set(tree.filter((r) => r.command.includes(CAPTURE_BROWSER_BINARY)).map((r) => r.pid));
  const ours = new Set([...own, ...tree.map((r) => r.pid)].filter((p) => !harness.has(p)));
  return spawnSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`], { encoding: "utf8" })
    .stdout.split("\n")
    .slice(1)
    .filter((l) => l.trim() !== "" && ours.has(Number(l.trim().split(/\s+/)[1])));
};

/*
 * No separate "mDNS socket" census (review M4): Aftermath never opens UDP 5353; its only mDNS
 * channel is `dns-sd`'s Unix socket to mDNSResponder, which `lsof` shows without a path. The
 * processes holding it (`dns-sd` and its guard) are counted by `dnsSd` and `guards` below, with
 * positive controls before the quit or kill.
 */

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/** Every live process whose command line names one of `roots` (an instance's scratch HOME or data dir). */
const processesNaming = (roots: readonly string[]): string[] =>
  psAll()
    .filter((r) => r.pid !== process.pid && roots.some((root) => r.command.includes(root)))
    .map((r) => `${r.pid} ${r.command.slice(0, 160)}`);

async function until<T>(read: () => T, done: (v: T) => boolean, ms: number): Promise<{ value: T; ms: number; met: boolean }> {
  const t0 = Date.now();
  for (;;) {
    const value = read();
    if (done(value)) return { value, ms: Date.now() - t0, met: true };
    if (Date.now() - t0 > ms) return { value, ms: Date.now() - t0, met: false };
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

type Census = {
  pidsAlive: number[];
  lanSockets: string[];
  serverPortSockets: string[];
  dnsSd: string[];
  guards: number[];
  namedProcesses: string[];
};

/**
 * `onlyOwnGuards`: count only the guards and `dns-sd` in `pids`. A hard kill of A leaves B's and C's
 * running, rightly: their discovery browse, and their own adverts of the same type (signing in turns
 * remote access on). A's own are in A's tree; a guard left with no parent is a leak whoever started it.
 */
const census = (o: { pids: number[]; lanPort: number; serverPorts: number[]; type: string; roots: string[]; onlyOwnGuards?: boolean }): Census => ({
  pidsAlive: o.pids.filter(alive),
  lanSockets: tcpOn(o.lanPort, o.pids),
  serverPortSockets: o.serverPorts.flatMap((p) => tcpOn(p, o.pids)),
  dnsSd: dnsSdProcessesFor(o.type).filter((line) => o.onlyOwnGuards !== true || o.pids.includes(Number.parseInt(line, 10))),
  guards: guardPidsFor(o.type).filter((p) => o.onlyOwnGuards !== true || o.pids.includes(p) || psAll().some((r) => r.pid === p && r.ppid === 1)),
  namedProcesses: processesNaming(o.roots),
});

const clean = (c: Census): boolean =>
  c.pidsAlive.length === 0 &&
  c.lanSockets.length === 0 &&
  c.serverPortSockets.length === 0 &&
  c.dnsSd.length === 0 &&
  c.guards.length === 0 &&
  c.namedProcesses.length === 0;

/** An instance's own processes: its main, its server and every descendant of either. */
const processTree = async (inst: Instance): Promise<number[]> => {
  const main = inst.app.process().pid!;
  const server = await appServerPid(inst.page);
  const rows = psAll();
  return [...new Set([main, server, ...descendantsOf(main, rows).map((r) => r.pid), ...descendantsOf(server, rows).map((r) => r.pid)])];
};

/** The scratch roots an instance's processes can name (HOME, data dir). */
const rootsOf = (inst: Instance): string[] => [inst.home, inst.dataDir];

// ---------------------------------------------------------------- tests

test("hygiene-secret-scan", async () => {
  test.setTimeout(TEST_MS);
  const t = "hygiene-secret-scan";
  const r = await rig();
  // Connect: one proxied call from each remote window, a terminal the owner's Mac opens and types into.
  const bProxy = await proxySession(r.bWindow, r.host.hostId);
  const cProxy = await proxySession(r.cWindow, r.host.hostId);
  expect((await bProxy.call("GetAppInfo", {})).ok).toBe(true);
  expect((await cProxy.call("GetAppInfo", {})).ok).toBe(true);
  const term = await bProxy.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  expect(term.ok, "B (the owner's Mac) opens a terminal on A").toBe(true);
  const terminalId = (term as { ok: true; value: { terminalId: string } }).value.terminalId;
  expect((await bProxy.call("WriteTerminal", { terminalId, data: "echo hygiene\n" })).ok).toBe(true);
  bProxy.close();
  cProxy.close();
  await screenshot(r.bWindow, t, "b-remote-window");
  await screenshot(r.cWindow, t, "c-remote-window");

  // Everything the harness can know, read before the revoke ends C's pairing.
  const hostKey = await hostKeyOf(r.a);
  const windowTokens = await Promise.all([r.a.page, r.b.page, r.c.page, r.bWindow, r.cWindow].map(windowToken));

  // Revoke: C's device, from A's own window.
  const revoked = await rawRpc(r.a.page, "RevokeDevice", { deviceId: r.cDevice.deviceId });
  expect(revoked.ok, "A revokes C's device").toBe(true);
  await expect(r.cWindow.getByTestId("connection-chip")).not.toHaveAttribute("data-state", "online", { timeout: UI_MS });
  await new Promise((res) => setTimeout(res, REVOKE_SETTLE_MS));
  await screenshot(r.cWindow, t, "c-after-revoke");

  const nonces = tappedNonces(r.tapFile);
  const idTokens = auth!.issuer.lastIdTokens();
  const sessionTokens = auth!.browser.sessionTokens();
  const attemptCookies = auth!.browser.attemptCookies();
  const attempts = [...(await attemptIds(r.a)), ...(await attemptIds(r.b)), ...(await attemptIds(r.c))];
  const keys = [hostKey, r.bDevice.deviceKey, r.cDevice.deviceKey].flatMap(keyForms);
  const groups: Record<string, string[]> = {
    privateKeys: keys,
    sessionTokens,
    attemptCookies,
    idTokens,
    attemptIds: attempts,
    pairingNonces: nonces.pairing,
    requestNonces: nonces.requests,
    refreshTokens: auth!.issuer.refreshTokens(),
    windowTokens,
  };
  // The scan is not vacuous: every group the cycle must have produced holds values.
  for (const [name, values] of Object.entries(groups)) expect(values.length, `the harness knows some ${name}`).toBeGreaterThan(0);
  // Three account sign-ins and two pairing rounds: five ID tokens; two pairings: a host and a client nonce each.
  expect(idTokens.length).toBeGreaterThanOrEqual(5);
  expect(nonces.pairing.length).toBeGreaterThanOrEqual(4);
  // Positive controls: the scanner finds a value that IS in the output, and one that IS in each
  // data dir's database (A's host id: A's `remote_host`, B's and C's `paired_hosts`; review M5).
  for (const inst of [r.a, r.b, r.c]) {
    expect(scanForSecrets(inst, [CONTROL_LINE])).toContain("output");
    // The raw output is scanned on its own too: the log file is redacted, the pipes are not.
    expect(inst.output(), `${inst.name}'s raw output is read`).toContain("[remote] ");
    expect(scanForSecrets(inst, [r.host.hostId]).filter((h) => h.startsWith(`data:${DB_FILE}`)), `${inst.name}'s database is scanned`).not.toEqual([]);
  }

  const hits: Record<string, Record<string, string[]>> = {};
  for (const inst of [r.a, r.b, r.c]) {
    hits[inst.name] = {};
    for (const [name, values] of Object.entries(groups)) {
      const found = scanForSecrets(inst, values);
      if (found.length > 0) hits[inst.name]![name] = found;
    }
  }
  evidence(t, {
    counts: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])),
    keyEncodingsPerKey: keyForms(hostKey).length,
    scanned: ["data dir (database, WAL, logs, Electron profile, Keychain ciphertexts)", "Keychain stand-in dir", "main + server stdout/stderr"],
    hits,
  });
  expect(hits).toEqual({ A: {}, B: {}, C: {} });
});

test("hygiene-quit-clean", async () => {
  test.setTimeout(TEST_MS);
  const t = "hygiene-quit-clean";
  const r = await rig();
  // Live state worth leaking: a proxied stream from each window, a terminal on A.
  const bProxy = await proxySession(r.bWindow, r.host.hostId);
  const term = await bProxy.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  expect(term.ok).toBe(true);
  const instances = [r.a, r.b, r.c];
  const pids = (await Promise.all(instances.map(processTree))).flat();
  const serverPorts = await Promise.all(instances.map((i) => i.serverPort()));
  const roots = instances.flatMap(rootsOf);
  const before = census({ pids, lanPort: r.host.port, serverPorts, type: r.type, roots });
  // Positive controls: the census sees what it must later not see.
  expect(before.lanSockets.some((l) => /LISTEN/.test(l)), "A listens on its LAN port").toBe(true);
  expect(before.lanSockets.some((l) => /ESTABLISHED/.test(l)), "B's and C's links are connected").toBe(true);
  expect(before.dnsSd.length, "A's advert runs").toBeGreaterThan(0);
  // A's advert guard, plus any discovery browse guard a client runs for the same type.
  expect(before.guards.length).toBeGreaterThanOrEqual(1);
  // Every main and server is up (a short-lived helper child may already have exited).
  for (const inst of instances) expect(before.pidsAlive).toContain(inst.app.process().pid!);
  await screenshot(r.a.page, t, "a-before-quit");
  bProxy.close();

  const quitAt = Date.now();
  for (const inst of [r.c, r.b, r.a]) await inst.app.close();
  const after = await until(() => census({ pids, lanPort: r.host.port, serverPorts, type: r.type, roots }), clean, QUIT_REAP_MS);
  evidence(t, {
    processes: pids.length,
    lanPort: r.host.port,
    serverPorts,
    before: { lanSockets: before.lanSockets.length, dnsSd: before.dnsSd.length, guards: before.guards.length },
    after: after.value,
    cleanAfterMs: after.met ? after.ms : null,
    quitAt,
  });
  expect(after.value).toEqual({ pidsAlive: [], lanSockets: [], serverPortSockets: [], dnsSd: [], guards: [], namedProcesses: [] });
});

test("hygiene-kill-clean", async () => {
  test.setTimeout(TEST_MS);
  const t = "hygiene-kill-clean";
  const r = await rig();
  const bProxy = await proxySession(r.bWindow, r.host.hostId);
  const term = await bProxy.call("OpenTerminal", { projectId: r.alpha, cols: 80, rows: 24 });
  expect(term.ok).toBe(true);
  const aPids = await processTree(r.a);
  const aServerPort = await r.a.serverPort();
  const bServer = await appServerPid(r.b.page);
  const cServer = await appServerPid(r.c.page);
  expect(aPids.length, "A's main, server, advert guard and the terminal's shell").toBeGreaterThanOrEqual(4);
  const before = census({ pids: aPids, lanPort: r.host.port, serverPorts: [aServerPort], type: r.type, roots: rootsOf(r.a), onlyOwnGuards: true });
  expect(before.lanSockets.some((l) => /ESTABLISHED/.test(l))).toBe(true);
  expect(before.dnsSd.length).toBeGreaterThan(0);
  bProxy.close();

  // SIGKILL of A's main only: no JS runs anywhere in A; its server and children must still go.
  const killedAt = Date.now();
  process.kill(r.a.app.process().pid!, "SIGKILL");
  const after = await until(() => census({ pids: aPids, lanPort: r.host.port, serverPorts: [aServerPort], type: r.type, roots: rootsOf(r.a), onlyOwnGuards: true }), clean, HARD_KILL_REAP_MS);
  // B's and C's servers hold no socket to the dead host's port (its rows above are empty), and they live on.
  expect(alive(bServer) && alive(cServer), "B and C keep running").toBe(true);
  await expect(r.bWindow.getByTestId("connection-chip")).not.toHaveAttribute("data-state", "online", { timeout: UI_MS });
  await screenshot(r.bWindow, t, "b-host-gone");
  // A is gone: dispose must not try to close it again through Playwright.
  live = live.filter((i) => i !== r.a);
  evidence(t, {
    aProcesses: aPids.length,
    lanPort: r.host.port,
    killedAt,
    goneAfterMs: after.met ? after.ms : null,
    budgetMs: HARD_KILL_REAP_MS,
    after: after.value,
  });
  expect(after.value).toEqual({ pidsAlive: [], lanSockets: [], serverPortSockets: [], dnsSd: [], guards: [], namedProcesses: [] });
  expect(after.ms).toBeLessThanOrEqual(HARD_KILL_REAP_MS);
});
