// iPhone app M1: pairing a phone.
// The host's Settings → Remote access → "Pair a phone" shows a QR code of a one-time link; a phone
// (played here by Node with a P-256 key, as the Secure Enclave holds) speaks `/pair` v2 to the
// address in that link, both sides show the same 6-digit code, the owner approves, and the phone's
// P-256 signed requests are then accepted.
//
// How this can fail (written before the code):
// - "Pair a phone" opens a plain window (no QR, no link), or the link misses the host id, its key,
//   a reachable `addr:port` or the token;
// - the QR code is not shown, or the text link differs from the one the server published;
// - a phone that scanned the QR (a valid `qrMac`) is shown as another person, or one without it
//   (or with a wrong one) is shown as the owner's ("Your iPhone");
// - the two sides compute different codes (the v2 code binds the key algorithm and both push keys);
// - Approve stores a Mac row (`ed25519`, `mac`) for the phone, no push key, or leaves the window open;
// - the phone's P-256 signature is refused, or a tampered one is accepted.
//
// Each instance runs on its own scratch HOME, data dir and Keychain stand-in, window hidden, signed
// in to an Aftermath account through the fake auth Worker; the host binds loopback and advertises a per-test service type.
import { createDecipheriv, createHash, createHmac, createECDH, type ECDH, generateKeyPairSync, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { rpcCard, streamValues } from "./helpers/board";
import { type MacNames, macNameGuard, macNames, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance, p14, UI_MS } from "./helpers/phase14";
import { ensureOn, openAdvanced, openDeviceMenu } from "./helpers/phase14-pairing";
import { closeSettings, createThread, openSettings, rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { type RemoteExit, remoteSession } from "./helpers/remote-rpc";
import { canonicalRequest, HEADER_DEVICE, HEADER_NONCE, HEADER_SIG, HEADER_TS, hello, hostProofVerifies, lanRequest, signedHeaders } from "./helpers/remote-signer";
import { target } from "./helpers/target";

const { screenshot, record, writeReport } = p14;

/** Spec values (contracts `remote.ts`), restated so a drift fails. */
const PAIR_CONTEXT_V2 = "aftermath-pair-v2";
const PAIR_QR_CONTEXT = "aftermath-pair-v2-qr";
const PHONE_URL_PREFIX = "aftermath://pair?";
const SEP = "\n";
const B64 = "base64url";
const DB_FILE = "aftermath.db";
const SIGNED_PROBE_PATH = "/no-such-route";
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const NAMES_SETTLE_MS = 5_000;
const PHONE_NAME = "E2E iPhone";
/** `CONTRACT_VERSION` (contracts `remote.ts`): 1.1 `GetHostInfo` (iPhone M2), 1.2 `GetNewChatOptions`. */
const CONTRACT = "1.3";
const CLOCK_SLACK_MS = 60_000;
const THREAD_TITLE = "Phone wire";
const TURN_TEXT = "hello from the phone test";

/** Copy (plan-chosen, contracts `PAIRING_COPY`). */
const COPY_SIGN_IN_ACCOUNT = "Sign in";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const COPY_PHONE_WAITING = /^Waiting for your iPhone · closes in \d+:\d{2}$/;
const COPY_PHONE_TITLE = "Pair an iPhone";
const COPY_YOUR_PHONE = "Your iPhone (scanned the code)";
const COPY_NOT_VERIFIED = "not verified";

// In order, one test at a time ("default", not parallel): its tests advertise this Mac over Bonjour
// (dns-sd), and two of its adverts at once could collide and have macOS rename the Mac. Not serial:
// each test tears down its own rig, so one failure must not skip the tests after it. The rename
// guard keeps its baseline, flag and checks in files (`macNameGuard`), so they outlive the worker
// restart a failure causes, and a rename stops the rest of the spec as serial did.
test.describe.configure({ mode: "default" });
const SPEC = "phase-14-phone-pairing";
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

type PhoneHost = {
  on: boolean;
  hostId: string | null;
  hostPub: string | null;
  port: number | null;
  hostName: string;
  pairing: { closesAt: number; pending: { requestId: string; code: string; kind: string; verification: string; deviceKind?: string } | null; phoneUrl?: string } | null;
};

let live: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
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
  stopDnsSd();
  await new Promise((r) => setTimeout(r, NAMES_SETTLE_MS));
  const after = macNames();
  guard().check(info.title, namesBefore, after);
  expect(after, "this Mac's ComputerName / LocalHostName changed during the test").toEqual(namesBefore);
});
test.afterAll(() => {
  writeReport();
});

// ---------------------------------------------------------------- the rig

/** The host: loopback, its own Bonjour type, signed in as the owner through the fake auth Worker. */
const launchHost = async (env: Record<string, string> = {}): Promise<Instance> => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const inst = await launchInstance("A", {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`,
      AFTERMATH_AUTH_URL: issuer.authUrl,
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
      ...env,
    },
  });
  live.push(inst);
  return inst;
};

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

const signInOwner = async (inst: Instance): Promise<void> => {
  const panel = await openSettings(inst.page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await expect(section.getByTestId("sign-in-aftermath")).toHaveText(COPY_SIGN_IN_ACCOUNT, { timeout: UI_MS });
  const before = (await capturedUrls(inst)).length;
  await section.getByTestId("sign-in-aftermath").click();
  await expect.poll(() => capturedUrls(inst).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(before);
  issuer!.setNextLogin("owner");
  const page = await browser!.follow((await capturedUrls(inst)).at(-1)!);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await page.close();
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${FAKE_ACCOUNTS.owner.name} · ${FAKE_ACCOUNTS.owner.email}`, { timeout: UI_MS });
};

const remoteHost = async (page: Page, until: (h: PhoneHost) => boolean): Promise<PhoneHost> => {
  const values = (await streamValues(page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => until(x as PhoneHost)), ms: UI_MS })) as PhoneHost[];
  const hit = [...values].reverse().find(until);
  if (hit === undefined) throw new Error(`WatchRemoteHost never matched: ${JSON.stringify(values.at(-1))}`);
  return hit;
};

const remoteSection = async (page: Page): Promise<Locator> => {
  const panel = await openSettings(page, "remote");
  const section = panel.getByTestId("settings-remote");
  await expect(section).toBeVisible({ timeout: UI_MS });
  return section;
};

/** Signed in, remote access On, then "Pair a phone": the QR and the link the server published. */
const openPhoneWindow = async (t: string, env: Record<string, string> = {}): Promise<{ a: Instance; section: Locator; url: URL; host: PhoneHost }> => {
  const a = await launchHost(env);
  await signInOwner(a);
  const section = await remoteSection(a.page);
  await ensureOn(section);
  await remoteHost(a.page, (h) => h.on);
  await section.getByTestId("remote-add-device").click();
  // The choice opens nothing on the host; the iPhone screen opens its window and shows the code.
  const dialog = a.page.getByTestId("add-device-dialog");
  await expect(dialog).toHaveAttribute("data-path", "choose", { timeout: UI_MS });
  expect((await remoteHost(a.page, () => true)).pairing).toBeNull();
  await dialog.getByTestId("add-device-phone").click();
  await expect(dialog).toHaveAttribute("data-step", "scan", { timeout: UI_MS });
  const host = await remoteHost(a.page, (h) => h.pairing?.phoneUrl !== undefined);
  const qr = dialog.getByTestId("remote-phone-qr");
  await expect(qr).toBeVisible({ timeout: UI_MS });
  await expect(qr).toHaveAttribute("aria-label", COPY_PHONE_TITLE);
  await expect(qr).toHaveAttribute("data-url", host.pairing!.phoneUrl!);
  await expect(dialog.getByTestId("add-device-countdown")).toBeVisible();
  await screenshot(a.page, t, "a-phone-qr");
  // The window stays open with its countdown once the dialog is closed.
  await dialog.getByTestId("add-device-close").click();
  await expect(dialog).toHaveCount(0);
  await expect(section.getByTestId("remote-pairing-window")).toHaveText(COPY_PHONE_WAITING);
  // "Show the code" on that open window shows the same code again.
  await section.getByTestId("remote-pair-show-code").click();
  await expect(dialog).toHaveAttribute("data-step", "scan", { timeout: UI_MS });
  await expect(dialog.getByTestId("remote-phone-qr")).toHaveAttribute("data-url", host.pairing!.phoneUrl!);
  await dialog.getByTestId("add-device-close").click();
  await expect(dialog).toHaveCount(0);
  const raw = host.pairing!.phoneUrl!;
  expect(raw.startsWith(PHONE_URL_PREFIX)).toBe(true);
  return { a, section, url: new URL(raw), host };
};

/** The phone: a P-256 signing key (the Secure Enclave's curve) and a push key-agreement key. */
const makePhone = (): { key: KeyObject; devicePub: string; pushKexPub: string; kex: ECDH } => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const devicePub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, B64), Buffer.from(jwk.y, B64)]).toString(B64);
  const kex = createECDH("prime256v1");
  kex.generateKeys();
  return { key: privateKey, devicePub, pushKexPub: kex.getPublicKey().toString(B64), kex };
};

const qrMac = (token: string, hostId: string, devicePub: string, pushKexPub: string): string =>
  createHmac("sha256", Buffer.from(token, B64)).update([PAIR_QR_CONTEXT, hostId, "p256", devicePub, pushKexPub].join(SEP), "utf8").digest().toString(B64);

const codeV2 = (f: { hostPub: string; devicePub: string; pushKexPub: string; hostPushKexPub: string; hostNonce: string; clientNonce: string }): string => {
  const digest = createHash("sha256")
    .update([PAIR_CONTEXT_V2, "p256", f.hostPub, f.devicePub, f.pushKexPub, f.hostPushKexPub, f.hostNonce, f.clientNonce].join(SEP), "utf8")
    .digest("hex");
  return (BigInt(`0x${digest}`) % 1_000_000n).toString().padStart(6, "0");
};

type Socket = { send: (m: unknown) => void; next: () => Promise<Record<string, unknown>>; close: () => void };
const openSocket = (url: string): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue: Record<string, unknown>[] = [];
    const waiters: ((m: Record<string, unknown>) => void)[] = [];
    ws.on("message", (data) => {
      const m = JSON.parse(String(data)) as Record<string, unknown>;
      const w = waiters.shift();
      if (w !== undefined) w(m);
      else queue.push(m);
    });
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        send: (m) => ws.send(JSON.stringify(m)),
        next: () => new Promise((r) => (queue.length > 0 ? r(queue.shift()!) : waiters.push(r))),
        close: () => ws.close(),
      }),
    );
  });

