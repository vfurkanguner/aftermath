// Phase 14 (remote access), Task 7: the client link, the proxy and the remote window.
//
// How this can fail (written before the code):
// - Connect opens nothing, opens a second window for a host that already has one, or the window is
//   not titled `Aftermath — {hostName}`; the chip does not say `LAN · not encrypted`;
// - the remote window shows this Mac's own projects, or not the host's (alpha and beta);
// - the client sends a signed request before the host proved its pinned key (`/hello`), or keeps
//   going when the key changed;
// - the proxy parses, rewrites, batches or drops RPC frames (a malformed frame must reach the host
//   unchanged and the host's own answer come back), or dies on one;
// - streamed replies, approvals, a board move (exactly one run on the host), a review diff, a
//   terminal, search and bookmarks do not work through the proxy, or the host's own window does not
//   see the same state;
// - the renderer of a remote window holds a remote credential (a device key, a host pin) or a
//   global beyond `aftermath{serverUrl,token}` and `aftermathRemote{hostId,hostName}`; the main
//   process ever holds one;
// - the remote window's dock layout is stored on the host, overwrites this Mac's own layout, or is
//   lost when the window is opened again;
// - with different app versions the window does not say `Update Aftermath on both Macs`, or any
//   RPC other than the link's own `GetAppInfo` reaches the host.
//
// Rig: A (host) signed in through the fake auth Worker, remote access on (loopback bind, a per-test
// type, the LAN tap), projects alpha and beta. B (client) holds A's pin and a device key, written
// as `paired_hosts` exactly as a pairing stores it (the key sealed with B's own data key) while A
// holds the matching `paired_devices` row (Task 5's `pairing-seeded-equals-paired` proves seeded
// rows answer as paired ones). Windows hidden; the Mac-name guard runs after every test.
import { showSidebarTab } from "./helpers/sidebar-tab";
import { execFileSync } from "node:child_process";
import { createPrivateKey, randomBytes, createCipheriv, type KeyObject } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, ftruncateSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type IncomingMessage, request as httpRequest } from "node:http";
import { connect as netConnect, createServer as createNetServer, type Server as NetServer } from "node:net";
import WebSocket from "ws";
import { expect, type ElectronApplication, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { boardTabs, card as boardCard, createCard, dragCard, drawerTab, git as boardGit, makeBoardRepo, openBoardViaKey, streamValues } from "./helpers/board";
import { createWorktreeChatRpc } from "./helpers/worktree-chat";
import { closeSpotlight, itemsOf, openSpotlight, typeQuery } from "./helpers/spotlight";
import { type FakeHost, startFakeHost } from "./helpers/fake-host";
import { type MacNames, macNameGuard, macNameGuardFile, macNames, register as registerAdvert, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { currentRunId, RUN_ID_ENV } from "./helpers/run-id";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { expectEndsOnWorkerDone } from "./helpers/worker-done";
import { isNoiseWire, tapConnections, tapRequestHeads, wireConnections, wsTextMessages } from "./helpers/lan-tap";
import { clickNotification, notifyLog } from "./helpers/notify-sink";
import { rawRpc, rpcSession } from "./helpers/observe";
import {
  DATA_KEY_FILE,
  disposeInstances,
  type Instance,
  type InstanceName,
  KEYCHAIN_DIR,
  launchInstance,
  openStandIn,
  p14,
  relaunchInstance,
  STAND_IN_KEY_FILE,
  UI_MS,
} from "./helpers/phase14";
import { addProjectRpc, closeSettings, openSettings } from "./helpers/phase9";
import { newChatIn, send } from "./helpers/project";
import { media } from "./helpers/media";
import { deviceOf } from "./helpers/phase14-pairing";
import { seedTestReport, standInDevices } from "./helpers/phase14-devices";
import { openColumn } from "./helpers/phase11";
import { noiseRequest } from "./helpers/remote-rpc";
import { HEADER_NONCE, lanRequest, makeDevice, seedPairedDevice, signedHeaders } from "./helpers/remote-signer";
import { openTerminalViaKey, run, waitForLine } from "./helpers/terminal";
import { target } from "./helpers/target";
import { openEndedSteps } from "./helpers/steps";

const { screenshot, evidence, record, writeReport } = p14;
// In order, one test at a time ("default", not parallel): its tests advertise this Mac over Bonjour
// (dns-sd), and two of its adverts at once could collide and have macOS rename the Mac. Not serial:
// each test sets up and tears down its own rig, so one failure must not skip the tests after it
// (serial hid thread-move-pull behind an earlier failure). The rename guard keeps its baseline, flag
// and checks in files (`macNameGuard`), so they outlive the worker restart a failure causes.
test.describe.configure({ mode: "default" });
const SPEC = "phase-14-link";
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

// ---------------------------------------------------------------- spec values (restated, E2E cannot import the app)

const COPY_CHIP = "LAN · not encrypted";
const COPY_VERSION_MISMATCH = "Update Aftermath on both Macs";
const COPY_CONNECT = "Connect";
const windowTitle = (hostName: string): string => `Aftermath — ${hostName}`;
const PROXY_PREFIX = "/remote";
const RPC_PATH = "/rpc";
const DB_FILE = "aftermath.db";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const COPY_SIGN_IN_ACCOUNT = "Sign in";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
/** The client's own layout row for a host's window (`dock.ts` on the client). */
const REMOTE_LAYOUT_PREFIX = "remote:";
const LOCAL_LAYOUT_ID = "main";
const NAMES_SETTLE_MS = 5_000;
const TEST_APP_VERSION = "9.9.9-e2e";
/** After the mismatch shows, how long the test watches for any other RPC reaching A. */
const QUIET_WATCH_MS = 3_000;
const RPC_TIMEOUT_MS = 10_000;
const ONE_RUN_SETTLE_MS = 1_000;
const MALFORMED_FRAME = '{"_tag":"Request","id":"1","tag":"GetAppInfo","payload":{}, this is not json';
const SNAPSHOT_SUFFIX = ".heapsnapshot";
const CARD_TITLE = "echo card from B";
const PERSON_NAME = "Ayşe";
const COPY_REMOVED = (project: string): string => `Access to ${project} was removed`;
const HTTP_UNAUTHORIZED = 401;
const HTTP_SWITCHING = 101;
const HTTP_UNAVAILABLE = 503;
const WINDOW_TOKEN_PATH = "/window-token";
const WINDOW_RPC_PATH = "/local";
const CLOSE = { revoked: 4001, hostSignedOut: 4002, identityReset: 4003, unpaired: 4004 } as const;
/** How long a transient state must not turn final (a few backoff steps). */
const TRANSIENT_WATCH_MS = 4_000;
const LINK_MS = 20_000;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

// ---------------------------------------------------------------- the rig

let live: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
let scratch: string[] = [];

const guard = () => macNameGuard(test.info().project.outputDir, SPEC);
let namesBefore: MacNames;
test.beforeAll(() => {
  namesBefore = guard().baseline();
});
test.beforeEach(() => {
  test.skip(guard().renamed(), "this Mac's names changed during an earlier test: no further adverts");
});
test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeInstances(live);
  live = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
  stopDnsSd();
  await new Promise((r) => setTimeout(r, NAMES_SETTLE_MS));
  const after = macNames();
  // One entry per test run: a `--repeat-each` run repeats titles, so the repeat index is part of it.
  guard().check(info.repeatEachIndex > 0 ? `${info.title} #${info.repeatEachIndex}` : info.title, namesBefore, after);
  expect(after, "this Mac's ComputerName / LocalHostName changed during the test").toEqual(namesBefore);
});
test.afterAll(() => {
  const final = macNames();
  const perTest = guard().checks();
  const unchanged = JSON.stringify(final) === JSON.stringify(namesBefore) && !guard().renamed();
  evidence("phase-14-link-mac-names", { before: namesBefore, perTest, final, unchanged });
  writeReport();
  // Every worker's afterAll sees the checks of all the tests that ran so far (any worker), once each,
  // each measured against the one stored baseline.
  expect(new Set(perTest.map((c) => c.test)).size, "one name check per test that ran").toBe(perTest.length);
  for (const c of perTest) expect(c.before, `${c.test}: checked against the stored baseline`).toEqual(namesBefore);
  expect(unchanged, "this Mac's names are unchanged and no test flagged a rename").toBe(true);
});

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

const signInOwner = async (inst: Instance): Promise<void> => {
  const panel = await openSettings(inst.page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await expect(section.getByTestId("sign-in-aftermath")).toHaveText(COPY_SIGN_IN_ACCOUNT, { timeout: UI_MS });
  await section.getByTestId("sign-in-aftermath").click();
  await expect.poll(() => capturedUrls(inst).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(0);
  issuer!.setNextLogin("owner");
  const page = await browser!.follow((await capturedUrls(inst)).at(-1)!);
  // The sign-in ends on the Worker's own /done page (it opens aftermath://signed-in), not on localhost.
  await expectEndsOnWorkerDone(page, issuer!, "signed-in", PAGE_SIGNED_IN, UI_MS);
  await page.close();
  const owner = FAKE_ACCOUNTS.owner;
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${owner.name} · ${owner.email}`, { timeout: UI_MS });
  await inst.page.keyboard.press("Escape");
};

type RemoteHost = { on: boolean; hostId: string | null; hostPub: string | null; port: number | null; hostName: string };
const remoteHostOn = async (page: Page): Promise<RemoteHost & { hostId: string; hostPub: string; port: number }> => {
  const values = (await streamValues(page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => (x as RemoteHost).on), ms: UI_MS })) as RemoteHost[];
  const hit = [...values].reverse().find((h) => h.on);
  if (hit === undefined) throw new Error(`remote access never came on: ${JSON.stringify(values.at(-1))}`);
  return hit as RemoteHost & { hostId: string; hostPub: string; port: number };
};

type WorkspaceView = { projects: { project: { id: string; name: string; path: string } }[] };

const localValue = async <T>(page: Page, tag: string, payload: unknown): Promise<T> => {
  const exit = await rawRpc(page, tag, payload);
  if (!exit.ok) throw new Error(`${tag} failed: ${exit.tag}`);
  return exit.value as T;
};

type Seeded = { deviceId: string; deviceKey: KeyObject; devicePub: string; devicePrivD: string; pkcs8B64: string; sealed: string };

/**
 * B's `paired_hosts` row for A, exactly what a pairing's `store` writes: the host's pin, its name,
 * the device id A handed out, and the device key's pkcs8 DER sealed (`v1.<iv>.<ct>.<tag>`,
 * AES-256-GCM, base64url) with B's own data key (the Keychain stand-in holds it, base64).
 */
const seedPairedHost = (
  b: Instance,
  row: { hostId: string; name: string; hostPub: string; deviceId: string; deviceKey: KeyObject; address: string; port: number; pairedAs?: "owner" | "person"; routes?: { address: string; port: number }[] },
): string => {
  const dataKey = Buffer.from(openStandIn(join(b.keychainDir, STAND_IN_KEY_FILE), join(b.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE)), "base64");
  const der = row.deviceKey.export({ format: "der", type: "pkcs8" });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", dataKey, iv);
  const ct = Buffer.concat([cipher.update(der), cipher.final()]);
  const sealed = ["v1", iv.toString("base64url"), ct.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
  const db = new DatabaseSync(join(b.dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      `INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, last_addresses, paired_as, paired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.hostId, row.name, row.hostPub, row.deviceId, sealed, JSON.stringify(row.routes ?? [{ address: row.address, port: row.port }]), row.pairedAs ?? "owner", new Date().toISOString());
  } finally {
    db.close();
  }
  return sealed;
};

type Rig = {
  a: Instance;
  b: Instance;
  host: RemoteHost & { hostId: string; hostPub: string; port: number };
  alpha: { id: string; name: string };
  beta: { id: string; name: string };
  device: Seeded;
  tap: string;
  /** B's account on A. */
  accountId: string;
  /** The switches every instance of this rig shares (Task 8 launches C with them). */
  env: Record<string, string>;
};

const rig = async (bEnv: Record<string, string> = {}, opts: { as?: "owner" | "person"; aEnv?: Record<string, string>; deviceKind?: "mac" | "phone" } = {}): Promise<Rig> => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-link-"));
  scratch.push(dir);
  const tap = join(dir, "lan.tap");
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const base = { AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1", AFTERMATH_TEST_BONJOUR_TYPE: type, AFTERMATH_AUTH_URL: issuer.authUrl, AFTERMATH_TEST_OPEN_EXTERNAL: "capture" };
  const a = await launchInstance("A", { env: { ...base, AFTERMATH_TEST_LAN_TAP: tap, ...(opts.aEnv ?? {}) } });
  live.push(a);
  await signInOwner(a);
  await localValue(a.page, "SetRemoteAccess", { on: true });
  const host = await remoteHostOn(a.page);
  const workspace = (await streamValues(a.page, "WatchWorkspace", {}, { until: (v) => v.length > 0, ms: UI_MS }))[0] as WorkspaceView;
  const alpha = workspace.projects[0]!.project;
  const betaRepo = makeBoardRepo();
  scratch.push(dirname(betaRepo));
  const betaId = await addProjectRpc(a.page, betaRepo);
  const ws2 = (await streamValues(a.page, "WatchWorkspace", {}, { until: (v) => (v.at(-1) as WorkspaceView | undefined)?.projects.length === 2, ms: UI_MS })).at(-1) as WorkspaceView;
  const beta = ws2.projects.find((p) => p.project.id === betaId)!.project;

  const b = await launchInstance("B" as InstanceName, { env: { ...base, ...bEnv } });
  live.push(b);
  const keys = makeDevice();
  const kind = opts.as ?? "owner";
  const { accountId } = seedPairedDevice(join(a.dataDir, DB_FILE), keys, { name: kind === "owner" ? FAKE_ACCOUNTS.owner.name : PERSON_NAME, kind }, opts.deviceKind);
  // A person sees what the owner granted: alpha.
  if (kind === "person") await localValue(a.page, "SetGrants", { accountId, projectIds: [alpha.id] });
  const sealed = seedPairedHost(b, { hostId: host.hostId, name: host.hostName, hostPub: host.hostPub, deviceId: keys.deviceId, deviceKey: keys.deviceKey, address: "127.0.0.1", port: host.port, pairedAs: kind });
  const jwk = keys.deviceKey.export({ format: "jwk" }) as { d: string };
  const pkcs8B64 = (keys.deviceKey.export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64");
  return {
    a,
    b,
    host,
    alpha: { id: alpha.id, name: alpha.name },
    beta: { id: beta.id, name: beta.name },
    device: { ...keys, devicePrivD: jwk.d, pkcs8B64, sealed },
    tap,
    accountId,
    env: base,
  };
};

/** B: Settings → Other Macs → A's row → Connect; the new window's page once it exists. */
const connect = async (r: Rig): Promise<{ remote: Page; clickedAt: number }> => {
  const panel = await openSettings(r.b.page, "remote");
  const section = panel.getByTestId("settings-paired-hosts");
  const row = section.locator(`[data-testid="paired-host-row"][data-host-id="${r.host.hostId}"]`);
  await expect(row).toBeVisible({ timeout: UI_MS });
  const button = row.getByTestId("paired-host-connect");
  await expect(button).toHaveText(COPY_CONNECT);
  const opened = r.b.app.waitForEvent("window", { timeout: UI_MS });
  const clickedAt = Date.now();
  await button.click();
  const remote = await opened;
  await remote.waitForLoadState("domcontentloaded");
  return { remote, clickedAt };
};

const windowTitles = (app: ElectronApplication): Promise<string[]> =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()));

const projectNames = async (page: Page): Promise<string[]> =>
  page.getByTestId("sidebar-project").evaluateAll((els) => els.map((el) => el.getAttribute("data-project-name") ?? ""));

/** The remote window is up and online: the chip shows, A's two projects are listed. */
const expectOnline = async (r: Rig, remote: Page): Promise<void> => {
  await expect(remote.getByTestId("connection-chip")).toHaveText(COPY_CHIP, { timeout: UI_MS });
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: UI_MS });
  await showSidebarTab(remote, "projects");
  await expect(remote.getByTestId("sidebar-project")).toHaveCount(2, { timeout: UI_MS });
};

type Exit = { ok: true; value: unknown } | { ok: false; tag: string };

/**
 * One raw RPC socket through B's proxy (`/remote/<hostId>/rpc?token=`, the renderer's own route),
 * from this process: the frames go B's proxy → A, unchanged.
 */
