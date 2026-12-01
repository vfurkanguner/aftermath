// Phase 14 (remote access), Task 5: pairing the owner's own Mac. Discovery (or a typed address),
// the 6-digit comparison code, a nonce-bound Google ID token, the owner classification, the host
// prompt and Approve.
//
// How this can fail (written before the code):
// - discovery is slow (> 3 s after the host is discoverable), lists a host twice, lists nothing on
//   a second client, or needs an in-process mDNS responder (one renamed this Mac once: discovery
//   must be query-only through macOS's mDNSResponder, and every test fails if the Mac's names change);
// - a typed `127.0.0.1:<port>` does not pair when discovery sees nothing;
// - the two Macs show different codes (one side hashes other inputs), or a code that is not 6 digits;
// - the client's ID token is not fresh (no browser round) or not bound to this pairing (the nonce
//   is not `base64url(SHA-256("aftermath-pair-v1" ‖ devicePub ‖ hostNonce))`), so the host cannot
//   tell the owner from a replay; or the host classes the owner without a verified `sub` match;
// - the prompt does not say `You (another Mac) · verified by Google`, shows a project list for the
//   owner's own Mac, or appears only in Settings rather than over any view;
// - Approve stores nothing (no `paired_devices` on the host, no `paired_hosts` on the client), the
//   client does not list the host as paired, or the window stays open after one approval;
// - the window never closes by itself, or `/pair` still upgrades after it closed;
// - a really paired device behaves differently from the rows earlier tests seeded (the seeded
//   rows prove nothing about pairing if they differ);
// - an ID token lands in a data dir, a log or the output.
//
// Each instance runs on its own scratch HOME, data dir and Keychain stand-in, window hidden, signed
// in through the fake issuer and a headless capture browser; hosts bind loopback and advertise a
// per-test `_aftermath-e2e-<id>._tcp` type.
import { createDecipheriv, createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { streamValues } from "./helpers/board";
import { macNames, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { FAKE_ACCOUNTS, FAKE_CLIENT, FAKE_CLIENT_2, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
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
  scanForSecrets,
  STAND_IN_KEY_FILE,
  UI_MS,
} from "./helpers/phase14";
import { openSettings } from "./helpers/phase9";
import { remoteSession } from "./helpers/remote-rpc";
import { lanRequest, lanUpgrade, makeDevice, type RawAnswer, seedPairedDevice, signedHeaders } from "./helpers/remote-signer";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;

/** Spec values (contracts `remote.ts`), restated so a drift fails. */
const DISCOVERY_MS = 3_000;
const PAIR_PATH = "/pair";
const CODE = /^[0-9]{6}$/;
/** `AFTERMATH_TEST_PAIRING_WINDOW_MS` for the expiry test, and how late the close may come. */
const SHORT_WINDOW_MS = 4_000;
const WINDOW_CLOSE_SLACK_MS = 1_500;
const HTTP_SWITCHING = 101;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const FRAMING_HEADERS = new Set(["date", "connection", "content-length", "keep-alive", "transfer-encoding"]);
const SIGNED_PROBE_PATH = "/no-such-route";
const DB_FILE = "aftermath.db";
const POLL_MS = 50;
const NAMES_SETTLE_MS = 5_000;

/** Copy (spec, exact). */
const COPY_PAIR_A_DEVICE = "Pair a device";
const COPY_YOU_VERIFIED = "You (another Mac) · verified by Google";
const COPY_SIGN_IN_GOOGLE = "Sign in with Google";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
/** Plan-chosen: the ceremony page after the pairing's Google round. */
const PAGE_PAIR_VERIFIED = "Google confirmed your account";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const COPY_DEVICE_CONNECTING = "A device is trying to pair…";
const COPY_PERSON_NOT_VERIFIED = "Another person · not verified";

test.describe.configure({ mode: "serial" });
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

type Pairing = { closesAt: number; connecting: boolean; pending: unknown } | null;
type RemoteHost = { on: boolean; hostId: string | null; hostPub: string | null; port: number | null; hostName: string; pairing: Pairing };
type Discovered = { hostId: string; name: string; addresses: string[]; port: number; paired: boolean };

let live: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;

const track = (inst: Instance): Instance => {
  live.push(inst);
  return inst;
};

// ---------------------------------------------------------------- the Mac-name guard

// The owner's Mac must keep its names (2026-12-01: a self-run mDNS responder once made it rename
// itself). Read before the first test; checked after every test's teardown and once at the end.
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
  stopDnsSd();
  await new Promise((r) => setTimeout(r, NAMES_SETTLE_MS));
  const after = macNames();
  nameChecks.push({ test: info.title, before: namesBefore, after });
  if (JSON.stringify(after) !== JSON.stringify(namesBefore)) renamed = true;
  expect(after, "this Mac's ComputerName / LocalHostName changed during the test").toEqual(namesBefore);
});
test.afterAll(async () => {
  const final = macNames();
  evidence("phase-14-pairing-mac-names", { before: namesBefore, perTest: nameChecks, final, unchanged: JSON.stringify(final) === JSON.stringify(namesBefore) });
  writeReport();
  expect(final, "this Mac's names changed by the end of the spec").toEqual(namesBefore);
});

