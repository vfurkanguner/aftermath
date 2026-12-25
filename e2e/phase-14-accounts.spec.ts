// Phase 14 (remote access), Task 10: accounts, revocation, sign-out ends pairings, presence.
//
// How this can fail (written before the code):
// - a revoke (device or account) updates the database but leaves live sockets open: a stream the
//   revoked device holds keeps flowing past 1 s, or the socket closes with a code the client reads
//   as a network drop (it would redial forever instead of showing "removed");
// - revoking Ayşe's account leaves one of her devices working, or ends B's (the owner's) sockets;
// - a re-pair after a revoke revives the revoked account or device (pairing clears `revoked_at`,
//   or reuses the account row), so a stolen key works again;
// - a client's sign-out deletes its pins but never tells the host (the host keeps the device), or
//   tells the host but keeps its pin and key (a sign-in later reconnects without pairing);
// - the host's sign-out leaves the listener or the advert up, leaves remote sockets open, or keeps
//   pairings alive so B reconnects after the owner signs back in;
// - an identity reset (the owner's button) keeps old sockets on the old key, or changes the host id;
// - a pairing expires with time (a 30-day clock jump asks for anything);
// - the chip counts sockets instead of devices, names the owner by name instead of "you", or the
//   "{deviceName} connected" notification never fires (or fires for every socket);
// - any access-management tag answers a remote caller (the owner's own Mac included);
// - the audit view misses the pairing events or the attributed actions, or either table grows
//   without bound.
//
// Remote final wave I1 (written before the code; how each can fail): a forced failure ending the
// pairings at the host's sign-out (`AFTERMATH_TEST_FAIL_END_PAIRINGS_FILE`), or unpairing at a
// client's sign-out (`AFTERMATH_TEST_FAIL_UNPAIR_ALL_FILE`), is only logged: the host's On works at
// the next sign-in and B and C reconnect unpaired; the client keeps its pin and key and links again
// (its window works, the host still lists it); the end is never retried at boot or sign-in; or a
// retry ends a pairing made AFTER the failed sign-out.
//
// The rig (per test: most tests end pairings): host A signed in as the owner (fake auth Worker), remote
// access on (loopback bind, a per-test service type); B (the owner's own Mac) and C ("Ayşe's
// MacBook Air", granted alpha only) really paired through `helpers/phase14-pairing`. Raw signed
// sockets from this process use the device keys B's and C's servers sealed.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser } from "./helpers/auth-browser";
import { makeBoardRepo, streamValues } from "./helpers/board";
import { presentAfter, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { FAKE_ACCOUNTS, startFakeIssuer } from "./helpers/fake-oidc";
import { notifyLog } from "./helpers/notify-sink";
import { rawRpc, rpcSession } from "./helpers/observe";
import { disposeInstances, type Instance, type InstanceName, launchInstance, p14, relaunchInstance, UI_MS } from "./helpers/phase14";
import {
  deviceOf,
  type HostAddress,
  openRemoteWindow,
  type PairedDevice,
  type PairingAuth,
  pair,
  proxySession,
  remoteSection,
  signInAccount,
  turnOn, openAdvanced, openDeviceMenu } from "./helpers/phase14-pairing";
import { addProjectRpc, createSharedThread, createThread, openSettings, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { type RemoteSession, remoteSession } from "./helpers/remote-rpc";
import { lanRequest, makeDevice, seedPairedDevice, signedHeaders } from "./helpers/remote-signer";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;

test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

// ---------------------------------------------------------------- spec values

/** A revoke, an ungrant or a sign-out reaches live sockets within this (spec). */
const REVOKE_REACH_MS = 1_000;
/** Close codes (`REMOTE_CLOSE`, contracts). */
const CLOSE = { revoked: 4001, hostSignedOut: 4002, identityReset: 4003, unpaired: 4004 } as const;
/** Copy (spec, exact). */
const COPY = {
  revokeDevice: "Remove",
  revokeAccount: "Remove person",
  resetIdentity: "Reset identity",
  verifiedByAccount: "verified by Aftermath account",
  chip: (n: number, names: string[]) => `${n} connected: ${names.join(", ")}`,
  connected: (deviceName: string) => `${deviceName} connected`,
  /** The client's notifications for an open host's threads: this Mac's own titles (server `notify/copy.ts`). */
  turnFinished: "Claude finished",
  needsApproval: "Claude needs your approval",
} as const;
/** The chip names the host's own owner "you" (spec example: `2 connected: you, Ayşe`). */
const YOU = "you";
const AYSE_DEVICE = "Ayşe's MacBook Air";
const OWNER_DEVICE = "Deniz's MacBook Pro";
/**
 * The retention caps, read from the contracts' source (E2E cannot import the app; reading the file
 * keeps the test on the constants, review M6): `REMOTE_AUDIT_ROWS_MAX` (access-management rows,
 * `remote_activity`) and `REMOTE_AUDIT_PRESENCE_ROWS_MAX` (connect/disconnect rows).
 */
const contractConstant = (name: string): number => {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "contracts", "src", "remote.ts"), "utf8");
  const hit = new RegExp(`export const ${name} = ([0-9_]+);`).exec(source);
  if (hit === null) throw new Error(`${name} not found in contracts/src/remote.ts`);
  return Number(hit[1]!.replaceAll("_", ""));
};
const AUDIT_ROWS_MAX = contractConstant("REMOTE_AUDIT_ROWS_MAX");
const PRESENCE_ROWS_MAX = contractConstant("REMOTE_AUDIT_PRESENCE_ROWS_MAX");
const AUDIT_OVERFILL = 300;
const UNPAIR_PATH = "/unpair";
const DB_FILE = "aftermath.db";
const REFUSAL_HEADER = "aftermath-refusal";
const RPC_PATH = "/rpc";
const DAY_MS = 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * DAY_MS;
/** Three apps, three sign-ins, two account rounds, two approvals. */
const RIG_MS = 300_000;
const ADVERT_GONE_MS = 2_000;
/** A live socket's close is awaited at most this long (far past the 1 s budget, so a miss fails fast). */
const CLOSE_WAIT_MS = 15_000;
/** Remote final wave I1: the settings rows that mark a sign-out whose pairings have not all ended. */
const HOST_END_PENDING_KEY = "remote.pairingsEndPending";
/** `ENDED_HOST_SIGNED_OUT`: a pairing the host's sign-out ended. */
const HOST_SIGNED_OUT_REASON = "host-signed-out";
const CLIENT_UNPAIR_PENDING_KEY = "remote.unpairAllPending";
const COPY_PAIRINGS_NOT_ENDED = "Devices paired before you signed out could not be unpaired yet, so remote access stays off. Try again.";

// ---------------------------------------------------------------- the rig

type Row = Record<string, unknown>;
type Rig = { a: Instance; b: Instance; c: Instance; host: HostAddress; alpha: string; beta: string | undefined; bDevice: PairedDevice; cDevice: PairedDevice };
type Live = { session: RemoteSession; closedAt: Promise<{ code: number; at: number }>; streamEnded: Promise<{ at: number }> };

let current: Rig | undefined;
let auth: PairingAuth | undefined;
let sessions: { close: () => void }[] = [];

/** A failed test prints the end of each app's own output (its server's log lines), for the run log. */
const OUTPUT_TAIL_CHARS = 6_000;

test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  if (info.status !== info.expectedStatus && current !== undefined) {
    for (const inst of [current.a, current.b, current.c]) {
      if (inst === undefined) continue;
      console.error(`---- ${inst.name} output (tail) ----\n${inst.output().slice(-OUTPUT_TAIL_CHARS)}`);
    }
  }
  for (const s of sessions) s.close();
  sessions = [];
  if (current !== undefined) await disposeInstances([current.a, current.b, current.c]);
  current = undefined;
  await auth?.browser.close().catch(() => undefined);
  await auth?.issuer.close().catch(() => undefined);
  auth = undefined;
  stopDnsSd();
});
test.afterAll(() => writeReport());