const proxySession = async (r: Rig, remote: Page, path: string = RPC_PATH): Promise<{ call: (tag: string, payload: unknown) => Promise<Exit>; close: () => void }> => {
  const { serverUrl, token } = await remote.evaluate(() => (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath);
  const url = new URL(`${PROXY_PREFIX}/${r.host.hostId}${path}`, serverUrl);
  url.protocol = "ws:";
  url.searchParams.set("token", token);
  const ws = new WebSocket(url.toString(), { perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const pending = new Map<string, (e: Exit) => void>();
  ws.on("message", (data) => {
    const parsed = JSON.parse(data.toString()) as unknown;
    for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
      const m = raw as { _tag?: string; requestId?: string; values?: unknown[]; exit?: { _tag: string; value?: unknown; cause?: unknown } };
      if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
      const done = pending.get(String(m.requestId));
      if (done === undefined) continue;
      if (m._tag === "Chunk") {
        pending.delete(String(m.requestId));
        ws.send(JSON.stringify({ _tag: "Interrupt", requestId: m.requestId }));
        done({ ok: true, value: m.values?.[0] });
      } else if (m._tag === "Exit" && m.exit !== undefined) {
        pending.delete(String(m.requestId));
        if (m.exit._tag === "Success") done({ ok: true, value: m.exit.value });
        else {
          const causes = (Array.isArray(m.exit.cause) ? m.exit.cause : [m.exit.cause]) as { _tag?: string; error?: { _tag?: string } }[];
          done({ ok: false, tag: causes.find((c) => c?._tag === "Fail")?.error?._tag ?? JSON.stringify(m.exit.cause).slice(0, 200) });
        }
      }
    }
  });
  let next = 0;
  const call = (tag: string, payload: unknown) =>
    new Promise<Exit>((resolve, reject) => {
      const id = String(++next);
      const timer = setTimeout(() => reject(new Error(`proxied ${tag}: no answer`)), RPC_TIMEOUT_MS);
      pending.set(id, (e) => {
        clearTimeout(timer);
        resolve(e);
      });
      ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  return { call, close: () => ws.close() };
};

const okValue = <T>(e: Exit, label: string): T => {
  if (!e.ok) throw new Error(`${label}: ${e.tag}`);
  return e.value as T;
};

const sqlite = <T>(dataDir: string, query: string, ...params: (string | number)[]): T[] => {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(query).all(...params) as T[];
  } finally {
    db.close();
  }
};

/** The request tags each `/rpc` connection's peer sent A, per connection (from A's LAN tap). */
const rpcTagsOnTap = (tap: string): string[][] => {
  const out: string[][] = [];
  for (const conn of tapConnections(tap).values()) {
    if (!conn.in.toString("latin1").startsWith(`GET ${RPC_PATH} `)) continue;
    const tags: string[] = [];
    for (const text of wsTextMessages(conn.in)) {
      try {
        const parsed = JSON.parse(text) as unknown;
        for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
          const msg = m as { _tag?: string; tag?: string };
          if (msg._tag === "Request") tags.push(String(msg.tag));
        }
      } catch {
        tags.push(`<unparsed:${text.length}>`);
      }
    }
    out.push(tags);
  }
  return out;
};

/**
 * A's wire, connection by connection (the tap numbers them in accept order): how many carried a
 * device signature, which signed connection had no unused `/hello` connection before it, and how
 * many `/hello`s were signed (none may be).
 */
const proofOrder = (tap: string): { hellos: number; signed: number; unprovenSigned: number[]; signedHello: number } => {
  let unused = 0;
  let hellos = 0;
  let signed = 0;
  let signedHello = 0;
  const unprovenSigned: number[] = [];
  for (const [conn, bytes] of [...tapConnections(tap).entries()].sort((x, y) => x[0] - y[0])) {
    const text = bytes.in.toString("latin1");
    const head = text.slice(0, Math.max(0, text.indexOf("\r\n\r\n"))).toLowerCase();
    const hasSig = head.includes("aftermath-sig:");
    if (head.startsWith("get /hello")) {
      hellos += 1;
      unused += 1;
      if (hasSig) signedHello += 1;
    } else if (hasSig) {
      signed += 1;
      if (unused > 0) unused -= 1;
      else unprovenSigned.push(conn);
    }
  }
  return { hellos, signed, unprovenSigned, signedHello };
};

type LinkView = { hostId: string; hostName: string; state: string };
/** B's link to `hostId`, through B's own window (`WatchRemoteLink`): every state seen until `until` holds. */
const linkStates = async (b: Instance, hostId: string, until: (states: string[]) => boolean, ms = LINK_MS): Promise<string[]> => {
  const values = (await streamValues(b.page, "WatchRemoteLink", { hostId }, { until: (v) => until((v as LinkView[]).map((x) => x.state)), ms })) as LinkView[];
  return values.map((x) => x.state);
};

const randomHostId = (): string => [...randomBytes(26)].map((x) => BASE32[x % BASE32.length]).join("");

let fakes: FakeHost[] = [];
test.afterEach(async () => {
  for (const f of fakes) await f.close().catch(() => undefined);
  fakes = [];
});

/** B alone (no host of ours): signed out, its own data key, for scripted hosts. */
const clientOnly = async (): Promise<{ b: Instance; version: string; type: string }> => {
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const b = await launchInstance("B" as InstanceName, { env: { AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1", AFTERMATH_TEST_BONJOUR_TYPE: type } });
  live.push(b);
  const info = await localValue<{ version: string }>(b.page, "GetAppInfo", {});
  return { b, version: info.version, type };
};

/** A scripted host B is paired with (its rows seeded as a pairing writes them). */
const pairFake = async (b: Instance, o: Parameters<typeof startFakeHost>[0], routes?: (port: number) => { address: string; port: number }[]): Promise<FakeHost> => {
  const fake = await startFakeHost(o);
  fakes.push(fake);
  const keys = makeDevice();
  seedPairedHost(b, { hostId: fake.hostId, name: `Fake ${fake.hostId.slice(0, 4)}`, hostPub: fake.hostPub, deviceId: keys.deviceId, deviceKey: keys.deviceKey, address: "127.0.0.1", port: fake.port, ...(routes === undefined ? {} : { routes: routes(fake.port) }) });
  return fake;
};

/** A raw request to B's own loopback server, headers as given. */
const rawLocal = (port: number, path: string, headers: Record<string, string> = {}, upgrade = false): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path,
      // A fresh connection per probe: a refused one is closed by the server.
      agent: false,
      headers: upgrade ? { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"), ...headers } : headers,
    });
    req.once("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.once("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.once("error", reject);
    req.end();
  });

// ---------------------------------------------------------------- tests

/**
 * Noise spec (2026-12-07): B is seeded as a Mac. After its one plaintext registration (`/hello` and a
 * signed `POST /noise-key`, public keys only), every connection B makes to A is Noise IK; the sniffer
 * (A's tap) sees message 1's preamble and no plaintext: no project name, no RPC tag, no `Aftermath-*`
 * header, no request line. A signed request from B's key in plaintext is refused.
 */
test("link-noise-sniffer", async () => {
  const t = "link-noise-sniffer";
  const r = await rig({}, { deviceKind: "mac" });
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const names = await projectNames(remote);
  expect(names.sort()).toEqual([r.alpha.name, r.beta.name].sort());

  const app = tapConnections(r.tap);
  const wire = wireConnections(r.tap);
  const signedPlain: string[] = [];
  const noiseConns: number[] = [];
  for (const [conn, bytes] of wire) {
    const head = (app.get(conn)?.in ?? bytes.in).toString("latin1");
    const signed = head.slice(0, Math.max(0, head.indexOf("\r\n\r\n"))).toLowerCase().includes("aftermath-sig:");
    if (isNoiseWire(bytes.in)) noiseConns.push(conn);
    else if (signed) signedPlain.push(head.split("\r\n")[0] ?? "");
  }
  // The registration is the only signed plaintext request.
  expect(signedPlain).toEqual(["POST /noise-key HTTP/1.1"]);
  expect(noiseConns.length).toBeGreaterThan(1);
  const markers = [r.alpha.name, r.beta.name, "aftermath-sig", "Aftermath-Sig", "GetAppInfo", "WatchWorkspace", "GET /", "HTTP/1.1"];
  for (const conn of noiseConns) {
    const bytes = wire.get(conn)!;
    for (const m of markers) {
      expect(bytes.in.includes(m), `conn ${conn} in: ${m}`).toBe(false);
      expect(bytes.out.includes(m), `conn ${conn} out: ${m}`).toBe(false);
    }
    // The app's view of the same connection is HTTP: the decrypted tap lines up with the wire.
    expect(app.get(conn)?.in.toString("latin1")).toMatch(/^(GET|POST) \//);
  }
  // B's key, in plaintext, is refused (a Mac never gets plaintext app traffic).
  const plain = await lanRequest(r.host.port, "/rpc", { headers: signedHeaders({ deviceKey: r.device.deviceKey, deviceId: r.device.deviceId, hostId: r.host.hostId, method: "GET", path: "/rpc" }) });
  expect(plain.status).toBe(401);
  await screenshot(remote, t, "b-remote-window");
  evidence(t, { noiseConnections: noiseConns.length, signedPlain, plaintextRefused: plain.status, markers });
});

test("link-open-remote-window", async () => {
  const t = "link-open-remote-window";
  const r = await rig();
  const { remote, clickedAt } = await connect(r);
  await expectOnline(r, remote);
  const firstRpcMs = Date.now() - clickedAt;
  // On A's wire: every signed connection was preceded by a host proof of its own (`/hello`), and no
  // `/hello` carried a signature.
  const order = proofOrder(r.tap);
  expect(order.signed).toBeGreaterThan(0);
  expect(order.unprovenSigned).toEqual([]);
  expect(order.signedHello).toBe(0);
  const names = await projectNames(remote);
  expect(names.sort()).toEqual([r.alpha.name, r.beta.name].sort());
  const titles = await windowTitles(r.b.app);
  expect(titles).toContain(windowTitle(r.host.hostName));
  // A second Connect focuses the same window: still one window per host.
  const panel = await openSettings(r.b.page, "remote");
  await panel.locator(`[data-testid="paired-host-row"][data-host-id="${r.host.hostId}"]`).getByTestId("paired-host-connect").click();
  await new Promise((res) => setTimeout(res, ONE_RUN_SETTLE_MS));
  const titlesAfter = await windowTitles(r.b.app);
  expect(titlesAfter.filter((x) => x === windowTitle(r.host.hostName))).toHaveLength(1);
  await screenshot(remote, t, "b-remote-window");
  await screenshot(r.b.page, t, "b-own-window");
  evidence(t, { firstRpcMs, windowTitles: titlesAfter, chip: COPY_CHIP, projects: names, hostName: r.host.hostName });
});

test("aft-635-remote-folder-picker", async () => {
  const t = "aft-635-remote-folder-picker";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const newRepo = realpathSync(makeBoardRepo());

  // Spy on local pickFolder in the remote window: it must NEVER be called.
  await remote.evaluate(() => {
    const w = window as unknown as { __localPickCalled?: number; aftermathShell?: { pickFolder: () => Promise<string | null> } };
    w.__localPickCalled = 0;
    if (w.aftermathShell) {
      const orig = w.aftermathShell.pickFolder.bind(w.aftermathShell);
      w.aftermathShell.pickFolder = async () => {
        w.__localPickCalled = (w.__localPickCalled ?? 0) + 1;
        return orig();
      };
    }
  });

  // Switch sidebar to Projects tab and click Add project -> opens remote ListHostDirectory picker.
  await showSidebarTab(remote, "projects");
  await remote.getByTestId("add-project").first().click();
  const picker = remote.getByTestId("host-folder-picker");
  await expect(picker).toBeVisible({ timeout: UI_MS });

  // Jump to the parent directory on host A and click the new git repo entry, then Choose.
  await picker.getByTestId("host-folder-path").fill(dirname(newRepo));
  await picker.getByTestId("host-folder-go").click();
  const entry = picker.locator(`[data-testid="host-folder-entry"][data-path="${newRepo}"]`);
  await expect(entry).toBeVisible({ timeout: UI_MS });
  await expect(entry).toHaveAttribute("data-git", "true");
  await entry.click();
  await expect(picker.getByTestId("host-folder-path")).toHaveValue(newRepo, { timeout: UI_MS });
  await picker.getByTestId("host-folder-select").click();
  await expect(picker).toHaveCount(0, { timeout: UI_MS });

  // The new repo appears on host A's workspace, and local pickFolder was never invoked.
  await expect.poll(async () => (await projectNames(remote)).includes(basename(newRepo)), { timeout: UI_MS }).toBe(true);
  const localCalls = await remote.evaluate(() => (window as unknown as { __localPickCalled?: number }).__localPickCalled ?? 0);
  expect(localCalls).toBe(0);
  await screenshot(remote, t, "after-add");
});

test("aft-636-remote-desktop-notifications", async () => {
  const t = "aft-636-remote-desktop-notifications";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);

  // Create a chat on host A (through A's own page so B's remote window doesn't have it open yet),
  // then run a turn on A and verify B's Electron notification sink receives the forwarded notice
  // prefixed with host A's name, and clicking it opens that thread in B's remote window.
  const created = await rawRpc(r.a.page, "CreateThread", {
    projectId: r.alpha.id,
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    title: "Remote notice chat",
  });
  expect(created.ok).toBe(true);
  const threadId = (created as { ok: true; value: { id: string } }).value.id;

  const beforeCount = (await notifyLog(r.b.app)).length;
  const sent = await rawRpc(r.a.page, "SendMessage", { threadId, text: "hello from host" });
  expect(sent.ok).toBe(true);

  const prefix = `${r.host.hostName}: `;
  let forwardedId = "";
  await expect
    .poll(
      async () => {
        const log = await notifyLog(r.b.app);
        const found = log.slice(beforeCount).find((n) => n.title.startsWith(prefix));
        if (found) forwardedId = found.id;
        return Boolean(found);
      },
      { timeout: UI_MS },
    )
    .toBe(true);

  // Clicking the forwarded notification opens that host's thread inside B's remote window.
  await clickNotification(r.b.app, forwardedId);
  await expect(remote.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`)).toBeVisible({ timeout: UI_MS });
  await screenshot(remote, t, "after-click");
});

test("link-owner-does-everything", async () => {
  const t = "link-owner-does-everything";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  // The scripted agent only says it edited: a real change in A's tree brings the Changes button.
  writeFileSync(join(r.a.repo, "changed-by-the-turn.txt"), "one line\n");

  // Chat with an approval, in alpha: the scripted reply streams into B's window.
  await newChatIn(remote, r.alpha.id);
  await remote.getByTestId("permission-toggle").click();
  await expect(remote.getByTestId("permission-toggle")).toHaveText("Ask");
  await send(remote, "edit-inside");
  await expect(remote.getByTestId("approval-card")).toBeVisible({ timeout: UI_MS });
  await screenshot(remote, t, "b-approval");
  await remote.getByTestId("approval-approve").click();
  await openEndedSteps(remote);
  await expect(remote.getByTestId("approval-decision")).toHaveText(/^Approved\b/, { timeout: UI_MS });
  await expect(remote.getByText("Done.")).toBeVisible({ timeout: UI_MS });
  const chatPanel = remote.getByTestId("chat-panel").first();
  const threadId = (await chatPanel.getAttribute("data-thread-id"))!;
  expect(threadId).toBeTruthy();

  // The review diff of that turn.
  await chatPanel.getByTestId("chat-diff-stat").click();
  await expect(chatPanel.getByTestId("review-pane")).toHaveAttribute("data-state", "ok", { timeout: UI_MS });
  await screenshot(remote, t, "b-review");

  // A terminal on A, typed into from B.
  const term = await openTerminalViaKey(remote);
  await run(term, "echo hi");
  await waitForLine(term, "hi");
  await screenshot(remote, t, "b-terminal");

  // Search, in B's window: Spotlight finds the turn on A.
  await openSpotlight(remote);
  await typeQuery(remote, "edit-inside");
  await expect(itemsOf(remote, "turn").first()).toBeVisible({ timeout: UI_MS });
  const spotlightHits = await itemsOf(remote, "turn").count();
  await screenshot(remote, t, "b-search");
  await closeSpotlight(remote);

  // The board, in B's window: a card made in To do, dragged into In progress.
  await openBoardViaKey(remote, r.alpha.id);
  await createCard(remote, "todo", CARD_TITLE);
  await dragCard(remote, CARD_TITLE, "in_progress", 0);
  await screenshot(remote, t, "b-board");
  await expect.poll(() => sqlite<{ id: string }>(r.a.dataDir, "SELECT id FROM cards WHERE title = ?", CARD_TITLE).length, { timeout: UI_MS }).toBe(1);
  const cardId = sqlite<{ id: string }>(r.a.dataDir, "SELECT id FROM cards WHERE title = ?", CARD_TITLE)[0]!.id;

  // The bookmark through B's proxy (the renderer's own route).
  const s = await proxySession(r, remote);
  await expect.poll(() => sqlite<{ n: number }>(r.a.dataDir, "SELECT COUNT(*) AS n FROM card_runs WHERE card_id = ?", cardId)[0]!.n, { timeout: UI_MS }).toBe(1);
  await new Promise((res) => setTimeout(res, ONE_RUN_SETTLE_MS));
  const runs = sqlite<{ n: number }>(r.a.dataDir, "SELECT COUNT(*) AS n FROM card_runs WHERE card_id = ?", cardId)[0]!.n;
  expect(runs).toBe(1);
  const turnId = sqlite<{ turnId: string }>(r.a.dataDir, "SELECT turn_id AS turnId FROM messages WHERE thread_id = ? AND turn_id IS NOT NULL ORDER BY seq LIMIT 1", threadId)[0]!.turnId;
  okValue(await s.call("SetBookmark", { threadId, turnId, on: true }), "SetBookmark");
  s.close();

  // A's own window sees the same state.
  const onA = await localValue<{ threadId: string; turnId: string }[]>(r.a.page, "ListBookmarks", { threadId });
  expect(onA.map((x) => x.turnId)).toEqual([turnId]);
  const cardOnA = await localValue<{ card: { column: string } }>(r.a.page, "GetCard", { cardId });
  expect(cardOnA.card.column).not.toBe("todo");
  await expect(r.a.page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`)).toBeVisible({ timeout: UI_MS });
  await r.a.page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`).click();
  await expect(r.a.page.getByTestId("turn-steps-toggle").first(), "the thread is loaded").toBeVisible({ timeout: UI_MS });
  await openEndedSteps(r.a.page);
  await expect(r.a.page.getByTestId("approval-decision")).toHaveText(/^Approved\b/, { timeout: UI_MS });
  await screenshot(r.a.page, t, "a-same-state");
  evidence(t, { threadId, cardId, cardRuns: runs, spotlightHits, bookmarkOnA: onA, cardColumnOnA: cardOnA.card.column });
});

test("link-renderer-holds-no-credential", async () => {
  const t = "link-renderer-holds-no-credential";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const globals = await remote.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const keysOf = (v: unknown) => (typeof v === "object" && v !== null ? Object.keys(v).sort() : null);
    return {
      aftermathGlobals: Object.keys(w).filter((k) => k.toLowerCase().startsWith("aftermath")).sort(),
      aftermath: keysOf(w.aftermath),
      aftermathRemote: keysOf(w.aftermathRemote),
      remote: w.aftermathRemote,
      serverUrl: (w.aftermath as { serverUrl: string }).serverUrl,
      dom: document.documentElement.outerHTML,
      storage: JSON.stringify({ ...localStorage }),
    };
  });
  expect(globals.aftermath).toEqual(["serverUrl", "token"]);
  // Its token is its own, scoped to this host: never the token of B's own window.
  const ownToken = await r.b.page.evaluate(() => (window as unknown as { aftermath: { token: string } }).aftermath.token);
  const windowToken = await remote.evaluate(() => (window as unknown as { aftermath: { token: string } }).aftermath.token);
  expect(windowToken).not.toBe(ownToken);
  expect(globals.aftermathRemote).toEqual(["hostId", "hostName"]);
  expect(globals.remote).toEqual({ hostId: r.host.hostId, hostName: r.host.hostName });
  // The renderer talks to B's own server only.
  expect(new URL(globals.serverUrl).port).toBe(String(await r.b.serverPort()));
  const needles = { hostPub: r.host.hostPub, devicePub: r.device.devicePub, deviceD: r.device.devicePrivD, pkcs8: r.device.pkcs8B64, sealed: r.device.sealed };
  for (const [name, needle] of Object.entries(needles)) {
    expect(globals.dom.includes(needle), `renderer DOM holds ${name}`).toBe(false);
    expect(globals.storage.includes(needle), `renderer storage holds ${name}`).toBe(false);
  }

  // B's main process: a heap snapshot's strings hold no device key and no host pin.
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-heap-"));
  scratch.push(dir);
  const file = await r.b.app.evaluate(async (_electron, path) => {
    const v8 = (process as unknown as { getBuiltinModule: (m: string) => { writeHeapSnapshot: (p: string) => string } }).getBuiltinModule("v8");
    return v8.writeHeapSnapshot(path);
  }, join(dir, `main${SNAPSHOT_SUFFIX}`));
  const snapshot = JSON.parse(readFileSync(file, "utf8")) as { strings: string[] };
  const hits = Object.entries(needles).filter(([, needle]) => snapshot.strings.some((s) => s.includes(needle))).map(([name]) => name);
  expect(hits).toEqual([]);
  await screenshot(remote, t, "b-remote-window");
  evidence(t, { aftermathGlobals: globals.aftermathGlobals, aftermath: globals.aftermath, aftermathRemote: globals.aftermathRemote, heapSnapshotBytes: statSync(file).size, heapStrings: snapshot.strings.length, heapHits: hits });
});

test("link-layout-on-client", async () => {
  const t = "link-layout-on-client";
  const r = await rig();
  const layoutRows = (dataDir: string) => sqlite<{ id: string; body: string }>(dataDir, "SELECT id, body FROM layouts ORDER BY id");
  const aBefore = layoutRows(r.a.dataDir);
  const bOwnBefore = layoutRows(r.b.dataDir).filter((x) => x.id === LOCAL_LAYOUT_ID);
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  // A change to the remote window's dock: alpha's board opens as a tab (a host-side panel no window holds).
  await newChatIn(remote, r.alpha.id);
  await openBoardViaKey(remote, r.alpha.id);
  await expect(boardTabs(remote)).toHaveCount(1);
  const remoteId = `${REMOTE_LAYOUT_PREFIX}${r.host.hostId}`;
  await expect.poll(() => layoutRows(r.b.dataDir).find((x) => x.id === remoteId)?.body.includes(r.alpha.id) ?? false, { timeout: UI_MS }).toBe(true);
  await screenshot(remote, t, "b-remote-before-close");
  await remote.close();
  const { remote: again } = await connect(r);
  await expectOnline(r, again);
  await expect(boardTabs(again)).toHaveCount(1, { timeout: UI_MS });
  await screenshot(again, t, "b-remote-reopened");
  // A's layout is untouched, and so is B's own window's.
  expect(layoutRows(r.a.dataDir)).toEqual(aBefore);
  // B's own window may have saved its own layout (Settings is a modal now, so pressing Connect there no
  // longer changes B's dock), but never with the host's dock in it.
  const bOwn = layoutRows(r.b.dataDir).filter((x) => x.id === LOCAL_LAYOUT_ID);
  for (const row of bOwn) {
    expect(row.body.includes(r.alpha.id), "B's own layout holds the host's project").toBe(false);
    expect(row.body.includes(r.beta.id), "B's own layout holds the host's project").toBe(false);
  }
  const notLocal = (id: string): boolean => id !== LOCAL_LAYOUT_ID;
  expect(layoutRows(r.b.dataDir).map((x) => x.id).filter(notLocal).sort()).toEqual(
    [...new Set([...bOwnBefore.map((x) => x.id), remoteId])].filter(notLocal).sort(),
  );
  evidence(t, { remoteLayoutId: remoteId, board: r.alpha.id, aLayoutsUnchanged: true, bLayoutIds: layoutRows(r.b.dataDir).map((x) => x.id) });
});

test("link-version-mismatch", async () => {
  const t = "link-version-mismatch";
  const r = await rig({ AFTERMATH_TEST_APP_VERSION: TEST_APP_VERSION });
  const { remote } = await connect(r);
  await expect(remote.getByTestId("link-overlay")).toContainText(COPY_VERSION_MISMATCH, { timeout: UI_MS });
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "version-mismatch");
  await new Promise((res) => setTimeout(res, QUIET_WATCH_MS));
  const perConnection = rpcTagsOnTap(r.tap);
  const tags = perConnection.flat();
  expect(tags.length).toBeGreaterThan(0);
  expect([...new Set(tags)]).toEqual(["GetAppInfo"]);
  await expect(remote.getByTestId("sidebar-project")).toHaveCount(0);
  await screenshot(remote, t, "b-version-mismatch");
  evidence(t, { clientVersion: TEST_APP_VERSION, rpcConnections: perConnection.length, tagsSeenByA: tags });
});

test("link-proxy-not-parsing", async () => {
  const t = "link-proxy-not-parsing";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  // From B's renderer: a malformed frame on the proxied route.
  const answer = await remote.evaluate(
    async ({ prefix, hostId, rpc, frame }) => {
      const a = (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath;
      const url = new URL(`${prefix}/${hostId}${rpc}`, a.serverUrl);
      url.protocol = "ws:";
      url.searchParams.set("token", a.token);
      const ws = new WebSocket(url.toString());
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("proxy refused"));
      });
      const got: string[] = [];
      const closed = new Promise<number>((resolve) => {
        ws.onclose = (e) => resolve(e.code);
      });
      ws.onmessage = (e) => got.push(String(e.data));
      ws.send(frame);
      const code = await Promise.race([closed, new Promise<null>((res) => setTimeout(() => res(null), 3000))]);
      if (code === null) ws.close();
      return { got, code };
    },
    { prefix: PROXY_PREFIX, hostId: r.host.hostId, rpc: RPC_PATH, frame: MALFORMED_FRAME },
  );
  // A received exactly the bytes B's renderer sent.
  const inbound = [...tapConnections(r.tap).values()].filter((c) => c.in.toString("latin1").startsWith(`GET ${RPC_PATH} `)).flatMap((c) => wsTextMessages(c.in));
  expect(inbound).toContain(MALFORMED_FRAME);
  // The proxy is alive: a fresh proxied call answers, the window stays online.
  const s = await proxySession(r, remote);
  const info = okValue<{ version: string }>(await s.call("GetAppInfo", {}), "GetAppInfo after the malformed frame");
  s.close();
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online");
  await screenshot(remote, t, "b-still-online");
  evidence(t, { sent: MALFORMED_FRAME, hostAnswer: answer, reachedHostUnchanged: true, versionAfter: info.version });
});

// ---------------------------------------------------------------- fix round 1 (review I1, I2, I2b, I4, I6)

test("link-identity-changed", async () => {
  const t = "link-identity-changed";
  const { b, version } = await clientOnly();
  // The host id B pinned answers, but its proof fails against the pin.
  const fake = await pairFake(b, { hostId: randomHostId(), hello: () => "wrong-key", upgrade: "ok", version });
  const states = await linkStates(b, fake.hostId, (s) => s.includes("identity-changed"));
  expect(states.at(-1)).toBe("identity-changed");
  // Nothing signed ever reached it: no upgrade, no signed request.
  expect(fake.log.filter((x) => x.signed || x.kind === "upgrade")).toEqual([]);
  evidence(t, { states, hostLog: fake.log });
});

test("link-transient-hello-and-dial", async () => {
  const t = "link-transient-hello-and-dial";
  const { b, version } = await clientOnly();
  // A dead address first, then a name that resolves to IPv6 and IPv4 (the host listens on IPv4 only).
  const dead = createNetServer();
  await new Promise<void>((res) => dead.listen(0, "127.0.0.1", () => res()));
  const deadPort = (dead.address() as { port: number }).port;
  await new Promise<void>((res) => dead.close(() => res()));
  // The host's rate limit (401), then another host id at that address, then the real proof.
  const script = ["unauthorized", "unauthorized", "foreign-id"] as const;
  const fake = await pairFake(b, { hostId: randomHostId(), hello: (n) => script[n] ?? "ok", upgrade: "ok", version }, (port) => [
    { address: "127.0.0.1", port: deadPort },
    { address: "localhost", port },
  ]);
  const states = await linkStates(b, fake.hostId, (s) => s.includes("online"));
  expect(states.at(-1)).toBe("online");
  expect(states.filter((x) => x !== "connecting" && x !== "reconnecting" && x !== "online")).toEqual([]);
  // The only upgrade came after a good proof, and every request before it was unsigned, but the
  // Noise registration (spec 2026-12-07: a signed `/noise-key`, itself after a good proof).
  const firstUpgrade = fake.log.findIndex((x) => x.kind === "upgrade");
  expect(firstUpgrade).toBeGreaterThan(script.length);
  expect(fake.log[firstUpgrade - 1]).toMatchObject({ kind: "hello", answered: "ok" });
  const registration = fake.log.findIndex((x) => x.kind === "noise-key");
  expect(registration).toBeGreaterThan(script.length);
  expect(fake.log[registration - 1]).toMatchObject({ kind: "hello", answered: "ok" });
  expect(fake.log.slice(0, firstUpgrade).some((x) => x.signed && x.kind !== "noise-key")).toBe(false);
  expect(fake.log[firstUpgrade]!.signed).toBe(true);
  evidence(t, { states, hostLog: fake.log, routes: ["127.0.0.1:<dead>", "localhost:<host>"] });
});

test("link-close-codes", async () => {
  const t = "link-close-codes";
  const { b, version } = await clientOnly();
  const cases: { code: number; expect: string }[] = [
    { code: CLOSE.revoked, expect: "removed" },
    { code: CLOSE.hostSignedOut, expect: "host-signed-out" },
    { code: CLOSE.identityReset, expect: "identity-changed" },
    { code: CLOSE.unpaired, expect: "removed" },
  ];
  const rows: unknown[] = [];
  for (const c of cases) {
    const fake = await pairFake(b, { hostId: randomHostId(), hello: () => "ok", upgrade: "ok", version, closeWith: c.code });
    const states = await linkStates(b, fake.hostId, (s) => s.includes(c.expect));
    expect(states).toContain("online");
    expect(states.at(-1)).toBe(c.expect);
    rows.push({ code: c.code, states });
  }
  // A signed upgrade refused with `Aftermath-Refusal: unpaired`: removed. A bare 401: never final.
  const unpaired = await pairFake(b, { hostId: randomHostId(), hello: () => "ok", upgrade: "unpaired", version });
  const unpairedStates = await linkStates(b, unpaired.hostId, (s) => s.includes("removed"));
  expect(unpairedStates.at(-1)).toBe("removed");
  const bare = await pairFake(b, { hostId: randomHostId(), hello: () => "ok", upgrade: "unauthorized", version });
  const bareStates = await linkStates(b, bare.hostId, () => false, TRANSIENT_WATCH_MS).catch(() => null);
  const bareLog = bare.log.filter((x) => x.kind === "upgrade").length;
  expect(bareLog).toBeGreaterThan(1);
  if (bareStates !== null) expect(bareStates.filter((x) => x !== "connecting" && x !== "reconnecting")).toEqual([]);
  evidence(t, { closeCodes: rows, unpairedStates, bareUpgrades: bareLog });
});

test("link-host-says-unpaired", async () => {
  const t = "link-host-says-unpaired";
  const r = await rig();
  // A ends B's device: B's next signed upgrade is answered `unpaired`, drawn with B's own key.
  const db = new DatabaseSync(join(r.a.dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("UPDATE paired_devices SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), r.device.deviceId);
  } finally {
    db.close();
  }
  const states = await linkStates(r.b, r.host.hostId, (s) => s.includes("removed"));
  expect(states.at(-1)).toBe("removed");
  const refusals = [...tapConnections(r.tap).values()].map((c) => c.out.toString("latin1")).filter((x) => /^HTTP\/1\.1 401/.test(x));
  expect(refusals.some((x) => /aftermath-refusal: unpaired/i.test(x))).toBe(true);
  evidence(t, { states, unpairedRefusals: refusals.filter((x) => /aftermath-refusal/i.test(x)).length });
});

test("link-access-removed-banner", async () => {
  const t = "link-access-removed-banner";
  const r = await rig({}, { as: "person" });
  const { remote } = await connect(r);
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: UI_MS });
  await showSidebarTab(remote, "projects");
  await expect(remote.getByTestId("sidebar-project")).toHaveCount(1, { timeout: UI_MS });
  await localValue(r.a.page, "SetGrants", { accountId: r.accountId, projectIds: [] });
  await expect(remote.getByTestId("access-removed-banner")).toContainText(COPY_REMOVED(r.alpha.name), { timeout: UI_MS });
  await screenshot(remote, t, "b-access-removed");
  evidence(t, { banner: await remote.getByTestId("access-removed-banner").textContent() });
});

test("link-scoped-window-token", async () => {
  const t = "link-scoped-window-token";
  const r = await rig();
  // A second host B is paired with (never dialed here).
  const other = randomHostId();
  seedPairedHost(r.b, { hostId: other, name: "Other Mac", hostPub: r.host.hostPub, deviceId: makeDevice().deviceId, deviceKey: makeDevice().deviceKey, address: "127.0.0.1", port: 1 });
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const token = await remote.evaluate(() => (window as unknown as { aftermath: { token: string } }).aftermath.token);
  const port = await r.b.serverPort();
  const q = `?token=${encodeURIComponent(token)}`;
  const answers = {
    // This Mac's own host-only RPCs: refused at the upgrade.
    localRpc: await rawLocal(port, `${RPC_PATH}${q}`, {}, true),
    // Another host's proxy: refused.
    otherHostRpc: await rawLocal(port, `${PROXY_PREFIX}/${other}${RPC_PATH}${q}`, {}, true),
    // Minting tokens takes the full token.
    mint: await rawLocal(port, `${PROXY_PREFIX}/${r.host.hostId}${WINDOW_TOKEN_PATH}${q}`),
    // Its own host's proxy and its own window RPCs: allowed.
    ownRpc: await rawLocal(port, `${PROXY_PREFIX}/${r.host.hostId}${RPC_PATH}${q}`, {}, true),
    ownWindowRpc: await rawLocal(port, `${PROXY_PREFIX}/${r.host.hostId}${WINDOW_RPC_PATH}${q}`, {}, true),
  };
  expect(answers).toEqual({ localRpc: HTTP_UNAUTHORIZED, otherHostRpc: HTTP_UNAUTHORIZED, mint: HTTP_UNAUTHORIZED, ownRpc: HTTP_SWITCHING, ownWindowRpc: HTTP_SWITCHING });
  evidence(t, answers);
});

test("link-proxy-guard", async () => {
  const t = "link-proxy-guard";
  const r = await rig();
  const port = await r.b.serverPort();
  const full = await r.b.page.evaluate(() => (window as unknown as { aftermath: { token: string } }).aftermath.token);
  const files = `${PROXY_PREFIX}/${r.host.hostId}/files?cap=x`;
  const answers = {
    noToken: await rawLocal(port, files),
    noTokenDevice: await rawLocal(port, `${PROXY_PREFIX}/${r.host.hostId}/device?cap=x`, {}, true),
    foreignOrigin: await rawLocal(port, `${files}&token=${encodeURIComponent(full)}`, { origin: "http://evil.example" }),
    foreignHost: await rawLocal(port, `${files}&token=${encodeURIComponent(full)}`, { host: `evil.example:${port}` }),
    // Allowed past the gate, but no window holds the link: refused without starting it.
    coldLink: await rawLocal(port, `${files}&token=${encodeURIComponent(full)}`),
  };
  expect(answers).toEqual({ noToken: HTTP_UNAUTHORIZED, noTokenDevice: HTTP_UNAUTHORIZED, foreignOrigin: HTTP_UNAUTHORIZED, foreignHost: HTTP_UNAUTHORIZED, coldLink: HTTP_UNAVAILABLE });
  // A saw nothing: no link was started.
  expect(tapConnections(r.tap).size).toBe(0);
  evidence(t, { ...answers, hostConnections: tapConnections(r.tap).size });
});

// ---------------------------------------------------------------- Task 8: link resilience and the replay proofs
//
// How this can fail (written before the code):
// - a sniffed upgrade, HTTP request or `?cap=` URL replayed from A's tap is served (anything but a bare 401);
// - a forged request (ts +31 s, a nonce already seen, an altered path, a signature for another host
//   id) is served, or a fresh one with the same key is not (the key never worked);
// - a ninth socket from one device is accepted, or refusing it disturbs the other eight;
// - a restarted host (its listener, or the app) leaves B and C needing a re-pair, moves port, or
//   never shows `Reconnecting to …`; an agent run on A stops with the drop;
// - a host whose persisted port is taken binds nothing, or B never finds the new port by Bonjour;
// - a frozen host (no FIN) is never noticed (no ping), noticed later than `LINK_DEAD_AFTER_MS`, or
//   after it thaws the thread's events arrive with a gap or twice;
// - with B's clock 45 s ahead B signs anyway (bare 401s), shows no clock copy, or dials A faster
//   than the backoff;
// - a 500 MB video through the proxy is buffered (B's server RSS grows with it), or closing the
//   window leaves the proxy's sockets open;
// - after A's identity reset B keeps signing toward A, or shows anything but identity-changed;
// - a spoofed advert carrying A's id gets a signed request, or stops B reaching A at its last
//   address; a spoof plus a drained `/hello` makes B final `identity-changed`;
// - a host window open across a re-pair stays on the old link's final state (Task 7 M5);
// - a window's token still works after its window closed.

/** contracts `RECONNECT_BACKOFF_MS`, `LINK_DEAD_AFTER_MS`, `REMOTE_LINK_LINGER_MS` (restated). */
const BACKOFF_MS = [250, 500, 1000, 2000, 5000] as const;
const LINK_DEAD_AFTER_MS = 15_000;
const LINK_LINGER_MS = 5_000;
/**
 * B's sockets to A once every window and proxied request is gone: the link's one control socket.
 * B's main window keeps the link (its status bar's `WatchMachines` holds each paired Mac's link).
 */
const LINK_CONTROL_SOCKETS = 1;
/** contracts `RECONNECT_JITTER`, `LINK_RESET_HINT_AFTER_DIALS`, `REMOTE_TS_SKEW_MS`, `REMOTE_NONCE_TTL_MS` (restated). */
const BACKOFF_JITTER = 0.2;
const RESET_HINT_AFTER_DIALS = 6;
const TS_SKEW_MS = 30_000;
const NONCE_TTL_MS = 60_000;
/** A captured request aged past both the ±30 s window and the 60 s nonce memory, on A's clock. */
const AGED_OFFSET_MS = NONCE_TTL_MS + 1_000;
/** With Bonjour asked on every control dial, a moved host is found within a few backoff steps (the old fallback re-asked every 30 s). */
const PORT_RECOVER_MS = 10_000;
const COPY_RESET_HINT = (host: string): string => `If ${host} was reset, forget it and pair again`;
const COPY_FORGET_CONFIRM = (host: string): string => `Forget ${host} on this Mac? You will need to pair again.`;
const COPY_RESET_NOTICE = "This Mac's remote identity was reset. Pair your other Macs again.";
/** The UI shows a link state this long after the server's stream at most (render + poll). */
const UI_SLACK_MS = 1_000;
const STALE_TS_MS = 31_000;
const CLOCK_OFFSET_MS = 45_000;
const SOCKETS_PER_DEVICE = 8;
const FREEZE_MS = 20_000;
const FILES_ROUTE = "/files";
const HELLO_ROUTE = "/hello";
const COPY_RECONNECTING = (host: string): string => `Reconnecting to ${host}`;
const COPY_CLOCK = (host: string): string => `This Mac and ${host} are more than 30 seconds apart.`;
const COPY_IDENTITY = (host: string): string => `${host} was reset`;
const IMAGE_NAME = "replay.png";
const LARGE_NAME = "large.mp4";
const LARGE_BYTES = 500 * 1024 * 1024;
const RSS_GROWTH_MAX_BYTES = 64 * 1024 * 1024;
const LARGE_READ_MS = 8_000;
const READ_THROTTLE_MS = 50;
const RSS_SAMPLE_MS = 200;
const SKEW_WATCH_MS = 12_000;
const SPOOF_WATCH_MS = 8_000;
/** The scripted run that streams for ~30 s (`e2e/fixtures/agent/stream-freeze.json`) and its last words. */
const STREAM_FIXTURE = "stream-freeze";
const STREAM_START = "Freeze run";
const STREAM_END = "FREEZE-END.";
const STREAM_RUN_MS = 60_000;
const KB = 1024;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** C (or another client) paired with A as B is: seeded rows on both sides. */
const addClient = async (r: Rig, name: InstanceName): Promise<{ inst: Instance; deviceId: string }> => {
  const inst = await launchInstance(name, { env: r.env });
  live.push(inst);
  const keys = makeDevice();
  seedPairedDevice(join(r.a.dataDir, DB_FILE), keys, { name: FAKE_ACCOUNTS.owner.name, kind: "owner" });
  seedPairedHost(inst, { hostId: r.host.hostId, name: r.host.hostName, hostPub: r.host.hostPub, deviceId: keys.deviceId, deviceKey: keys.deviceKey, address: "127.0.0.1", port: r.host.port });
  return { inst, deviceId: keys.deviceId };
};

/** `inst`: Settings → Other Macs → the host's row → Connect; the new window. */
const connectOn = async (inst: Instance, hostId: string): Promise<Page> => {
  const panel = await openSettings(inst.page, "remote");
  const row = panel.getByTestId("settings-paired-hosts").locator(`[data-testid="paired-host-row"][data-host-id="${hostId}"]`);
  await expect(row).toBeVisible({ timeout: UI_MS });
  const opened = inst.app.waitForEvent("window", { timeout: UI_MS });
  await row.getByTestId("paired-host-connect").click();
  const remote = await opened;
  await remote.waitForLoadState("domcontentloaded");
  return remote;
};

/** Replaces B's pairing with A in place (a re-pair): a new device id and key, sealed as `store` seals it. */
const resealPairedHost = (b: Instance, hostId: string, deviceId: string, deviceKey: KeyObject): void => {
  const dataKey = Buffer.from(openStandIn(join(b.keychainDir, STAND_IN_KEY_FILE), join(b.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE)), "base64");
  const der = deviceKey.export({ format: "der", type: "pkcs8" });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", dataKey, iv);
  const ct = Buffer.concat([cipher.update(der), cipher.final()]);
  const sealed = ["v1", iv.toString("base64url"), ct.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
  const db = new DatabaseSync(join(b.dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("UPDATE paired_hosts SET device_id = ?, device_key_sealed = ? WHERE host_id = ?").run(deviceId, sealed, hostId);
  } finally {
    db.close();
  }
};

/** A cap URL (`/files?cap=…`) for `relPath` in alpha, granted by A through B's proxy (a thread made for it). */
const grantPath = async (r: Rig, remote: Page, relPath: string): Promise<{ url: string; size: number }> => {
  const s = await proxySession(r, remote);
  try {
    const view = okValue<{ id?: string; thread?: { id: string } }>(
      await s.call("CreateThread", { projectId: r.alpha.id, agent: "claude", model: "haiku", permissionMode: "auto", title: "media" }),
      "CreateThread",
    );
    const threadId = view.id ?? view.thread!.id;
    return okValue<{ url: string; size: number }>(await s.call("GrantMedia", { source: { kind: "path", threadId, path: relPath } }), "GrantMedia");
  } finally {
    s.close();
  }
};

/**
 * A cap URL as B's remote window loads it (an `<img>`/`<video>` source: through B's proxy with the
 * window's own token), opened from this process (the renderer's `fetch` is cross-origin to B's
 * server, so the page itself cannot read the bytes); the answer, its body not yet read.
 */
const windowCapRequest = async (remote: Page, hostId: string, cap: string, headers: Record<string, string> = {}): Promise<IncomingMessage> => {
  const { serverUrl, token } = await remote.evaluate(() => (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath);
  const u = new URL(`${PROXY_PREFIX}/${hostId}${cap}`, serverUrl);
  u.searchParams.set("token", token);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: u.hostname, port: Number(u.port), path: `${u.pathname}${u.search}`, agent: false, headers });
    req.once("response", resolve);
    req.once("error", reject);
    req.end();
  });
};

/** The status of a cap URL fetched as B's window would (whole body read). */
const windowFetch = async (remote: Page, hostId: string, cap: string): Promise<number> => {
  const res = await windowCapRequest(remote, hostId, cap);
  for await (const _ of res) {
    // drain
  }
  return res.statusCode ?? 0;
};

/** Writes `bytes` to A's LAN port as a sniffer replaying them would: the answer's status and refusal header. */
const replayRaw = (port: number, bytes: Buffer): Promise<{ status: number; refusal: string | undefined }> =>
  new Promise((resolve, reject) => {
    const socket = netConnect(port, "127.0.0.1");
    let got = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("no answer to the replay"));
    }, RPC_TIMEOUT_MS);
    socket.once("connect", () => socket.write(bytes));
    socket.on("data", (c: Buffer) => {
      got = Buffer.concat([got, c]);
      const end = got.indexOf("\r\n\r\n");
      if (end < 0) return;
      clearTimeout(timer);
      const head = got.subarray(0, end).toString("latin1");
      socket.destroy();
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0), refusal: /\r\naftermath-refusal: *([^\r]*)/i.exec(head)?.[1] });
    });
    socket.once("error", reject);
  });

/** A raw signed `/rpc` socket to A from this process, with `headers`; open, or the refusal's status. */
const rawUpgrade = (port: number, headers: Record<string, string>): Promise<{ ws?: WebSocket; status: number }> =>
  new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${RPC_PATH}`, { headers, perMessageDeflate: false });
    ws.once("open", () => resolve({ ws, status: HTTP_SWITCHING }));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    ws.once("error", () => resolve({ status: 0 }));
  });

/** One `GetAppInfo` on a raw RPC socket: the version, or a throw. */
const rawAppInfo = (ws: WebSocket, id: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no GetAppInfo answer")), RPC_TIMEOUT_MS);
    ws.on("message", (data) => {
      const parsed = JSON.parse(String(data)) as unknown;
      for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
        const m = raw as { _tag?: string; requestId?: string; exit?: { _tag?: string; value?: { version?: string } } };
        if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
        if (m._tag === "Exit" && m.requestId === id) {
          clearTimeout(timer);
          if (m.exit?._tag === "Success") resolve(String(m.exit.value?.version));
          else reject(new Error(JSON.stringify(m.exit).slice(0, 200)));
        }
      }
    });
    ws.send(JSON.stringify({ _tag: "Request", id, tag: "GetAppInfo", payload: {}, headers: [] }));
  });

