// Phase 14 (remote access) follow-up: reach the host over Tailscale.
//
// How this can fail (written before the code):
// - the host does not show `Tailscale · encrypted by WireGuard` (with its MagicDNS name) when a
//   tailnet is up, or shows it under `LAN only`;
// - a paired Mac never learns the host's tailnet routes (`GetHostRoutes`), stores them as last good
//   addresses (pushing LAN ones out), or cannot reconnect over them once the LAN ones are gone;
// - the window's chip says `LAN · not encrypted` over a tailnet route, or the host's device row does
//   not say `via tailnet`;
// - a node of another Tailscale user gets past the accept gate (even to `/hello`), or an unanswered
//   `whois` lets a tailnet connection in while the check is on (it must fail closed and say so);
// - `LAN only` still answers on a tailnet address; `Tailscale only` advertises, binds without a
//   tailnet, or never binds once the tailnet appears.
//
// Rig: no real tailnet is touched. `AFTERMATH_TEST_TAILNET_IFACE` names a file holding `127.0.0.1`
// (the loopback bind becomes "this Mac's tailnet address"; the file can be emptied and refilled), and
// `AFTERMATH_TEST_TAILSCALE_CLI` a shell script answering `status --json` and `whois --json <ip>` from
// files beside it (logging every call). A (host) is signed in through the fake auth Worker with remote
// access on; B (client) holds A's pin and a device key, seeded as a pairing stores them.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createCipheriv, randomBytes, type KeyObject } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { streamValues } from "./helpers/board";
import { type MacNames, macNameGuard, macNames, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { rawRpc } from "./helpers/observe";
import { DATA_KEY_FILE, disposeInstances, type Instance, type InstanceName, KEYCHAIN_DIR, launchInstance, openStandIn, p14, relaunchInstance, STAND_IN_KEY_FILE, UI_MS } from "./helpers/phase14";
import { openAdvanced } from "./helpers/phase14-pairing";
import { createThread, openSettings } from "./helpers/phase9";
import { openThreadPanel } from "./helpers/phase10";
import { hello, makeDevice, seedPairedDevice } from "./helpers/remote-signer";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;
// In order, one test at a time ("default", not parallel): its tests advertise this Mac over Bonjour
// (dns-sd), and two of its adverts at once could collide and have macOS rename the Mac. Not serial:
// each test tears down its own rig, so one failure must not skip the tests after it. The rename
// guard keeps its baseline, flag and checks in files (`macNameGuard`), so they outlive the worker
// restart a failure causes, and a rename stops the rest of the spec as serial did.
test.describe.configure({ mode: "default" });
const SPEC = "phase-14-tailscale";
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

// ---------------------------------------------------------------- spec values (restated, E2E cannot import the app)

const COPY_TAILNET_CHIP = "Tailscale · encrypted by WireGuard";
/** The Connection rows in Settings › Remote access. */
const COPY_TAILNET_PATH = "Encrypted";
const COPY_LAN_PATH = "Not encrypted";
const COPY_VIA_TAILNET = "via tailnet";
const COPY_TAILNET_MISSING = "Tailscale isn't running on this Mac. Waiting for it…";
const COPY_CHECK_FAILED_START = "Tailscale couldn't confirm who is connecting";
const COPY_SIGN_IN_ACCOUNT = "Sign in";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const DB_FILE = "aftermath.db";
const LOOPBACK = "127.0.0.1";
const DNS_NAME = "studio.tail-e2e.ts.net";
const OWNER_USER_ID = 7;
const OTHER_USER_ID = 99;
const LINK_MS = 20_000;
/** How long a refused client is watched: it must never come online. */
const REFUSED_WATCH_MS = 5_000;
const NAMES_SETTLE_MS = 5_000;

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
  guard().check(info.title, namesBefore, after);
  expect(after, "this Mac's ComputerName / LocalHostName changed during the test").toEqual(namesBefore);
});
test.afterAll(() => writeReport());