/** The phone's `/pair` v2 up to the shown code; `mac`: the `qrMac` it sends (undefined: none). */
const phoneReachesCode = async (
  url: URL,
  phone: ReturnType<typeof makePhone>,
  mac: string | undefined,
): Promise<{ socket: Socket; code: string; step2: Record<string, unknown>; clientNonce: string }> => {
  const q = url.searchParams;
  const socket = await openSocket(`ws://${q.get("a")!.split(",")[0]}/pair`);
  const clientNonce = randomBytes(32).toString(B64);
  socket.send({
    v: 2,
    deviceName: PHONE_NAME,
    appVersion: "0.0.0-e2e",
    deviceKind: "phone",
    devicePubAlg: "p256",
    devicePub: phone.devicePub,
    pushKexPub: phone.pushKexPub,
    commit: createHash("sha256").update(clientNonce, "utf8").digest().toString(B64),
    ...(mac === undefined ? {} : { qrMac: mac }),
  });
  const step2 = await socket.next();
  expect(step2.hostId).toBe(q.get("h"));
  expect(step2.hostPub).toBe(q.get("k"));
  expect(typeof step2.hostPushKexPub).toBe("string");
  socket.send({ clientNonce });
  const code = codeV2({
    hostPub: q.get("k")!,
    devicePub: phone.devicePub,
    pushKexPub: phone.pushKexPub,
    hostPushKexPub: step2.hostPushKexPub as string,
    hostNonce: step2.hostNonce as string,
    clientNonce,
  });
  return { socket, code, step2, clientNonce };
};

const signedProbe = (port: number, hostId: string, deviceId: string, key: KeyObject, tamper = false) => {
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString(B64);
  const sig = sign("sha256", canonicalRequest({ hostId, method: "GET", pathAndQuery: SIGNED_PROBE_PATH, ts, nonce }), { key, dsaEncoding: "ieee-p1363" });
  if (tamper) sig[7] = sig[7]! ^ 1;
  return lanRequest(port, SIGNED_PROBE_PATH, { headers: { [HEADER_DEVICE]: deviceId, [HEADER_TS]: ts, [HEADER_NONCE]: nonce, [HEADER_SIG]: sig.toString(B64) } });
};

const query = (dbFile: string, sql: string, ...params: string[]): Record<string, unknown>[] => {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  } finally {
    db.close();
  }
};

// ---------------------------------------------------------------- tests

const COPY_WANTS = `${PHONE_NAME} wants to connect`;

test("phone-pairing-qr-owner", async () => {
  const t = "phone-pairing-qr-owner";
  const { a, url, host } = await openPhoneWindow(t);
  const q = url.searchParams;
  expect(q.get("v")).toBe("2");
  expect(q.get("h")).toBe(host.hostId);
  expect(q.get("k")).toBe(host.hostPub);
  expect(q.get("a")!.split(",")).toContain(`127.0.0.1:${host.port}`);
  expect(Buffer.from(q.get("t")!, B64)).toHaveLength(16);

  const phone = makePhone();
  const { socket, code } = await phoneReachesCode(url, phone, qrMac(q.get("t")!, q.get("h")!, phone.devicePub, phone.pushKexPub));

  // The owner's prompt: their own account, "iPhone", the phone's name, "Your iPhone", the same code.
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  await expect(prompt.getByTestId("pairing-prompt-who")).toHaveText(`${FAKE_ACCOUNTS.owner.email} · ${COPY_YOUR_PHONE}`);
  await expect(prompt).toHaveAttribute("data-verification", "qr");
  await expect(prompt.getByTestId("pairing-prompt-device")).toHaveText(COPY_WANTS);
  await expect(prompt.getByTestId("pairing-prompt-code")).toHaveText(new RegExp(`^\\s*${code.split("").join("\\s*")}\\s*$`));
  await expect(prompt.getByTestId("pairing-prompt-projects")).toHaveCount(0);
  const approve = prompt.getByTestId("pairing-prompt-approve");
  await expect(approve).toBeDisabled();
  await screenshot(a.page, t, "a-prompt-phone");

  // The phone's "Codes match", then the owner's Approve.
  socket.send({ confirm: "match" });
  await expect(approve).toBeEnabled({ timeout: UI_MS });
  await approve.click();
  const paired = await socket.next();
  expect(paired).toMatchObject({ paired: true, pairedAs: "owner" });
  socket.close();
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  await remoteHost(a.page, (h) => h.pairing === null);
  const deviceId = paired.deviceId as string;

  // Stored as a phone with a P-256 key and a sealed push key, on the owner's account.
  const db = join(a.dataDir, DB_FILE);
  expect(
    query(db, `SELECT d.key_alg AS keyAlg, d.device_kind AS kind, a.kind AS accountKind FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id WHERE d.id = ?`, deviceId),
  ).toEqual([{ keyAlg: "p256", kind: "phone", accountKind: "owner" }]);
  expect(query(db, `SELECT device_id AS id FROM device_push_keys WHERE device_id = ?`, deviceId)).toHaveLength(1);

  // Its P-256 signature passes the guard (an unknown route answers 404); tampered or another key: 401.
  expect((await signedProbe(host.port!, host.hostId!, deviceId, phone.key)).status).toBe(HTTP_NOT_FOUND);
  expect((await signedProbe(host.port!, host.hostId!, deviceId, phone.key, true)).status).toBe(HTTP_UNAUTHORIZED);
  expect((await signedProbe(host.port!, host.hostId!, deviceId, makePhone().key)).status).toBe(HTTP_UNAUTHORIZED);
});

test("ui14-phone-guided-flow", async () => {
  // Remote access › Add a device › iPhone: the code beside what to do on the iPhone, then the code to
  // compare, then connected. The host's prompt says which device asks and whose it is; the paired
  // phone is listed with when it was last seen and Remove. Every theme screenshotted.
  const t = "ui14-phone-guided-flow";
  const a = await launchHost();
  await signInOwner(a);
  const section = await remoteSection(a.page);
  await ensureOn(section);
  await remoteHost(a.page, (h) => h.on);

  await section.getByTestId("remote-add-device").click();
  const dialog = a.page.getByTestId("add-device-dialog");
  await expect(dialog).toHaveAttribute("data-path", "choose", { timeout: UI_MS });
  for (const theme of DS_THEMES) {
    await applyTheme(a.page, theme);
    await screenshot(a.page, t, `choose-${theme.id}`);
  }
  await applyTheme(a.page, DS_THEMES[0]);
  await dialog.getByTestId("add-device-phone").click();
  await expect(dialog).toHaveAttribute("data-step", "scan", { timeout: UI_MS });
  const host = await remoteHost(a.page, (h) => h.pairing?.phoneUrl !== undefined);
  await expect(dialog.getByTestId("remote-phone-qr")).toHaveAttribute("data-url", host.pairing!.phoneUrl!);
  await expect(dialog.getByTestId("add-device-countdown")).toHaveText(/\d:\d\d/);
  for (const theme of DS_THEMES) {
    await applyTheme(a.page, theme);
    await screenshot(a.page, t, `scan-${theme.id}`);
  }
  await applyTheme(a.page, DS_THEMES[0]);

  // The window closes before any phone scanned (its countdown ran out; here closed on the host):
  // the scan step says the code expired and offers Try again, which opens a fresh window and QR.
  await rpcValue(a.page, "ClosePairingWindow", {});
  const notPaired = dialog.getByTestId("add-device-not-paired");
  await expect(notPaired).toHaveAttribute("data-reason", "expired", { timeout: UI_MS });
  await expect(dialog.getByTestId("remote-phone-qr")).toHaveCount(0);
  await expect(dialog.getByTestId("add-device-countdown")).toHaveCount(0);
  await screenshot(a.page, t, "scan-expired");
  await dialog.getByTestId("add-device-retry").click();
  const reopened = await remoteHost(a.page, (h) => h.pairing?.phoneUrl !== undefined && h.pairing.phoneUrl !== host.pairing!.phoneUrl);
  await expect(notPaired).toHaveCount(0, { timeout: UI_MS });
  await expect(dialog.getByTestId("remote-phone-qr")).toHaveAttribute("data-url", reopened.pairing!.phoneUrl!);

  const url = new URL(reopened.pairing!.phoneUrl!);
  const q = url.searchParams;
  const phone = makePhone();
  const { socket, code } = await phoneReachesCode(url, phone, qrMac(q.get("t")!, q.get("h")!, phone.devicePub, phone.pushKexPub));
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  await expect(prompt.getByTestId("pairing-prompt-device")).toHaveText(COPY_WANTS);
  // Behind the prompt, the dialog is at the same step with the same code.
  await expect(dialog).toHaveAttribute("data-step", "confirm", { timeout: UI_MS });
  await expect(dialog.getByTestId("add-device-code")).toHaveText(new RegExp(`^\\s*${code.split("").join("\\s*")}\\s*$`));
  for (const theme of DS_THEMES) {
    await applyTheme(a.page, theme);
    await screenshot(a.page, t, `prompt-${theme.id}`);
  }
  await applyTheme(a.page, DS_THEMES[0]);
  socket.send({ confirm: "match" });
  const approve = prompt.getByTestId("pairing-prompt-approve");
  await expect(approve).toBeEnabled({ timeout: UI_MS });
  await approve.click();
  expect(await socket.next()).toMatchObject({ paired: true, pairedAs: "owner" });
  socket.close();
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  await expect(dialog).toHaveAttribute("data-step", "done", { timeout: UI_MS });
  await expect(dialog.getByTestId("add-device-done")).toBeVisible();
  await screenshot(a.page, t, "done");
  await dialog.getByTestId("add-device-close").click();
  await expect(dialog).toHaveCount(0);

  // The paired phone: its phone icon, last seen, Remove.
  const row = section.getByTestId("remote-device").filter({ hasText: PHONE_NAME });
  await expect(row).toBeVisible({ timeout: UI_MS });
  await expect(row.getByTestId("remote-device-last-seen")).toBeVisible();
  const rowMenu = await openDeviceMenu(row);
  await expect(rowMenu.getByTestId("remote-device-revoke")).toHaveText("Remove");
  await a.page.keyboard.press("Escape");
  await screenshot(a.page, t, "paired-list");
});