const serverPidOf = async (inst: Instance): Promise<number> => (await localValue<{ pid: number }>(inst.page, "GetAppInfo", {})).pid;

/** Established TCP connections of `pid` with `port` at either end (lsof). */
const tcpWith = (pid: number, port: number): string[] => {
  try {
    const out = execFileSync("/usr/sbin/lsof", ["-a", "-p", String(pid), `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-n", "-P", "-Fn"], { encoding: "utf8" });
    return out.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));
  } catch {
    return [];
  }
};

const rssBytes = (pid: number): number => Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) * KB;

/** The `Aftermath-Ts` a captured request head carries. */
const capturedTs = (head: Buffer): number => Number(/\r\naftermath-ts: *(\d+)/i.exec(head.toString("latin1"))?.[1] ?? Number.NaN);

/**
 * A thread's events through B's proxy, as the renderer reads them: `SubscribeThread` from the last
 * seq seen, again after every drop. Runs until `stop()`; every seq received, in order.
 */
const collectThread = (
  r: Rig,
  remote: Page,
  threadId: string,
): { seqs: number[]; text: () => string; sessions: () => number; log: { afterSeq: number; got: number[]; closedAt: number }[]; stop: () => Promise<void> } => {
  const seqs: number[] = [];
  let text = "";
  const log: { afterSeq: number; got: number[]; closedAt: number }[] = [];
  let sessions = 0;
  let stopped = false;
  let current: WebSocket | undefined;
  const loop = (async () => {
    const { serverUrl, token } = await remote.evaluate(() => (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath);
    const url = new URL(`${PROXY_PREFIX}/${r.host.hostId}${RPC_PATH}`, serverUrl);
    url.protocol = "ws:";
    url.searchParams.set("token", token);
    while (!stopped) {
      await new Promise<void>((done) => {
        const ws = new WebSocket(url.toString(), { perMessageDeflate: false });
        current = ws;
        const entry = { afterSeq: seqs.at(-1) ?? 0, got: [] as number[], closedAt: 0 };
        log.push(entry);
        ws.once("open", () => {
          sessions += 1;
          ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "SubscribeThread", payload: { threadId, afterSeq: entry.afterSeq }, headers: [] }));
        });
        ws.on("message", (data) => {
          const parsed = JSON.parse(String(data)) as unknown;
          for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
            const m = raw as { _tag?: string; requestId?: string; values?: { seq: number; body?: { type?: string; text?: string } }[] };
            if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
            if (m._tag === "Chunk") {
              for (const v of m.values ?? []) {
                seqs.push(v.seq);
                entry.got.push(v.seq);
                if (v.body?.type === "text-delta") text += v.body.text ?? "";
              }
              ws.send(JSON.stringify({ _tag: "Ack", requestId: m.requestId }));
            }
          }
        });
        ws.once("close", () => {
          entry.closedAt = Date.now();
          done();
        });
        ws.once("error", () => undefined);
      });
      if (!stopped) await sleep(ONE_RUN_SETTLE_MS / 2);
    }
  })();
  return {
    seqs,
    log,
    text: () => text,
    sessions: () => sessions,
    stop: async () => {
      stopped = true;
      current?.close();
      await loop.catch(() => undefined);
    },
  };
};

/** The newest seq A stored for a thread. */
const dbMaxSeq = (dataDir: string, threadId: string): number => sqlite<{ n: number | null }>(dataDir, "SELECT MAX(seq) AS n FROM messages WHERE thread_id = ?", threadId)[0]?.n ?? 0;

/** A host window: alpha opened, the long scripted run sent; its thread id once it streams. */
const startLongRun = async (r: Rig, remote: Page): Promise<string> => {
  await newChatIn(remote, r.alpha.id);
  await send(remote, STREAM_FIXTURE);
  await expect(remote.getByText(STREAM_START).first()).toBeVisible({ timeout: UI_MS });
  const threadId = await remote.getByTestId("chat-panel").first().getAttribute("data-thread-id");
  expect(threadId).toBeTruthy();
  return threadId!;
};

/**
 * Events arrived once each and in order, up to A's last seq; nothing was lost: the streamed text is
 * the whole reply. (A replayed history is compacted, a delta run sent as one event carrying one seq
 * of the run, so seqs alone may skip inside a history chunk; the text cannot.)
 */
const expectGapless = (seqs: number[], max: number, text: string, whole: string): void => {
  expect(new Set(seqs).size, "a thread event arrived twice").toBe(seqs.length);
  expect(seqs.every((x, i) => i === 0 || x > seqs[i - 1]!), "thread events out of order").toBe(true);
  expect(seqs.at(-1)).toBe(max);
  expect(text, "the streamed reply has a gap or a repeat").toBe(whole);
};
/** The scripted reply to `stream-freeze` (`e2e/fixtures/agent/stream-freeze.json`, `{{prompt}}` filled in). */
const streamWhole = (): string =>
  (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "agent", `${STREAM_FIXTURE}.json`), "utf8")) as { steps: { text: string }[] }).steps[0]!.text.replace(
    "{{prompt}}",
    STREAM_FIXTURE,
  );

test("replay-captured", async () => {
  const t = "replay-captured";
  const r = await rig();
  copyFileSync(media("red.png"), join(r.a.repo, IMAGE_NAME));
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const cap = await grantPath(r, remote, IMAGE_NAME);
  expect(await windowFetch(remote, r.host.hostId, cap.url)).toBe(200);
  const heads = tapRequestHeads(r.tap).filter((h) => h.signed);
  const upgrade = heads.find((h) => h.requestLine.startsWith(`GET ${RPC_PATH} `));
  const files = heads.find((h) => h.requestLine.startsWith(`GET ${FILES_ROUTE}?`));
  expect(upgrade, "no signed upgrade on A's tap").toBeDefined();
  expect(files, "no signed cap request on A's tap").toBeDefined();
  const capPath = files!.requestLine.split(" ")[1]!;
  // Still inside ±30 s of their own timestamps: the 401s below come from the nonce, not the clock.
  const ages = [upgrade!, files!].map((h) => Date.now() - capturedTs(h.head));
  for (const age of ages) expect(age).toBeLessThan(TS_SKEW_MS);
  // The sniffer has the URL and the old signature, never the key: fresh ts and nonce, the old signature.
  const resent = files!.head
    .toString("latin1")
    .replace(/\r\naftermath-ts: *[^\r]*/i, `\r\nAftermath-Ts: ${Date.now()}`)
    .replace(/\r\naftermath-nonce: *[^\r]*/i, `\r\nAftermath-Nonce: ${randomBytes(16).toString("base64url")}`);
  const attempts = [
    { what: "captured upgrade, byte for byte", answer: await replayRaw(r.host.port, upgrade!.head) },
    { what: "captured HTTP request, byte for byte", answer: await replayRaw(r.host.port, files!.head) },
    { what: "captured ?cap= request, fresh ts and nonce, its old signature", answer: await replayRaw(r.host.port, Buffer.from(resent, "latin1")) },
    { what: "captured ?cap= URL, unsigned", answer: await replayRaw(r.host.port, Buffer.from(`GET ${capPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`, "latin1")) },
  ];
  for (const a of attempts) {
    expect(a.answer.status, a.what).toBe(HTTP_UNAUTHORIZED);
    expect(a.answer.refusal, a.what).toBeUndefined();
  }
  evidence(t, { replayAttempts: attempts.map((a) => ({ what: a.what, status: a.answer.status })), capturedAgesMs: ages, capturedFrom: [upgrade!.requestLine.split("?")[0], `${FILES_ROUTE}?cap=<cap>`] });
});

test("replay-forged", async () => {
  const t = "replay-forged";
  const r = await rig();
  copyFileSync(media("red.png"), join(r.a.repo, IMAGE_NAME));
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const cap = await grantPath(r, remote, IMAGE_NAME);
  // B's own device key, out of B's sealed store with B's data key (the Keychain stand-in).
  const device = deviceOf(r.a, r.b, r.host.hostId);
  const sign = (o: { path: string; ts?: number; nonce?: string; hostId?: string }) =>
    signedHeaders({ deviceKey: device.deviceKey, deviceId: device.deviceId, hostId: o.hostId ?? r.host.hostId, method: "GET", path: o.path, ...(o.ts === undefined ? {} : { ts: o.ts }), ...(o.nonce === undefined ? {} : { nonce: o.nonce }) });
  // B is a Mac with its Noise static registered (`connect` above): its signed requests travel only
  // inside Noise, as its link sends them (Noise spec); in plaintext the host refuses even a good one.
  const get = async (path: string, headers: Record<string, string>) => (await noiseRequest({ port: r.host.port, hostId: r.host.hostId, device }, path, headers)).status;
  const used = sign({ path: cap.url });
  const altered = cap.url.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
  const attempts = [
    { what: "plaintext, freshly signed (a Mac's plaintext is refused)", status: (await lanRequest(r.host.port, cap.url, { headers: sign({ path: cap.url }) })).status, want: HTTP_UNAUTHORIZED },
    { what: "fresh (the key works)", status: await get(cap.url, used), want: 200 },
    { what: "ts +31 s", status: await get(cap.url, sign({ path: cap.url, ts: Date.now() + STALE_TS_MS })), want: HTTP_UNAUTHORIZED },
    { what: "reused nonce, signed afresh", status: await get(cap.url, sign({ path: cap.url, nonce: used[HEADER_NONCE]! })), want: HTTP_UNAUTHORIZED },
    { what: "altered path", status: await get(altered, sign({ path: cap.url })), want: HTTP_UNAUTHORIZED },
    { what: "valid signature for another hostId", status: await get(cap.url, sign({ path: cap.url, hostId: randomHostId() })), want: HTTP_UNAUTHORIZED },
    { what: "fresh again", status: await get(cap.url, sign({ path: cap.url })), want: 200 },
  ];
  for (const a of attempts) expect(a.status, a.what).toBe(a.want);
  evidence(t, { replayAttempts: attempts });
});

test("link-socket-cap", async () => {
  const t = "link-socket-cap";
  const r = await rig();
  const device = deviceOf(r.a, r.b, r.host.hostId);
  const headers = () => signedHeaders({ deviceKey: device.deviceKey, deviceId: device.deviceId, hostId: r.host.hostId, method: "GET", path: RPC_PATH });
  const held: WebSocket[] = [];
  try {
    for (let i = 0; i < SOCKETS_PER_DEVICE; i++) {
      const s = await rawUpgrade(r.host.port, headers());
      expect(s.status, `socket ${i + 1}`).toBe(HTTP_SWITCHING);
      held.push(s.ws!);
    }
    const ninth = await rawUpgrade(r.host.port, headers());
    expect(ninth.status).toBe(HTTP_UNAUTHORIZED);
    // The eight stay up and answer.
    const versions = await Promise.all(held.map((ws, i) => rawAppInfo(ws, String(i + 1))));
    expect(versions).toHaveLength(SOCKETS_PER_DEVICE);
    evidence(t, { held: held.length, ninth: ninth.status, answered: versions.length });
  } finally {
    for (const ws of held) ws.terminate();
  }
});

test("link-reconnect-restart", async () => {
  test.setTimeout(240_000);
  const t = "link-reconnect-restart";
  const r = await rig();
  const c = await addClient(r, "C");
  const bWin = await connectOn(r.b, r.host.hostId);
  const cWin = await connectOn(c.inst, r.host.hostId);
  for (const w of [bWin, cWin]) await expectOnline(r, w);
  const threadId = await startLongRun(r, bWin);
  const devicesBefore = sqlite<{ id: string }>(r.a.dataDir, "SELECT id FROM paired_devices WHERE revoked_at IS NULL ORDER BY id");

  // Drop 1, mid-run: A's listener restarts (Remote access Off → On).
  await localValue(r.a.page, "SetRemoteAccess", { on: false });
  for (const w of [bWin, cWin]) await expect(w.getByTestId("link-title")).toHaveText(COPY_RECONNECTING(r.host.hostName), { timeout: LINK_MS });
  await screenshot(bWin, t, "b-reconnecting");
  await screenshot(cWin, t, "c-reconnecting");
  await localValue(r.a.page, "SetRemoteAccess", { on: true });
  const again = await remoteHostOn(r.a.page);
  expect(again.port).toBe(r.host.port);
  for (const w of [bWin, cWin]) await expect(w.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: LINK_MS });
  // The run on A went on regardless, and B's window shows its end.
  await expect(bWin.getByText(STREAM_END, { exact: false })).toBeVisible({ timeout: STREAM_RUN_MS });
  const runSeq = dbMaxSeq(r.a.dataDir, threadId);

  // Drop 2: A's app restarts. B and C come back by themselves, on the same port, with no re-pair.
  const comeBack = (s: string[]) => s.includes("reconnecting") && s.lastIndexOf("online") > s.indexOf("reconnecting");
  const watchB = linkStates(r.b, r.host.hostId, comeBack, STREAM_RUN_MS);
  const watchC = linkStates(c.inst, r.host.hostId, comeBack, STREAM_RUN_MS);
  await sleep(ONE_RUN_SETTLE_MS);
  const a2 = await relaunchInstance(r.a, { env: { AFTERMATH_TEST_LAN_TAP: join(dirname(r.tap), "lan-2.tap") } });
  live = live.filter((i) => i !== r.a);
  live.push(a2);
  const relaunched = await remoteHostOn(a2.page);
  expect(relaunched.port).toBe(r.host.port);
  const [statesB, statesC] = await Promise.all([watchB, watchC]);
  for (const s of [statesB, statesC]) {
    expect(s).toContain("reconnecting");
    expect(s.at(-1)).toBe("online");
  }
  for (const w of [bWin, cWin]) await expect(w.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: LINK_MS });
  expect(sqlite<{ id: string }>(a2.dataDir, "SELECT id FROM paired_devices WHERE revoked_at IS NULL ORDER BY id")).toEqual(devicesBefore);
  await screenshot(bWin, t, "b-online-after-restart");
  await screenshot(cWin, t, "c-online-after-restart");
  evidence(t, { port: r.host.port, portAfterOffOn: again.port, portAfterRestart: relaunched.port, statesB, statesC, threadId, runLastSeq: runSeq, devices: devicesBefore.length });
});

test("remote-port-taken-on-restart", async () => {
  test.setTimeout(180_000);
  const t = "remote-port-taken-on-restart";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const deviceBefore = sqlite<{ deviceId: string }>(r.b.dataDir, "SELECT device_id AS deviceId FROM paired_hosts WHERE host_id = ?", r.host.hostId);
  let squatter: NetServer | undefined;
  try {
    const a2 = await relaunchInstance(r.a, {
      env: { AFTERMATH_TEST_LAN_TAP: join(dirname(r.tap), "lan-2.tap") },
      // Another process takes A's persisted port while A is down.
      beforeLaunch: () =>
        new Promise<void>((resolve, reject) => {
          squatter = createNetServer((s) => s.destroy());
          squatter.once("error", reject);
          squatter.listen(r.host.port, "127.0.0.1", () => resolve());
        }),
    });
    live = live.filter((i) => i !== r.a);
    live.push(a2);
    const moved = await remoteHostOn(a2.page);
    const movedAt = Date.now();
    expect(moved.hostId).toBe(r.host.hostId);
    expect(moved.port).not.toBe(r.host.port);
    expect(sqlite<{ port: number }>(a2.dataDir, "SELECT port FROM remote_host")[0]!.port).toBe(moved.port);
    // B finds the new port by Bonjour and comes back without a re-pair.
    await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: PORT_RECOVER_MS });
    const recoveredMs = Date.now() - movedAt;
    await showSidebarTab(remote, "projects");
    await expect(remote.getByTestId("sidebar-project")).toHaveCount(2, { timeout: UI_MS });
    const lastAddresses = sqlite<{ a: string }>(r.b.dataDir, "SELECT last_addresses AS a FROM paired_hosts WHERE host_id = ?", r.host.hostId)[0]!.a;
    expect((JSON.parse(lastAddresses) as { port: number }[])[0]!.port).toBe(moved.port);
    expect(sqlite<{ deviceId: string }>(r.b.dataDir, "SELECT device_id AS deviceId FROM paired_hosts WHERE host_id = ?", r.host.hostId)).toEqual(deviceBefore);
    await screenshot(remote, t, "b-online-new-port");
    evidence(t, { oldPort: r.host.port, newPort: moved.port, recoveredMs, recoverBudgetMs: PORT_RECOVER_MS, bLastAddresses: JSON.parse(lastAddresses) });
  } finally {
    await new Promise<void>((res) => (squatter === undefined ? res() : squatter.close(() => res())));
  }
});

test("remote-host-frozen", async () => {
  test.setTimeout(180_000);
  const t = "remote-host-frozen";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const threadId = await startLongRun(r, remote);
  const pid = await serverPidOf(r.a);
  const collector = collectThread(r, remote, threadId);
  await sleep(ONE_RUN_SETTLE_MS);
  process.kill(pid, "SIGSTOP");
  const frozenAt = Date.now();
  let noticedMs = -1;
  try {
    await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "reconnecting", { timeout: LINK_DEAD_AFTER_MS + UI_SLACK_MS });
    noticedMs = Date.now() - frozenAt;
    await expect(remote.getByTestId("link-title")).toHaveText(COPY_RECONNECTING(r.host.hostName));
    await screenshot(remote, t, "b-reconnecting");
    await sleep(Math.max(0, FREEZE_MS - (Date.now() - frozenAt)));
  } finally {
    process.kill(pid, "SIGCONT");
  }
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: LINK_MS });
  await expect(remote.getByText(STREAM_END, { exact: false })).toBeVisible({ timeout: STREAM_RUN_MS });
  await expect.poll(() => collector.seqs.at(-1) ?? 0, { timeout: UI_MS }).toBe(dbMaxSeq(r.a.dataDir, threadId));
  await collector.stop();
  const max = dbMaxSeq(r.a.dataDir, threadId);
  evidence(`${t}-sessions`, { frozenAt, sessions: collector.log.filter((x) => x.got.length > 0 || x.closedAt > 0).slice(0, 40) });
  expectGapless(collector.seqs, max, collector.text(), streamWhole());
  await expect(remote.getByText(STREAM_END, { exact: false })).toHaveCount(1);
  await screenshot(remote, t, "b-online-after-thaw");
  evidence(t, { frozenMs: FREEZE_MS, noticedMs, deadAfterMs: LINK_DEAD_AFTER_MS, events: collector.seqs.length, lastSeq: max, subscribeSessions: collector.sessions() });
});

test("remote-clock-skew", async () => {
  const t = "remote-clock-skew";
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-clock-"));
  scratch.push(dir);
  const offsetFile = join(dir, "clock-offset");
  writeFileSync(offsetFile, String(CLOCK_OFFSET_MS));
  const r = await rig({ AFTERMATH_TEST_CLOCK_OFFSET_FILE: offsetFile });
  const { remote, clickedAt } = await connect(r);
  await expect(remote.getByTestId("link-overlay")).toContainText(COPY_CLOCK(r.host.hostName), { timeout: UI_MS });
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "clock-skew");
  await screenshot(remote, t, "b-clock-skew");
  // Every `/hello` A saw in the watch window, timed as A's tap stamped it when it crossed: polling the
  // tap stamped each hello when this test first read it, so the hellos sent while the overlay and the
  // screenshot were awaited all got one time (gaps of 0 ms).
  await sleep(clickedAt + SKEW_WATCH_MS - Date.now());
  const arrivals = tapRequestHeads(r.tap)
    .filter((h) => h.requestLine.startsWith(`GET ${HELLO_ROUTE}`) && h.at >= clickedAt && h.at < clickedAt + SKEW_WATCH_MS)
    .map((h) => h.at);
  expect(arrivals.length, "hellos in the watch window").toBeGreaterThan(1);
  const gaps = arrivals.slice(1).map((at, i) => at - arrivals[i]!);
  gaps.forEach((gap, i) => expect(gap, `gap ${i + 1}`).toBeGreaterThanOrEqual(BACKOFF_MS[Math.min(i, BACKOFF_MS.length - 1)]! * (1 - BACKOFF_JITTER)));
  // Nothing signed ever left B: the proof's `Date` stopped it.
  expect(tapRequestHeads(r.tap).filter((h) => h.signed)).toEqual([]);
  // The clocks agree again: B comes online by itself.
  unlinkSync(offsetFile);
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: LINK_MS });
  evidence(t, { offsetMs: CLOCK_OFFSET_MS, hellos: arrivals.length, gapsMs: gaps, signedToA: 0 });
});

test("remote-proxy-large-media", async () => {
  test.setTimeout(180_000);
  const t = "remote-proxy-large-media";
  const r = await rig();
  // A real mp4 head, then sparse zeros to 500 MB.
  const path = join(r.a.repo, LARGE_NAME);
  copyFileSync(media("clip.mp4"), path);
  const fd = openSync(path, "r+");
  ftruncateSync(fd, LARGE_BYTES);
  closeSync(fd);
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const cap = await grantPath(r, remote, LARGE_NAME);
  expect(cap.size).toBe(LARGE_BYTES);
  const bPid = await serverPidOf(r.b);
  const aPid = await serverPidOf(r.a);
  const rss0 = rssBytes(bPid);
  // The window's video, ranged through the proxy with its token, read by a slow reader: one chunk,
  // then a pause.
  const res = await windowCapRequest(remote, r.host.hostId, cap.url, { range: "bytes=0-" });
  const progress = { status: res.statusCode ?? 0, read: 0, readerClosedAt: 0 };
  res.socket.once("close", () => {
    progress.readerClosedAt = Date.now();
  });
  res.on("error", () => undefined);
  res.on("data", (c: Buffer) => {
    progress.read += c.length;
    res.pause();
    setTimeout(() => res.resume(), READ_THROTTLE_MS);
  });
  let rssMax = rss0;
  const started = Date.now();
  while (Date.now() - started < LARGE_READ_MS) {
    rssMax = Math.max(rssMax, rssBytes(bPid));
    await sleep(RSS_SAMPLE_MS);
  }
  expect(progress.status).toBe(206);
  expect(progress.read).toBeGreaterThan(0);
  expect(progress.read).toBeLessThan(LARGE_BYTES);
  expect(rssMax - rss0).toBeLessThanOrEqual(RSS_GROWTH_MAX_BYTES);
  const bToA = tcpWith(bPid, r.host.port);
  const aFromB = tcpWith(aPid, r.host.port);
  expect(bToA.length).toBeGreaterThan(0);
  // Closing the window mid-stream ends both of the proxy's sockets (and, after the linger, the link).
  await remote.close();
  const closedAt = Date.now();
  // The window's leg (its token ends with it) and the host's leg end; after the linger, the link too.
  await expect.poll(() => progress.readerClosedAt, { timeout: UI_MS }).toBeGreaterThan(0);
  const readerEndedMs = progress.readerClosedAt - closedAt;
  // The host leg ended with the window, not with the linger: well inside it, only the link's control socket is left.
  await expect.poll(() => tcpWith(bPid, r.host.port).length, { timeout: LINK_LINGER_MS / 2 }).toBe(1);
  const hostLegEndedMs = Date.now() - closedAt;
  expect(hostLegEndedMs).toBeLessThan(LINK_LINGER_MS);
  // After the linger nothing of the closed window is left: only the link's own control socket, which
  // B's main window keeps (its status bar watches Machines, `WatchMachines`, and holds each paired
  // Mac's link while it is open). On A's side, that same one socket.
  await sleep(LINK_LINGER_MS + UI_SLACK_MS);
  expect(tcpWith(bPid, r.host.port)).toHaveLength(LINK_CONTROL_SOCKETS);
  expect(tcpWith(aPid, r.host.port)).toHaveLength(LINK_CONTROL_SOCKETS);
  evidence(t, {
    fileBytes: LARGE_BYTES,
    readBytes: progress.read,
    rssBeforeBytes: rss0,
    rssMaxBytes: rssMax,
    rssGrowthBytes: rssMax - rss0,
    rssGrowthMaxBytes: RSS_GROWTH_MAX_BYTES,
    socketsWhileStreaming: { bToA: bToA.length, aFromB: aFromB.length },
    windowLegEndedAfterMs: readerEndedMs,
    hostLegEndedAfterMs: hostLegEndedMs,
    lingerMs: LINK_LINGER_MS,
    socketsAfterLinger: LINK_CONTROL_SOCKETS,
  });
});

test("identity-reset-stops-signing", async () => {
  test.setTimeout(180_000);
  const t = "identity-reset-stops-signing";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const tap2 = join(dirname(r.tap), "lan-after-reset.tap");
  // A's host key no longer opens (its Keychain item was reset): A makes a new identity on boot.
  const a2 = await relaunchInstance(r.a, {
    env: { AFTERMATH_TEST_LAN_TAP: tap2 },
    beforeLaunch: () => {
      const db = new DatabaseSync(join(r.a.dataDir, DB_FILE));
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        const { sealed } = db.prepare("SELECT private_key_sealed AS sealed FROM remote_host").get() as { sealed: string };
        const parts = sealed.split(".");
        parts[3] = randomBytes(Buffer.from(parts[3]!, "base64url").length).toString("base64url");
        db.prepare("UPDATE remote_host SET private_key_sealed = ?").run(parts.join("."));
      } finally {
        db.close();
      }
    },
  });
  live = live.filter((i) => i !== r.a);
  live.push(a2);
  const after = await remoteHostOn(a2.page);
  expect(after.hostId).toBe(r.host.hostId);
  expect(after.hostPub).not.toBe(r.host.hostPub);
  await expect(remote.getByTestId("link-overlay")).toContainText(COPY_IDENTITY(r.host.hostName), { timeout: LINK_MS });
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "identity-changed");
  // A's owner is told in Settings.
  await openSettings(a2.page, "remote");
  await expect(a2.page.getByTestId("remote-access-notice")).toHaveText(COPY_RESET_NOTICE, { timeout: UI_MS });
  await screenshot(a2.page, t, "a-reset-notice");
  await a2.page.keyboard.press("Escape");
  await sleep(QUIET_WATCH_MS);
  const heads = tapRequestHeads(tap2);
  expect(heads.some((h) => h.requestLine.startsWith(`GET ${HELLO_ROUTE}`))).toBe(true);
  expect(heads.filter((h) => h.signed)).toEqual([]);
  await screenshot(remote, t, "b-identity-changed");
  evidence(t, { hostId: after.hostId, pinChanged: true, requestsAfterReset: heads.map((h) => h.requestLine.split("?")[0]), signedAfterReset: 0 });
});

test("spoofed-advert", async () => {
  const t = "spoofed-advert";
  // B browses a type of its own, where only the spoof advertises: Bonjour gives B only the spoof.
  const spoofType = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const r = await rig({ AFTERMATH_TEST_BONJOUR_TYPE: spoofType });
  const { version } = await localValue<{ version: string }>(r.b.page, "GetAppInfo", {});
  // It names A's id and proves its own key.
  const spoof = await startFakeHost({ hostId: r.host.hostId, hello: () => "ok", upgrade: "ok", version });
  fakes.push(spoof);
  await registerAdvert(`spoof-${randomBytes(3).toString("hex")}`, spoofType, spoof.port, { v: "1", id: r.host.hostId }, UI_MS);
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  // The Bonjour address was tried first, failed the proof, and got nothing signed; A, at its last address, did.
  expect(spoof.log.filter((x) => x.kind === "hello").length).toBeGreaterThan(0);
  expect(spoof.log.filter((x) => x.signed || x.kind === "upgrade")).toEqual([]);
  expect(proofOrder(r.tap).signed).toBeGreaterThan(0);
  await screenshot(remote, t, "b-online-despite-spoof");
  evidence(t, { spoofLog: spoof.log, signedToA: proofOrder(r.tap).signed });
});

test("link-spoof-drain-not-final", async () => {
  const t = "link-spoof-drain-not-final";
  const { b, version, type } = await clientOnly();
  // The real host at B's pinned address, its `/hello` drained (rate-limited); a spoof of its id on Bonjour.
  let drained = true;
  const real = await pairFake(b, { hostId: randomHostId(), hello: () => (drained ? "unauthorized" : "ok"), upgrade: "ok", version });
  const spoof = await startFakeHost({ hostId: real.hostId, hello: () => "ok", upgrade: "ok", version });
  fakes.push(spoof);
  await registerAdvert(`spoof-${randomBytes(3).toString("hex")}`, type, spoof.port, { v: "1", id: real.hostId }, UI_MS);
  const states = await linkStates(b, real.hostId, () => false, SPOOF_WATCH_MS);
  expect(states.filter((x) => x !== "connecting" && x !== "reconnecting")).toEqual([]);
  expect(spoof.log.filter((x) => x.kind === "hello").length).toBeGreaterThan(0);
  expect(spoof.log.filter((x) => x.signed || x.kind === "upgrade")).toEqual([]);
  // The host recovers: online.
  drained = false;
  const after = await linkStates(b, real.hostId, (s) => s.includes("online"));
  expect(after.at(-1)).toBe("online");
  evidence(t, { rule: "a failing proof is final only at an address this host proved before (its last good addresses)", statesWhileDrained: states, statesAfter: after, spoofHellos: spoof.log.filter((x) => x.kind === "hello").length });
});

test("link-repair-unwedges-window", async () => {
  const t = "link-repair-unwedges-window";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  // A ends B's device and B's sockets drop: B's link is removed.
  const db = new DatabaseSync(join(r.a.dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("UPDATE paired_devices SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), r.device.deviceId);
  } finally {
    db.close();
  }
  await localValue(r.a.page, "SetRemoteAccess", { on: false });
  await localValue(r.a.page, "SetRemoteAccess", { on: true });
  await remoteHostOn(r.a.page);
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "removed", { timeout: LINK_MS });
  await screenshot(remote, t, "b-removed");
  // A re-pair, with the window still open: a new device on A, B's row replaced in place.
  const keys = makeDevice();
  seedPairedDevice(join(r.a.dataDir, DB_FILE), keys, { name: FAKE_ACCOUNTS.owner.name, kind: "owner" });
  resealPairedHost(r.b, r.host.hostId, keys.deviceId, keys.deviceKey);
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: LINK_MS });
  await showSidebarTab(remote, "projects");
  await expect(remote.getByTestId("sidebar-project")).toHaveCount(2, { timeout: UI_MS });
  await screenshot(remote, t, "b-online-after-repair");
  evidence(t, { before: "removed", after: "online", sameWindow: true });
});

test("link-window-token-revoked-on-close", async () => {
  const t = "link-window-token-revoked-on-close";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const token = await remote.evaluate(() => (window as unknown as { aftermath: { token: string } }).aftermath.token);
  const port = await r.b.serverPort();
  const route = `${PROXY_PREFIX}/${r.host.hostId}${WINDOW_RPC_PATH}?token=${encodeURIComponent(token)}`;
  const open = await rawLocal(port, route, {}, true);
  expect(open).toBe(HTTP_SWITCHING);
  // A socket the window already holds, on its own RPCs and on its host's proxy.
  const held = await Promise.all(
    [route, `${PROXY_PREFIX}/${r.host.hostId}${RPC_PATH}?token=${encodeURIComponent(token)}`].map(
      (path) =>
        new Promise<{ ws: WebSocket; closed: Promise<number> }>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { perMessageDeflate: false });
          const closed = new Promise<number>((done) => ws.once("close", () => done(Date.now())));
          ws.once("open", () => resolve({ ws, closed }));
          ws.once("error", reject);
        }),
    ),
  );
  await remote.close();
  const closedAt = Date.now();
  const endedMs = await Promise.all(held.map(async (h) => (await Promise.race([h.closed, sleep(UI_MS).then(() => 0)])) - closedAt));
  for (const ms of endedMs) expect(ms, "a socket the window held outlived it").toBeGreaterThanOrEqual(0);
  await expect.poll(() => rawLocal(port, route, {}, true), { timeout: UI_MS }).toBe(HTTP_UNAUTHORIZED);
  evidence(t, { whileOpen: open, afterClose: HTTP_UNAUTHORIZED, heldSocketsEndedAfterMs: { local: endedMs[0], proxy: endedMs[1] } });
});

// ---------------------------------------------------------------- Task 8 fix round 1
//
// How this can fail (written before the code):
// - a relay the window opened while its link was down (waiting in the proxy) outlives the window:
//   it is upgraded once the host is back, or holds the link, so B keeps sockets to A;
// - a captured request replayed after A's clock moved past it (both the ±30 s window and the 60 s
//   nonce memory) is served; one replayed into a restarted A (empty nonce memory) within 30 s of
//   capture is served;
// - a link that never comes back never says what the user can do (Forget), or says it on a final state.

test("link-window-close-mid-wait", async () => {
  const t = "link-window-close-mid-wait";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const bPid = await serverPidOf(r.b);
  const token = await remote.evaluate(() => (window as unknown as { aftermath: { token: string } }).aftermath.token);
  const port = await r.b.serverPort();
  // A's listener goes away: a socket the window opens now waits in the proxy for the link.
  await localValue(r.a.page, "SetRemoteAccess", { on: false });
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "reconnecting", { timeout: LINK_MS });
  const waiting = rawLocal(port, `${PROXY_PREFIX}/${r.host.hostId}${RPC_PATH}?token=${encodeURIComponent(token)}`, {}, true);
  await sleep(ONE_RUN_SETTLE_MS);
  await remote.close();
  const closedAt = Date.now();
  const answer = await waiting;
  const answeredMs = Date.now() - closedAt;
  // Refused at once (never upgraded), well before the proxy's own wait for the link would end.
  expect(answer).toBe(HTTP_UNAVAILABLE);
  expect(answeredMs).toBeLessThan(UI_SLACK_MS * 2);
  // A comes back: nothing of the closed window holds a socket, so after the linger B keeps only the
  // link's control socket to A (B's status bar watches Machines and holds the link while its window
  // is open), never the waiting proxy socket or a leg of its own.
  await localValue(r.a.page, "SetRemoteAccess", { on: true });
  await remoteHostOn(r.a.page);
  await sleep(LINK_LINGER_MS + UI_SLACK_MS);
  await expect.poll(() => tcpWith(bPid, r.host.port).length, { timeout: UI_MS }).toBe(LINK_CONTROL_SOCKETS);
  evidence(t, { waitingAnswer: answer, answeredAfterCloseMs: answeredMs, socketsToAAfterLinger: LINK_CONTROL_SOCKETS });
});

test("replay-after-window-and-restart", async () => {
  test.setTimeout(180_000);
  const t = "replay-after-window-and-restart";
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-clock-"));
  scratch.push(dir);
  const offsetFile = join(dir, "a-clock-offset");
  const r = await rig({}, { aEnv: { AFTERMATH_TEST_CLOCK_OFFSET_FILE: offsetFile } });
  copyFileSync(media("red.png"), join(r.a.repo, IMAGE_NAME));
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const cap = await grantPath(r, remote, IMAGE_NAME);
  expect(await windowFetch(remote, r.host.hostId, cap.url)).toBe(200);
  const heads = tapRequestHeads(r.tap).filter((h) => h.signed);
  const captured = [heads.find((h) => h.requestLine.startsWith(`GET ${RPC_PATH} `))!, heads.find((h) => h.requestLine.startsWith(`GET ${FILES_ROUTE}?`))!];
  expect(captured.every((h) => h !== undefined)).toBe(true);
  const replayAll = async (label: string) =>
    Promise.all(
      captured.map(async (h) => {
        const age = Date.now() - capturedTs(h.head);
        const answer = await replayRaw(r.host.port, h.head);
        return { what: `${label}: ${h.requestLine.split(" ")[1]!.split("?")[0]}`, ageMs: age, status: answer.status, refusal: answer.refusal };
      }),
    );
  // 1. Past the window: A's clock 61 s on (the timestamp is 61 s old to A, its nonce out of A's memory).
  writeFileSync(offsetFile, String(AGED_OFFSET_MS));
  const aged = await replayAll("captured, aged past ±30 s and the nonce memory");
  unlinkSync(offsetFile);
  // 2. Into a restarted A (an empty nonce memory) while still inside ±30 s of capture: the boot-time guard.
  const a2 = await relaunchInstance(r.a, { env: { AFTERMATH_TEST_LAN_TAP: join(dirname(r.tap), "lan-2.tap") } });
  live = live.filter((i) => i !== r.a);
  live.push(a2);
  await remoteHostOn(a2.page);
  const restarted = await replayAll("captured, replayed into a restarted A");
  for (const a of restarted) expect(a.ageMs, `${a.what} is no longer inside ±30 s`).toBeLessThan(TS_SKEW_MS);
  for (const a of [...aged, ...restarted]) {
    expect(a.status, a.what).toBe(HTTP_UNAUTHORIZED);
    expect(a.refusal, a.what).toBeUndefined();
  }
  evidence(t, { replayAttempts: [...aged, ...restarted], agedOffsetMs: AGED_OFFSET_MS });
});

test("link-reset-hint", async () => {
  const t = "link-reset-hint";
  const { b, version } = await clientOnly();
  // A host that never proves itself at its address again (it reset and moved, or it is off).
  const fake = await pairFake(b, { hostId: randomHostId(), hello: () => "unauthorized", upgrade: "ok", version });
  const remote = await connectOn(b, fake.hostId);
  const name = `Fake ${fake.hostId.slice(0, 4)}`;
  await expect(remote.getByTestId("link-reset-hint")).toContainText(COPY_RESET_HINT(name), { timeout: LINK_MS * 2 });
  const hellos = fake.log.filter((x) => x.kind === "hello").length;
  expect(hellos).toBeGreaterThanOrEqual(RESET_HINT_AFTER_DIALS);
  // Not final: still dialing.
  expect(["connecting", "reconnecting"]).toContain(await remote.getByTestId("connection-chip").getAttribute("data-state"));
  await screenshot(remote, t, "b-reset-hint");
  // Forget asks first: the pairing is still there until it is confirmed.
  await remote.getByTestId("link-forget").click();
  await expect(remote.getByTestId("link-forget-confirm-row")).toContainText(COPY_FORGET_CONFIRM(name));
  await sleep(ONE_RUN_SETTLE_MS);
  expect(sqlite<{ n: number }>(b.dataDir, "SELECT COUNT(*) AS n FROM paired_hosts WHERE host_id = ?", fake.hostId)[0]!.n).toBe(1);
  await screenshot(remote, t, "b-forget-confirm");
  await remote.getByTestId("link-forget-confirm").click();
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "removed", { timeout: UI_MS });
  expect(sqlite<{ n: number }>(b.dataDir, "SELECT COUNT(*) AS n FROM paired_hosts WHERE host_id = ?", fake.hostId)[0]!.n).toBe(0);
  expect(fake.log.filter((x) => x.signed || x.kind === "upgrade")).toEqual([]);
  evidence(t, { hellosBeforeHint: hellos, hintAfterDials: RESET_HINT_AFTER_DIALS, forgotten: true });
});

// ---------------------------------------------------------------- Task 8 fix round 2
//
// How this can fail (written before the code): an address that once answered for another host is
// trusted again once the link is made anew (a window closes and the link lingers out, or B
// restarts), so the occupant answering with A's id and a bad signature makes B final
// `identity-changed`.

test("link-untrusted-survives-restart", async () => {
  test.setTimeout(180_000);
  const t = "link-untrusted-survives-restart";
  const { b, version } = await clientOnly();
  // Phase 1: another Mac holds the host's address (its own id). Phase 2: it answers with the host's id and its own key.
  let phase: 1 | 2 | 3 = 1;
  const fake = await pairFake(b, { hostId: randomHostId(), hello: () => (phase === 1 ? "foreign-id" : phase === 2 ? "wrong-key" : "ok"), upgrade: "ok", version });
  const first = await linkStates(b, fake.hostId, () => false, TRANSIENT_WATCH_MS);
  expect(first.filter((x) => x !== "connecting" && x !== "reconnecting")).toEqual([]);
  const stored = () => JSON.parse(sqlite<{ a: string }>(b.dataDir, "SELECT last_addresses AS a FROM paired_hosts WHERE host_id = ?", fake.hostId)[0]!.a) as { port: number; untrusted?: boolean }[];
  await expect.poll(() => stored().find((x) => x.port === fake.port)?.untrusted ?? false, { timeout: UI_MS }).toBe(true);
  // B restarts: the link is made anew from what B stored.
  const b2 = await relaunchInstance(b);
  live = live.filter((i) => i !== b);
  live.push(b2);
  phase = 2;
  const second = await linkStates(b2, fake.hostId, () => false, TRANSIENT_WATCH_MS);
  expect(second.filter((x) => x !== "connecting" && x !== "reconnecting")).toEqual([]);
  expect(fake.log.filter((x) => x.kind === "hello" && x.answered === "wrong-key").length).toBeGreaterThan(0);
  // Nothing signed reached it, ever; once the host proves itself there again, it is trusted and online.
  expect(fake.log.filter((x) => x.signed || x.kind === "upgrade")).toEqual([]);
  phase = 3;
  const third = await linkStates(b2, fake.hostId, (s) => s.includes("online"));
  expect(third.at(-1)).toBe("online");
  await expect.poll(() => stored().find((x) => x.port === fake.port)?.untrusted ?? false, { timeout: UI_MS }).toBe(false);
  evidence(t, { statesForeign: first, statesAfterRestartWrongKey: second, statesProven: third, wrongKeyHellos: fake.log.filter((x) => x.answered === "wrong-key").length });
});

// ---------------------------------------------------------------- Task 12: a host's window, device stream and test report
//
// How this can fail (written before the code):
// - the device view in a host's window dials this Mac's own `/device` (the local origin) instead of
//   `/remote/<hostId>/device`, so the stream never comes (the cap is the host's);
// - one host's window holds more proxied device sockets than the per-host cap (every one is a host
//   socket, out of the host's 8 per device), or a refused one is upgraded anyway;
// - "Open report" in a host's window opens nothing (the proxy forces the host's HTML to download),
//   opens the host's page on this Mac's origin unsandboxed, or puts the window token (a credential
//   for the proxy) into a URL handed to the system browser.

/** contracts `REMOTE_PROXY_DEVICE_SOCKETS_MAX` (restated). */
const PROXY_DEVICE_SOCKETS_MAX = 3;
const DEVICE_ROUTE = "/device";
const TEST_REPORT_ROUTE = "/test-report";
const HTTP_OK = 200;
const STAND_IN_CHAT = "Stand-in chat";

/** The window's token and its server's URL, as the renderer holds them. */
const windowConfig = (remote: Page) => remote.evaluate(() => (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath);

/** One device socket through B's proxy with the window's token: resolves with its upgrade status. */
const proxiedDeviceSocket = async (remote: Page, hostId: string, stream: string): Promise<{ status: number; ws: WebSocket | null }> => {
  const { serverUrl, token } = await windowConfig(remote);
  const u = new URL(`${PROXY_PREFIX}/${hostId}${stream}`, serverUrl);
  u.protocol = "ws:";
  u.searchParams.set("token", token);
  return new Promise((resolve) => {
    const ws = new WebSocket(u.toString(), { perMessageDeflate: false });
    ws.once("open", () => resolve({ status: HTTP_SWITCHING, ws }));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, ws: null });
    });
    ws.once("error", () => resolve({ status: 0, ws: null }));
  });
};

test("link-device-through-proxy", async () => {
  const t = "link-device-through-proxy";
  const devices = standInDevices(PROXY_DEVICE_SOCKETS_MAX + 1);
  scratch.push(devices.dir);
  const r = await rig({}, { aEnv: devices.env });
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const sockets: { url: string; frames: number }[] = [];
  remote.on("websocket", (ws) => {
    const entry = { url: ws.url(), frames: 0 };
    sockets.push(entry);
    ws.on("framereceived", () => {
      entry.frames += 1;
    });
  });
  // A chat on A, shown in B's window; its Device tab opens stand-in 1 there.
  const s = await proxySession(r, remote);
  const thread = okValue<{ id: string }>(await s.call("CreateThread", { projectId: r.alpha.id, agent: "claude", model: "haiku", permissionMode: "auto", title: STAND_IN_CHAT }), "CreateThread");
  await remote.getByTestId("thread-row").filter({ hasText: STAND_IN_CHAT }).first().click();
  await expect(remote.locator(`[data-testid="chat-panel"][data-thread-id="${thread.id}"]`).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await openColumn(remote);
  const kind = remote.locator('[data-testid="side-kind-card"][data-kind="device"]');
  if ((await kind.count()) === 0) await remote.getByTestId("side-new-tab").click();
  await kind.click();
  await expect(remote.getByTestId("device-tab")).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
  await remote.locator(`[data-testid="device-row"][data-id="${devices.udids[0]}"]`).click();
  await expect(remote.getByTestId("device-tab")).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  const devicePath = `${PROXY_PREFIX}/${r.host.hostId}${DEVICE_ROUTE}`;
  await expect.poll(() => sockets.filter((x) => new URL(x.url).pathname === devicePath && x.frames > 0).length, { timeout: UI_MS }).toBeGreaterThan(0);
  const deviceUrls = sockets.filter((x) => new URL(x.url).pathname.endsWith(DEVICE_ROUTE)).map((x) => new URL(x.url).pathname);
  expect(deviceUrls.every((p) => p === devicePath), `every device socket goes through the proxy: ${deviceUrls.join(", ")}`).toBe(true);
  await screenshot(remote, t, "window-live");

  // The per-host cap: the window's own socket is one; more sessions' sockets open up to the cap.
  const opened: { status: number; ws: WebSocket | null }[] = [];
  const streams: string[] = [];
  for (const [i, udid] of devices.udids.slice(1).entries()) {
    const grant = okValue<{ stream: string }>(await s.call("OpenDevice", { platform: "ios", id: udid, chatKey: `draft:cap-${i}` }), `OpenDevice ${i}`);
    streams.push(grant.stream);
    opened.push(await proxiedDeviceSocket(remote, r.host.hostId, grant.stream));
  }
  const statuses = opened.map((o) => o.status);
  expect(statuses.filter((x) => x === HTTP_SWITCHING).length, `${statuses.join(",")}`).toBe(PROXY_DEVICE_SOCKETS_MAX - 1);
  expect(statuses.at(-1), "the socket past the cap is refused before any upgrade").toBe(HTTP_UNAVAILABLE);
  // One closes: the next is let through.
  const first = opened.find((o) => o.ws !== null)!;
  const gone = new Promise<void>((done) => first.ws!.once("close", () => done()));
  first.ws!.close();
  await gone;
  // The refused one's capability was never used: it streams now.
  const again = await proxiedDeviceSocket(remote, r.host.hostId, streams.at(-1)!);
  expect(again.status, "a freed slot is used again").toBe(HTTP_SWITCHING);
  for (const o of [...opened, again]) o.ws?.close();
  s.close();
  evidence(t, { deviceSocketPaths: [...new Set(deviceUrls)], framesOnWindowSocket: Math.max(...sockets.map((x) => x.frames)), capStatuses: statuses, afterOneClosed: again.status, cap: PROXY_DEVICE_SOCKETS_MAX });
});

/** How long the link stays down once B has noticed: inside the proxy's wait for a device stream, and past it. */
for (const [name, downMs] of [["short", 4_000], ["long", 15_000]] as const) {
  test(`link-device-survives-${name}-drop`, async () => {
    test.setTimeout(180_000);
    const t = `link-device-survives-${name}-drop`;
    const devices = standInDevices(1);
    scratch.push(devices.dir);
    const r = await rig({}, { aEnv: devices.env });
    const { remote } = await connect(r);
    await expectOnline(r, remote);
    const streams: { at: number; frames: number }[] = [];
    remote.on("websocket", (ws) => {
      if (!new URL(ws.url()).pathname.endsWith(DEVICE_ROUTE)) return;
      const entry = { at: Date.now(), frames: 0 };
      streams.push(entry);
      ws.on("framereceived", () => {
        entry.frames += 1;
      });
    });
    const s = await proxySession(r, remote);
    const thread = okValue<{ id: string }>(await s.call("CreateThread", { projectId: r.alpha.id, agent: "claude", model: "haiku", permissionMode: "auto", title: STAND_IN_CHAT }), "CreateThread");
    s.close();
    await remote.getByTestId("thread-row").filter({ hasText: STAND_IN_CHAT }).first().click();
    await expect(remote.locator(`[data-testid="chat-panel"][data-thread-id="${thread.id}"]`).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
    await openColumn(remote);
    const kind = remote.locator('[data-testid="side-kind-card"][data-kind="device"]');
    if ((await kind.count()) === 0) await remote.getByTestId("side-new-tab").click();
    await kind.click();
    const tab = remote.getByTestId("device-tab");
    await remote.locator(`[data-testid="device-row"][data-id="${devices.udids[0]}"]`).click();
    await expect(tab).toHaveAttribute("data-state", "live", { timeout: UI_MS });
    await expect.poll(() => streams.some((x) => x.frames > 0), { timeout: UI_MS }).toBe(true);

    // Every state the tab shows from here on.
    await tab.evaluate((el) => {
      const seen = [el.getAttribute("data-state")];
      (globalThis as unknown as { __tabStates: (string | null)[] }).__tabStates = seen;
      new MutationObserver(() => seen.push(document.querySelector('[data-testid="device-tab"]')?.getAttribute("data-state") ?? null)).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
    });
    const pid = await serverPidOf(r.a);
    process.kill(pid, "SIGSTOP");
    try {
      await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "reconnecting", { timeout: LINK_DEAD_AFTER_MS + UI_SLACK_MS });
      await sleep(downMs);
      await screenshot(remote, t, "down");
    } finally {
      process.kill(pid, "SIGCONT");
    }
    const backAt = Date.now();
    await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: LINK_MS });
    const picture = await expect
      .poll(() => streams.some((x) => x.frames > 0 && x !== streams[0]), { timeout: LINK_MS })
      .toBe(true)
      .then(() => true, () => false);
    const states = await remote.evaluate(() => (globalThis as unknown as { __tabStates: (string | null)[] }).__tabStates.filter((x, i, all) => x !== all[i - 1]));
    evidence(t, { downMs, states, picture, pictureAfterMs: picture ? Date.now() - backAt : null, streams: streams.map((x) => ({ afterThawMs: x.at - backAt, frames: x.frames })) });
    await screenshot(remote, t, "back");
    expect(picture, `the picture came back (tab: ${states.join(" > ")})`).toBe(true);
    await expect(tab).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  });
}

test("link-test-report-viewer", async () => {
  const t = "link-test-report-viewer";
  const r = await rig();
  const reportCard = await localValue<{ id: string }>(r.a.page, "CreateCard", { projectId: r.alpha.id, column: "backlog", title: "report card" });
  seedTestReport(r.a.dataDir, reportCard.id, "HOST-REPORT-MARKER");
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  // B's main records what it would hand the system browser.
  await r.b.app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as unknown as { __opened: string[] }).__opened = opened;
    shell.openExternal = (async (url: string) => {
      opened.push(url);
    }) as never;
  });
  const openedUrls = () => r.b.app.evaluate(() => [...(globalThis as unknown as { __opened: string[] }).__opened]);
  // The host itself hands out the seeded report and serves it (A's own window): a failure past this
  // point is this Mac's copy through the link.
  const hostAnswer = await rawRpc(r.a.page, "OpenTestReport", { cardId: reportCard.id });
  expect(hostAnswer, `the host's OpenTestReport: ${JSON.stringify(hostAnswer)}`).toMatchObject({ ok: true });
  const hostUrl = new URL((hostAnswer as { value: { url: string } }).value.url, new URL((await windowConfig(r.a.page)).serverUrl).origin.replace(/^ws/, "http"));
  const hostServed = await fetch(hostUrl);
  expect(hostServed.status, `the host serves ${hostUrl.pathname}`).toBe(HTTP_OK);
  // The same capability as B's copy fetches it: B's device key, signed, inside Noise, on the LAN port.
  const bDevice = deviceOf(r.a, r.b, r.host.hostId);
  const capPath = `${hostUrl.pathname}${hostUrl.search}`;
  const viaLink = await noiseRequest(
    { port: r.host.port, hostId: r.host.hostId, device: { deviceId: bDevice.deviceId, deviceKey: bDevice.deviceKey } },
    capPath,
    signedHeaders({ deviceKey: bDevice.deviceKey, deviceId: bDevice.deviceId, hostId: r.host.hostId, method: "GET", path: capPath }),
  );
  expect(viaLink.status, `the host serves the report to B's device over Noise: ${viaLink.body.toString("utf8").slice(0, 120)}`).toBe(HTTP_OK);
  // The window's two steps, each on its own socket with the window's token: the host's answer through
  // this Mac's proxy (`/remote/<hostId>/rpc`), then this Mac's copy (`/remote/<hostId>/local`).
  const viaProxy = await rpcSession(remote, `/remote/${r.host.hostId}/rpc`);
  let proxied: Awaited<ReturnType<typeof viaProxy.call>>;
  try {
    proxied = await viaProxy.call("OpenTestReport", { cardId: reportCard.id });
  } finally {
    viaProxy.close();
  }
  expect(proxied, `the host's OpenTestReport through the window: ${JSON.stringify(proxied)}`).toMatchObject({ ok: true });
  const windowLocal = await rpcSession(remote, `/remote/${r.host.hostId}/local`);
  let copied: Awaited<ReturnType<typeof windowLocal.call>>;
  try {
    copied = await windowLocal.call("OpenHostTestReport", { path: (proxied as { value: { url: string } }).value.url });
  } finally {
    windowLocal.close();
  }
  expect(copied, `this Mac's copy of the host's report: ${JSON.stringify(copied)}`).toMatchObject({ ok: true });
  const board = await openBoardViaKey(remote, r.alpha.id);
  await boardCard(remote, "report card").getByTestId("board-card-handle").click();
  const drawer = remote.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  // UI 5: a Backlog card's drawer opens on Overview; its report is under Tests.
  await drawerTab(remote, "tests");
  await drawer.getByTestId("drawer-open-report").click();
  // Nothing opened: say what the drawer said (the host's OpenTestReport or this Mac's copy failed).
  const actionError = remote.getByTestId("drawer-action-error");
  await expect
    .poll(async () => ((await openedUrls()).length > 0 ? "opened" : (await actionError.count()) > 0 ? `drawer error: ${await actionError.first().textContent()}` : "waiting"), { timeout: UI_MS })
    .toBe("opened");
  await expect.poll(openedUrls, { timeout: UI_MS }).toHaveLength(1);
  const url = new URL((await openedUrls())[0]!);
  const { serverUrl, token } = await windowConfig(remote);
  const own = new URL(serverUrl);
  // This Mac's own origin and report route, a copy of the host's page: no proxy path, no token.
  expect(url.host).toBe(own.host);
  expect(url.pathname).toBe(TEST_REPORT_ROUTE);
  expect(url.toString()).not.toContain(token);
  expect(url.toString()).not.toContain(PROXY_PREFIX);
  const served = await fetch(url);
  expect(served.status).toBe(HTTP_OK);
  expect(served.headers.get("content-type") ?? "").toContain("text/html");
  const csp = served.headers.get("content-security-policy") ?? "";
  expect(csp, "the copy runs in an opaque origin").toContain("sandbox allow-scripts");
  expect(csp).not.toContain("allow-same-origin");
  expect(csp).toContain("connect-src 'none'");
  expect(await served.text()).toContain("HOST-REPORT-MARKER");
  // A guessed cap on the same route is refused.
  const guessed = new URL(url);
  guessed.searchParams.set("cap", "A".repeat(43));
  expect((await fetch(guessed)).status).toBe(404);
  await screenshot(remote, t, "drawer");
  expect(await board.isVisible()).toBe(true);
  evidence(t, { openedOrigin: url.host === own.host ? "this Mac" : url.host, path: url.pathname, csp, tokenInUrl: url.toString().includes(token) });
});


// ---------------------------------------------------------------- thread move (spec 2026-12-07)
//
// How this can fail (written before the code):
// - "Continue on this Mac" in A's window moves nothing, or B gets the history without the worktree
//   (the commit, the uncommitted and untracked files), or the session lands under A's cwd folder (so
//   the next turn cannot resume), or keeps A's `cwd`;
// - A's thread stays usable (two writers on one session), or loses its history, or shows no link;
// - A's worktree goes before B's first turn succeeded, or never goes, or its branch goes with it;
// - a card thread arrives without its card, in another column, or running;
// - a push ("Move to A") needs B to be dialled by A.

const MOVE_MS = 60_000;
const COPY_MOVED_TO = (name: string): string => `Moved to ${name}`;
const cliFolder = (path: string): string => path.replace(/[^a-zA-Z0-9]/g, "-");

type MoveRow = { moveId: string; state: string; threadId: string | null };
const moveRows = (dataDir: string, direction: "in" | "out"): MoveRow[] =>
  sqlite<MoveRow>(dataDir, "SELECT move_id AS moveId, state, thread_id AS threadId FROM thread_moves WHERE direction = ? ORDER BY created_at", direction);
const threadRow = (dataDir: string, id: string) =>
  sqlite<{ title: string; moveState: string | null; movedTo: string | null; session: string | null; projectId: string }>(
    dataDir,
    "SELECT title, move_state AS moveState, moved_to AS movedTo, agent_session_id AS session, project_id AS projectId FROM threads WHERE id = ?",
    id,
  )[0];
const completedTurns = (dataDir: string, threadId: string): number =>
  sqlite<{ n: number }>(dataDir, "SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND type = 'turn-completed'", threadId)[0]?.n ?? 0;
const projectPath = (dataDir: string, id: string): string => sqlite<{ path: string }>(dataDir, "SELECT path FROM projects WHERE id = ?", id)[0]!.path;
const worktreeOf = (dataDir: string, threadId: string) =>
  sqlite<{ path: string; branch: string; state: string }>(dataDir, "SELECT path, branch, state FROM worktrees WHERE thread_id = ?", threadId)[0];

/** B gets a checkout of A's alpha (same root commit), as a project of its own. */
const cloneAlphaOnB = async (r: Rig): Promise<{ id: string; path: string }> => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-move-"));
  scratch.push(dir);
  const path = join(dir, "alpha");
  boardGit(dir, "clone", "-q", projectPath(r.a.dataDir, r.alpha.id), path);
  return { id: await addProjectRpc(r.b.page, path), path };
};

/** A worktree chat with one finished turn, a commit, uncommitted work and a transcript. */
const movableChat = async (inst: Instance, projectId: string, title: string) => {
  const made = await createWorktreeChatRpc(inst.page, projectId, title);
  if (!made.ok) throw new Error(`CreateThread: ${made.tag}`);
  const threadId = made.id;
  await localValue(inst.page, "SendMessage", { threadId, text: "echo before the move" });
  await expect.poll(() => completedTurns(inst.dataDir, threadId), { timeout: UI_MS }).toBe(1);
  const wt = worktreeOf(inst.dataDir, threadId)!;
  writeFileSync(join(wt.path, "committed.txt"), "committed\n");
  boardGit(wt.path, "add", "committed.txt");
  boardGit(wt.path, "commit", "-q", "-m", "work before the move");
  writeFileSync(join(wt.path, "untracked.txt"), "untracked\n");
  const session = threadRow(inst.dataDir, threadId)!.session!;
  const folder = join(inst.home, ".claude", "projects", cliFolder(wt.path));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${session}.jsonl`), `${JSON.stringify({ type: "user", cwd: wt.path, sessionId: session })}\n`);
  return { threadId, worktree: wt.path, branch: wt.branch, session };
};

test("thread-move-pull", async () => {
  test.setTimeout(180_000);
  const t = "thread-move-pull";
  const r = await rig({}, { deviceKind: "mac" });
  await cloneAlphaOnB(r);
  const chat = await movableChat(r.a, r.alpha.id, "Move me");
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  // What the window logs from here on: on a failure below, it goes into the error.
  const remoteErrors: string[] = [];
  remote.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") remoteErrors.push(m.text().slice(0, 300));
  });
  // A's thread, in A's window on B: the composer's machine picker → This Mac.
  await remote.locator(`[data-testid="thread-row"][data-thread-id="${chat.threadId}"]`).click();
  await remote.getByTestId("machine-picker").click();
  await screenshot(remote, t, "b-move-menu");
  await remote.getByTestId("thread-move-continue-here").click();
  // Asked first: what goes with the thread.
  const ask = remote.getByTestId("thread-move-dialog");
  await expect(ask).toContainText("Move to This Mac?", { timeout: UI_MS });
  await expect(ask.locator('[data-part="branch"]')).toContainText(chat.branch);
  await screenshot(remote, t, "b-move-confirm");
  await ask.getByTestId("thread-move-confirm").click();
  await expect.poll(() => moveRows(r.b.dataDir, "in").at(-1)?.state, { timeout: MOVE_MS }).toBe("committed");
  const arrived = moveRows(r.b.dataDir, "in").at(-1)!.threadId!;

  // B: the history, the worktree (commit + uncommitted), the session under B's own cwd.
  expect(threadRow(r.b.dataDir, arrived)).toMatchObject({ title: "Move me", moveState: null, session: chat.session });
  const wt = worktreeOf(r.b.dataDir, arrived)!;
  expect(wt.branch).toBe(chat.branch);
  expect(readFileSync(join(wt.path, "committed.txt"), "utf8")).toBe("committed\n");
  expect(readFileSync(join(wt.path, "untracked.txt"), "utf8")).toBe("untracked\n");
  const transcript = join(r.b.home, ".claude", "projects", cliFolder(wt.path), `${chat.session}.jsonl`);
  expect(JSON.parse(readFileSync(transcript, "utf8").trim()).cwd).toBe(wt.path);
  expect(completedTurns(r.b.dataDir, arrived)).toBe(1);

  // A: a read-only link; the banner says where it went; the worktree waits for B's first turn.
  const source = threadRow(r.a.dataDir, chat.threadId)!;
  expect(source.moveState).toBe("moved");
  expect(source.session).toBeNull();
  try {
    await expect(remote.getByTestId("thread-move-banner")).toHaveAttribute("data-state", "moved", { timeout: UI_MS });
  } catch (e) {
    // Diagnostics: is it A's own workspace, B's link or the window's stream that never saw the move?
    const chip = await remote.getByTestId("connection-chip").getAttribute("data-state").catch(() => null);
    const aView = await streamValues(r.a.page, "WatchWorkspace", {}, { until: (v) => v.length > 0, ms: UI_MS })
      .then((v) => {
        const w = v.at(-1) as { projects: { threads?: { id: string; move?: { state: string } }[] }[] };
        return w.projects.flatMap((p) => p.threads ?? []).find((x) => x.id === chat.threadId)?.move?.state ?? "no move";
      })
      .catch((x: unknown) => `unread: ${String(x).slice(0, 120)}`);
    const bLink = await streamValues(r.b.page, "WatchRemoteLink", { hostId: r.host.hostId }, { until: (v) => v.length > 0, ms: UI_MS })
      .then((v) => (v.at(-1) as LinkView).state)
      .catch((x: unknown) => `unread: ${String(x).slice(0, 120)}`);
    throw new Error(
      `thread-move-banner never showed "moved" in A's window on B. Window chip: ${chip}; A's own view of the thread: ${aView}; B's link to A: ${bLink}; window console: ${JSON.stringify(remoteErrors.slice(-8))}`,
      { cause: e },
    );
  }
  const bName = JSON.parse(source.movedTo!).name as string;
  await expect(remote.getByTestId("thread-move-banner")).toContainText(COPY_MOVED_TO(bName));
  await expect(remote.getByTestId("composer-input")).toHaveCount(0);
  await screenshot(remote, t, "a-moved-banner");
  expect(existsSync(chat.worktree)).toBe(true);

  // B's first turn resumes the same session; then A's worktree goes and its branch stays.
  await localValue(r.b.page, "SendMessage", { threadId: arrived, text: "echo after the move" });
  await expect.poll(() => completedTurns(r.b.dataDir, arrived), { timeout: UI_MS }).toBe(2);
  await expect.poll(() => existsSync(chat.worktree), { timeout: MOVE_MS }).toBe(false);
  expect(boardGit(projectPath(r.a.dataDir, r.alpha.id), "rev-parse", "--verify", chat.branch)).toMatch(/^[0-9a-f]{40}$/);
  expect(moveRows(r.a.dataDir, "out").at(-1)?.state).toBe("done");
  evidence(t, { arrived, worktree: wt.path, transcript, sourceMovedTo: source.movedTo });
});