/** The fake tailnet: the interface file and the `tailscale` CLI stand-in, in one scratch dir. */
type FakeTailnet = {
  dir: string;
  iface: string;
  cli: string;
  setIface: (address: string) => void;
  setWhois: (userId: number | null) => void;
  calls: () => string[];
};
const fakeTailnet = (): FakeTailnet => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-e2e-tailnet-"));
  scratch.push(dir);
  const iface = join(dir, "iface");
  const cli = join(dir, "tailscale");
  writeFileSync(
    cli,
    [
      "#!/bin/sh",
      'd="$(dirname "$0")"',
      'echo "$*" >> "$d/calls.log"',
      'case "$1" in',
      '  status) f="$d/status.json" ;;',
      '  whois) f="$d/whois.json" ;;',
      "  *) exit 2 ;;",
      "esac",
      '[ -f "$f" ] || exit 1',
      'cat "$f"',
      "",
    ].join("\n"),
  );
  chmodSync(cli, 0o755);
  writeFileSync(join(dir, "status.json"), JSON.stringify({ BackendState: "Running", Self: { DNSName: `${DNS_NAME}.`, UserID: OWNER_USER_ID, TailscaleIPs: [LOOPBACK] } }));
  const setIface = (address: string) => writeFileSync(iface, address);
  const setWhois = (userId: number | null) => {
    const file = join(dir, "whois.json");
    if (userId === null) rmSync(file, { force: true });
    else writeFileSync(file, JSON.stringify({ Node: { Name: "peer" }, UserProfile: { ID: userId, LoginName: `user${userId}@example.com` } }));
  };
  setIface(LOOPBACK);
  setWhois(OWNER_USER_ID);
  const calls = () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") : []);
  return { dir, iface, cli, setIface, setWhois, calls };
};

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
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await page.close();
  await inst.page.keyboard.press("Escape");
};

type HostView = {
  on: boolean;
  hostId: string | null;
  hostPub: string | null;
  port: number | null;
  hostName: string;
  reach: string;
  sameUserCheck: boolean;
  problem: string | null;
  tailnet: { addresses: string[]; dnsName: string | null } | null;
};
const hostState = async (page: Page, until: (h: HostView) => boolean): Promise<HostView> => {
  const values = (await streamValues(page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => until(x as HostView)), ms: LINK_MS })) as HostView[];
  const hit = [...values].reverse().find(until);
  if (hit === undefined) throw new Error(`the host never reached the state: ${JSON.stringify(values.at(-1))}`);
  return hit;
};

const rpc = async (page: Page, tag: string, payload: unknown): Promise<void> => {
  const exit = await rawRpc(page, tag, payload);
  if (!exit.ok) throw new Error(`${tag} failed: ${exit.tag}`);
};

type LinkView = { state: string; via?: string };
const linkValues = async (b: Instance, hostId: string, until: (v: LinkView[]) => boolean, ms = LINK_MS): Promise<LinkView[]> =>
  (await streamValues(b.page, "WatchRemoteLink", { hostId }, { until: (v) => until(v as LinkView[]), ms })) as LinkView[];

const sqlite = <T>(dataDir: string, query: string, ...args: (string | number)[]): T[] => {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(query).all(...args) as T[];
  } finally {
    db.close();
  }
};
const runSql = (dataDir: string, query: string, ...args: (string | number)[]): void => {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(query).run(...args);
  } finally {
    db.close();
  }
};