const query = (inst: Instance, sql: string, ...params: (string | number)[]): Row[] => {
  const db = new DatabaseSync(join(inst.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Row[];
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
  });

/** A fresh rig: A on, B paired as the owner, C paired as Ayşe with alpha granted. */
const rig = async (env: { a?: Record<string, string>; b?: Record<string, string>; c?: Record<string, string> } = {}): Promise<Rig & { type: string }> => {
  auth = { issuer: await startFakeIssuer(), browser: await captureBrowser() };
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const a = await launch("A", type, env.a);
  const b = await launch("B", type, { AFTERMATH_TEST_DEVICE_NAME: OWNER_DEVICE, ...env.b });
  const c = await launch("C", type, { AFTERMATH_TEST_DEVICE_NAME: AYSE_DEVICE, ...env.c });
  current = { a, b, c } as Rig;
  await signInAccount(auth, a, "owner");
  await signInAccount(auth, b, "owner");
  await signInAccount(auth, c, "ayse");
  const host = await turnOn(a);
  const projects = query(a, `SELECT id FROM projects ORDER BY rowid`).map((r) => String(r.id));
  const alpha = projects[0]!;
  await pair(auth, a, b, host, "owner", []);
  await pair(auth, a, c, host, "ayse", [alpha]);
  const r: Rig = { a, b, c, host, alpha, beta: projects[1], bDevice: deviceOf(a, b, host.hostId), cDevice: deviceOf(a, c, host.hostId) };
  current = r;
  return { ...r, type };
};

/** A raw signed socket from this process with `d`'s key, holding one stream (`WatchRemoteSelf`). */
const live = async (r: Rig, d: PairedDevice): Promise<Live> => {
  const session = await remoteSession({ port: r.host.port, hostId: r.host.hostId, device: d });
  sessions.push(session);
  // Bounded: a close that never comes fails the test within seconds (code 0), never at its timeout.
  const closedAt = Promise.race([
    session.closed.then((code) => ({ code, at: Date.now() })),
    new Promise<{ code: number; at: number }>((resolve) => setTimeout(() => resolve({ code: 0, at: Date.now() }), CLOSE_WAIT_MS).unref()),
  ]);
  const stream = session.stream("WatchRemoteSelf", {});
  await stream.waitFor((v) => v.length > 0);
  return { session, closedAt, streamEnded: stream.ended.then((e) => ({ at: e.at })) };
};

/** One signed request with `d`'s key: its status and the refusal header. */
const signedGet = async (r: Rig, d: PairedDevice): Promise<{ status: number; refusal: string | undefined }> => {
  const headers = signedHeaders({ deviceKey: d.deviceKey, deviceId: d.deviceId, hostId: r.host.hostId, method: "GET", path: RPC_PATH });
  const res = await lanRequest(r.host.port, RPC_PATH, { headers });
  const refusal = res.headers[REFUSAL_HEADER];
  return { status: res.status, refusal: typeof refusal === "string" ? refusal : undefined };
};

const accountsSection = async (page: Page) => {
  const section = await remoteSection(page);
  const accounts = section.getByTestId("remote-accounts");
  await expect(accounts).toBeVisible({ timeout: UI_MS });
  return { section, accounts };
};
const accountRow = (accounts: ReturnType<Page["locator"]>, accountId: string) => accounts.locator(`[data-testid="remote-account"][data-account-id="${accountId}"]`);
const deviceRow = (accounts: ReturnType<Page["locator"]>, deviceId: string) => accounts.locator(`[data-testid="remote-device"][data-device-id="${deviceId}"]`);

const auditRows = (inst: Instance): Row[] => query(inst, `SELECT event, account_id AS accountId, device_id AS deviceId, detail FROM remote_audit ORDER BY id`);

/** The TCP port answers at all. */
const listening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = connect({ host: "127.0.0.1", port });
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });

const signOut = async (inst: Instance): Promise<void> => {
  const panel = await openSettings(inst.page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await section.getByTestId("sign-out").click();
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false", { timeout: UI_MS });
  await inst.page.keyboard.press("Escape");
};

/** `AuthState` (a stream): signed in now? */
const signedIn = async (page: Page): Promise<boolean> => {
  const [state] = (await streamValues(page, "AuthState", {}, { until: (v) => v.length > 0, ms: UI_MS })) as { signedIn: boolean }[];
  return state!.signedIn;
};

const pairedHostRows = (inst: Instance): Row[] => query(inst, `SELECT host_id AS hostId, device_id AS deviceId, device_key_sealed AS sealed FROM paired_hosts`);

// ---------------------------------------------------------------- tests

test("accounts-view", async () => {
  test.setTimeout(RIG_MS);
  const r = await rig();
  // C is online (a signed socket), B is not.
  //
  // Flaky fix: B's own app holds a link to every Mac it is paired with (the status bar's
  // `WatchMachines` holds the links of Macs; it picks a new pairing up on its next poll), so while
  // B's app runs, B may be online at any moment after pairing. "B is not online" held only when that
  // link was slow. Now B is put online for certain (its remote window on A) and then quit: its
  // device must show online while it is connected and offline once it has no socket left (after the
  // presence grace, `REMOTE_PRESENCE_GRACE_MS`), whatever its app's links did meanwhile.
  await live(r, r.cDevice);
  await openRemoteWindow(r.b, r.host.hostId);
  const { accounts } = await accountsSection(r.a.page);
  const bRow = deviceRow(accounts, r.bDevice.deviceId);
  await expect(bRow).toHaveAttribute("data-online", "true", { timeout: UI_MS });
  await r.b.app.close();
  await expect(bRow).toHaveAttribute("data-online", "false", { timeout: UI_MS });
  const owner = accountRow(accounts, r.bDevice.accountId);
  const ayse = accountRow(accounts, r.cDevice.accountId);
  await expect(owner).toHaveAttribute("data-kind", "owner", { timeout: UI_MS });
  await expect(ayse).toHaveAttribute("data-kind", "person");
  await expect(ayse.getByTestId("remote-account-email")).toHaveText(FAKE_ACCOUNTS.ayse.email);
  // C's row: whose device it is, and that it is connected now.
  const cRow = deviceRow(accounts, r.cDevice.deviceId);
  await expect(cRow.getByTestId("remote-device-note")).toHaveText(`${AYSE_DEVICE}, approved by you`);
  await expect(cRow).toHaveAttribute("data-online", "true", { timeout: UI_MS });
  await expect(cRow.getByTestId("remote-device-last-seen")).toHaveText("Connected");
  // Its menu: who, when it paired, its address, and the projects (alpha ticked, beta not).
  const menu = await openDeviceMenu(cRow);
  await expect(menu.getByTestId("remote-account-name")).toHaveText(FAKE_ACCOUNTS.ayse.name);
  await expect(menu.getByTestId("remote-account-verified")).toHaveText(COPY.verifiedByAccount);
  await expect(menu.getByTestId("remote-device-address")).toHaveText("127.0.0.1");
  await expect(menu.getByTestId("remote-device-paired")).not.toBeEmpty();
  await expect(menu.locator(`[data-testid="remote-account-grant"][data-project-id="${r.alpha}"]`)).toHaveAttribute("aria-checked", "true");
  if (r.beta !== undefined) await expect(menu.locator(`[data-testid="remote-account-grant"][data-project-id="${r.beta}"]`)).toHaveAttribute("aria-checked", "false");
  await screenshot(r.a.page, "accounts-person-menu");
  await r.a.page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  // The owner's own Mac has no projects to tick (it sees everything).
  const ownMenu = await openDeviceMenu(owner);
  await expect(ownMenu.getByTestId("remote-account-grant")).toHaveCount(0);
  await r.a.page.keyboard.press("Escape");
  await expect(bRow).toHaveAttribute("data-online", "false");
  await expect(bRow.getByTestId("remote-device-name")).toHaveText(OWNER_DEVICE);
  await screenshot(r.a.page, "accounts-view");

  // The wire shape (`WatchRemoteAccounts`).
  const [view] = (await streamValues(r.a.page, "WatchRemoteAccounts", {}, { until: (v) => v.length > 0, ms: UI_MS })) as {
    accountId: string;
    kind: string;
    name: string;
    email: string;
    verified: boolean;
    grants: string[];
    devices: { deviceId: string; name: string; pairedAt: string; lastSeenAt: string | null; address: string | null; online: boolean }[];
  }[][];
  const ayseView = view!.find((x) => x.accountId === r.cDevice.accountId)!;
  expect(ayseView).toMatchObject({ kind: "person", name: FAKE_ACCOUNTS.ayse.name, email: FAKE_ACCOUNTS.ayse.email, verified: true, grants: [r.alpha] });
  expect(ayseView.devices[0]).toMatchObject({ deviceId: r.cDevice.deviceId, name: AYSE_DEVICE, address: "127.0.0.1", online: true });

  // Granting beta from the view: the audit gets a `grant` row; the audit list shows pair + grant.
  if (r.beta !== undefined) {
    const grants = await openDeviceMenu(ayse);
    await grants.locator(`[data-testid="remote-account-grant"][data-project-id="${r.beta}"]`).click();
    await expect.poll(() => auditRows(r.a).filter((x) => x.event === "grant").length, { timeout: UI_MS }).toBe(1);
  }
  const list = (await rawRpc(r.a.page, "ListRemoteAudit", { limit: 50 })) as { ok: boolean; value: { kind: string; accountId: string | null }[] };
  expect(list.ok).toBe(true);
  const kinds = list.value.map((x) => x.kind);
  expect(kinds.filter((k) => k === "pair")).toHaveLength(2);
  if (r.beta !== undefined) expect(kinds).toContain("grant");
  expect(kinds).toContain("connect");
  // The log is under Advanced.
  await r.a.page.keyboard.press("Escape");
  const { section } = await accountsSection(r.a.page);
  await openAdvanced(section);
  await section.getByTestId("remote-audit").scrollIntoViewIfNeeded();
  await expect(section.getByTestId("remote-audit-row").first()).toBeVisible({ timeout: UI_MS });
  await screenshot(r.a.page, "accounts-audit");
  evidence("accounts-view", { view, audit: list.value });
});

test("revoke-device", async () => {
  test.setTimeout(RIG_MS);
  const r = await rig();
  const remote = await openRemoteWindow(r.c, r.host.hostId);
  const c1 = await live(r, r.cDevice);
  const c2 = await live(r, r.cDevice);
  const b1 = await live(r, r.bDevice);
  const { accounts } = await accountsSection(r.a.page);
  const cRow = deviceRow(accounts, r.cDevice.deviceId);
  const menu = await openDeviceMenu(cRow);
  await expect(menu.getByTestId("remote-device-revoke")).toHaveText(`${COPY.revokeDevice} ${AYSE_DEVICE}`);
  await menu.getByTestId("remote-device-revoke").click();
  await screenshot(r.a.page, "revoke-device-asks");
  const t0 = Date.now();
  await r.a.page.getByTestId("remote-device-revoke-confirm").click();
  const [x1, x2] = await Promise.all([c1.closedAt, c2.closedAt]);
  const s1 = await c1.streamEnded;
  expect(x1.code).toBe(CLOSE.revoked);
  expect(x2.code).toBe(CLOSE.revoked);
  expect(Math.max(x1.at, x2.at, s1.at) - t0).toBeLessThanOrEqual(REVOKE_REACH_MS);
  // Later requests: 401 (the key holder is told it is unpaired).
  expect(await signedGet(r, r.cDevice)).toEqual({ status: 401, refusal: "unpaired" });
  await expect(remoteSession({ port: r.host.port, hostId: r.host.hostId, device: r.cDevice })).rejects.toThrow(/401/);
  // B unaffected.
  expect(await b1.session.call("GetAppInfo", {})).toMatchObject({ ok: true });
  // C's window shows the pairing was removed.
  await expect(remote.getByTestId("link-overlay")).toHaveAttribute("data-state", "removed", { timeout: UI_MS });
  await screenshot(remote, "revoke-device-client");
  await expect(cRow).toHaveCount(0, { timeout: UI_MS });
  await screenshot(r.a.page, "revoke-device-host");
  const revokes = auditRows(r.a).filter((x) => x.event === "revoke");
  expect(revokes).toEqual([expect.objectContaining({ deviceId: r.cDevice.deviceId, accountId: r.cDevice.accountId })]);
  expect(query(r.a, `SELECT ended_reason AS reason, revoked_at AS at FROM paired_devices WHERE id = ?`, r.cDevice.deviceId)[0]).toMatchObject({ reason: "revoked" });
  // A re-pair after the device revoke (its account still live) never revives the revoked device
  // (review M7): a new device id, the old one's `revoked_at` unchanged and its key still refused.
  const revokedAt = query(r.a, `SELECT revoked_at AS at FROM paired_devices WHERE id = ?`, r.cDevice.deviceId)[0]!.at;
  await pair(auth!, r.a, r.c, r.host, "ayse", [r.alpha]);
  const again = deviceOf(r.a, r.c, r.host.hostId);
  expect(again.deviceId).not.toBe(r.cDevice.deviceId);
  expect(query(r.a, `SELECT revoked_at AS at FROM paired_devices WHERE id = ?`, r.cDevice.deviceId)[0]!.at).toBe(revokedAt);
  expect(await signedGet(r, r.cDevice)).toEqual({ status: 401, refusal: "unpaired" });
  expect(await (await live(r, again)).session.call("GetAppInfo", {})).toMatchObject({ ok: true });
  evidence("revoke-device", { reachMs: Math.max(x1.at, x2.at, s1.at) - t0, codes: [x1.code, x2.code], revokes, repaired: again.deviceId });
});

test("revoke-account", async () => {
  test.setTimeout(RIG_MS * 2);
  const r = await rig();
  // A second device of Ayşe's account (a row as pairing writes it).
  const extra = makeDevice();
  const db = new DatabaseSync(join(r.a.dataDir, DB_FILE));
  try {
    db.prepare(`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, device_kind) VALUES (?, ?, ?, ?, ?, 'phone')`).run(
      extra.deviceId,
      r.cDevice.accountId,
      "Ayşe's iMac",
      extra.devicePub,
      new Date().toISOString(),
    );
  } finally {
    db.close();
  }
  const second: PairedDevice = { deviceId: extra.deviceId, deviceKey: extra.deviceKey, accountId: r.cDevice.accountId };
  const c1 = await live(r, r.cDevice);
  const c2 = await live(r, second);
  const b1 = await live(r, r.bDevice);
  const { accounts } = await accountsSection(r.a.page);
  const ayse = accountRow(accounts, r.cDevice.accountId);
  const menu = await openDeviceMenu(ayse);
  await expect(menu.getByTestId("remote-account-revoke")).toHaveText(COPY.revokeAccount);
  await menu.getByTestId("remote-account-revoke").click();
  const t0 = Date.now();
  await r.a.page.getByTestId("remote-account-revoke-confirm").click();
  const [x1, x2] = await Promise.all([c1.closedAt, c2.closedAt]);
  expect([x1.code, x2.code]).toEqual([CLOSE.revoked, CLOSE.revoked]);
  expect(Math.max(x1.at, x2.at) - t0).toBeLessThanOrEqual(REVOKE_REACH_MS);
  expect((await signedGet(r, r.cDevice)).status).toBe(401);
  expect((await signedGet(r, second)).status).toBe(401);
  expect(await b1.session.call("GetAppInfo", {})).toMatchObject({ ok: true });
  await expect(ayse).toHaveCount(0, { timeout: UI_MS });
  await screenshot(r.a.page, "revoke-account");
  const audit = auditRows(r.a).filter((x) => x.event === "revoke");
  expect(audit).toEqual([expect.objectContaining({ accountId: r.cDevice.accountId, deviceId: null })]);

  // A re-pair after the revoke never revives what was revoked: a new account row, the old account
  // and both old devices stay revoked and keep failing.
  const revokedAt = query(r.a, `SELECT revoked_at AS at FROM remote_accounts WHERE id = ?`, r.cDevice.accountId)[0]!.at;
  await pair(auth!, r.a, r.c, r.host, "ayse", [r.alpha]);
  const again = deviceOf(r.a, r.c, r.host.hostId);
  expect(again.accountId).not.toBe(r.cDevice.accountId);
  expect(again.deviceId).not.toBe(r.cDevice.deviceId);
  expect(query(r.a, `SELECT revoked_at AS at FROM remote_accounts WHERE id = ?`, r.cDevice.accountId)[0]!.at).toBe(revokedAt);
  const oldDevices = query(r.a, `SELECT id, revoked_at AS at FROM paired_devices WHERE account_id = ?`, r.cDevice.accountId);
  expect(oldDevices.every((d) => d.at !== null)).toBe(true);
  expect((await signedGet(r, r.cDevice)).status).toBe(401);
  expect((await signedGet(r, second)).status).toBe(401);
  const fresh = await live(r, again);
  expect(await fresh.session.call("GetAppInfo", {})).toMatchObject({ ok: true });
  evidence("revoke-account", { reachMs: Math.max(x1.at, x2.at) - t0, audit, repaired: { accountId: again.accountId, oldDevices } });
});

test("signout-client-ends-pairing", async () => {
  test.setTimeout(RIG_MS);
  const r = await rig();
  const c1 = await live(r, r.cDevice);
  expect(pairedHostRows(r.c)).toHaveLength(1);
  const t0 = Date.now();
  await signOut(r.c);
  const x = await c1.closedAt;
  expect(x.code).toBe(CLOSE.unpaired);
  expect(x.at - t0).toBeLessThanOrEqual(REVOKE_REACH_MS);
  await expect.poll(() => auditRows(r.a).filter((e) => e.event === "signed-out" && e.deviceId === r.cDevice.deviceId).length, { timeout: UI_MS }).toBe(1);
  expect(query(r.a, `SELECT ended_reason AS reason FROM paired_devices WHERE id = ?`, r.cDevice.deviceId)[0]).toMatchObject({ reason: "signed-out" });
  // C's pin and sealed key are gone.
  await expect.poll(() => pairedHostRows(r.c).length, { timeout: UI_MS }).toBe(0);
  expect((await signedGet(r, r.cDevice)).status).toBe(401);
  // Signing back in brings nothing back: no paired host, so reconnecting needs a new pairing.
  await signInAccount(auth!, r.c, "ayse");
  const panel = await openSettings(r.c.page, "remote");
  await expect(panel.getByTestId("settings-paired-hosts").getByTestId("paired-host-row")).toHaveCount(0);
  await screenshot(r.c.page, "signout-client-no-hosts");
  await r.c.page.keyboard.press("Escape");
  // B unaffected.
  expect(await (await live(r, r.bDevice)).session.call("GetAppInfo", {})).toMatchObject({ ok: true });
  evidence("signout-client-ends-pairing", { reachMs: x.at - t0, audit: auditRows(r.a) });
});

test("signout-host-ends-all", async () => {
  test.setTimeout(RIG_MS * 2);
  const r = await rig();
  const remote = await openRemoteWindow(r.b, r.host.hostId);
  const b1 = await live(r, r.bDevice);
  const c1 = await live(r, r.cDevice);
  // B and C may be on too (signing in turns remote access on): only A's advert goes.
  const adverts = await presentAfter(r.type, ADVERT_GONE_MS);
  expect(adverts.length).toBeGreaterThan(0);
  const t0 = Date.now();
  await signOut(r.a);
  const [xb, xc] = await Promise.all([b1.closedAt, c1.closedAt]);
  expect([xb.code, xc.code]).toEqual([CLOSE.hostSignedOut, CLOSE.hostSignedOut]);
  expect(Math.max(xb.at, xc.at) - t0).toBeLessThanOrEqual(REVOKE_REACH_MS);
  expect(await listening(r.host.port)).toBe(false);
  expect(await presentAfter(r.type, ADVERT_GONE_MS)).toHaveLength(adverts.length - 1);
  await expect(remote.getByTestId("link-overlay")).toHaveAttribute("data-state", "host-signed-out", { timeout: UI_MS });
  await screenshot(remote, "signout-host-client");
  expect(auditRows(r.a).filter((e) => e.event === "signed-out")).toHaveLength(1);
  // A signs back in and turns remote access on: B and C must pair again.
  await signInAccount(auth!, r.a, "owner");
  const back = await turnOn(r.a);
  expect(back.port).toBe(r.host.port);
  expect((await signedGet(r, r.bDevice)).status).toBe(401);
  expect((await signedGet(r, r.cDevice)).status).toBe(401);
  await expect(remote.getByTestId("link-overlay")).toHaveAttribute("data-state", "host-signed-out");
  await pair(auth!, r.a, r.b, r.host, "owner", []);
  const again = deviceOf(r.a, r.b, r.host.hostId);
  expect(again.deviceId).not.toBe(r.bDevice.deviceId);
  expect(await (await live(r, again)).session.call("GetAppInfo", {})).toMatchObject({ ok: true });
  evidence("signout-host-ends-all", { reachMs: Math.max(xb.at, xc.at) - t0, audit: auditRows(r.a) });
});

test("reset-identity", async () => {
  test.setTimeout(RIG_MS);
  const r = await rig();
  const remote = await openRemoteWindow(r.b, r.host.hostId);
  const b1 = await live(r, r.bDevice);
  const pubBefore = String(query(r.a, `SELECT public_key AS k FROM remote_host`)[0]!.k);
  const { section } = await accountsSection(r.a.page);
  await openAdvanced(section);
  await expect(section.getByTestId("remote-reset-identity")).toHaveText(COPY.resetIdentity);
  await section.getByTestId("remote-reset-identity").click();
  await screenshot(r.a.page, "reset-identity-confirm");
  const t0 = Date.now();
  await section.getByTestId("remote-reset-identity-confirm").click();
  const x = await b1.closedAt;
  expect(x.code).toBe(CLOSE.identityReset);
  expect(x.at - t0).toBeLessThanOrEqual(REVOKE_REACH_MS);
  const [row] = query(r.a, `SELECT host_id AS id, public_key AS k FROM remote_host`);
  expect(row!.id).toBe(r.host.hostId);
  expect(row!.k).not.toBe(pubBefore);
  expect(query(r.a, `SELECT count(*) AS n FROM paired_devices WHERE revoked_at IS NULL`)[0]!.n).toBe(0);
  expect(auditRows(r.a).filter((e) => e.event === "reset")).toHaveLength(1);
  await expect(remote.getByTestId("link-overlay")).toHaveAttribute("data-state", "identity-changed", { timeout: UI_MS });
  await screenshot(remote, "reset-identity-client");
  // Still on, same port, answering with the new key.
  expect(await listening(r.host.port)).toBe(true);
  evidence("reset-identity", { reachMs: x.at - t0 });
});

test("no-time-limit", async () => {
  test.setTimeout(RIG_MS);
  const offsetDir = mkdtempSync(join(tmpdir(), "aftermath-offset-"));
  const aOffset = join(offsetDir, `a-offset-${randomUUID()}`);
  const bOffset = join(offsetDir, `b-offset-${randomUUID()}`);
  const r = await rig({ a: { AFTERMATH_TEST_CLOCK_OFFSET_FILE: aOffset }, b: { AFTERMATH_TEST_CLOCK_OFFSET_FILE: bOffset } });
  const remote = await openRemoteWindow(r.b, r.host.hostId);
  writeFileSync(aOffset, String(THIRTY_DAYS_MS));
  writeFileSync(bOffset, String(THIRTY_DAYS_MS));
  // New signed connections after the jump: a fresh session from B's own server (its proxy) works.
  const proxied = await proxySession(remote, r.host.hostId);
  sessions.push(proxied);
  expect(await proxied.call("GetAppInfo", {})).toMatchObject({ ok: true });
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online");
  // No prompt anywhere: both still signed in, no pairing asked for.
  for (const inst of [r.a, r.b]) {
    expect(await signedIn(inst.page)).toBe(true);
  }
  await expect(r.b.page.getByTestId("pairing-screen")).toHaveCount(0);
  await screenshot(remote, "no-time-limit");
  evidence("no-time-limit", { offsetMs: THIRTY_DAYS_MS });
});

test("host-chip-and-notify", async () => {
  test.setTimeout(RIG_MS);
  const r = await rig();
  // B's and C's own apps hold a link to each paired Mac (their status bar's `WatchMachines` picks
  // up the new pairing on its next poll during `rig()`), so their first connect notification may
  // already be in A's log before `live()` opens additional sockets. Count across this fresh A
  // instance's full log: each device must notify once regardless of how many sockets it holds.
  await live(r, r.bDevice);
  await live(r, r.cDevice);
  // Two sockets of one device count once.
  await live(r, r.cDevice);
  const chip = r.a.page.getByTestId("remote-chip");
  await expect(chip).toHaveText(COPY.chip(2, [YOU, FAKE_ACCOUNTS.ayse.name]), { timeout: UI_MS });
  await screenshot(r.a.page, "host-chip");
  await expect
    .poll(
      async () => {
        const log = await notifyLog(r.a.app);
        return {
          ayse: log.filter((e) => e.title === COPY.connected(AYSE_DEVICE)).length,
          owner: log.filter((e) => e.title === COPY.connected(OWNER_DEVICE)).length,
        };
      },
      { timeout: UI_MS },
    )
    .toEqual({ ayse: 1, owner: 1 });
  const log = await notifyLog(r.a.app);
  expect(log.filter((e) => e.title === COPY.connected(AYSE_DEVICE))).toHaveLength(1);
  expect(log.filter((e) => e.title === COPY.connected(OWNER_DEVICE))).toHaveLength(1);
  // The chip opens the accounts list.
  await chip.click();
  await expect(r.a.page.getByTestId("remote-accounts")).toBeVisible({ timeout: UI_MS });
  evidence("host-chip-and-notify", { notifications: log.map((e) => ({ title: e.title, body: e.body })) });
});

test("remote-never-manages-access", async () => {
  test.setTimeout(RIG_MS);
  const r = await rig();
  const NO_ID = "no-such-id";
  const tags: Record<string, unknown> = {
    SetGrants: { accountId: r.cDevice.accountId, projectIds: [r.alpha, ...(r.beta === undefined ? [] : [r.beta])] },
    RevokeDevice: { deviceId: r.cDevice.deviceId },
    RevokeAccount: { accountId: r.cDevice.accountId },
    ResetIdentity: {},
    WatchRemoteAccounts: {},
    ListRemoteAudit: { limit: 10 },
    OpenPairingWindow: {},
    ClosePairingWindow: {},
    DecidePairing: { requestId: NO_ID, decision: "approve", grants: [] },
    SetRemoteAccess: { on: false },
    SignOut: {},
    CreateAccount: { kind: "claude", name: "x", shareSetup: false },
    RemoveAccount: { accountId: NO_ID },
    CheckAccountLogin: { accountId: NO_ID },
    ForgetHost: { hostId: NO_ID },
  };
  const snapshot = () => ({
    accounts: query(r.a, `SELECT * FROM remote_accounts ORDER BY id`),
    // Everything but `last_seen_at`, which presence moves when B and C connect.
    devices: query(r.a, `SELECT id, account_id, name, device_pub, paired_at, revoked_at, ended_reason FROM paired_devices ORDER BY id`),
    grants: query(r.a, `SELECT account_id, project_id FROM remote_grants ORDER BY account_id, project_id`),
    host: query(r.a, `SELECT host_id, public_key, enabled FROM remote_host`),
  });
  const before = snapshot();
  const answers: Record<string, string> = {};
  for (const [who, d] of [["B", r.bDevice], ["C", r.cDevice]] as const) {
    const s = await live(r, d);
    for (const [tag, payload] of Object.entries(tags)) {
      const exit = await s.session.call(tag, payload);
      answers[`${who}:${tag}`] = exit.ok ? "ok" : exit.tag;
      expect(exit.ok, `${who} ${tag}`).toBe(false);
      if (!exit.ok) expect(exit.tag, `${who} ${tag}`).toBe("NotFound");
    }
  }
  expect(snapshot()).toEqual(before);
  expect(await signedIn(r.a.page)).toBe(true);
  expect(await listening(r.host.port)).toBe(true);
  evidence("remote-never-manages-access", answers);
});

test("audit-retention", async () => {
  test.setTimeout(RIG_MS);
  auth = { issuer: await startFakeIssuer(), browser: await captureBrowser() };
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const a = await launch("A", type);
  current = { a } as Rig;
  await signInAccount(auth, a, "owner");
  const host = await turnOn(a);
  const dbFile = join(a.dataDir, DB_FILE);
  const seeded = makeDevice();
  const { accountId } = seedPairedDevice(dbFile, seeded, { name: "Seed", kind: "person" });
  // A second device of the same account: its connections are the presence flood.
  const chatty = makeDevice();
  const chattyDevice: PairedDevice = { deviceId: chatty.deviceId, deviceKey: chatty.deviceKey, accountId };
  const project = String(query(a, `SELECT id FROM projects LIMIT 1`)[0]!.id);
  const old = new Date(Date.now() - DAY_MS).toISOString();
  // Activity a second newer than the seeded audit rows.
  const newer = new Date(Date.now() - DAY_MS + 1_000).toISOString();
  const write = (fill: (db: DatabaseSync) => void) => {
    const db = new DatabaseSync(dbFile);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("BEGIN");
      fill(db);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  };
  write((db) => {
    db.prepare(`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, device_kind) VALUES (?, ?, 'Chatty', ?, ?, 'phone')`).run(chatty.deviceId, accountId, chatty.devicePub, old);
    // The oldest row of all: this account's pairing. Then a presence flood past its cap, and activity past its cap.
    db.prepare(`INSERT INTO remote_audit (at, event, account_id, device_id, detail) VALUES (?, 'pair', ?, ?, '{}')`).run(old, accountId, seeded.deviceId);
    const presence = db.prepare(`INSERT INTO remote_audit (at, event, account_id, device_id, detail) VALUES (?, ?, ?, ?, '{}')`);
    for (let i = 0; i < PRESENCE_ROWS_MAX + AUDIT_OVERFILL; i++) presence.run(old, i % 2 === 0 ? "connect" : "disconnect", accountId, chatty.deviceId);
    const activity = db.prepare(`INSERT INTO remote_activity (id, project_id, at, text, actor) VALUES (?, ?, ?, 'Deleted by Seed (remote)', ?)`);
    for (let i = 0; i < AUDIT_ROWS_MAX + AUDIT_OVERFILL; i++) activity.run(randomUUID(), project, newer, JSON.stringify({ accountId, name: "Seed", remote: true }));
  });
  const count = (table: string, where = "1") => Number(query(a, `SELECT count(*) AS n FROM ${table} WHERE ${where}`)[0]!.n);
  const PRESENCE = "event IN ('connect', 'disconnect')";
  const MANAGEMENT = "event NOT IN ('connect', 'disconnect')";
  // A real connection (presence) prunes presence rows to their own cap; the pairing row stays.
  await live({ host: { port: host.port, hostId: host.hostId } } as Rig, chattyDevice);
  await expect.poll(() => count("remote_audit", PRESENCE), { timeout: UI_MS }).toBe(PRESENCE_ROWS_MAX);
  expect(count("remote_audit", "event = 'pair'")).toBe(1);
  // A management row (a revoke) is kept with it.
  expect(await rawRpc(a.page, "RevokeDevice", { deviceId: seeded.deviceId })).toMatchObject({ ok: true });
  await expect.poll(() => count("remote_audit", MANAGEMENT), { timeout: UI_MS }).toBe(2);
  // The access log names the revoked account and device from this host's rows (M4).
  const listed = (await rawRpc(a.page, "ListRemoteAudit", { limit: 5 })) as { ok: boolean; value: { kind: string; accountName: string | null; deviceName: string | null }[] };
  expect(listed.value[0]).toMatchObject({ kind: "revoke", accountName: "Seed", deviceName: "E2E device" });
  // Management rows past their own cap; a relaunch prunes everything (activity by `at`).
  write((db) => {
    const grant = db.prepare(`INSERT INTO remote_audit (at, event, account_id, device_id, detail) VALUES (?, 'grant', ?, NULL, '{}')`);
    for (let i = 0; i < AUDIT_ROWS_MAX + AUDIT_OVERFILL; i++) grant.run(old, accountId);
  });
  for (const x of sessions) x.close();
  sessions = [];
  const again = await relaunchInstance(a);
  current = { a: again } as Rig;
  await expect.poll(() => count("remote_activity"), { timeout: UI_MS }).toBe(AUDIT_ROWS_MAX);
  expect(count("remote_audit", MANAGEMENT)).toBe(AUDIT_ROWS_MAX);
  expect(count("remote_audit", PRESENCE)).toBeLessThanOrEqual(PRESENCE_ROWS_MAX);
  // The newest management rows (the grants written last) are the ones kept; the presence cap held.
  expect(query(again, `SELECT event FROM remote_audit WHERE ${MANAGEMENT} ORDER BY id DESC LIMIT 1`)[0]!.event).toBe("grant");
  expect(count("remote_audit", "event = 'pair'")).toBe(0);
  evidence("audit-retention", { managementMax: AUDIT_ROWS_MAX, presenceMax: PRESENCE_ROWS_MAX, port: host.port });
});

test("forget-ends-host-device", async () => {
  test.setTimeout(RIG_MS);
  const r = await rig();
  const c1 = await live(r, r.cDevice);
  const panel = await openSettings(r.c.page, "remote");
  const row = panel.getByTestId("settings-paired-hosts").locator(`[data-testid="paired-host-row"][data-host-id="${r.host.hostId}"]`);
  // UI 14: the paired host's Forget reads "Remove", like device rows; its icon is the Mac tile.
  await expect(row.getByTestId("paired-host-forget")).toHaveText(COPY.revokeDevice);
  await expect(row.locator("svg").first()).toBeVisible();
  const t0 = Date.now();
  await row.getByTestId("paired-host-forget").click();
  const x = await c1.closedAt;
  expect(x.code).toBe(CLOSE.unpaired);
  expect(x.at - t0).toBeLessThanOrEqual(REVOKE_REACH_MS);
  await expect(row).toHaveCount(0, { timeout: UI_MS });
  expect(pairedHostRows(r.c)).toHaveLength(0);
  expect(query(r.a, `SELECT revoked_at AS at FROM paired_devices WHERE id = ?`, r.cDevice.deviceId)[0]!.at).not.toBeNull();
  expect((await signedGet(r, r.cDevice)).status).toBe(401);
  // B unaffected.
  expect(await (await live(r, r.bDevice)).session.call("GetAppInfo", {})).toMatchObject({ ok: true });
  evidence("forget-ends-host-device", { reachMs: x.at - t0 });
});

test("client-notifies-host-threads", async () => {
  test.setTimeout(RIG_MS);
  const r = await rig();
  // beta: a second project on A, never granted to Ayşe.
  const betaRepo = makeBoardRepo();
  try {
    const beta = await addProjectRpc(r.a.page, betaRepo);
    // B (the owner) and C (Ayşe, alpha only) each have A's window open: their links are held.
    await openRemoteWindow(r.b, r.host.hostId);
    await openRemoteWindow(r.c, r.host.hostId);
    const bFrom = (await notifyLog(r.b.app)).length;
    const cFrom = (await notifyLog(r.c.app)).length;
    const titles = { alpha: `notify alpha ${randomBytes(3).toString("hex")}`, beta: `notify beta ${randomBytes(3).toString("hex")}`, ask: `notify ask ${randomBytes(3).toString("hex")}` };
    // A turn in alpha and one in beta finish on A (made on A itself).
    const alphaThread = await createSharedThread(r.a.page, r.alpha, titles.alpha);
    const betaThread = await createThread(r.a.page, beta, titles.beta);
    await waitTurnEnd(r.a.dataDir, alphaThread.id, await sendRpc(r.a.page, alphaThread.id, "hello"));
    await waitTurnEnd(r.a.dataDir, betaThread.id, await sendRpc(r.a.page, betaThread.id, "hello"));
    // An alpha thread in ask mode waits for an approval.
    const askThread = await createSharedThread(r.a.page, r.alpha, titles.ask, { permissionMode: "ask" });
    const askTurn = await sendRpc(r.a.page, askThread.id, "tools please");
    const since = async (inst: Instance, from: number) => (await notifyLog(inst.app)).slice(from);
    const has = (log: { title: string; body: string }[], title: string, thread: string) => log.some((e) => e.title === title && e.body.startsWith(thread));
    await expect.poll(async () => has(await since(r.b, bFrom), COPY.turnFinished, titles.alpha), { timeout: UI_MS }).toBe(true);
    await expect.poll(async () => has(await since(r.b, bFrom), COPY.turnFinished, titles.beta), { timeout: UI_MS }).toBe(true);
    await expect.poll(async () => has(await since(r.b, bFrom), COPY.needsApproval, titles.ask), { timeout: UI_MS }).toBe(true);
    await expect.poll(async () => has(await since(r.c, cFrom), COPY.turnFinished, titles.alpha), { timeout: UI_MS }).toBe(true);
    await expect.poll(async () => has(await since(r.c, cFrom), COPY.needsApproval, titles.ask), { timeout: UI_MS }).toBe(true);
    // The body names the project on that host.
    const bLog = await since(r.b, bFrom);
    const pinnedName = String(query(r.b, `SELECT name FROM paired_hosts WHERE host_id = ?`, r.host.hostId)[0]!.name);
    expect(bLog.find((e) => e.body.startsWith(titles.alpha))!.body).toContain(" on ");
    expect(bLog.find((e) => e.body.startsWith(titles.alpha))!.body).toContain(pinnedName.slice(0, 8));
    // Ayşe never hears of beta (not granted to her on A).
    const cLog = await since(r.c, cFrom);
    expect(cLog.filter((e) => e.body.includes(titles.beta))).toHaveLength(0);
    // Each thread notified once per change (no repeats).
    expect(bLog.filter((e) => e.title === COPY.turnFinished && e.body.startsWith(titles.alpha))).toHaveLength(1);
    expect(await rawRpc(r.a.page, "InterruptTurn", { threadId: askThread.id })).toMatchObject({ ok: true });
    await waitTurnEnd(r.a.dataDir, askThread.id, askTurn);
    evidence("client-notifies-host-threads", { b: bLog.map((e) => ({ title: e.title, body: e.body })), c: cLog.map((e) => ({ title: e.title, body: e.body })) });
  } finally {
    rmSync(betaRepo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- remote final wave I1

const settingValue = (inst: Instance, key: string): string => String(query(inst, `SELECT value FROM settings WHERE key = ?`, key)[0]?.value ?? "");
/**
 * `d` can open its signed `/rpc` again, the way its Mac would: `remoteSession` goes in over Noise
 * (a Mac's plaintext signed request is always a bare 401 since Noise, so a plain signed GET can no
 * longer tell a live pairing from an ended one). A refusal or a refused connection (nothing
 * listening) counts as not served.
 */
const reconnects = async (r: Rig, d: PairedDevice): Promise<boolean> => {
  try {
    const session = await remoteSession({ port: r.host.port, hostId: r.host.hostId, device: d });
    session.close();
    return true;
  } catch {
    return false;
  }
};
const liveDeviceIds = (inst: Instance): string[] => query(inst, `SELECT id FROM paired_devices WHERE revoked_at IS NULL`).map((x) => String(x.id)).sort();

test("signout-host-end-fails", async () => {
  test.setTimeout(RIG_MS * 3);
  const failDir = mkdtempSync(join(tmpdir(), "aftermath-fail-end-"));
  const failFile = join(failDir, "fail");
  try {
    const r = await rig({ a: { AFTERMATH_TEST_FAIL_END_PAIRINGS_FILE: failFile } });
    const paired = [r.bDevice.deviceId, r.cDevice.deviceId].sort();
    expect(liveDeviceIds(r.a)).toEqual(paired);
    const b1 = await live(r, r.bDevice);
    // 1. The end fails at sign-out: the sockets still close, the pairings are still live, the mark stays.
    writeFileSync(failFile, "");
    await signOut(r.a);
    expect((await b1.closedAt).code).toBe(CLOSE.hostSignedOut);
    const afterSignOut = liveDeviceIds(r.a);
    expect(afterSignOut, "the forced failure left the pairings live").toEqual(paired);
    const mark = settingValue(r.a, HOST_END_PENDING_KEY);
    expect.soft(mark, "the pending end is recorded").not.toBe("");
    // Signed back in while the end still fails: On is refused (RPC and the switch), nothing listens.
    await signInAccount(auth!, r.a, "owner");
    const session = await rpcSession(r.a.page);
    const refused = await session.call("SetRemoteAccess", { on: true });
    session.close();
    const refusal = refused.ok ? "on" : `${refused.tag}:${String(refused.error?.reason ?? "")}`;
    expect.soft(refusal, "On is refused while the pairings have not ended").toBe("RemoteUnavailable:pairings-not-ended");
    expect.soft(await listening(r.host.port), "nothing listens").toBe(false);
    expect.soft(await reconnects(r, r.bDevice), "B cannot reconnect").toBe(false);
    expect.soft(await reconnects(r, r.cDevice), "C cannot reconnect").toBe(false);
    const section = await remoteSection(r.a.page);
    await section.getByTestId("remote-access-switch").click();
    await expect.soft(section.getByTestId("remote-access-failed")).toHaveText(COPY_PAIRINGS_NOT_ENDED, { timeout: UI_MS });
    await screenshot(r.a.page, "signout-host-end-fails-refused");
    await r.a.page.keyboard.press("Escape");
    expect(liveDeviceIds(r.a), "still live while the end fails").toEqual(paired);
    // 2. The boot retry: relaunched with the failure gone, the pairings end before anything else.
    const a2 = await relaunchInstance(r.a, { beforeLaunch: () => rmSync(failFile, { force: true }) });
    current = { ...current!, a: a2 };
    await expect.poll(() => liveDeviceIds(a2), { timeout: UI_MS }).toEqual([]);
    const reasons = query(a2, `SELECT ended_reason AS reason FROM paired_devices WHERE id IN (?, ?)`, ...paired).map((x) => String(x.reason));
    expect(reasons).toEqual([HOST_SIGNED_OUT_REASON, HOST_SIGNED_OUT_REASON]);
    expect(settingValue(a2, HOST_END_PENDING_KEY), "the mark is cleared").toBe("");
    const back = await turnOn(a2);
    expect(back.port).toBe(r.host.port);
    expect((await signedGet(r, r.bDevice)).status, "B must pair again").toBe(401);
    expect((await signedGet(r, r.cDevice)).status, "C must pair again").toBe(401);
    // 3. The sign-in retry: B pairs again; a second sign-out fails; the failure is gone by the next
    // sign-in, which ends B's pairing before any On. A pairing made later is never ended by a retry.
    await pair(auth!, a2, r.b, back, "owner", []);
    const b2 = deviceOf(a2, r.b, back.hostId);
    writeFileSync(failFile, "");
    await signOut(a2);
    expect(liveDeviceIds(a2), "the second forced failure left B's new pairing live").toEqual([b2.deviceId]);
    rmSync(failFile, { force: true });
    await signInAccount(auth!, a2, "owner");
    await expect.poll(() => liveDeviceIds(a2), { timeout: UI_MS }).toEqual([]);
    const again = await turnOn(a2);
    expect((await signedGet(r, b2)).status, "B's second pairing ended at the sign-in").toBe(401);
    await pair(auth!, a2, r.b, again, "owner", []);
    const b3 = deviceOf(a2, r.b, again.hostId);
    expect(liveDeviceIds(a2), "the new pairing stays").toEqual([b3.deviceId]);
    expect(await (await live({ ...r, a: a2, host: again }, b3)).session.call("GetAppInfo", {})).toMatchObject({ ok: true });
    evidence("signout-host-end-fails", {
      forcedFailure: { liveAfterSignOut: afterSignOut.length, markSet: mark !== "", onRefusal: refusal },
      bootRetry: { ended: reasons, markCleared: true },
      signInRetry: { ended: true, laterPairingKept: true },
      oldDevicesAfterOn: { b: 401, c: 401, bSecond: 401 },
    });
  } finally {
    rmSync(failDir, { recursive: true, force: true });
  }
});

test("signout-client-unpair-fails", async () => {
  test.setTimeout(RIG_MS * 3);
  const failDir = mkdtempSync(join(tmpdir(), "aftermath-fail-unpair-"));
  const failFile = join(failDir, "fail");
  try {
    const r = await rig({ c: { AFTERMATH_TEST_FAIL_UNPAIR_ALL_FILE: failFile } });
    const remote = await openRemoteWindow(r.c, r.host.hostId);
    // 1. C's unpairing fails at its sign-out: its pin and key are still there, the host was never told.
    writeFileSync(failFile, "");
    await signOut(r.c);
    expect(pairedHostRows(r.c), "the forced failure left C's pin").toHaveLength(1);
    expect.soft(settingValue(r.c, CLIENT_UNPAIR_PENDING_KEY), "the pending unpairing is recorded").not.toBe("");
    expect(liveDeviceIds(r.a), "the host still has C's device").toContain(r.cDevice.deviceId);
    // ...yet nothing of that pairing works on C: its window says removed, no host is listed or linked.
    await expect.soft(remote.getByTestId("link-overlay")).toHaveAttribute("data-state", "removed", { timeout: UI_MS });
    const listed = async (inst: Instance) => {
      const exit = await rawRpc(inst.page, "ListPairedHosts", {});
      return exit.ok ? (exit.value as unknown[]).length : -1;
    };
    expect.soft(await listed(r.c), "C lists no host").toBe(0);
    const linkExit = await rawRpc(r.c.page, "WatchRemoteLink", { hostId: r.host.hostId });
    expect.soft(linkExit.ok ? "linked" : linkExit.tag, "C links to no host").toBe("NotFound");
    // Signed back in while the unpairing still fails: still nothing.
    await signInAccount(auth!, r.c, "ayse");
    expect(pairedHostRows(r.c)).toHaveLength(1);
    expect.soft(await listed(r.c), "C lists no host after the sign-in").toBe(0);
    // 2. The boot retry: relaunched with the failure gone, C unpairs (the host hears it) and its pin goes.
    const c2 = await relaunchInstance(r.c, { beforeLaunch: () => rmSync(failFile, { force: true }) });
    current = { ...current!, c: c2 };
    await expect.poll(() => pairedHostRows(c2).length, { timeout: UI_MS }).toBe(0);
    await expect
      .poll(() => String(query(r.a, `SELECT ended_reason AS reason FROM paired_devices WHERE id = ?`, r.cDevice.deviceId)[0]?.reason ?? ""), { timeout: UI_MS })
      .toBe("signed-out");
    expect(settingValue(c2, CLIENT_UNPAIR_PENDING_KEY), "the mark is cleared").toBe("");
    expect((await signedGet(r, r.cDevice)).status, "C's old key is refused").toBe(401);
    // 3. The sign-in retry: C pairs again; a second sign-out fails; the failure is gone by the next
    // sign-in, which unpairs. Then C must pair again to reconnect.
    await pair(auth!, r.a, c2, r.host, "ayse", [r.alpha]);
    const c3 = deviceOf(r.a, c2, r.host.hostId);
    writeFileSync(failFile, "");
    await signOut(c2);
    expect(pairedHostRows(c2), "the second forced failure left C's new pin").toHaveLength(1);
    rmSync(failFile, { force: true });
    await signInAccount(auth!, c2, "ayse");
    await expect.poll(() => pairedHostRows(c2).length, { timeout: UI_MS }).toBe(0);
    await expect.poll(async () => (await signedGet(r, c3)).status, { timeout: UI_MS }).toBe(401);
    await pair(auth!, r.a, c2, r.host, "ayse", [r.alpha]);
    const c4 = deviceOf(r.a, c2, r.host.hostId);
    expect(await (await live(r, c4)).session.call("GetAppInfo", {})).toMatchObject({ ok: true });
    evidence("signout-client-unpair-fails", {
      forcedFailure: { pinKept: true, hostStillHasDevice: true, listed: 0, link: linkExit.ok ? "linked" : linkExit.tag },
      bootRetry: { pinGone: true, hostEnded: "signed-out" },
      signInRetry: { pinGone: true, oldKey: 401 },
    });
  } finally {
    rmSync(failDir, { recursive: true, force: true });
  }
});

test("signout-host-boot-invariant", async () => {
  // Closing patch (I1 hardening): no live pairing made at or before the last explicit sign-out
  // (`remote.lastSignOutAt`) survives, even when that sign-out could neither end the pairings nor
  // keep its pending mark (the failure switch, plus the mark deleted while A is down). Checked at
  // boot and at each sign-in.
  test.setTimeout(RIG_MS * 2);
  const failDir = mkdtempSync(join(tmpdir(), "aftermath-fail-boot-"));
  const failFile = join(failDir, "fail");
  try {
    const r = await rig({ a: { AFTERMATH_TEST_FAIL_END_PAIRINGS_FILE: failFile } });
    const paired = [r.bDevice.deviceId, r.cDevice.deviceId].sort();
    writeFileSync(failFile, "");
    await signOut(r.a);
    expect(liveDeviceIds(r.a), "the forced failure left the pairings live").toEqual(paired);
    // Down: the failure is gone, and so is the mark (as if its write had failed too).
    const a2 = await relaunchInstance(r.a, {
      beforeLaunch: () => {
        rmSync(failFile, { force: true });
        const db = new DatabaseSync(join(r.a.dataDir, DB_FILE));
        try {
          db.prepare(`DELETE FROM settings WHERE key = ?`).run(HOST_END_PENDING_KEY);
        } finally {
          db.close();
        }
      },
    });
    current = { ...current!, a: a2 };
    // The boot: every pairing made by the last sign-out ends, the pending mark gone or not.
    await expect.poll(() => liveDeviceIds(a2), { timeout: UI_MS }).toEqual([]);
    await signInAccount(auth!, a2, "owner");
    const back = await turnOn(a2);
    expect(await reconnects({ ...r, host: back }, r.bDevice), "B must pair again").toBe(false);
    expect(await reconnects({ ...r, host: back }, r.cDevice), "C must pair again").toBe(false);
    // Boot: B and C pair again; one whose time is set back before the last sign-out while A is down
    // (as one left by an earlier session would be) ends at the next start. B's new one stays.
    await pair(auth!, a2, r.b, back, "owner", []);
    const b2 = deviceOf(a2, r.b, back.hostId);
    await pair(auth!, a2, r.c, back, "ayse", [r.alpha]);
    const c2 = deviceOf(a2, r.c, back.hostId);
    const a3 = await relaunchInstance(a2, {
      beforeLaunch: () => {
        const db = new DatabaseSync(join(r.a.dataDir, DB_FILE));
        try {
          db.prepare(`UPDATE paired_devices SET paired_at = ? WHERE id = ?`).run("2000-01-01T00:00:00.000Z", c2.deviceId);
        } finally {
          db.close();
        }
      },
    });
    current = { ...current!, a: a3 };
    await expect.poll(() => liveDeviceIds(a3), { timeout: UI_MS }).toEqual([b2.deviceId]);
    evidence("signout-host-boot-invariant", { bootEndedAfterFailedSignOut: paired.length, bootEndedOlder: 1, kept: 1 });
  } finally {
    rmSync(failDir, { recursive: true, force: true });
  }
});

test("session-expiry-keeps-pairings", async () => {
  // Closing patch correction (owner: "remote clients can do everything, no time limit"): only an
  // explicit sign-out ends pairings. An owner session that expires (its rows gone while A is down,
  // as an expiry cleanup leaves them), then a fresh sign-in with no sign-out, keeps B and C paired.
  test.setTimeout(RIG_MS * 2);
  const r = await rig();
  const paired = [r.bDevice.deviceId, r.cDevice.deviceId].sort();
  const a2 = await relaunchInstance(r.a, {
    beforeLaunch: () => {
      const db = new DatabaseSync(join(r.a.dataDir, DB_FILE));
      try {
        db.exec(`DELETE FROM auth_binding; DELETE FROM auth_session;`);
      } finally {
        db.close();
      }
    },
  });
  current = { ...current!, a: a2 };
  expect(await signedIn(a2.page), "the expired session left A signed out").toBe(false);
  await signInAccount(auth!, a2, "owner");
  // Give a sign-in check time to act, then judge.
  await new Promise((res) => setTimeout(res, REVOKE_REACH_MS * 2));
  expect.soft(liveDeviceIds(a2), "no pairing ended without a sign-out").toEqual(paired);
  const back = await turnOn(a2);
  await expect.poll(() => reconnects({ ...r, host: back }, r.bDevice), { timeout: UI_MS }).toBe(true);
  expect(await (await live({ ...r, a: a2, host: back }, r.bDevice)).session.call("GetAppInfo", {})).toMatchObject({ ok: true });
  evidence("session-expiry-keeps-pairings", { kept: liveDeviceIds(a2).length, bReconnects: true });
});