test("thread-move-card", async () => {
  test.setTimeout(180_000);
  const t = "thread-move-card";
  const r = await rig({}, { deviceKind: "mac" });
  await cloneAlphaOnB(r);
  const card = await localValue<{ id: string }>(r.a.page, "CreateCard", { projectId: r.alpha.id, column: "todo", title: "echo card that moves" });
  await localValue(r.a.page, "MoveCard", { cardId: card.id, toColumn: "in_progress", toIndex: 0 });
  await expect
    .poll(() => sqlite<{ state: string }>(r.a.dataDir, "SELECT state FROM card_runs WHERE card_id = ? ORDER BY seq DESC LIMIT 1", card.id)[0]?.state, { timeout: MOVE_MS })
    .toBe("completed");
  const threadId = sqlite<{ threadId: string }>(r.a.dataDir, "SELECT thread_id AS threadId FROM cards WHERE id = ?", card.id)[0]!.threadId;
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  // The column the card is in on A when it moves (its completed first run may have taken it on to
  // Review with the automatic pipeline): it arrives on B in that same column.
  const fromColumn = sqlite<{ column: string }>(r.a.dataDir, "SELECT column_id AS column FROM cards WHERE id = ?", card.id)[0]!.column;
  expect(["in_progress", "review"]).toContain(fromColumn);
  const win = await proxySession(r, remote, WINDOW_RPC_PATH);
  try {
    okValue(await win.call("ContinueThreadHere", { threadId }), "ContinueThreadHere");
  } finally {
    win.close();
  }
  await expect.poll(() => moveRows(r.b.dataDir, "in").at(-1)?.state, { timeout: MOVE_MS }).toBe("committed");
  const arrived = moveRows(r.b.dataDir, "in").at(-1)!.threadId!;
  const moved = sqlite<{ column: string; attention: string | null; title: string }>(r.b.dataDir, "SELECT column_id AS column, attention, title FROM cards WHERE thread_id = ?", arrived)[0];
  expect(moved).toEqual({ column: fromColumn, attention: "interrupted", title: "echo card that moves" });
  // Paused: no run starts on B.
  await new Promise((res) => setTimeout(res, ONE_RUN_SETTLE_MS * 3));
  expect(sqlite<{ n: number }>(r.b.dataDir, "SELECT COUNT(*) AS n FROM card_runs")[0]?.n).toBe(0);
  // A's card went; its chat stays as a link.
  expect(sqlite(r.a.dataDir, "SELECT id FROM cards WHERE id = ?", card.id)).toEqual([]);
  expect(threadRow(r.a.dataDir, threadId)?.moveState).toBe("moved");
  await screenshot(r.b.page, t, "b-own-window");
  evidence(t, { card: moved, arrived });
});