test("ui14-phone-busy-while-a-mac-window-is-open", async () => {
  // UI 14 review: Add a device › Phone never replaces a window another device is pairing through.
  // While "Pair a device" (a Mac's window) is open, the phone path says another device is pairing,
  // offers Stop, and opens its own window (with its QR) only after that one is stopped.
  const t = "ui14-phone-busy-while-a-mac-window-is-open";
  const a = await launchHost();
  await signInOwner(a);
  const section = await remoteSection(a.page);
  await ensureOn(section);
  await remoteHost(a.page, (h) => h.on);
  await section.getByTestId("remote-pair-open").click();
  const macWindow = await remoteHost(a.page, (h) => h.pairing !== null);
  expect(macWindow.pairing!.phoneUrl).toBeUndefined();

  await section.getByTestId("remote-add-device").click();
  const dialog = a.page.getByTestId("add-device-dialog");
  await dialog.getByTestId("add-device-phone").click();
  const busy = dialog.getByTestId("add-device-phone-busy");
  await expect(busy).toBeVisible({ timeout: UI_MS });
  await expect(busy).toContainText("Another device is pairing");
  // No request is waiting, so only Stop is offered; the Mac's window is still the open one.
  await expect(dialog.getByTestId("add-device-busy-review")).toHaveCount(0);
  await expect(dialog.getByTestId("remote-phone-qr")).toHaveCount(0);
  const still = await remoteHost(a.page, (h) => h.pairing !== null);
  expect(still.pairing!.phoneUrl).toBeUndefined();
  expect(still.pairing!.closesAt).toBe(macWindow.pairing!.closesAt);
  await screenshot(a.page, t, "busy");

  // Stop: the Mac's window closes, then the phone's opens with its QR.
  await dialog.getByTestId("add-device-busy-stop").click();
  const phoneWindow = await remoteHost(a.page, (h) => h.pairing?.phoneUrl !== undefined);
  await expect(busy).toHaveCount(0, { timeout: UI_MS });
  await expect(dialog).toHaveAttribute("data-step", "scan", { timeout: UI_MS });
  await expect(dialog.getByTestId("remote-phone-qr")).toHaveAttribute("data-url", phoneWindow.pairing!.phoneUrl!);
  await screenshot(a.page, t, "phone-window-after-stop");
});

/** QR scanned, codes match, the owner approves: the phone's device id. */
const pairOwnerPhone = async (a: Instance, url: URL, phone: ReturnType<typeof makePhone>): Promise<string> => {
  const q = url.searchParams;
  const { socket } = await phoneReachesCode(url, phone, qrMac(q.get("t")!, q.get("h")!, phone.devicePub, phone.pushKexPub));
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  socket.send({ confirm: "match" });
  const approve = prompt.getByTestId("pairing-prompt-approve");
  await expect(approve).toBeEnabled({ timeout: UI_MS });
  await approve.click();
  const paired = await socket.next();
  expect(paired).toMatchObject({ paired: true, pairedAs: "owner" });
  socket.close();
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  return paired.deviceId as string;
};

type WireEvent = { threadId: string; seq: number; turnId: string; body: { type: string; text?: string } };

type DeltaBody = Record<string, unknown>;
const DELTA_TYPES = new Set(["text-delta", "reasoning-delta"]);
const isDelta = (b: DeltaBody): boolean => DELTA_TYPES.has(String(b.type));
/** Two adjacent stored deltas the replay merges into one event (server `compactHistory`; these texts stay far below its cap). */
const sameRun = (a: { turnId: string; body: DeltaBody }, b: { turnId: string; body: DeltaBody }): boolean =>
  isDelta(a.body) && isDelta(b.body) && a.turnId === b.turnId && a.body.type === b.body.type && a.body.partId === b.body.partId && a.body.parentToolCallId === b.body.parentToolCallId;
/**
 * The seqs a `SubscribeThread` replay of `rows` sends: replay compaction merges each run of adjacent
 * deltas into one event carrying the run's LAST seq (stored rows unchanged), so a client's lastSeq
 * stays exact. A merged delta's earlier seqs are not on the wire; that is not a gap.
 */
const replaySeqs = (rows: readonly { seq: number; turnId: string; body: DeltaBody }[]): number[] =>
  rows.filter((row, i) => rows[i + 1] === undefined || !sameRun(row, rows[i + 1]!)).map((row) => row.seq);
/** Every delta's text in order: merging must neither drop nor repeat any. */
const deltaText = (rows: readonly { body: DeltaBody }[]): string =>
  rows.map((r) => (isDelta(r.body) && typeof r.body.text === "string" ? r.body.text : "")).join("");
type WireWorkspace = { projects: { project: { id: string; name: string }; threads: { id: string; title: string; status: string; updatedAt: string }[] }[] };

// iPhone M2 (spec §3, §7.2): what the app's AftermathKit does once paired, over the same wire. `/hello`
// carries the contract (1.2) and a `Date` the phone takes its clock offset from; the P-256 signed `/rpc`
// upgrade is accepted; `GetHostInfo` re-checks the contract and names the host; `WatchWorkspace` lists
// the owner's thread; `SubscribeThread` replays its events and resumes after a seq without repeats.
// How this can fail: `GetHostInfo` missing from the access table (refused or a boot failure), a contract
// other than the one `/hello` says, a P-256 upgrade refused, a resume that repeats or skips events.
test("phone-app-rpc-wire", async () => {
  const t = "phone-app-rpc-wire";
  const { a, url, host } = await openPhoneWindow(t);
  const phone = makePhone();
  const deviceId = await pairOwnerPhone(a, url, phone);
  const port = host.port!;
  const hostId = host.hostId!;

  // /hello: the proof, the contract hint and the host's clock.
  const challenge = randomBytes(16).toString(B64);
  const hi = await hello(port, challenge);
  expect(hi.status).toBe(200);
  const helloJson = hi.json as { hostId?: string; sig?: string; contract?: string };
  expect(helloJson.hostId).toBe(hostId);
  expect(hostProofVerifies(host.hostPub!, hostId, challenge, helloJson.sig!)).toBe(true);
  expect(helloJson.contract).toBe(CONTRACT);
  const hostDate = Date.parse(String(hi.headers.date));
  expect(Math.abs(hostDate - Date.now())).toBeLessThan(CLOCK_SLACK_MS);

  // The signed upgrade with the phone's P-256 key, then GetHostInfo over it.
  const session = await remoteSession({ port, hostId, device: { deviceId, deviceKey: phone.key } });
  try {
    const info = await session.call("GetHostInfo", {});
    expect(info.ok).toBe(true);
    const value = (info as { value: { contract: string; hostName: string } }).value;
    expect(value.contract).toBe(CONTRACT);
    expect(value.hostName.length).toBeGreaterThan(0);
    expect(value.hostName).toBe((await remoteHost(a.page, (h) => h.on)).hostName);
    expect((await session.call("GetHostRoutes", {})).ok).toBe(true);

    // The owner's thread with one finished turn, then the phone's Threads list shows it.
    const first = session.stream("WatchWorkspace", {});
    const ws1 = (await first.waitFor((v) => v.length > 0, UI_MS)).at(-1) as WireWorkspace;
    first.interrupt();
    const projectId = ws1.projects[0]!.project.id;
    const thread = await createThread(a.page, projectId, THREAD_TITLE);
    await waitTurnEnd(a.dataDir, thread.id, await sendRpc(a.page, thread.id, TURN_TEXT));
    const workspace = session.stream("WatchWorkspace", {});
    await workspace.waitFor((v) => v.some((w) => (w as WireWorkspace).projects.some((p) => p.threads.some((x) => x.id === thread.id && x.status === "idle"))), UI_MS);
    workspace.interrupt();

    // SubscribeThread from 0: the whole thread as the replay sends it (adjacent deltas merged under
    // their run's last seq), nothing skipped or repeated, the message and the turn's end.
    const stored = storedEvents(a.dataDir, thread.id);
    const last = stored.at(-1)!.seq;
    const all = session.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
    const events = (await all.waitFor((v) => (v.at(-1) as WireEvent | undefined)?.seq === last, UI_MS)) as WireEvent[];
    all.interrupt();
    expect(events.map((e) => e.seq)).toEqual(replaySeqs(stored));
    expect(deltaText(events)).toBe(deltaText(stored));
    expect(events.find((e) => e.body.type === "user-message")?.body.text).toBe(TURN_TEXT);
    expect(events.some((e) => e.body.type === "turn-completed")).toBe(true);

    // A resume after seq k (the phone back from a drop) gets only seq > k.
    const k = Math.floor(last / 2);
    const rest = session.stream("SubscribeThread", { threadId: thread.id, afterSeq: k });
    const resumed = (await rest.waitFor((v) => (v.at(-1) as WireEvent | undefined)?.seq === last, UI_MS)) as WireEvent[];
    rest.interrupt();
    expect(resumed.map((e) => e.seq)).toEqual(replaySeqs(stored.filter((e) => e.seq > k)));

    // An unknown thread is NotFound, a typed failure the phone shows as words.
    const missing = session.stream("SubscribeThread", { threadId: "no-such-thread", afterSeq: 0 });
    expect(await missing.ended).toMatchObject({ ok: false, tag: "NotFound" });
  } finally {
    session.close();
  }
  await screenshot(a.page, t, "a-after-phone-rpc");
});

// ---------------------------------------------------------------- iPhone M4: push

/** Spec values (contracts `push.ts`, `remote.ts`), restated so a drift fails. */
const PUSH_KEY_CONTEXT = "aftermath-push-v1";
const APNS_TOPIC = "co.getaftermath.ios";
const APNS_TOKEN = "ab".repeat(32);
const KEY_ID = "ABCDE12345";
const TEAM_ID = "TEAM123456";
const PUSH_THREAD_TITLE = "Phone push";
/** The scripted agent's `tools` fixture asks to run Bash `pnpm test` (an approval in an ask thread). */
const TOOLS_PROMPT = "tools please";
/** Signed in, no key (AFT-552): pushes go through the account's auth Worker. */
const copyRelayed = (count: number) => `Through your Aftermath account · ${count} iPhone(s) registered`;
const COPY_BAD_KEY_ID = "The Key ID is 10 letters or digits.";
const copyKeySet = (count: number) => `Key ${KEY_ID} is set · ${count} iPhone(s) registered`;
const PUSH_WAIT_MS = 20_000;

type Captured = { env: string; path: string; headers: Record<string, string>; body: { aps: Record<string, unknown>; e: string } };
type Plain = { v: number; kind: string; hostId: string; hostName: string; threadId?: string; threadTitle?: string; requestId?: string; title: string; body: string };

/** The phone's own push key (spec §6.2): HKDF over the pairing's ECDH, salted with both nonces. */
const phonePushKey = (phone: ReturnType<typeof makePhone>, step2: Record<string, unknown>, clientNonce: string, hostId: string, deviceId: string): Buffer => {
  const shared = phone.kex.computeSecret(Buffer.from(step2.hostPushKexPub as string, B64));
  const salt = Buffer.concat([Buffer.from(step2.hostNonce as string, B64), Buffer.from(clientNonce, B64)]);
  return Buffer.from(hkdfSync("sha256", shared, salt, Buffer.from([PUSH_KEY_CONTEXT, hostId, deviceId].join(SEP), "utf8"), 32));
};

/** What the Notification Service Extension does: AES-256-GCM, nonce ‖ ciphertext ‖ tag, AAD = device id. */
const openEnvelope = (key: Buffer, deviceId: string, sealed: string): Plain => {
  const raw = Buffer.from(sealed, B64);
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(deviceId, "utf8"));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8")) as Plain;
};