// ---------------------------------------------------------------- the rig

const testType = (): string => `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;

/** The fake issuer and the capture browser, once per test. */
const startAuth = async (): Promise<void> => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
};

/** An instance on loopback, browsing/advertising `type`, signing in through the fake issuer. */
const launch = async (name: InstanceName, type: string, extra: Record<string, string> = {}): Promise<Instance> =>
  track(
    await launchInstance(name, {
      env: {
        AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
        AFTERMATH_TEST_BONJOUR_TYPE: type,
        AFTERMATH_TEST_OIDC_DISCOVERY: issuer!.discoveryUrl,
        AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
        ...extra,
      },
    }),
  );

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

/** Settings → Sign-in, a fake client saved (the first by default), then a full Google sign-in as the owner. */
const signInOwner = async (inst: Instance, client: { clientId: string; clientSecret: string } = FAKE_CLIENT): Promise<void> => {
  const panel = await openSettings(inst.page);
  const section = panel.getByTestId("settings-sign-in");
  await section.getByTestId("google-client-id").fill(client.clientId);
  await section.getByTestId("google-client-secret").fill(client.clientSecret);
  await section.getByTestId("google-client-save").click();
  await expect(section.getByTestId("sign-in-google")).toHaveText(COPY_SIGN_IN_GOOGLE, { timeout: UI_MS });
  const before = (await capturedUrls(inst)).length;
  await section.getByTestId("sign-in-google").click();
  await expect.poll(() => capturedUrls(inst).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(before);
  issuer!.setNextLogin("owner");
  const page = await browser!.follow((await capturedUrls(inst)).at(-1)!);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await page.close();
  const owner = FAKE_ACCOUNTS.owner;
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${owner.name} · ${owner.email}`, { timeout: UI_MS });
};

const remoteHost = async (page: Page, until: (h: RemoteHost) => boolean = () => true, ms = UI_MS): Promise<RemoteHost> => {
  const values = (await streamValues(page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => until(x as RemoteHost)), ms })) as RemoteHost[];
  const hit = [...values].reverse().find(until);
  if (hit === undefined) throw new Error(`WatchRemoteHost never matched: ${JSON.stringify(values.at(-1))}`);
  return hit;
};

const remoteSection = async (page: Page): Promise<Locator> => {
  const panel = await openSettings(page);
  const section = panel.getByTestId("settings-remote");
  await expect(section).toBeVisible({ timeout: UI_MS });
  return section;
};

/** Settings → Remote access → On; the host as the server reports it (advert registered). */
const turnOn = async (inst: Instance): Promise<RemoteHost & { hostId: string; hostPub: string; port: number }> => {
  const section = await remoteSection(inst.page);
  const toggle = section.getByTestId("remote-access-switch");
  await expect(toggle).toBeEnabled({ timeout: UI_MS });
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", "true", { timeout: UI_MS });
  const host = await remoteHost(inst.page, (h) => h.on);
  return host as RemoteHost & { hostId: string; hostPub: string; port: number };
};

/** A: Settings → Remote access → `Pair a device`; the window as the server reports it. */
const openWindow = async (a: Instance): Promise<{ closesAt: number; openedAt: number }> => {
  const section = await remoteSection(a.page);
  const open = section.getByTestId("remote-pair-open");
  await expect(open).toHaveText(COPY_PAIR_A_DEVICE, { timeout: UI_MS });
  const openedAt = Date.now();
  await open.click();
  await expect(section.getByTestId("remote-pairing-window")).toBeVisible({ timeout: UI_MS });
  const host = await remoteHost(a.page, (h) => h.pairing !== null);
  return { closesAt: host.pairing!.closesAt, openedAt };
};