test("thread-move-push", async () => {
  test.setTimeout(180_000);
  const t = "thread-move-push";
  const r = await rig({}, { deviceKind: "mac" });
  const clone = await cloneAlphaOnB(r);
  // B's own chat moves to A, a host that never dials B (as a VPS would be).
  const chat = await movableChat(r.b, clone.id, "Push me");
  const { remote } = await connect(r);
  await expectOnline(r, remote);
  const started = await localValue<{ moveId: string }>(r.b.page, "MoveThreadTo", { threadId: chat.threadId, hostId: r.host.hostId });
  await expect.poll(() => moveRows(r.a.dataDir, "in").find((m) => m.moveId === started.moveId)?.state, { timeout: MOVE_MS }).toBe("committed");
  const arrived = moveRows(r.a.dataDir, "in").find((m) => m.moveId === started.moveId)!.threadId!;
  expect(threadRow(r.a.dataDir, arrived)).toMatchObject({ title: "Push me", moveState: null, projectId: r.alpha.id });
  const wt = worktreeOf(r.a.dataDir, arrived)!;
  expect(readFileSync(join(wt.path, "untracked.txt"), "utf8")).toBe("untracked\n");
  await expect.poll(() => threadRow(r.b.dataDir, chat.threadId)?.moveState, { timeout: MOVE_MS }).toBe("moved");
  // B shows the link with "Open on A" (A is paired here). `connect` left B's Settings open (its
  // Connect button is there); its overlay would take the click.
  await closeSettings(r.b.page);
  await r.b.page.locator(`[data-testid="thread-row"][data-thread-id="${chat.threadId}"]`).click();
  await expect(r.b.page.getByTestId("thread-move-banner")).toHaveAttribute("data-state", "moved", { timeout: UI_MS });
  await expect(r.b.page.getByTestId("thread-move-open-on")).toBeVisible({ timeout: UI_MS });
  await screenshot(r.b.page, t, "b-moved-banner");

  // Bring back, before A's first turn: a new copy here with the work, which opens in the old one's place.
  await r.b.page.getByTestId("thread-move-bring-back").click();
  await expect(r.b.page.getByTestId("thread-move-banner")).toHaveAttribute("data-state", "back", { timeout: MOVE_MS });
  const home = moveRows(r.b.dataDir, "in").at(-1)!.threadId!;
  const homeWt = worktreeOf(r.b.dataDir, home)!;
  expect(homeWt.branch).toBe(chat.branch);
  expect(readFileSync(join(homeWt.path, "untracked.txt"), "utf8")).toBe("untracked\n");
  await screenshot(r.b.page, t, "b-back-banner");
  await expect(r.b.page.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });

  // The menu under the composer: the machines and what they can do now; the confirm says what goes with it.
  await r.b.page.getByTestId("machine-picker").click();
  const menu = r.b.page.getByTestId("machine-picker-menu");
  await expect(menu.getByTestId("machine-picker-current")).toContainText("This Mac", { timeout: UI_MS });
  const toA = menu.locator(`[data-testid="thread-move-to"][data-host-id="${r.host.hostId}"]`);
  await expect(toA).toBeEnabled({ timeout: UI_MS });
  await screenshot(r.b.page, t, "b-header-move-menu");
  await toA.click();
  await expect(r.b.page.getByTestId("thread-move-dialog").locator('[data-part="changes"]')).toContainText(/file/, { timeout: UI_MS });
  await screenshot(r.b.page, t, "b-header-move-confirm");
  await r.b.page.getByTestId("thread-move-dialog-cancel").click();
  evidence(t, { moveId: started.moveId, arrived, worktree: wt.path, home });
});