const capturedPushes = (dir: string): Captured[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Captured);

/** `POST /rpc-once?b=<sha256(body)>`, signed by the phone's P-256 key (spec §6.4); `digestOf` overrides what the digest covers. */
const rpcOnce = (port: number, hostId: string, deviceId: string, key: KeyObject, body: string, digestOf = body): Promise<{ status: number; text: string }> => {
  const path = `/rpc-once?b=${createHash("sha256").update(digestOf).digest(B64)}`;
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString(B64);
  const sig = sign("sha256", canonicalRequest({ hostId, method: "POST", pathAndQuery: path, ts, nonce }), { key, dsaEncoding: "ieee-p1363" });
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent: false,
        headers: { [HEADER_DEVICE]: deviceId, [HEADER_TS]: ts, [HEADER_NONCE]: nonce, [HEADER_SIG]: sig.toString(B64), "content-type": "application/json", connection: "close" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
};

// iPhone M4 (spec §6, §8): the owner sets an APNs key in Settings → Remote access → "iPhone
// notifications"; a paired phone registers its token over the signed channel; an approval in an ask
// thread goes out as an APNs request (captured, `AFTERMATH_TEST_APNS=capture:<dir>`) whose alert is
// the placeholder and whose sealed `e` the phone opens to the real text and request id; the phone's
// lock-screen Deny reaches the host through a signed `/rpc-once` and resolves the approval; the same
// collapse id then says "Answered", and the finished turn (the phone not watching) is pushed too.
// Revoking the phone deletes its push key and registration.
// How this can fail: the Settings key form refuses a valid key or accepts a bad Key ID; RegisterPush
// missing from the access table (refused) or SetApnsKey reachable by a phone; no capture written, or
// one carrying the thread title / the command in clear; an envelope the phone's key can't open; a
// rewritten `/rpc-once` body accepted; the resolution not collapsing onto the approval; a revoked
// phone keeping its push secrets.
test("phone-push-approval-capture-and-rpc-once", async () => {
  const t = "phone-push-approval-capture-and-rpc-once";
  const capture = mkdtempSync(join(tmpdir(), "aftermath-apns-"));
  try {
    const { a, section, url, host } = await openPhoneWindow(t, { AFTERMATH_TEST_APNS: `capture:${capture}` });
    const phone = makePhone();
    const q = url.searchParams;
    const { socket, step2, clientNonce } = await phoneReachesCode(url, phone, qrMac(q.get("t")!, q.get("h")!, phone.devicePub, phone.pushKexPub));
    const prompt = a.page.getByTestId("pairing-prompt");
    await expect(prompt).toBeVisible({ timeout: UI_MS });
    socket.send({ confirm: "match" });
    await expect(prompt.getByTestId("pairing-prompt-approve")).toBeEnabled({ timeout: UI_MS });
    await prompt.getByTestId("pairing-prompt-approve").click();
    const paired = await socket.next();
    expect(paired).toMatchObject({ paired: true, pairedAs: "owner" });
    socket.close();
    await expect(prompt).toBeHidden({ timeout: UI_MS });
    const deviceId = paired.deviceId as string;
    const port = host.port!;
    const hostId = host.hostId!;
    const pushKey = phonePushKey(phone, step2, clientNonce, hostId, deviceId);

    // Settings → Remote access → iPhone notifications: no key yet (signed in, so pushes would go
    // through the account: AFT-552); a bad Key ID is refused; a real P-256 .p8 (made here, never
    // stored in the repo) is accepted and shown by its Key ID only.
    await openAdvanced(section);
    const notifications = section.getByTestId("iphone-notifications");
    await expect(notifications).toBeVisible({ timeout: UI_MS });
    await expect(notifications.getByTestId("iphone-notifications-status")).toHaveText(copyRelayed(0), { timeout: UI_MS });
    await expect(notifications.getByTestId("iphone-notifications-status")).toHaveAttribute("data-configured", "false");
    await expect(notifications.getByTestId("iphone-notifications-status")).toHaveAttribute("data-relay", "true");
    await expect(notifications.getByTestId("iphone-notifications-clear")).toHaveCount(0);
    const p8 = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    await notifications.getByTestId("apns-key-id").fill("short");
    await notifications.getByTestId("apns-team-id").fill(TEAM_ID);
    await notifications.getByTestId("apns-p8").fill(p8);
    await notifications.getByTestId("apns-save").click();
    await expect(notifications.getByTestId("iphone-notifications-failed")).toHaveText(COPY_BAD_KEY_ID, { timeout: UI_MS });
    await notifications.getByTestId("apns-key-id").fill(KEY_ID);
    await notifications.getByTestId("apns-save").click();
    await expect(notifications.getByTestId("iphone-notifications-status")).toHaveText(copyKeySet(0), { timeout: UI_MS });
    await expect(notifications.getByTestId("iphone-notifications-status")).toHaveAttribute("data-configured", "true");
    await expect(notifications.getByTestId("iphone-notifications-failed")).toHaveCount(0);
    await expect(notifications.getByTestId("apns-p8")).toHaveValue("");
    await expect(notifications.getByTestId("iphone-notifications-clear")).toBeVisible();
    await screenshot(a.page, t, "a-apns-key-set");
    // Sealed at rest: the .p8 text is not in the database.
    const db = join(a.dataDir, DB_FILE);
    const storedKey = query(db, `SELECT value FROM settings WHERE key = 'push.apnsKey'`);
    expect(storedKey).toHaveLength(1);
    expect(String(storedKey[0]!.value)).not.toContain(p8.split("\n")[1]!);

    // The phone registers over the signed channel; it may not touch the host's key.
    const session = await remoteSession({ port, hostId, device: { deviceId, deviceKey: phone.key } });
    let projectId: string;
    try {
      expect((await session.call("RegisterPush", { token: APNS_TOKEN, env: "sandbox" })).ok).toBe(true);
      const prefs = await session.call("GetPushPrefs", {});
      expect(prefs).toEqual({ ok: true, value: { prefs: { approvals: true, turns: true, cards: true }, registered: true, configured: true, live: { on: true, threads: true, cards: false } } });
      expect(await session.call("SetApnsKey", { keyId: KEY_ID, teamId: TEAM_ID, p8 })).toMatchObject({ ok: false, tag: "NotFound" });
      expect(await session.call("GetApnsStatus", {})).toMatchObject({ ok: false, tag: "NotFound" });
      const ws = session.stream("WatchWorkspace", {});
      projectId = ((await ws.waitFor((v) => v.length > 0, UI_MS)).at(-1) as WireWorkspace).projects[0]!.project.id;
      ws.interrupt();
    } finally {
      session.close();
    }
    expect(query(db, `SELECT token, env FROM push_registrations WHERE device_id = ?`, deviceId)).toEqual([{ token: APNS_TOKEN, env: "sandbox" }]);

    // Settings counts the registered phone (read again when the section opens).
    await closeSettings(a.page);
    const reopened = await remoteSection(a.page);
    await openAdvanced(reopened);
    await expect(reopened.getByTestId("iphone-notifications-status")).toHaveText(copyKeySet(1), { timeout: UI_MS });
    // Settings › General: the phone's own switch, by the phone's name.
    await reopened.page().locator('[data-testid="settings-tab"][data-tab="general"]').click();
    const also = a.page.getByTestId("notify-toggle-iphone");
    await expect(a.page.getByTestId("notify-iphone-name")).toHaveText(/\S/, { timeout: UI_MS });
    await expect(also).toHaveAttribute("data-checked", "true");
    await screenshot(a.page, t, "a-general");
    for (const now of ["false", "true"]) {
      await also.click();
      await expect(also).toHaveAttribute("data-checked", now, { timeout: UI_MS });
    }

    // An approval in an ask thread: one APNs request to the phone's token, the placeholder alert.
    const thread = await createThread(a.page, projectId, PUSH_THREAD_TITLE, { permissionMode: "ask" });
    const turnId = await sendRpc(a.page, thread.id, TOOLS_PROMPT);
    await expect.poll(() => capturedPushes(capture).length, { timeout: PUSH_WAIT_MS }).toBeGreaterThanOrEqual(1);
    const asked = capturedPushes(capture)[0]!;
    expect(asked.env).toBe("sandbox");
    expect(asked.path).toBe(`/3/device/${APNS_TOKEN}`);
    expect(asked.headers).toMatchObject({ "apns-topic": APNS_TOPIC, "apns-push-type": "alert", "apns-priority": "10" });
    expect(asked.headers.authorization).toMatch(/^bearer [^.]+\.[^.]+\.<signature>$/);
    expect(asked.headers["apns-collapse-id"]).toHaveLength(32);
    expect(asked.body.aps).toMatchObject({ alert: { title: "Aftermath", body: "New activity" }, "mutable-content": 1, category: "APPROVAL", "interruption-level": "time-sensitive" });
    // Apple sees no title, command or id in clear.
    const wire = JSON.stringify(asked);
    for (const secret of [PUSH_THREAD_TITLE, "pnpm test", thread.id]) expect(wire).not.toContain(secret);

    // The phone opens it: the real text and the request it answers.
    await expect.poll(() => storedEvents(a.dataDir, thread.id).some((e) => e.type === "approval-request"), { timeout: UI_MS }).toBe(true);
    const request = storedEvents(a.dataDir, thread.id).find((e) => e.type === "approval-request")!;
    const requestId = request.body.requestId as string;
    const plain = openEnvelope(pushKey, deviceId, asked.body.e);
    expect(plain).toMatchObject({ v: 1, kind: "approval", hostId, threadId: thread.id, threadTitle: PUSH_THREAD_TITLE, requestId, body: "Needs approval: Bash `pnpm test`" });
    expect(plain.title).toContain(PUSH_THREAD_TITLE);
    expect(() => openEnvelope(pushKey, "another-device", asked.body.e)).toThrow();

    // The lock-screen Deny through /rpc-once: a body rewritten to approve (its digest no longer
    // matching the signed query) is refused, an approve-always is not on the allow-list, then Deny.
    const deny = JSON.stringify({ tag: "RespondToApproval", payload: { threadId: thread.id, requestId, decision: "deny" } });
    const approve = deny.replace('"deny"', '"approve"');
    expect((await rpcOnce(port, hostId, deviceId, phone.key, approve, deny)).status).toBe(400);
    const always = deny.replace('"deny"', '"approve-always"');
    expect(await rpcOnce(port, hostId, deviceId, phone.key, always)).toEqual({ status: 400, text: JSON.stringify({ error: "RpcOnceRefused" }) });
    expect(await rpcOnce(port, hostId, deviceId, phone.key, deny)).toEqual({ status: 200, text: JSON.stringify({ ok: true }) });
    const end = await waitTurnEnd(a.dataDir, thread.id, turnId);
    // Whatever the scripted agent does with a denied tool, the turn's end is pushed by its outcome.
    const endKind = end.type === "turn-completed" ? "turn-finished" : "turn-failed";
    const resolved = storedEvents(a.dataDir, thread.id).find((e) => e.type === "approval-resolved")!;
    expect(resolved.body).toMatchObject({ requestId, decision: "deny" });
    // Answered once: a second Deny is the gate's own refusal.
    expect((await rpcOnce(port, hostId, deviceId, phone.key, deny)).status).toBe(409);

    // The resolution collapses onto the approval ("Answered"); the turn's end is pushed (not watching).
    expect(end.type === "turn-completed" || end.type === "turn-failed").toBe(true);
    await expect.poll(() => capturedPushes(capture).map((c) => openEnvelope(pushKey, deviceId, c.body.e).kind), { timeout: PUSH_WAIT_MS }).toEqual(
      expect.arrayContaining(["approval", "approval-resolved", endKind]),
    );
    const all = capturedPushes(capture);
    const answered = all.find((c) => openEnvelope(pushKey, deviceId, c.body.e).kind === "approval-resolved")!;
    expect(answered.headers["apns-collapse-id"]).toBe(asked.headers["apns-collapse-id"]);
    expect(answered.body.aps).toMatchObject({ alert: { title: "Aftermath", body: "Answered" }, category: "TURN" });
    const finished = all.find((c) => openEnvelope(pushKey, deviceId, c.body.e).kind === endKind)!;
    expect(finished.body.aps).toMatchObject({ alert: { title: "Aftermath", body: "New activity" }, category: "TURN" });
    expect(openEnvelope(pushKey, deviceId, finished.body.e).body).toMatch(endKind === "turn-finished" ? /^Turn finished/ : /^Turn failed$/);
    for (const c of all) expect(JSON.stringify(c)).not.toContain(PUSH_THREAD_TITLE);

    // The access log counts pushes, never their text.
    const pushRows = query(db, `SELECT detail FROM remote_audit WHERE event = 'push' AND device_id = ?`, deviceId);
    expect(pushRows.length).toBeGreaterThanOrEqual(3);
    for (const row of pushRows) {
      expect(JSON.parse(String(row.detail))).toMatchObject({ count: 1, outcome: "sent" });
      expect(String(row.detail)).not.toContain(PUSH_THREAD_TITLE);
    }
    await screenshot(a.page, t, "a-after-push");

    // Revoked: its push key and registration go at once, and nothing more is sent to it.
    // Settings is on General since the notification switch.
    await a.page.locator('[data-testid="settings-tab"][data-tab="remote"]').click();
    const deviceRow = a.page.locator(`[data-testid="remote-device"][data-device-id="${deviceId}"]`);
    await expect(deviceRow).toBeVisible({ timeout: UI_MS });
    await (await openDeviceMenu(deviceRow)).getByTestId("remote-device-revoke").click();
    await a.page.getByTestId("remote-device-revoke-confirm").click();
    await expect.poll(() => query(db, `SELECT id FROM paired_devices WHERE id = ? AND revoked_at IS NOT NULL`, deviceId).length, { timeout: UI_MS }).toBe(1);
    expect(query(db, `SELECT device_id FROM device_push_keys WHERE device_id = ?`, deviceId)).toEqual([]);
    expect(query(db, `SELECT device_id FROM push_registrations WHERE device_id = ?`, deviceId)).toEqual([]);
    const before = capturedPushes(capture).length;
    const again = await sendRpc(a.page, thread.id, "echo after revoke");
    await waitTurnEnd(a.dataDir, thread.id, again);
    // Give the notifier the time a push would take, then: none.
    await a.page.waitForTimeout(2_000);
    expect(capturedPushes(capture)).toHaveLength(before);
  } finally {
    rmSync(capture, { recursive: true, force: true });
  }
});

// The phone's Live Activity: the phone gives the host its start token, a question starts one, changes
// go to the activity's own token, and its buttons answer the question and end it all.
// How this can fail: SetLiveActivity or ReadGlance missing from the access table; Apple's copy carrying
// a title or a question in clear; a content the phone's key can't open; the offered answer reaching the
// agent as something else; the end never sent, so a dead activity stays on the lock screen.
const LIVE_START_TOKEN = "12".repeat(40);
const LIVE_TOKEN = "34".repeat(64);
const LIVE_THREAD_TITLE = "Lock screen thread";
/** The scripted agent's `lock-question` fixture. */
const LIVE_QUESTION_PROMPT = "lock-question please";
const LIVE_QUESTION = "How should people sign in?";
const LIVE_CHOICES = ["Email link", "Google"];

test("phone-live-activity-shows-a-question-and-answers-it", async () => {
  const t = "phone-live-activity-shows-a-question-and-answers-it";
  const capture = mkdtempSync(join(tmpdir(), "aftermath-apns-"));
  try {
    const { a, url, host } = await openPhoneWindow(t, { AFTERMATH_TEST_APNS: `capture:${capture}` });
    const phone = makePhone();
    const q = url.searchParams;
    const { socket, step2, clientNonce } = await phoneReachesCode(url, phone, qrMac(q.get("t")!, q.get("h")!, phone.devicePub, phone.pushKexPub));
    const prompt = a.page.getByTestId("pairing-prompt");
    await expect(prompt).toBeVisible({ timeout: UI_MS });
    socket.send({ confirm: "match" });
    await expect(prompt.getByTestId("pairing-prompt-approve")).toBeEnabled({ timeout: UI_MS });
    await prompt.getByTestId("pairing-prompt-approve").click();
    const deviceId = (await socket.next()).deviceId as string;
    socket.close();
    const port = host.port!;
    const hostId = host.hostId!;
    const pushKey = phonePushKey(phone, step2, clientNonce, hostId, deviceId);
    const p8 = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    await rpcValue(a.page, "SetApnsKey", { keyId: KEY_ID, teamId: TEAM_ID, p8 });

    const session = await remoteSession({ port, hostId, device: { deviceId, deviceKey: phone.key } });
    try {
      expect((await session.call("RegisterPush", { token: APNS_TOKEN, env: "sandbox" })).ok).toBe(true);
      expect((await session.call("SetLiveActivity", { startToken: LIVE_START_TOKEN })).ok).toBe(true);
      expect(await session.call("GetPushPrefs", {})).toMatchObject({ ok: true, value: { live: { on: true, threads: true, cards: false } } });
      expect(await session.call("ReadGlance", {})).toMatchObject({ ok: true, value: { hostId, threads: [], working: 0, needs: 0 } });
      const ws = session.stream("WatchWorkspace", {});
      const projectId = ((await ws.waitFor((v) => v.length > 0, UI_MS)).at(-1) as WireWorkspace).projects[0]!.project.id;
      ws.interrupt();

      const live = () => capturedPushes(capture).filter((c) => c.headers["apns-push-type"] === "liveactivity");
      const state = (c: Captured) => openEnvelope(pushKey, deviceId, (c.body.aps["content-state"] as { e: string }).e) as unknown as { needs: number; working: number; threads: { id: string; title: string; state: string; line?: string; ask?: { requestId: string; choices?: string[] } }[] };
      const thread = await createThread(a.page, projectId, LIVE_THREAD_TITLE, { permissionMode: "ask" });
      const turnId = await sendRpc(a.page, thread.id, LIVE_QUESTION_PROMPT);

      // It waits for an answer: one starts at once, and Apple reads no word of it.
      await expect.poll(() => live().length, { timeout: PUSH_WAIT_MS }).toBe(1);
      const started = live()[0]!;
      expect(started.path).toBe(`/3/device/${LIVE_START_TOKEN}`);
      expect(started.headers).toMatchObject({ "apns-topic": `${APNS_TOPIC}.push-type.liveactivity`, "apns-priority": "10" });
      expect(started.body.aps).toMatchObject({ event: "start", "attributes-type": "ThreadsAttributes", attributes: { hostId } });
      for (const secret of [LIVE_THREAD_TITLE, LIVE_QUESTION, thread.id]) expect(JSON.stringify(started)).not.toContain(secret);
      const seen = state(started);
      expect(seen).toMatchObject({ needs: 1, threads: [{ id: thread.id, title: LIVE_THREAD_TITLE, state: "needs", line: LIVE_QUESTION }] });
      // The widgets read the same, over the phone's own connection.
      expect(await session.call("ReadGlance", {})).toMatchObject({ ok: true, value: { threads: seen.threads } });

      // The activity's own token comes through the signed one-off call, as the woken app sends it.
      const once = (tag: string, payload: unknown) => rpcOnce(port, hostId, deviceId, phone.key, JSON.stringify({ tag, payload }));
      expect((await once("SetLiveActivity", { token: LIVE_TOKEN })).status).toBe(200);
      const ask = seen.threads[0]!.ask!;
      expect(ask.choices).toEqual(LIVE_CHOICES);
      expect((await once("AnswerQuestion", { threadId: thread.id, requestId: ask.requestId, choice: 9 })).status).toBe(400);
      expect((await once("AnswerQuestion", { threadId: thread.id, requestId: ask.requestId, choice: 1 })).status).toBe(200);
      expect((await waitTurnEnd(a.dataDir, thread.id, turnId)).type).toBe("turn-completed");
      const resolved = storedEvents(a.dataDir, thread.id).find((e) => e.type === "approval-resolved")!;
      expect(resolved.body.answers).toEqual({ [LIVE_QUESTION]: LIVE_CHOICES[1] });

      // Done: the last word goes to that token, and it is spent.
      await expect.poll(() => live().at(-1)?.body.aps.event, { timeout: PUSH_WAIT_MS }).toBe("end");
      expect(live().at(-1)!.path).toBe(`/3/device/${LIVE_TOKEN}`);
      expect(state(live().at(-1)!)).toMatchObject({ needs: 0, working: 0, threads: [{ state: "done" }] });
      await expect.poll(() => query(join(a.dataDir, DB_FILE), `SELECT token FROM push_live WHERE device_id = ?`, deviceId)).toEqual([{ token: null }]);
      await screenshot(a.page, t, "a-answered-from-the-phone");
    } finally {
      session.close();
    }
  } finally {
    rmSync(capture, { recursive: true, force: true });
  }
});

// AFT-552: push through the account's auth Worker. A Mac signed in to the account, with no APNs key
// of its own, sends a production phone's pushes to the Worker's `POST /push/send` (the fake issuer
// answers like the real route: same account, the real `contentFree` payload check, fake APNs behind
// it). Nothing goes to Apple directly (the capture stays empty). A 410 from APNs drops the token on
// the Worker and the phone's registration on the Mac. A token the Worker holds for another account
// is refused there (403), and with no key the push fails without leaving the Mac.
// How this can fail: Settings shows "No key" (or a blank "Key  is set" with a Remove button) while
// signed in; the phone's prefs say push is off; the Mac still needs a key or sends to Apple itself;
// the relayed payload carries the thread title or command in clear, or one the phone can't open;
// the 410 leaves the registration in place and pushes keep going; a refused token is treated as
// gone, or retried through a key the Mac doesn't have; with a key pasted, a Worker refusal does not
// fall back to the key (owner mode broken for a phone the Worker does not serve).
const WORKER_TOKEN = "cd".repeat(32);
const STRANGER_TOKEN = "ef".repeat(32);
const WORKER_THREAD_TITLE = "Phone push via the Worker";

test("phone-push-through-the-account-worker", async () => {
  const t = "phone-push-through-the-account-worker";
  const capture = mkdtempSync(join(tmpdir(), "aftermath-apns-"));
  try {
    const { a, section, url, host } = await openPhoneWindow(t, { AFTERMATH_TEST_APNS: `capture:${capture}` });
    const phone = makePhone();
    const q = url.searchParams;
    const { socket, step2, clientNonce } = await phoneReachesCode(url, phone, qrMac(q.get("t")!, q.get("h")!, phone.devicePub, phone.pushKexPub));
    const prompt = a.page.getByTestId("pairing-prompt");
    await expect(prompt).toBeVisible({ timeout: UI_MS });
    socket.send({ confirm: "match" });
    await expect(prompt.getByTestId("pairing-prompt-approve")).toBeEnabled({ timeout: UI_MS });
    await prompt.getByTestId("pairing-prompt-approve").click();
    const paired = await socket.next();
    expect(paired).toMatchObject({ paired: true, pairedAs: "owner" });
    socket.close();
    await expect(prompt).toBeHidden({ timeout: UI_MS });
    const deviceId = paired.deviceId as string;
    const port = host.port!;
    const hostId = host.hostId!;
    const pushKey = phonePushKey(phone, step2, clientNonce, hostId, deviceId);
    const db = join(a.dataDir, DB_FILE);

    // Signed in, no key: Settings says pushes go through the account; there is no key to remove.
    await openAdvanced(section);
    const notifications = section.getByTestId("iphone-notifications");
    const status = notifications.getByTestId("iphone-notifications-status");
    await expect(status).toHaveText(copyRelayed(0), { timeout: UI_MS });
    await expect(status).toHaveAttribute("data-relay", "true");
    await expect(status).toHaveAttribute("data-configured", "false");
    await expect(notifications.getByTestId("iphone-notifications-clear")).toHaveCount(0);
    expect(query(db, `SELECT value FROM settings WHERE key = 'push.apnsKey'`)).toEqual([]);

    // The phone registers its token with the Worker under the owner's account (`POST /push/devices`)
    // and with the Mac (a production build); the Mac tells it pushes reach it.
    issuer!.registerPushDevice("owner", WORKER_TOKEN, [hostId]);
    const session = await remoteSession({ port, hostId, device: { deviceId, deviceKey: phone.key } });
    let projectId: string;
    try {
      expect((await session.call("RegisterPush", { token: WORKER_TOKEN, env: "production" })).ok).toBe(true);
      expect(await session.call("GetPushPrefs", {})).toEqual({ ok: true, value: { prefs: { approvals: true, turns: true, cards: true }, registered: true, configured: true, live: { on: true, threads: true, cards: false } } });
      const ws = session.stream("WatchWorkspace", {});
      projectId = ((await ws.waitFor((v) => v.length > 0, UI_MS)).at(-1) as WireWorkspace).projects[0]!.project.id;
      ws.interrupt();
    } finally {
      session.close();
    }
    await closeSettings(a.page);
    const reopened = await remoteSection(a.page);
    await openAdvanced(reopened);
    await expect(reopened.getByTestId("iphone-notifications-status")).toHaveText(copyRelayed(1), { timeout: UI_MS });
    await screenshot(a.page, t, "a-push-through-account");

    // An approval in an ask thread: one push through the Worker, none to Apple directly.
    const thread = await createThread(a.page, projectId, WORKER_THREAD_TITLE, { permissionMode: "ask" });
    const turnId = await sendRpc(a.page, thread.id, TOOLS_PROMPT);
    await expect.poll(() => issuer!.pushSends().length, { timeout: PUSH_WAIT_MS }).toBeGreaterThanOrEqual(1);
    const asked = issuer!.pushSends()[0]!;
    expect(asked).toMatchObject({ sub: FAKE_ACCOUNTS.owner.sub, hostId, token: WORKER_TOKEN, priority: 10 });
    expect(asked.collapseId).toHaveLength(32);
    const body = JSON.parse(asked.payload) as { aps: Record<string, unknown>; e: string };
    expect(body.aps).toMatchObject({ alert: { title: "Aftermath", body: "New activity" }, "mutable-content": 1, category: "APPROVAL", "interruption-level": "time-sensitive" });
    // The Worker and Apple see no title, command or id in clear; the phone opens the real text.
    for (const secret of [WORKER_THREAD_TITLE, "pnpm test", thread.id]) expect(asked.payload).not.toContain(secret);
    await expect.poll(() => storedEvents(a.dataDir, thread.id).some((e) => e.type === "approval-request"), { timeout: UI_MS }).toBe(true);
    const requestId = storedEvents(a.dataDir, thread.id).find((e) => e.type === "approval-request")!.body.requestId as string;
    expect(openEnvelope(pushKey, deviceId, body.e)).toMatchObject({ v: 1, kind: "approval", hostId, threadId: thread.id, threadTitle: WORKER_THREAD_TITLE, requestId });
    expect(capturedPushes(capture)).toEqual([]);
    expect(issuer!.pushRefusals()).toEqual([]);
    const sentRows = query(db, `SELECT detail FROM remote_audit WHERE event = 'push' AND device_id = ?`, deviceId);
    expect(sentRows.map((r) => (JSON.parse(String(r.detail)) as { outcome: string }).outcome)).toContain("sent");

    // APNs answers the next push 410: the Worker drops the token and the Mac the phone's registration;
    // nothing more is sent to it.
    issuer!.queueApnsAnswer({ status: 410, reason: "Unregistered" });
    const deny = JSON.stringify({ tag: "RespondToApproval", payload: { threadId: thread.id, requestId, decision: "deny" } });
    expect(await rpcOnce(port, hostId, deviceId, phone.key, deny)).toEqual({ status: 200, text: JSON.stringify({ ok: true }) });
    await waitTurnEnd(a.dataDir, thread.id, turnId);
    await expect.poll(() => query(db, `SELECT token FROM push_registrations WHERE device_id = ?`, deviceId), { timeout: PUSH_WAIT_MS }).toEqual([]);
    expect(issuer!.pushDevices()).toEqual([]);
    const kinds = issuer!.pushSends().map((p) => openEnvelope(pushKey, deviceId, (JSON.parse(p.payload) as { e: string }).e).kind);
    expect(kinds[0]).toBe("approval");
    expect(kinds.slice(1)).toContain("approval-resolved");
    // Give the notifier the time a push would take, then: no more sends to the dropped token.
    await a.page.waitForTimeout(2_000);
    const afterGone = issuer!.pushSends().length;
    await a.page.waitForTimeout(2_000);
    expect(issuer!.pushSends()).toHaveLength(afterGone);
    const goneRows = query(db, `SELECT detail FROM remote_audit WHERE event = 'push' AND device_id = ?`, deviceId);
    expect(goneRows.map((r) => (JSON.parse(String(r.detail)) as { outcome: string }).outcome)).toContain("token-gone");

    // A token the Worker holds for another account: the Worker refuses (403); with no key here the
    // push fails, the registration stays (a refusal is not a dead token), nothing reaches Apple.
    issuer!.registerPushDevice("stranger", STRANGER_TOKEN);
    const again = await remoteSession({ port, hostId, device: { deviceId, deviceKey: phone.key } });
    try {
      expect((await again.call("RegisterPush", { token: STRANGER_TOKEN, env: "production" })).ok).toBe(true);
    } finally {
      again.close();
    }
    const strangerTurn = await sendRpc(a.page, thread.id, "echo to a stranger's token");
    await waitTurnEnd(a.dataDir, thread.id, strangerTurn);
    await expect.poll(() => issuer!.pushRefusals(), { timeout: PUSH_WAIT_MS }).toContain(403);
    expect(issuer!.pushSends()).toHaveLength(afterGone);
    expect(capturedPushes(capture)).toEqual([]);
    expect(query(db, `SELECT token FROM push_registrations WHERE device_id = ?`, deviceId)).toEqual([{ token: STRANGER_TOKEN }]);
    await expect
      .poll(() => query(db, `SELECT detail FROM remote_audit WHERE event = 'push' AND device_id = ?`, deviceId).map((r) => (JSON.parse(String(r.detail)) as { outcome: string }).outcome), { timeout: UI_MS })
      .toContain("failed");
    await screenshot(a.page, t, "a-after-worker-pushes");

    // Owner mode stays whole: with a key pasted, the Worker's refusal falls back to the key, and the
    // push goes to Apple directly (captured) for the production token the Worker would not serve.
    await closeSettings(a.page);
    const keyed = await remoteSection(a.page);
    await openAdvanced(keyed);
    const keyForm = keyed.getByTestId("iphone-notifications");
    const p8 = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    await keyForm.getByTestId("apns-key-id").fill(KEY_ID);
    await keyForm.getByTestId("apns-team-id").fill(TEAM_ID);
    await keyForm.getByTestId("apns-p8").fill(p8);
    await keyForm.getByTestId("apns-save").click();
    await expect(keyForm.getByTestId("iphone-notifications-status")).toHaveText(copyKeySet(1), { timeout: UI_MS });
    await expect(keyForm.getByTestId("iphone-notifications-status")).toHaveAttribute("data-configured", "true");
    const refusedBefore = issuer!.pushRefusals().length;
    const keyedTurn = await sendRpc(a.page, thread.id, "echo with the owner's key");
    await waitTurnEnd(a.dataDir, thread.id, keyedTurn);
    await expect.poll(() => capturedPushes(capture).length, { timeout: PUSH_WAIT_MS }).toBeGreaterThanOrEqual(1);
    expect(issuer!.pushRefusals().length).toBeGreaterThan(refusedBefore);
    const direct = capturedPushes(capture)[0]!;
    expect(direct.env).toBe("production");
    expect(direct.path).toBe(`/3/device/${STRANGER_TOKEN}`);
    expect(direct.headers).toMatchObject({ "apns-topic": APNS_TOPIC, "apns-push-type": "alert" });
    expect(openEnvelope(pushKey, deviceId, direct.body.e).kind).toMatch(/^turn-(finished|failed)$/);
    expect(issuer!.pushSends()).toHaveLength(afterGone);
    await screenshot(a.page, t, "a-owner-key-fallback");
  } finally {
    rmSync(capture, { recursive: true, force: true });
  }
});

type QueuedWire = { id: string; text: string };
type SteerThread = { id: string; status: string; queue?: QueuedWire[]; queuePaused?: string };
type SteerEvent = {
  seq: number;
  turnId: string;
  body: { type: string; text?: string; requestId?: string; decision?: string; allowAlways?: boolean | string; attachments?: { id: string; kind: string }[] };
};
const RED_PNG = join(dirname(fileURLToPath(import.meta.url)), "fixtures/media/red.png");
const UPLOAD_CHUNK = 256 * 1024;

const ok = <T>(exit: RemoteExit, what: string): T => {
  if (!exit.ok) throw new Error(`${what} failed: ${exit.tag} ${JSON.stringify(exit.error)}`);
  return exit.value as T;
};

// iPhone M3 (spec §1, §7.3–7.4): what the app's composer, approval cards, Stop and image loader send,
// over the paired phone's wire. Send on an idle thread starts a turn; on a running one it is
// `ThreadBusy` (the composer then queues); `QueueMessage` shows in `Thread.queue` while the turn
// runs, and a queued message can be removed; Stop interrupts the turn and pauses the queue, Send now
// sends it; `StopSubagent` is a no-op on a run that isn't running; approvals answer deny /
// approve(-always) and a second answer is `ApprovalNotPending`; an image the phone uploaded is
// granted a `/files?cap=` URL that serves its bytes to a P-256 signed GET, each fetch signed anew.
// How this can fail: a steer tag missing from the phone's access (refused), the queue not carried on
// the workspace thread, a queued message sent while the turn still runs, Stop leaving the turn
// running, an approval answer that doesn't resolve the request, `/files` refusing the phone's P-256
// signature or serving without one.
test("phone-app-steer-wire", async () => {
  test.setTimeout(240_000);
  const t = "phone-app-steer-wire";
  const { a, url, host } = await openPhoneWindow(t);
  const phone = makePhone();
  const deviceId = await pairOwnerPhone(a, url, phone);
  const port = host.port!;
  const hostId = host.hostId!;
  const session = await remoteSession({ port, hostId, device: { deviceId, deviceKey: phone.key } });
  try {
    const first = session.stream("WatchWorkspace", {});
    const ws = (await first.waitFor((v) => v.length > 0, UI_MS)).at(-1) as WireWorkspace;
    first.interrupt();
    const projectId = ws.projects[0]!.project.id;

    /** The thread as the phone's Threads list (WatchWorkspace) has it, once `until` holds. */
    const threadOnPhone = async (threadId: string, until: (x: SteerThread) => boolean): Promise<SteerThread> => {
      const s = session.stream("WatchWorkspace", {});
      const find = (v: unknown) => (v as { projects: { threads: SteerThread[] }[] }).projects.flatMap((p) => p.threads).find((x) => x.id === threadId);
      try {
        const values = await s.waitFor((v) => v.some((w) => { const x = find(w); return x !== undefined && until(x); }), UI_MS);
        return [...values].reverse().map(find).find((x) => x !== undefined && until(x))!;
      } finally {
        s.interrupt();
      }
    };

    // ---- composer, queue, Stop: a turn that runs until stopped.
    const running = await createThread(a.page, projectId, "Phone steer");
    const { turnId: hangTurn } = ok<{ turnId: string }>(await session.call("SendMessage", { threadId: running.id, text: "hang from the phone" }), "SendMessage");
    expect(hangTurn.length).toBeGreaterThan(0);
    await threadOnPhone(running.id, (x) => x.status === "running");
    // A second Send while it runs is ThreadBusy: the composer queues instead.
    const busy = await session.call("SendMessage", { threadId: running.id, text: "echo too soon" });
    expect(busy).toMatchObject({ ok: false, tag: "ThreadBusy" });
    const { id: queuedId } = ok<{ id: string }>(await session.call("QueueMessage", { threadId: running.id, text: "echo queued from the phone" }), "QueueMessage");
    const { id: droppedId } = ok<{ id: string }>(await session.call("QueueMessage", { threadId: running.id, text: "echo dropped" }), "QueueMessage 2");
    const queued = await threadOnPhone(running.id, (x) => (x.queue ?? []).length === 2);
    expect(queued.status).toBe("running");
    expect(queued.queue!.map((q) => [q.id, q.text])).toEqual([
      [queuedId, "echo queued from the phone"],
      [droppedId, "echo dropped"],
    ]);
    ok(await session.call("RemoveQueuedMessage", { threadId: running.id, id: droppedId }), "RemoveQueuedMessage");
    await threadOnPhone(running.id, (x) => (x.queue ?? []).map((q) => q.id).join() === queuedId);
    // StopSubagent on a run that isn't running is a no-op, not a refusal.
    ok(await session.call("StopSubagent", { threadId: running.id, runId: "toolu_not_running" }), "StopSubagent");
    // Stop: the turn ends interrupted; the queue waits for Send now.
    ok(await session.call("InterruptTurn", { threadId: running.id }), "InterruptTurn");
    expect((await waitTurnEnd(a.dataDir, running.id, hangTurn)).type).toBe("turn-interrupted");
    const paused = await threadOnPhone(running.id, (x) => x.status === "idle" && x.queuePaused !== undefined);
    expect(paused.queuePaused).toBe("interrupted");
    expect(paused.queue!.map((q) => q.id)).toEqual([queuedId]);
    ok(await session.call("SendQueuedNow", { threadId: running.id }), "SendQueuedNow");
    await threadOnPhone(running.id, (x) => (x.queue ?? []).length === 0 && x.queuePaused === undefined && x.status === "idle");
    const userTexts = () => storedEvents(a.dataDir, running.id).filter((e) => e.type === "user-message");
    await expect.poll(() => userTexts().map((e) => e.body.text), { timeout: UI_MS }).toContain("echo queued from the phone");
    const queuedMessage = userTexts().find((e) => e.body.text === "echo queued from the phone")!;
    await waitTurnEnd(a.dataDir, running.id, queuedMessage.turnId);
    // Sent after the stopped turn, never during it; the removed one never.
    expect(queuedMessage.seq).toBeGreaterThan(storedEvents(a.dataDir, running.id).find((e) => e.type === "turn-interrupted")!.seq);
    expect(userTexts().map((e) => e.body.text)).not.toContain("echo dropped");
    expect(userTexts().map((e) => e.body.text)).not.toContain("echo too soon");

    // ---- approvals: an ask thread; the phone denies one request and approves the next.
    const ask = await createThread(a.page, projectId, "Phone approvals", { permissionMode: "ask" });
    const events = session.stream("SubscribeThread", { threadId: ask.id, afterSeq: 0 });
    const isType = (type: string) => (e: unknown) => (e as SteerEvent).body.type === type;
    const answer = async (nth: number, decide: (req: SteerEvent["body"]) => string): Promise<{ requestId: string; decision: string; turnId: string }> => {
      const { turnId } = ok<{ turnId: string }>(await session.call("SendMessage", { threadId: ask.id, text: "tools please" }), "SendMessage tools");
      const asks = (await events.waitFor((v) => v.filter(isType("approval-request")).length >= nth, UI_MS)).filter(isType("approval-request")) as SteerEvent[];
      const req = asks[nth - 1]!.body;
      const decision = decide(req);
      ok(await session.call("RespondToApproval", { threadId: ask.id, requestId: req.requestId, decision }), `RespondToApproval ${decision}`);
      await waitTurnEnd(a.dataDir, ask.id, turnId);
      return { requestId: req.requestId!, decision, turnId };
    };
    const denied = await answer(1, () => "deny");
    // "Always" only where the host offers it (the card's rule); otherwise a plain approve.
    const approved = await answer(2, (req) => (req.allowAlways === true ? "approve-always" : "approve"));
    const resolved = (await events.waitFor((v) => v.filter(isType("approval-resolved")).length >= 2, UI_MS)).filter(isType("approval-resolved")) as SteerEvent[];
    events.interrupt();
    expect(resolved.map((e) => [e.body.requestId, e.body.decision])).toEqual([
      [denied.requestId, "deny"],
      [approved.requestId, approved.decision],
    ]);
    // A card answered twice (a stale phone): the second answer is refused as no longer pending.
    expect(await session.call("RespondToApproval", { threadId: ask.id, requestId: denied.requestId, decision: "approve" })).toMatchObject({ ok: false, tag: "ApprovalNotPending" });

    // ---- images: uploaded from the phone's session, sent, granted, fetched with a P-256 signature.
    const bytes = readFileSync(RED_PNG);
    const { attachmentId } = ok<{ attachmentId: string }>(await session.call("BeginAttachment", { name: "red.png", mime: "image/png", size: bytes.byteLength }), "BeginAttachment");
    for (let offset = 0; offset < bytes.byteLength; offset += UPLOAD_CHUNK) {
      ok(await session.call("AppendAttachmentChunk", { attachmentId, offset, bytes: bytes.subarray(offset, offset + UPLOAD_CHUNK).toString("base64") }), "AppendAttachmentChunk");
    }
    ok(await session.call("CommitAttachment", { attachmentId }), "CommitAttachment");
    const pic = await createThread(a.page, projectId, "Phone image");
    const { turnId: picTurn } = ok<{ turnId: string }>(await session.call("SendMessage", { threadId: pic.id, text: "echo a picture", attachmentIds: [attachmentId] }), "SendMessage image");
    await waitTurnEnd(a.dataDir, pic.id, picTurn);
    const picEvents = session.stream("SubscribeThread", { threadId: pic.id, afterSeq: 0 });
    const sent = ((await picEvents.waitFor((v) => v.some(isType("user-message")), UI_MS)) as SteerEvent[]).find(isType("user-message"))!;
    picEvents.interrupt();
    expect(sent.body.attachments?.map((x) => [x.id, x.kind])).toEqual([[attachmentId, "image"]]);

    const grant = ok<{ url: string; kind: string; size: number }>(await session.call("GrantMedia", { source: { kind: "attachment", attachmentId } }), "GrantMedia");
    expect(grant.url).toMatch(/^\/files\?cap=[^&]+$/);
    expect(grant).toMatchObject({ kind: "image", size: bytes.byteLength });
    const signedGet = (path: string) => lanRequest(port, path, { headers: signedHeaders({ deviceKey: phone.key, deviceId, hostId, method: "GET", path }) });
    const fetched = await signedGet(grant.url);
    expect(fetched.status).toBe(200);
    expect(fetched.body.equals(bytes)).toBe(true);
    // Each fetch carries its own signature: a second signed GET is served too.
    const again = await signedGet(grant.url);
    expect(again.status).toBe(200);
    expect(again.body.equals(bytes)).toBe(true);
    // Unsigned, or signed over another URL, it is refused.
    expect((await lanRequest(port, grant.url)).status).toBe(HTTP_UNAUTHORIZED);
    const wrongHeaders = signedHeaders({ deviceKey: phone.key, deviceId, hostId, method: "GET", path: `${grant.url}x` });
    expect((await lanRequest(port, grant.url, { headers: wrongHeaders })).status).toBe(HTTP_UNAUTHORIZED);
  } finally {
    session.close();
  }
  await screenshot(a.page, t, "a-after-phone-steer");
});

type BoardWire = { projectId: string; cards: { id: string; title: string; column: string; threadId: string | null; badge: string | null }[] };
const UNPAIR_PATH = "/unpair";
const HTTP_NO_CONTENT = 204;
const REFUSAL_HEADER = "aftermath-refusal";
const CLOSE_UNPAIRED = 4004;

// iPhone M5 (spec §7.3): the Board screen's `WatchBoard` and Settings' "Unpair this iPhone" over the
// paired phone's wire. `WatchBoard` (project class) streams the project's cards to the phone and a card
// made on the Mac shows up live; a signed `POST /unpair` with the phone's P-256 key answers 204, ends the
// device (revoked, "signed-out"), closes its open `/rpc` socket with the unpaired code, and from then on
// the device is told `unpaired` (a second `/unpair` from a phone that missed the first answer reads as
// done). How this can fail: `WatchBoard` refused to a phone, `/unpair` refusing a P-256 signature,
// the device left live after its 204, its socket left open, a bare 401 the phone can't tell apart.
test("phone-app-board-unpair-wire", async () => {
  test.setTimeout(180_000);
  const t = "phone-app-board-unpair-wire";
  const { a, url, host } = await openPhoneWindow(t);
  const phone = makePhone();
  const deviceId = await pairOwnerPhone(a, url, phone);
  const port = host.port!;
  const hostId = host.hostId!;
  const session = await remoteSession({ port, hostId, device: { deviceId, deviceKey: phone.key } });
  const first = session.stream("WatchWorkspace", {});
  const ws = (await first.waitFor((v) => v.length > 0, UI_MS)).at(-1) as WireWorkspace;
  first.interrupt();
  const projectId = ws.projects[0]!.project.id;

  // ---- Board: the phone watches the project's board; a card made on the Mac arrives live.
  const board = session.stream("WatchBoard", { projectId });
  await board.waitFor((v) => v.length > 0, UI_MS);
  const created = await rpcCard(a.page, projectId, "Made on the Mac");
  const withCard = (await board.waitFor((v) => v.some((b) => (b as BoardWire).cards.some((c) => c.id === created.id)), UI_MS)).at(-1) as BoardWire;
  expect(withCard.projectId).toBe(projectId);
  expect(withCard.cards.find((c) => c.id === created.id)).toMatchObject({ title: "Made on the Mac", column: "todo", threadId: null, badge: null });
  // An unknown project is a typed failure the Board screen shows as words.
  expect(await session.stream("WatchBoard", { projectId: "no-such-project" }).ended).toMatchObject({ ok: false, tag: "NotFound" });

  // ---- Unpair: the signed POST, then the device is ended and its socket closed.
  const unpair = () => lanRequest(port, UNPAIR_PATH, { method: "POST", headers: { ...signedHeaders({ deviceKey: phone.key, deviceId, hostId, method: "POST", path: UNPAIR_PATH }), "content-length": "0" } });
  expect((await unpair()).status).toBe(HTTP_NO_CONTENT);
  expect(await session.closed).toBe(CLOSE_UNPAIRED);
  const row = query(join(a.dataDir, DB_FILE), `SELECT revoked_at AS revokedAt, ended_reason AS reason FROM paired_devices WHERE id = ?`, deviceId);
  expect(row).toHaveLength(1);
  expect(row[0]!.revokedAt).not.toBeNull();
  expect(row[0]!.reason).toBe("signed-out");
  // From now on it is told it is unpaired: a second /unpair (the phone missed the 204) and any signed request.
  const again = await unpair();
  expect(again.status).toBe(HTTP_UNAUTHORIZED);
  expect(again.headers[REFUSAL_HEADER]).toBe("unpaired");
  const probe = await signedProbe(port, hostId, deviceId, phone.key);
  expect(probe.status).toBe(HTTP_UNAUTHORIZED);
  expect(probe.headers[REFUSAL_HEADER]).toBe("unpaired");
  await screenshot(a.page, t, "a-after-phone-unpair");
});

type NewChatOptionsWire = {
  agents: { id: string; models: { id: string }[] }[];
  accounts: { id: string; kind: string; label: string; isDefault: boolean; status: string }[];
  defaults: { agent: string; model: string; permissionMode: string; worktree: boolean };
};

// iPhone new chat (spec §12, contract 1.2): what the phone's new-chat and new-card sheets send, over
// the paired owner phone's wire. `GetNewChatOptions` gives the Mac composer's choices and defaults
// (first agent and model, `auto`, the default account, no worktree); `CreateThread` with them then
// `SendMessage` makes a thread whose turn runs, which the Mac's sidebar and the phone's Threads list
// show; `CreateCard` into Backlog makes a card that is not started (no thread, no badge).
// How this can fail: `GetNewChatOptions` missing from the access table or not answering the owner's
// accounts, `CreateThread` refused to a phone, the first message not starting a turn, a card the
// phone makes being started on its own.
test("phone-app-new-chat-wire", async () => {
  test.setTimeout(180_000);
  const t = "phone-app-new-chat-wire";
  const { a, url, host } = await openPhoneWindow(t);
  const phone = makePhone();
  const deviceId = await pairOwnerPhone(a, url, phone);
  const port = host.port!;
  const hostId = host.hostId!;
  const session = await remoteSession({ port, hostId, device: { deviceId, deviceKey: phone.key } });
  try {
    const first = session.stream("WatchWorkspace", {});
    const ws = (await first.waitFor((v) => v.length > 0, UI_MS)).at(-1) as WireWorkspace;
    first.interrupt();
    const projectId = ws.projects[0]!.project.id;

    // ---- the sheet's options: the Mac composer's defaults, the owner's accounts.
    const options = ok<NewChatOptionsWire>(await session.call("GetNewChatOptions", {}), "GetNewChatOptions");
    expect(options.agents.length).toBeGreaterThan(0);
    expect(options.defaults).toEqual({ agent: options.agents[0]!.id, model: options.agents[0]!.models[0]!.id, permissionMode: "auto", worktree: false });
    const account = options.accounts.find((x) => x.isDefault && x.kind === options.defaults.agent);
    expect(account, "the owner's phone sees the default account").toBeDefined();
    expect(account!.label.length).toBeGreaterThan(0);

    // ---- Send: CreateThread with the defaults, then the first message; the turn runs.
    const text = "hang from the phone's new chat";
    const created = ok<{ id: string; projectId: string; title: string; permissionMode: string }>(
      await session.call("CreateThread", {
        projectId,
        agent: options.defaults.agent,
        model: options.defaults.model,
        permissionMode: options.defaults.permissionMode,
        title: text,
        accountId: account!.id,
      }),
      "CreateThread",
    );
    expect(created).toMatchObject({ projectId, title: text, permissionMode: "auto" });
    const { turnId } = ok<{ turnId: string }>(await session.call("SendMessage", { threadId: created.id, text }), "SendMessage");
    expect(turnId.length).toBeGreaterThan(0);
    const events = session.stream("SubscribeThread", { threadId: created.id, afterSeq: 0 });
    const started = await events.waitFor((v) => v.some((e) => (e as SteerEvent).body.type === "turn-started"), UI_MS);
    events.interrupt();
    expect((started as SteerEvent[]).find((e) => e.body.type === "user-message")?.body.text).toBe(text);
    const onPhone = session.stream("WatchWorkspace", {});
    const running = (v: unknown) => (v as WireWorkspace).projects.flatMap((p) => p.threads).find((x) => x.id === created.id)?.status === "running";
    await onPhone.waitFor((v) => v.some(running), UI_MS);
    onPhone.interrupt();
    // The thread appears on the Mac, in its sidebar.
    await expect(a.page.locator(`[data-testid="thread-row"][data-thread-id="${created.id}"]`)).toBeVisible({ timeout: UI_MS });
    await screenshot(a.page, t, "a-phone-new-chat-on-mac");
    ok(await session.call("InterruptTurn", { threadId: created.id }), "InterruptTurn");
    expect((await waitTurnEnd(a.dataDir, created.id, turnId)).type).toBe("turn-interrupted");

    // ---- New card: made in Backlog with the sheet's options; never started by the phone's create.
    const card = ok<{ id: string; column: string; threadId: string | null; badge: string | null }>(
      await session.call("CreateCard", {
        projectId,
        column: "backlog",
        title: "Card from the phone",
        description: "made on the phone",
        agent: options.defaults.agent,
        model: options.defaults.model,
        permissionMode: "auto",
        accountId: account!.id,
      }),
      "CreateCard",
    );
    expect(card).toMatchObject({ column: "backlog", threadId: null, badge: null });
    const board = session.stream("WatchBoard", { projectId });
    const shown = (await board.waitFor((v) => v.some((b) => (b as BoardWire).cards.some((c) => c.id === card.id)), UI_MS)).at(-1) as BoardWire;
    board.interrupt();
    expect(shown.cards.find((c) => c.id === card.id)).toMatchObject({ title: "Card from the phone", column: "backlog", threadId: null, badge: null });
  } finally {
    session.close();
  }
});

test("phone-pairing-wrong-qr-is-another-person", async () => {
  const t = "phone-pairing-wrong-qr-is-another-person";
  const { a, url } = await openPhoneWindow(t);
  const phone = makePhone();
  const { socket, code } = await phoneReachesCode(url, phone, randomBytes(32).toString(B64));
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  await expect(prompt.getByTestId("pairing-prompt-who")).toContainText(COPY_NOT_VERIFIED);
  await expect(prompt.getByTestId("pairing-prompt-device")).toHaveText(COPY_WANTS);
  await expect(prompt).toHaveAttribute("data-kind", "person");
  await expect(prompt.getByTestId("pairing-prompt-code")).toHaveText(new RegExp(`^\\s*${code.split("").join("\\s*")}\\s*$`));
  await screenshot(a.page, t, "a-prompt-not-owner");
  // "Codes don't match" from the phone ends it on the host too, and nothing is stored.
  socket.send({ reject: "mismatch" });
  expect(await socket.next()).toEqual({ refused: "mismatch" });
  socket.close();
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  expect(query(join(a.dataDir, DB_FILE), `SELECT id FROM paired_devices WHERE device_kind = 'phone'`)).toHaveLength(0);
});
