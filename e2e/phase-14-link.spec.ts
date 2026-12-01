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
// Rig: A (host) signed in through the fake issuer, remote access on (loopback bind, a per-test
// type, the LAN tap), projects alpha and beta. B (client) holds A's pin and a device key, written
// as `paired_hosts` exactly as a pairing stores it (the key sealed with B's own data key) while A
// holds the matching `paired_devices` row (Task 5's `pairing-seeded-equals-paired` proves seeded
// rows answer as paired ones). Windows hidden; the Mac-name guard runs after every test.
import { createPrivateKey, randomBytes, createCipheriv, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { expect, type ElectronApplication, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { boardTabs, makeBoardRepo, openBoardViaKey, streamValues } from "./helpers/board";
import { macNames, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { FAKE_ACCOUNTS, FAKE_CLIENT, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { tapConnections, wsTextMessages } from "./helpers/lan-tap";
import { rawRpc } from "./helpers/observe";
import {
  DATA_KEY_FILE,
  disposeInstances,
  type Instance,
  type InstanceName,
  KEYCHAIN_DIR,
  launchInstance,
  openStandIn,
  p14,
  STAND_IN_KEY_FILE,
  UI_MS,
} from "./helpers/phase14";
import { addProjectRpc, openSettings } from "./helpers/phase9";
import { send } from "./helpers/project";
import { makeDevice, seedPairedDevice } from "./helpers/remote-signer";
import { openTerminalViaKey, run, waitForLine } from "./helpers/terminal";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;
test.describe.configure({ mode: "serial" });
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
const COPY_SIGN_IN_GOOGLE = "Sign in with Google";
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

// ---------------------------------------------------------------- the rig

let live: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
let scratch: string[] = [];

let namesBefore: ReturnType<typeof macNames> | undefined;
let renamed = false;
const nameChecks: { test: string; before: unknown; after: unknown }[] = [];
test.beforeAll(() => {
  namesBefore = macNames();
});
test.beforeEach(() => {
  test.skip(renamed, "this Mac's names changed during an earlier test: no further adverts");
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
  nameChecks.push({ test: info.title, before: namesBefore, after });
  if (JSON.stringify(after) !== JSON.stringify(namesBefore)) renamed = true;
  expect(after, "this Mac's ComputerName / LocalHostName changed during the test").toEqual(namesBefore);
});
test.afterAll(() => {
  const final = macNames();
  evidence("phase-14-link-mac-names", { before: namesBefore, perTest: nameChecks, final, unchanged: JSON.stringify(final) === JSON.stringify(namesBefore) });
  writeReport();
});

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

const signInOwner = async (inst: Instance): Promise<void> => {
  const panel = await openSettings(inst.page);
  const section = panel.getByTestId("settings-sign-in");
  await section.getByTestId("google-client-id").fill(FAKE_CLIENT.clientId);
  await section.getByTestId("google-client-secret").fill(FAKE_CLIENT.clientSecret);
  await section.getByTestId("google-client-save").click();
  await expect(section.getByTestId("sign-in-google")).toHaveText(COPY_SIGN_IN_GOOGLE, { timeout: UI_MS });
  await section.getByTestId("sign-in-google").click();
  await expect.poll(() => capturedUrls(inst).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(0);
  issuer!.setNextLogin("owner");
  const page = await browser!.follow((await capturedUrls(inst)).at(-1)!);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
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
  row: { hostId: string; name: string; hostPub: string; deviceId: string; deviceKey: KeyObject; address: string; port: number },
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
      `INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, last_addresses, paired_as, paired_at) VALUES (?, ?, ?, ?, ?, ?, 'owner', ?)`,
    ).run(row.hostId, row.name, row.hostPub, row.deviceId, sealed, JSON.stringify([{ address: row.address, port: row.port }]), new Date().toISOString());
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
};

const rig = async (bEnv: Record<string, string> = {}): Promise<Rig> => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-link-"));
  scratch.push(dir);
  const tap = join(dir, "lan.tap");
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const base = { AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1", AFTERMATH_TEST_BONJOUR_TYPE: type, AFTERMATH_TEST_OIDC_DISCOVERY: issuer.discoveryUrl, AFTERMATH_TEST_OPEN_EXTERNAL: "capture" };
  const a = await launchInstance("A", { env: { ...base, AFTERMATH_TEST_LAN_TAP: tap } });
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
  seedPairedDevice(join(a.dataDir, DB_FILE), keys, { name: FAKE_ACCOUNTS.owner.name, kind: "owner" });
  const sealed = seedPairedHost(b, { hostId: host.hostId, name: host.hostName, hostPub: host.hostPub, deviceId: keys.deviceId, deviceKey: keys.deviceKey, address: "127.0.0.1", port: host.port });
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
  };
};

/** B: Settings → Other Macs → A's row → Connect; the new window's page once it exists. */
const connect = async (r: Rig): Promise<{ remote: Page; clickedAt: number }> => {
  const panel = await openSettings(r.b.page);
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
  (await page.getByTestId("project-row").allTextContents()).map((s) => s.trim());

/** The remote window is up and online: the chip shows, A's two projects are listed. */
const expectOnline = async (r: Rig, remote: Page): Promise<void> => {
  await expect(remote.getByTestId("connection-chip")).toHaveText(COPY_CHIP, { timeout: UI_MS });
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: UI_MS });
  await expect(remote.getByTestId("project-row")).toHaveCount(2, { timeout: UI_MS });
};

type Exit = { ok: true; value: unknown } | { ok: false; tag: string };

/**
 * One raw RPC socket through B's proxy (`/remote/<hostId>/rpc?token=`, the renderer's own route),
 * from this process: the frames go B's proxy → A, unchanged.
 */
const proxySession = async (r: Rig, remote: Page): Promise<{ call: (tag: string, payload: unknown) => Promise<Exit>; close: () => void }> => {
  const { serverUrl, token } = await remote.evaluate(() => (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath);
  const url = new URL(`${PROXY_PREFIX}/${r.host.hostId}${RPC_PATH}`, serverUrl);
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

// ---------------------------------------------------------------- tests

test("link-open-remote-window", async () => {
  const t = "link-open-remote-window";
  const r = await rig();
  const { remote, clickedAt } = await connect(r);
  await expectOnline(r, remote);
  const firstRpcMs = Date.now() - clickedAt;
  const names = await projectNames(remote);
  expect(names.sort()).toEqual([r.alpha.name, r.beta.name].sort());
  const titles = await windowTitles(r.b.app);
  expect(titles).toContain(windowTitle(r.host.hostName));
  // A second Connect focuses the same window: still one window per host.
  const panel = await openSettings(r.b.page);
  await panel.locator(`[data-testid="paired-host-row"][data-host-id="${r.host.hostId}"]`).getByTestId("paired-host-connect").click();
  await new Promise((res) => setTimeout(res, ONE_RUN_SETTLE_MS));
  const titlesAfter = await windowTitles(r.b.app);
  expect(titlesAfter.filter((x) => x === windowTitle(r.host.hostName))).toHaveLength(1);
  await screenshot(remote, t, "b-remote-window");
  await screenshot(r.b.page, t, "b-own-window");
  evidence(t, { firstRpcMs, windowTitles: titlesAfter, chip: COPY_CHIP, projects: names, hostName: r.host.hostName });
});

test("link-owner-does-everything", async () => {
  const t = "link-owner-does-everything";
  const r = await rig();
  const { remote } = await connect(r);
  await expectOnline(r, remote);

  // Chat with an approval, in alpha: the scripted reply streams into B's window.
  await remote.getByTestId("project-row").filter({ hasText: r.alpha.name }).click();
  await remote.getByTestId("permission-toggle").click();
  await expect(remote.getByTestId("permission-toggle")).toHaveText("Ask");
  await send(remote, "edit-inside");
  await expect(remote.getByTestId("approval-card")).toBeVisible({ timeout: UI_MS });
  await screenshot(remote, t, "b-approval");
  await remote.getByTestId("approval-approve").click();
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

  // Board, search and bookmarks through B's proxy (the renderer's own route).
  const s = await proxySession(r, remote);
  const cardId = okValue<{ id: string }>(await s.call("CreateCard", { projectId: r.alpha.id, column: "todo", title: "echo card from B" }), "CreateCard").id;
  okValue(await s.call("MoveCard", { cardId, toColumn: "in_progress", toIndex: 0 }), "MoveCard");
  await expect.poll(() => sqlite<{ n: number }>(r.a.dataDir, "SELECT COUNT(*) AS n FROM card_runs WHERE card_id = ?", cardId)[0]!.n, { timeout: UI_MS }).toBe(1);
  await new Promise((res) => setTimeout(res, ONE_RUN_SETTLE_MS));
  const runs = sqlite<{ n: number }>(r.a.dataDir, "SELECT COUNT(*) AS n FROM card_runs WHERE card_id = ?", cardId)[0]!.n;
  expect(runs).toBe(1);
  const search = okValue<{ hits: unknown[] }>(await s.call("Search", { query: "edit-inside", kinds: ["turn", "thread"], projectId: null }), "Search");
  expect(search.hits.length).toBeGreaterThan(0);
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
  await expect(r.a.page.getByTestId("approval-decision")).toHaveText(/^Approved\b/, { timeout: UI_MS });
  await screenshot(r.a.page, t, "a-same-state");
  evidence(t, { threadId, cardId, cardRuns: runs, searchHits: search.hits.length, bookmarkOnA: onA, cardColumnOnA: cardOnA.card.column });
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
  await remote.getByTestId("project-row").filter({ hasText: r.alpha.name }).click();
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
  // B's own window saved its own layout (the test opened Settings there to press Connect), never the host's dock.
  const bOwn = layoutRows(r.b.dataDir).filter((x) => x.id === LOCAL_LAYOUT_ID);
  for (const row of bOwn) {
    expect(row.body.includes(r.alpha.id), "B's own layout holds the host's project").toBe(false);
    expect(row.body.includes(r.beta.id), "B's own layout holds the host's project").toBe(false);
  }
  expect(layoutRows(r.b.dataDir).map((x) => x.id).sort()).toEqual([...new Set([...bOwnBefore.map((x) => x.id), LOCAL_LAYOUT_ID, remoteId])].sort());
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
  await expect(remote.getByTestId("project-row")).toHaveCount(0);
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