/** B: Settings → Other Macs → the Connect dialog. */
const connectDialog = async (inst: Instance): Promise<Locator> => {
  const panel = await openSettings(inst.page);
  const section = panel.getByTestId("settings-paired-hosts");
  await expect(section).toBeVisible({ timeout: UI_MS });
  await section.getByTestId("remote-add-mac").click();
  const dialog = inst.page.getByTestId("connect-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  return dialog;
};

/**
 * The whole owner pairing, from A's open window to Approve. `pick` chooses A in B's Connect dialog
 * (the discovered row or the typed address). Returns both codes and what each side showed.
 */
const pairOwnerMac = async (
  t: string,
  a: Instance,
  b: Instance,
  host: RemoteHost & { hostId: string; port: number },
  pick: "discovered" | "address",
  opts: { expectRevoked?: boolean } = {},
): Promise<{ codeA: string; codeB: string; who: string; account: string; device: string; projects: number; windowAfter: Pairing }> => {
  await openWindow(a);
  await screenshot(a.page, t, "a-window-open");
  const dialog = await connectDialog(b);
  const urlsBefore = (await capturedUrls(b)).length;
  if (pick === "discovered") {
    const row = dialog.locator(`[data-testid="discovered-host"][data-host-id="${host.hostId}"]`);
    await expect(row).toBeVisible({ timeout: DISCOVERY_MS + UI_MS });
    await screenshot(b.page, t, "b-discovered");
    await row.click();
  } else {
    await dialog.getByTestId("connect-address").fill(`127.0.0.1:${host.port}`);
    await screenshot(b.page, t, "b-address-typed");
    await dialog.getByTestId("connect-address-go").click();
  }
  // B's fresh, nonce-bound ID token: a browser round through the capture browser.
  await expect.poll(() => capturedUrls(b).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(urlsBefore);
  const screen = b.page.getByTestId("pairing-screen");
  await expect(screen).toHaveAttribute("data-phase", "browser", { timeout: UI_MS });
  await screenshot(b.page, t, "b-signing-in");
  issuer!.setNextLogin("owner");
  const round = await browser!.follow((await capturedUrls(b)).at(-1)!);
  await expect(round.getByTestId("auth-result")).toHaveText(PAGE_PAIR_VERIFIED, { timeout: UI_MS });
  await round.close();

  // Both screens show the same 6 digits.
  await expect(screen).toHaveAttribute("data-phase", "code", { timeout: UI_MS });
  await expect(screen.getByTestId("pairing-confirm-on")).toHaveText(`Confirm on ${host.hostName}`);
  const codeB = (await screen.getByTestId("pairing-code").textContent())?.replace(/\s/g, "") ?? "";
  expect(codeB).toMatch(CODE);
  await expect(screen.getByTestId("pairing-mismatch")).toHaveText("Codes don't match");
  await screenshot(b.page, t, "b-code");

  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  const codeA = (await prompt.getByTestId("pairing-prompt-code").textContent())?.replace(/\s/g, "") ?? "";
  expect(codeA).toBe(codeB);
  const who = (await prompt.getByTestId("pairing-prompt-who").textContent()) ?? "";
  const account = (await prompt.getByTestId("pairing-prompt-account").textContent()) ?? "";
  const device = (await prompt.getByTestId("pairing-prompt-device").textContent()) ?? "";
  const projects = await prompt.getByTestId("pairing-prompt-project").count();
  expect(who).toBe(COPY_YOU_VERIFIED);
  expect(account).toBe(`${FAKE_ACCOUNTS.owner.name} · ${FAKE_ACCOUNTS.owner.email}`);
  expect(device).toBe(macNames().computerName);
  expect(projects).toBe(0);
  await expect(prompt.getByTestId("pairing-prompt-projects")).toHaveCount(0);
  await expect(prompt.getByTestId("pairing-prompt-revoked")).toHaveCount(opts.expectRevoked === true ? 1 : 0);
  await screenshot(a.page, t, "a-prompt");

  await prompt.getByTestId("pairing-prompt-approve").click();
  await expect(screen).toHaveAttribute("data-phase", "paired", { timeout: UI_MS });
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  await screenshot(b.page, t, "b-paired");
  // The window closed after one approval.
  const after = await remoteHost(a.page, (h) => h.pairing === null);
  return { codeA, codeB, who, account, device, projects, windowAfter: after.pairing };
};

type Row = Record<string, unknown>;
const query = (dbFile: string, sql: string, ...params: (string | number)[]): Row[] => {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Row[];
  } finally {
    db.close();
  }
};

/** A 401 that says nothing: no body and only framing headers. */
const expectBare401 = (label: string, a: RawAnswer): void => {
  expect(a.status, label).toBe(HTTP_UNAUTHORIZED);
  expect(a.body.length, `${label}: body`).toBe(0);
  expect(Object.keys(a.headers).filter((h) => !FRAMING_HEADERS.has(h)), `${label}: reason headers`).toEqual([]);
};

/**
 * B's device key for its pairing with `hostId`, opened the way B's server opens it: the Keychain
 * stand-in holds the data key (base64), and `paired_hosts.device_key_sealed` is
 * `v1.<iv>.<ciphertext>.<tag>` (AES-256-GCM, base64url) over the key's pkcs8 DER.
 */
const deviceKeyOf = (b: Instance, hostId: string): { deviceId: string; deviceKey: KeyObject } => {
  const [row] = query(join(b.dataDir, DB_FILE), `SELECT device_id AS deviceId, device_key_sealed AS sealed FROM paired_hosts WHERE host_id = ?`, hostId);
  if (row === undefined) throw new Error("B has no paired_hosts row");
  const dataKey = Buffer.from(openStandIn(join(b.keychainDir, STAND_IN_KEY_FILE), join(b.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE)), "base64");
  const [version, iv, ct, tag] = String(row.sealed).split(".");
  expect(version).toBe("v1");
  const decipher = createDecipheriv("aes-256-gcm", dataKey, Buffer.from(iv!, "base64url"));
  decipher.setAuthTag(Buffer.from(tag!, "base64url"));
  const der = Buffer.concat([decipher.update(Buffer.from(ct!, "base64url")), decipher.final()]);
  return { deviceId: String(row.deviceId), deviceKey: createPrivateKey({ key: der, format: "der", type: "pkcs8" }) };
};

const waitFor = async (check: () => Promise<boolean>, ms: number): Promise<number | null> => {
  const started = Date.now();
  while (Date.now() - started <= ms) {
    if (await check()) return Date.now() - started;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return null;
};

// ---------------------------------------------------------------- tests

test("discovery-lists-host", async () => {
  const t = "discovery-lists-host";
  await startAuth();
  const type = testType();
  const a = await launch("A", type);
  const b = await launch("B", type);
  const c = await launch("C", type);
  await signInOwner(a);
  const dialogs = [await connectDialog(b), await connectDialog(c)];
  await screenshot(b.page, t, "b-before");
  const host = await turnOn(a);
  const onAt = Date.now();
  const rowOf = (d: Locator) => d.locator(`[data-testid="discovered-host"][data-host-id="${host.hostId}"]`);
  const seenMs = await Promise.all(
    dialogs.map((d) => waitFor(async () => (await rowOf(d).count()) === 1 && (await rowOf(d).isVisible()), DISCOVERY_MS).then((ms) => (ms === null ? null : Date.now() - onAt))),
  );
  await screenshot(b.page, t, "b-lists-a");
  await screenshot(c.page, t, "c-lists-a");
  const names = await Promise.all(dialogs.map((d) => rowOf(d).getByTestId("discovered-host-name").textContent()));
  const discoveredB = (await streamValues(b.page, "WatchDiscoveredHosts", {}, { until: (v) => (v.at(-1) as Discovered[] | undefined)?.some((h) => h.hostId === host.hostId) === true, ms: UI_MS })).at(-1) as Discovered[];
  evidence(t, { hostId: host.hostId, hostName: host.hostName, port: host.port, seenMs: { B: seenMs[0], C: seenMs[1] }, names, discoveredB });
  expect(seenMs[0], "B lists A within 3 s").not.toBeNull();
  expect(seenMs[1], "C lists A within 3 s").not.toBeNull();
  expect(seenMs.every((ms) => ms !== null && ms <= DISCOVERY_MS)).toBe(true);
  expect(names).toEqual([host.hostName, host.hostName]);
  const entry = discoveredB.find((h) => h.hostId === host.hostId);
  expect(entry).toMatchObject({ hostId: host.hostId, name: host.hostName, port: host.port, paired: false });
  expect(entry!.addresses.length).toBeGreaterThan(0);
});

test("discovery-manual-address", async () => {
  const t = "discovery-manual-address";
  await startAuth();
  const type = testType();
  const a = await launch("A", type);
  // B browses a type nobody advertises: discovery sees nothing, the typed address must do.
  const b = await launch("B", testType());
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  const dialog = await connectDialog(b);
  await new Promise((r) => setTimeout(r, DISCOVERY_MS));
  await expect(dialog.getByTestId("discovered-host")).toHaveCount(0);
  await expect(dialog.getByTestId("connect-discovered-empty")).toBeVisible();
  await screenshot(b.page, t, "b-nothing-discovered");
  await dialog.getByTestId("connect-close").click();
  const result = await pairOwnerMac(t, a, b, host, "address");
  const listed = await rawRpc(b.page, "ListPairedHosts", {});
  evidence(t, { address: `127.0.0.1:${host.port}`, codes: { A: result.codeA, B: result.codeB }, listed });
  expect(listed).toEqual({ ok: true, value: [{ hostId: host.hostId, name: host.hostName, pairedAs: "owner" }] });
});

test("pairing-owner-mac", async () => {
  const t = "pairing-owner-mac";
  await startAuth();
  const type = testType();
  const a = await launch("A", type);
  const b = await launch("B", type);
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  const result = await pairOwnerMac(t, a, b, host, "discovered");
  expect(result.windowAfter).toBeNull();

  // B lists A as paired.
  await b.page.getByTestId("connect-close").click();
  const paired = b.page.locator(`[data-testid="paired-host-row"][data-host-id="${host.hostId}"]`);
  await expect(paired).toBeVisible({ timeout: UI_MS });
  await expect(paired.getByTestId("paired-host-name")).toHaveText(host.hostName);
  await screenshot(b.page, t, "b-paired-list");
  const listed = await rawRpc(b.page, "ListPairedHosts", {});
  expect(listed).toEqual({ ok: true, value: [{ hostId: host.hostId, name: host.hostName, pairedAs: "owner" }] });

  // The rows: A's account and device, B's pinned host.
  const devices = query(
    join(a.dataDir, DB_FILE),
    `SELECT d.id AS deviceId, d.name AS deviceName, d.device_pub AS devicePub, d.revoked_at AS revokedAt,
       a.kind AS kind, a.name AS accountName, a.email AS email, a.google_sub AS googleSub, a.verified AS verified
     FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id`,
  );
  const hosts = query(
    join(b.dataDir, DB_FILE),
    `SELECT host_id AS hostId, name, host_pub AS hostPub, device_id AS deviceId, last_addresses AS lastAddresses, paired_as AS pairedAs,
       substr(device_key_sealed, 1, 3) AS sealedPrefix FROM paired_hosts`,
  );
  const audit = query(join(a.dataDir, DB_FILE), `SELECT event, account_id AS accountId, device_id AS deviceId, detail FROM remote_audit ORDER BY id`);
  expect(devices).toHaveLength(1);
  expect(devices[0]).toMatchObject({
    deviceName: macNames().computerName,
    revokedAt: null,
    kind: "owner",
    accountName: FAKE_ACCOUNTS.owner.name,
    email: FAKE_ACCOUNTS.owner.email,
    googleSub: FAKE_ACCOUNTS.owner.sub,
    verified: 1,
  });
  expect(hosts).toHaveLength(1);
  expect(hosts[0]).toMatchObject({ hostId: host.hostId, name: host.hostName, hostPub: host.hostPub, deviceId: devices[0]!.deviceId, pairedAs: "owner", sealedPrefix: "v1." });
  expect(JSON.parse(String(hosts[0]!.lastAddresses))).toContain("127.0.0.1");
  expect(audit.some((r) => r.event === "pair" && r.deviceId === devices[0]!.deviceId)).toBe(true);

  // No ID token anywhere on either Mac.
  const idTokens = issuer!.lastIdTokens();
  const hits = { A: scanForSecrets(a, idTokens), B: scanForSecrets(b, idTokens) };
  evidence(t, {
    codes: { A: result.codeA, B: result.codeB, equal: result.codeA === result.codeB },
    prompt: { who: result.who, account: result.account, device: result.device, projects: result.projects },
    windowAfterApprove: result.windowAfter,
    devices: devices.map((d) => ({ ...d, devicePub: "<pub>" })),
    hosts: hosts.map((h) => ({ ...h, hostPub: "<pub>" })),
    audit,
    idTokensSeenByIssuer: idTokens.length,
    secretHits: hits,
  });
  expect(idTokens.length).toBeGreaterThanOrEqual(2);
  expect(hits).toEqual({ A: [], B: [] });
});

test("pairing-seeded-equals-paired", async () => {
  // Earlier phase-14 tests seed `remote_accounts` + `paired_devices` rows instead of pairing. This
  // proves a really paired device and a seeded one get the same answers from the host.
  const t = "pairing-seeded-equals-paired";
  await startAuth();
  const type = testType();
  const a = await launch("A", type);
  const b = await launch("B", testType());
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  await pairOwnerMac(t, a, b, host, "address");
  const paired = deviceKeyOf(b, host.hostId);
  const seededKeys = makeDevice();
  seedPairedDevice(join(a.dataDir, DB_FILE), seededKeys, { name: FAKE_ACCOUNTS.owner.name, kind: "owner" });
  const seeded = { deviceId: seededKeys.deviceId, deviceKey: seededKeys.deviceKey };

  const behaviour = async (device: { deviceId: string; deviceKey: KeyObject }) => {
    const headers = signedHeaders({ ...device, hostId: host.hostId, method: "GET", path: SIGNED_PROBE_PATH });
    const probe = await lanRequest(host.port, SIGNED_PROBE_PATH, { headers });
    const replay = await lanRequest(host.port, SIGNED_PROBE_PATH, { headers });
    const otherHost = await lanRequest(host.port, SIGNED_PROBE_PATH, {
      headers: signedHeaders({ ...device, hostId: `x${host.hostId.slice(1)}`, method: "GET", path: SIGNED_PROBE_PATH }),
    });
    const session = await remoteSession({ port: host.port, hostId: host.hostId, device });
    try {
      const self = (await session.stream("WatchRemoteSelf", {}).waitFor((v) => v.length > 0))[0] as { type: string; isOwner: boolean; grants: string[] };
      const info = await session.call("GetAppInfo", {});
      const hostOnly = await session.call("WatchRemoteHost", {});
      return {
        probe: probe.status,
        replay: replay.status,
        otherHost: otherHost.status,
        self: { type: self.type, isOwner: self.isOwner, grants: self.grants },
        appInfo: info.ok,
        hostOnly: hostOnly.ok ? "ok" : hostOnly.tag,
        bare401: [replay, otherHost].every((r) => r.body.length === 0),
      };
    } finally {
      session.close();
    }
  };
  const fromPaired = await behaviour(paired);
  const fromSeeded = await behaviour(seeded);
  evidence(t, { paired: fromPaired, seeded: fromSeeded });
  expect(fromPaired.probe).toBe(HTTP_NOT_FOUND);
  expect(fromPaired.replay).toBe(HTTP_UNAUTHORIZED);
  expect(fromPaired.self.isOwner).toBe(true);
  expect(fromPaired).toEqual(fromSeeded);
});

test("pairing-window-expires", async () => {
  const t = "pairing-window-expires";
  await startAuth();
  const a = await launch("A", testType(), { AFTERMATH_TEST_PAIRING_WINDOW_MS: String(SHORT_WINDOW_MS) });
  await signInOwner(a);
  const host = await turnOn(a);
  // Outside the window `/pair` is like any unsigned route.
  const before = await lanUpgrade(host.port, PAIR_PATH);
  expectBare401("before the window", before);
  const { closesAt, openedAt } = await openWindow(a);
  const during = await lanUpgrade(host.port, PAIR_PATH);
  expect(during.status).toBe(HTTP_SWITCHING);
  // A peer that holds the slot without a code shows as "A device is trying to pair…" (review M3).
  const holder = new WebSocket(`ws://127.0.0.1:${host.port}${PAIR_PATH}`);
  await new Promise<void>((resolve, reject) => {
    holder.once("open", () => resolve());
    holder.once("error", reject);
  });
  const section0 = await remoteSection(a.page);
  await expect(section0.getByTestId("remote-pairing-connecting")).toHaveText(COPY_DEVICE_CONNECTING, { timeout: UI_MS });
  const held = await remoteHost(a.page, (h) => h.pairing?.connecting === true);
  await screenshot(a.page, t, "open");
  holder.close();
  const closed = await remoteHost(a.page, (h) => h.pairing === null, SHORT_WINDOW_MS + WINDOW_CLOSE_SLACK_MS + UI_MS);
  const closedAfterMs = Date.now() - openedAt;
  const section = await remoteSection(a.page);
  await expect(section.getByTestId("remote-pair-open")).toHaveText(COPY_PAIR_A_DEVICE, { timeout: UI_MS });
  await expect(section.getByTestId("remote-pairing-window")).toHaveCount(0);
  await screenshot(a.page, t, "closed");
  const after = await lanUpgrade(host.port, PAIR_PATH);
  const afterGet = await lanRequest(host.port, PAIR_PATH);
  evidence(t, {
    windowMs: SHORT_WINDOW_MS,
    closesInMs: closesAt - openedAt,
    closedAfterMs,
    statuses: { before: before.status, during: during.status, after: after.status, afterGet: afterGet.status },
    pairingAfter: closed.pairing,
    connectingWhileHeld: held.pairing?.connecting ?? null,
  });
  expect(closesAt - openedAt).toBeLessThanOrEqual(SHORT_WINDOW_MS + WINDOW_CLOSE_SLACK_MS);
  expect(closedAfterMs).toBeLessThanOrEqual(SHORT_WINDOW_MS + WINDOW_CLOSE_SLACK_MS + UI_MS);
  expectBare401("after the window", after);
  expectBare401("GET after the window", afterGet);
});

test("pairing-other-client-not-owner", async () => {
  // Review I1: Google's `sub` is the same for every OAuth client. B signs in as the owner through a
  // second client at the same issuer, so its fresh, nonce-bound token carries the owner's `sub` with
  // another `aud`. A (its own client: the first) must say "not verified" and never class it owner.
  const t = "pairing-other-client-not-owner";
  await startAuth();
  const a = await launch("A", testType());
  const b = await launch("B", testType());
  await signInOwner(a);
  await signInOwner(b, FAKE_CLIENT_2);
  const host = await turnOn(a);
  await openWindow(a);
  const dialog = await connectDialog(b);
  const urlsBefore = (await capturedUrls(b)).length;
  await dialog.getByTestId("connect-address").fill(`127.0.0.1:${host.port}`);
  await dialog.getByTestId("connect-address-go").click();
  await expect.poll(() => capturedUrls(b).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(urlsBefore);
  issuer!.setNextLogin("owner");
  const round = await browser!.follow((await capturedUrls(b)).at(-1)!);
  await expect(round.getByTestId("auth-result")).toHaveText(PAGE_PAIR_VERIFIED, { timeout: UI_MS });
  await round.close();
  const screen = b.page.getByTestId("pairing-screen");
  await expect(screen).toHaveAttribute("data-phase", "code", { timeout: UI_MS });
  // The token B sent really carried the owner's `sub` and B's own (second) client as `aud`.
  const token = issuer!.lastIdTokens().at(-1)!;
  const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { sub: string; aud: string | string[] };
  expect(claims.sub).toBe(FAKE_ACCOUNTS.owner.sub);
  expect(claims.aud).toBe(FAKE_CLIENT_2.clientId);
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  await expect(prompt.getByTestId("pairing-prompt-who")).toHaveText(COPY_PERSON_NOT_VERIFIED);
  await expect(prompt.getByTestId("pairing-prompt-projects")).toBeVisible();
  const pending = (await remoteHost(a.page, (h) => (h.pairing?.pending ?? null) !== null)).pairing!.pending as { kind: string; verification: string };
  await screenshot(a.page, t, "a-prompt-not-verified");
  await prompt.getByTestId("pairing-prompt-deny").click();
  await expect(screen).toHaveAttribute("data-phase", "refused", { timeout: UI_MS });
  await expect(b.page.getByTestId("pairing-result")).toHaveAttribute("data-reason", "denied");
  await screenshot(b.page, t, "b-denied");
  const accounts = query(join(a.dataDir, DB_FILE), `SELECT kind FROM remote_accounts`);
  const hosts = query(join(b.dataDir, DB_FILE), `SELECT host_id FROM paired_hosts`);
  evidence(t, { tokenClaims: { sub: "<owner sub>", aud: claims.aud }, pending, accountsOnA: accounts, pairedHostsOnB: hosts.length });
  expect(pending).toMatchObject({ kind: "person", verification: "none" });
  expect(accounts).toEqual([]);
  expect(hosts).toEqual([]);
});

test("pairing-revoked-owner-stays-dead", async () => {
  // Review I2: an approval never clears `revoked_at`. Revoking the owner account (stamping only the
  // account, as Task 10 might) kills its devices; pairing the owner again makes a new account, and
  // the old devices stay dead.
  const t = "pairing-revoked-owner-stays-dead";
  await startAuth();
  const a = await launch("A", testType());
  const b = await launch("B", testType());
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  await pairOwnerMac(t, a, b, host, "address");
  await b.page.getByTestId("connect-close").click();
  const oldDevice = deviceKeyOf(b, host.hostId);
  const probe = (device: { deviceId: string; deviceKey: KeyObject }) =>
    lanRequest(host.port, SIGNED_PROBE_PATH, { headers: signedHeaders({ ...device, hostId: host.hostId, method: "GET", path: SIGNED_PROBE_PATH }) }).then((r) => r.status);
  const oldBefore = await probe(oldDevice);
  const db = new DatabaseSync(join(a.dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(`UPDATE remote_accounts SET revoked_at = ? WHERE kind = 'owner'`).run(new Date().toISOString());
  } finally {
    db.close();
  }
  const oldRevoked = await probe(oldDevice);
  await pairOwnerMac(`${t}-again`, a, b, host, "address", { expectRevoked: true });
  const newDevice = deviceKeyOf(b, host.hostId);
  const newAfter = await probe(newDevice);
  const oldAfter = await probe(oldDevice);
  const accounts = query(
    join(a.dataDir, DB_FILE),
    `SELECT id, kind, google_sub AS googleSub, revoked_at IS NOT NULL AS revoked FROM remote_accounts ORDER BY created_at, rowid`,
  );
  const devices = query(join(a.dataDir, DB_FILE), `SELECT id, account_id AS accountId, revoked_at IS NOT NULL AS revoked FROM paired_devices ORDER BY paired_at, rowid`);
  evidence(t, {
    statuses: { oldBefore, oldAfterRevoke: oldRevoked, newAfterRepair: newAfter, oldAfterRepair: oldAfter },
    accounts: accounts.map((r) => ({ ...r, googleSub: r.googleSub === null ? null : "<owner sub>" })),
    devices,
  });
  expect(oldBefore).toBe(HTTP_NOT_FOUND);
  expect(oldRevoked).toBe(HTTP_UNAUTHORIZED);
  expect(newAfter).toBe(HTTP_NOT_FOUND);
  expect(oldAfter).toBe(HTTP_UNAUTHORIZED);
  expect(newDevice.deviceId).not.toBe(oldDevice.deviceId);
  expect(accounts).toHaveLength(2);
  expect(accounts[0]).toMatchObject({ kind: "owner", googleSub: null, revoked: 1 });
  expect(accounts[1]).toMatchObject({ kind: "owner", googleSub: FAKE_ACCOUNTS.owner.sub, revoked: 0 });
  expect(devices.map((d) => d.accountId)).toEqual([accounts[0]!.id, accounts[1]!.id]);
});

test("pairing-identity-changed-refused", async () => {
  // Review I3: a rogue host on the LAN answers with A's host id and its own key, and "pairs" at once.
  // B already pinned A: it must refuse before sending anything more, and keep A's pin.
  const t = "pairing-identity-changed-refused";
  await startAuth();
  const a = await launch("A", testType());
  const b = await launch("B", testType());
  await signInOwner(a);
  await signInOwner(b);
  const host = await turnOn(a);
  await pairOwnerMac(t, a, b, host, "address");
  await b.page.getByTestId("connect-close").click();
  const pinSql = `SELECT host_id AS hostId, host_pub AS hostPub, device_id AS deviceId, device_key_sealed AS sealed FROM paired_hosts`;
  const pinBefore = query(join(b.dataDir, DB_FILE), pinSql);

  const rogueKey = (generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }) as { x: string }).x;
  const seen: string[] = [];
  const rogue = new WebSocketServer({ host: "127.0.0.1", port: 0, path: PAIR_PATH });
  await new Promise<void>((resolve) => rogue.once("listening", () => resolve()));
  rogue.on("connection", (ws) => {
    ws.on("message", (data) => {
      const m = JSON.parse(data.toString()) as Record<string, unknown>;
      seen.push(Object.keys(m).sort().join(","));
      if (m.v !== undefined) {
        ws.send(JSON.stringify({ hostId: host.hostId, hostPub: rogueKey, hostNonce: randomBytes(32).toString("base64url"), hostName: host.hostName }));
      } else {
        ws.send(JSON.stringify({ paired: true, deviceId: "rogue-device-0001", pairedAs: "owner" }));
      }
    });
  });
  try {
    const roguePort = (rogue.address() as AddressInfo).port;
    const dialog = await connectDialog(b);
    const urlsBefore = (await capturedUrls(b)).length;
    await dialog.getByTestId("connect-address").fill(`127.0.0.1:${roguePort}`);
    await dialog.getByTestId("connect-address-go").click();
    const screen = b.page.getByTestId("pairing-screen");
    await expect(screen).toHaveAttribute("data-phase", "refused", { timeout: UI_MS });
    const result = b.page.getByTestId("pairing-result");
    await expect(result).toHaveAttribute("data-reason", "identity-changed");
    await expect(result).toHaveText(`${host.hostName}'s identity changed — forget it, then pair again`);
    await screenshot(b.page, t, "b-refused");
    const pinAfter = query(join(b.dataDir, DB_FILE), pinSql);
    const browserRounds = (await capturedUrls(b)).length - urlsBefore;
    evidence(t, { rogueSaw: seen, browserRoundsStarted: browserRounds, pinUnchanged: JSON.stringify(pinAfter) === JSON.stringify(pinBefore), pins: pinAfter.length });
    expect(seen).toEqual(["account,appVersion,commit,deviceName,devicePub,v"]);
    expect(browserRounds).toBe(0);
    expect(pinAfter).toEqual(pinBefore);
    expect(pinAfter).toHaveLength(1);
  } finally {
    await new Promise<void>((resolve) => rogue.close(() => resolve()));
  }
});