// ---------------------------------------------------------------- the Mac-name guard across workers

// This spec runs in "default" mode: a failed test restarts the worker and the rest of the file goes
// on. The guard (helpers/dns-sd.ts macNameGuard) must keep its baseline, flag and checks across that
// restart, or a rename no afterEach caught would become the next worker's baseline. Proved here on a
// scratch output dir (never this spec's real guard files), one guard object per simulated worker. It
// never advertises and never changes the Mac's names: the "rename" is a stored baseline that differs.
test("mac-name-guard-survives-worker-restart", () => {
  const t = "mac-name-guard-survives-worker-restart";
  const out = mkdtempSync(join(tmpdir(), "aftermath-e2e-name-guard-"));
  scratch.push(out);
  const spec = "guard-probe";
  const run = "run-1";
  const real = macNames();

  // Worker 1: stores the baseline (the Mac's names now), records a clean check, sees no rename.
  const w1 = macNameGuard(out, spec, run);
  const b1 = w1.baseline();
  expect(b1, "the first worker's baseline is this Mac's names").toEqual(real);
  w1.check("probe-1", b1, real);
  expect(w1.renamed(), "an unchanged check sets no flag").toBe(false);

  // Worker 2 (after a restart): reads the stored baseline back instead of the Mac.
  const w2 = macNameGuard(out, spec, run);
  expect(w2.baseline(), "a later worker reads the stored baseline").toEqual(real);
  expect(w2.renamed()).toBe(false);
  w2.check("probe-2", real, real);

  // A rename no afterEach caught: the stored baseline no longer matches the Mac's names.
  const stale = { ...real, localHostName: `${real.localHostName}-before` };
  writeFileSync(join(out, macNameGuardFile(spec, run, "names-before.json")), JSON.stringify(stale));
  const w3 = macNameGuard(out, spec, run);
  expect(w3.baseline(), "the stored baseline wins, not the renamed names").toEqual(stale);
  expect(w3.renamed(), "the next worker flags the rename, so the spec's remaining tests skip").toBe(true);

  // A check that differs also flags, and every worker's checks survive for the evidence.
  const w4 = macNameGuard(out, `${spec}-check`, run);
  const b4 = w4.baseline();
  w4.check("probe-renamed", b4, { ...b4, computerName: `${b4.computerName} (2)` });
  expect(w4.renamed(), "a differing afterEach check flags the rename").toBe(true);
  expect(macNameGuard(out, spec, run).checks().map((c) => c.test), "checks from every worker, in order").toEqual(["probe-1", "probe-2"]);

  // The next run in the same output dir (UI mode keeps it): none of run-1's files reach it. Its
  // baseline is the Mac's names now, not run-1's stale one; no flag; no checks of run-1's.
  const next = macNameGuard(out, spec, "run-2");
  expect(next.baseline(), "a new run reads its own baseline from the Mac").toEqual(real);
  expect(next.renamed(), "an earlier run's flag does not skip a new run").toBe(false);
  expect(next.checks(), "an earlier run's checks are not in a new run's evidence").toEqual([]);

  // This very run: the run-id reporter (playwright.config.ts) gave it an id before this worker
  // started, and a guard made without an explicit id (as the specs make theirs) names its files with it.
  const runId = process.env[RUN_ID_ENV];
  expect(runId, "the run-id reporter set this run's id, and the worker inherited it").toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(currentRunId(), "the guard's default id is the reporter's").toBe(runId);
  macNameGuard(out, `${spec}-default`).baseline();
  expect(existsSync(join(out, macNameGuardFile(`${spec}-default`, runId!, "names-before.json"))), "a default guard keys its files on this run's id").toBe(true);

  evidence(t, { workers: 4, checks: macNameGuard(out, spec, run).checks().length, flaggedAfterStaleBaseline: w3.renamed(), flaggedAfterDifferingCheck: w4.renamed(), nextRunFlagged: next.renamed(), runId });
});