/** B's `paired_hosts` row for A, as a pairing's `store` writes it (the device key sealed with B's data key). */
const seedPairedHost = (b: Instance, row: { hostId: string; name: string; hostPub: string; deviceId: string; deviceKey: KeyObject; routes: unknown[] }): void => {
  const dataKey = Buffer.from(openStandIn(join(b.keychainDir, STAND_IN_KEY_FILE), join(b.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE)), "base64");
  const der = row.deviceKey.export({ format: "der", type: "pkcs8" });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", dataKey, iv);
  const ct = Buffer.concat([cipher.update(der), cipher.final()]);
  const sealed = ["v1", iv.toString("base64url"), ct.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
  runSql(
    b.dataDir,
    `INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, last_addresses, paired_as, paired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    row.hostId,
    row.name,
    row.hostPub,
    row.deviceId,
    sealed,
    JSON.stringify(row.routes),
    "owner",
    new Date().toISOString(),
  );
};

type Rig = { a: Instance; b: Instance; host: HostView & { hostId: string; hostPub: string; port: number }; tailnet: FakeTailnet; env: Record<string, string> };

/** A on (with the fake tailnet), B launched with a pairing to A seeded at `routes` (default: A's LAN route). */
const rig = async (opts: { routes?: (port: number) => unknown[]; beforeOn?: (t: FakeTailnet) => void } = {}): Promise<Rig> => {
  const tailnet = fakeTailnet();
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const env = { AFTERMATH_TEST_REMOTE_BIND: LOOPBACK, AFTERMATH_TEST_BONJOUR_TYPE: type, AFTERMATH_AUTH_URL: issuer.authUrl, AFTERMATH_TEST_OPEN_EXTERNAL: "capture" };
  const a = await launchInstance("A", { env: { ...env, AFTERMATH_TEST_TAILNET_IFACE: tailnet.iface, AFTERMATH_TEST_TAILSCALE_CLI: tailnet.cli } });
  live.push(a);
  await signInOwner(a);
  opts.beforeOn?.(tailnet);
  await rpc(a.page, "SetRemoteAccess", { on: true });
  const host = (await hostState(a.page, (h) => h.on && h.port !== null)) as Rig["host"];
  const b = await launchInstance("B" as InstanceName, { env });
  live.push(b);
  const keys = makeDevice();
  seedPairedDevice(join(a.dataDir, DB_FILE), keys, { name: FAKE_ACCOUNTS.owner.name, kind: "owner" }, "mac");
  seedPairedHost(b, {
    hostId: host.hostId,
    name: host.hostName,
    hostPub: host.hostPub,
    deviceId: keys.deviceId,
    deviceKey: keys.deviceKey,
    routes: opts.routes?.(host.port) ?? [{ address: LOOPBACK, port: host.port }],
  });
  return { a, b, host, tailnet, env };
};

/** B: Settings → Other Macs → A's row → Connect; the new window once it exists. */
const connect = async (r: Rig, b: Instance): Promise<Page> => {
  const panel = await openSettings(b.page, "remote");
  const row = panel.getByTestId("settings-paired-hosts").locator(`[data-testid="paired-host-row"][data-host-id="${r.host.hostId}"]`);
  await expect(row).toBeVisible({ timeout: UI_MS });
  const opened = b.app.waitForEvent("window", { timeout: UI_MS });
  await row.getByTestId("paired-host-connect").click();
  const remote = await opened;
  await remote.waitForLoadState("domcontentloaded");
  return remote;
};

/** `/hello` at the port: its status, or `refused` when the host closed the connection without an answer. */
const helloStatus = async (port: number): Promise<number | "refused"> => {
  try {
    return (await hello(port, "tailnet-e2e")).status;
  } catch {
    return "refused";
  }
};

// ---------------------------------------------------------------- tests

test("tailnet-routes-learned-and-used: the host shows its tailnet, B learns the routes and reconnects over them, both sides say so", async () => {
  const t = test.info().title;
  const r = await rig();
  // A: the tailnet is detected (the fake interface, the fake CLI's MagicDNS name).
  const host = await hostState(r.a.page, (h) => h.tailnet !== null && h.tailnet.dnsName !== null);
  expect(host.tailnet).toEqual({ addresses: [LOOPBACK], dnsName: DNS_NAME });
  expect(host.reach).toBe("lan-and-tailscale");
  expect(host.sameUserCheck).toBe(true);
  const panel = await openSettings(r.a.page, "remote");
  await expect(panel.getByTestId("remote-path-lan")).toContainText(COPY_LAN_PATH);
  await expect(panel.getByTestId("remote-path-tailnet")).toContainText(COPY_TAILNET_PATH);
  await openAdvanced(panel);
  await expect(panel.getByTestId("remote-tailnet-address")).toHaveText(DNS_NAME);
  await screenshot(r.a.page, t, "a-reachable-on-lan-and-tailscale");
  await r.a.page.keyboard.press("Escape");

  // B: online over its LAN route; the host hands over its tailnet routes, stored apart as learned ones.
  const first = await linkValues(r.b, r.host.hostId, (v) => v.some((x) => x.state === "online"));
  expect(first.at(-1)).toMatchObject({ state: "online", via: "lan" });
  type Stored = { address: string; port: number; kind?: string; learned?: boolean };
  const stored = () => JSON.parse(sqlite<{ a: string }>(r.b.dataDir, "SELECT last_addresses AS a FROM paired_hosts WHERE host_id = ?", r.host.hostId)[0]!.a) as Stored[];
  await expect.poll(() => stored().filter((x) => x.learned === true), { timeout: UI_MS }).toEqual([
    { address: LOOPBACK, port: r.host.port, kind: "tailnet", learned: true },
    { address: DNS_NAME, port: r.host.port, kind: "tailnet", learned: true },
  ]);
  const afterLearning = stored();
  // The same-user check asked Tailscale about B's connection (it arrived on the "tailnet" address).
  expect(r.tailnet.calls()).toContain(`whois --json ${LOOPBACK}`);

  // A: Tailscale only (no advert, bound to the tailnet address). B loses its LAN routes and restarts:
  // only the learned routes are left, and it comes back over them.
  await rpc(r.a.page, "SetRemoteReach", { reach: "tailscale-only", sameUserCheck: true });
  const tsOnly = await hostState(r.a.page, (h) => h.on && h.reach === "tailscale-only" && h.problem === null);
  expect(tsOnly.port).toBe(r.host.port);
  const b2 = await relaunchInstance(r.b, {
    beforeLaunch: () => {
      const learned = stored().filter((x) => x.learned === true);
      runSql(r.b.dataDir, "UPDATE paired_hosts SET last_addresses = ? WHERE host_id = ?", JSON.stringify(learned), r.host.hostId);
    },
  });
  live = live.filter((i) => i !== r.b);
  live.push(b2);
  const remote = await connect(r, b2);
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: LINK_MS });
  await expect(remote.getByTestId("connection-chip")).toHaveText(COPY_TAILNET_CHIP);
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-via", "tailnet");
  await screenshot(remote, t, "b-window-chip-tailscale");
  // The tailnet route that worked now leads the last good addresses.
  await expect.poll(() => stored()[0], { timeout: UI_MS }).toMatchObject({ address: LOOPBACK, port: r.host.port, kind: "tailnet" });

  // A: the device row says how it is connected.
  const aPanel = await openSettings(r.a.page, "remote");
  const device = aPanel.locator('[data-testid="remote-device"][data-online="true"]');
  await expect(device.getByTestId("remote-device-note")).toContainText(COPY_VIA_TAILNET, { timeout: UI_MS });
  await expect(aPanel.getByTestId("remote-path-lan")).toHaveAttribute("data-used", "false");
  await expect(aPanel.getByTestId("remote-path-tailnet")).toContainText(COPY_TAILNET_PATH);
  await screenshot(r.a.page, t, "a-device-via-tailnet");
  evidence(t, { host: tsOnly, bStoredAfterLearning: afterLearning, bStoredAfterTailnetDial: stored(), cliCalls: r.tailnet.calls() });
});

test("tailnet-same-user-check: an unanswered whois fails closed and says so, another user is refused, the owner may turn the check off", async () => {
  const t = test.info().title;
  const r = await rig({ beforeOn: (tn) => tn.setWhois(null) });
  // No whois answer: refused before anything is read, even `/hello`, and the owner is told.
  expect(await helloStatus(r.host.port)).toBe("refused");
  const failed = await hostState(r.a.page, (h) => h.problem === "tailnet-check-failed");
  expect(failed.on).toBe(true);
  const panel = await openSettings(r.a.page, "remote");
  await expect(panel.getByTestId("remote-access-problem")).toContainText(COPY_CHECK_FAILED_START);
  await screenshot(r.a.page, t, "a-check-failed");
  await r.a.page.keyboard.press("Escape");

  // Another Tailscale user: still refused (B never comes online); the check answered, so the problem clears.
  r.tailnet.setWhois(OTHER_USER_ID);
  expect(await helloStatus(r.host.port)).toBe("refused");
  await hostState(r.a.page, (h) => h.problem === null);
  const watched = await linkValues(r.b, r.host.hostId, () => false, REFUSED_WATCH_MS);
  expect(watched.map((x) => x.state).filter((s) => s === "online")).toEqual([]);

  // The owner turns "Only my Tailscale devices" off (Advanced): B connects; signatures still decide.
  const aPanel = await openSettings(r.a.page, "remote");
  await openAdvanced(aPanel);
  await expect(aPanel.getByTestId("remote-same-user-switch")).toHaveAttribute("data-checked", "true");
  await aPanel.getByTestId("remote-same-user-switch").click();
  await expect(aPanel.getByTestId("remote-same-user-switch")).toHaveAttribute("data-checked", "false", { timeout: UI_MS });
  await screenshot(r.a.page, t, "a-advanced-check-off");
  expect(await helloStatus(r.host.port)).toBe(200);
  const online = await linkValues(r.b, r.host.hostId, (v) => v.some((x) => x.state === "online"));
  expect(online.at(-1)?.state).toBe("online");
  evidence(t, { refusedStates: watched, cliCalls: r.tailnet.calls() });
});

test("tailnet-reach-modes: LAN only refuses tailnet connections; Tailscale only waits for a tailnet, then binds it", async () => {
  const t = test.info().title;
  const r = await rig();
  expect(await helloStatus(r.host.port)).toBe(200);

  // LAN only: a connection arriving on the tailnet address is refused at accept; no Tailscale path shown.
  await rpc(r.a.page, "SetRemoteReach", { reach: "lan-only", sameUserCheck: true });
  await hostState(r.a.page, (h) => h.on && h.reach === "lan-only");
  expect(await helloStatus(r.host.port)).toBe("refused");
  const panel = await openSettings(r.a.page, "remote");
  await expect(panel.getByTestId("remote-path-lan")).toContainText(COPY_LAN_PATH);
  await expect(panel.getByTestId("remote-path-tailnet")).toHaveAttribute("data-used", "false");
  await openAdvanced(panel);
  await expect(panel.getByTestId("remote-reach")).toHaveAttribute("data-reach", "lan-only");
  await screenshot(r.a.page, t, "a-lan-only");

  // Tailscale goes away, then Tailscale only (clicked in Advanced): On, not listening, and the owner is told.
  r.tailnet.setIface("");
  await panel.getByTestId("remote-reach-tailscale-only").click();
  const waiting = await hostState(r.a.page, (h) => h.reach === "tailscale-only" && h.problem === "tailnet-missing");
  expect(waiting.on).toBe(true);
  expect(waiting.tailnet).toBeNull();
  await expect(panel.getByTestId("remote-access-problem")).toHaveText(COPY_TAILNET_MISSING, { timeout: UI_MS });
  expect(await helloStatus(r.host.port)).toBe("refused");
  await screenshot(r.a.page, t, "a-tailscale-only-waiting");

  // Tailscale comes up: the poll binds the tailnet address, on the same port.
  r.tailnet.setIface(LOOPBACK);
  const bound = await hostState(r.a.page, (h) => h.reach === "tailscale-only" && h.problem === null && h.tailnet !== null);
  expect(bound.port).toBe(r.host.port);
  await expect.poll(() => helloStatus(r.host.port), { timeout: UI_MS }).toBe(200);
  await expect(panel.getByTestId("remote-path-tailnet")).toContainText(COPY_TAILNET_PATH, { timeout: UI_MS });
  await expect(panel.getByTestId("remote-path-lan")).toHaveAttribute("data-used", "false");
  await screenshot(r.a.page, t, "a-tailscale-only-bound");
  evidence(t, { waiting, bound });
});

// Cloud 4c follow-up: a guest is another person, so "Only my Tailscale devices" refuses their
// browser at accept. While the check is on, a guest link names no tailnet URL (and on Tailscale
// only it names none, and says why); once the owner turns the check off, the tailnet URL is offered.
const COPY_GUEST_SAME_USER = "Only my Tailscale devices";
const COPY_GUEST_REMOTE_OFF = "Turn on Remote access";
type CreatedLink = { token: string; urls: string[]; unreachable: string | null };
const createGuestLink = async (page: Page, threadId: string): Promise<CreatedLink> => {
  const exit = await rawRpc(page, "CreateGuestLink", { threadId });
  if (!exit.ok) throw new Error(`CreateGuestLink failed: ${exit.tag}`);
  return exit.value as CreatedLink;
};

test("guest-link-tailnet-same-user: no tailnet guest URL while the same-user check is on; the dialog says why; offered once it is off", async () => {
  const t = test.info().title;
  const r = await rig();
  await hostState(r.a.page, (h) => h.tailnet !== null && h.tailnet.dnsName !== null);
  await rpc(r.a.page, "SetRemoteReach", { reach: "tailscale-only", sameUserCheck: true });
  await hostState(r.a.page, (h) => h.on && h.reach === "tailscale-only" && h.sameUserCheck && h.problem === null && h.tailnet !== null);

  const projectId = String(sqlite<{ id: string }>(r.a.dataDir, "SELECT id FROM projects ORDER BY rowid")[0]!.id);
  const thread = await createThread(r.a.page, projectId, "guest-link-tailnet");

  // Check on, Tailscale only: no URL a guest opens, and the reason is the check, not remote access.
  const refused = await createGuestLink(r.a.page, thread.id);
  expect(refused.urls).toEqual([]);
  expect(refused.unreachable).toBe("same-user-only");

  // The owner's dialog says so.
  const panel = await openThreadPanel(r.a.page, thread);
  await panel.getByTestId("chat-menu").click();
  await r.a.page.getByTestId("guest-link-open").click();
  const dialog = r.a.page.getByTestId("guest-link-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("guest-link-create").click();
  const why = dialog.getByTestId("guest-link-unreachable");
  await expect(why).toContainText(COPY_GUEST_SAME_USER, { timeout: UI_MS });
  await expect(why).not.toContainText(COPY_GUEST_REMOTE_OFF);
  await expect(dialog.getByTestId("guest-link-url")).toHaveCount(0);
  await screenshot(r.a.page, t, "a-guest-link-same-user-only");
  await r.a.page.keyboard.press("Escape");
  await expect(dialog).toBeHidden({ timeout: UI_MS });

  // Check off: the tailnet name is offered (the loopback "tailnet address" of this rig never is).
  await rpc(r.a.page, "SetRemoteReach", { reach: "tailscale-only", sameUserCheck: false });
  await hostState(r.a.page, (h) => h.reach === "tailscale-only" && !h.sameUserCheck && h.problem === null);
  const offered = await createGuestLink(r.a.page, thread.id);
  expect(offered.unreachable).toBeNull();
  expect(offered.urls).toEqual([`http://${DNS_NAME}:${r.host.port}/guest/${offered.token}`]);

  await panel.getByTestId("chat-menu").click();
  await r.a.page.getByTestId("guest-link-open").click();
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("guest-link-create").click();
  await expect(dialog.getByTestId("guest-link-url")).toHaveValue(new RegExp(`^http://${DNS_NAME.replaceAll(".", "\\.")}:${r.host.port}/guest/[A-Za-z0-9_-]{20,}$`), { timeout: UI_MS });
  await expect(dialog.getByTestId("guest-link-unreachable")).toHaveCount(0);
  await screenshot(r.a.page, t, "a-guest-link-tailnet-offered");
  await r.a.page.keyboard.press("Escape");
  evidence(t, { refused: { urls: refused.urls, unreachable: refused.unreachable }, offered: { urls: offered.urls.length, unreachable: offered.unreachable } });
});
