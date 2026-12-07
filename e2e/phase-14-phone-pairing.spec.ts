// iPhone app M1 (docs/superpowers/specs/2026-12-07-iphone-app-design.md §4–§5): pairing a phone.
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
// in through the fake issuer; the host binds loopback and advertises a per-test service type.
import { createHash, createHmac, createECDH, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { rpcCard, streamValues } from "./helpers/board";
import { macNames, stopAll as stopDnsSd } from "./helpers/dns-sd";
import { FAKE_ACCOUNTS, FAKE_CLIENT, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance, p14, UI_MS } from "./helpers/phase14";
import { createThread, openSettings, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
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
/** `CONTRACT_VERSION` (contracts `remote.ts`) since `GetHostInfo` (iPhone M2). */
const CONTRACT = "1.1";
const CLOCK_SLACK_MS = 60_000;
const THREAD_TITLE = "Phone wire";
const TURN_TEXT = "hello from the phone test";

/** Copy (plan-chosen, contracts `PAIRING_COPY`). */
const COPY_PAIR_A_PHONE = "Pair a phone";
const COPY_SIGN_IN_GOOGLE = "Sign in with Google";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const COPY_PHONE_WAITING = /^Waiting for your iPhone · closes in \d+:\d{2}$/;
const COPY_PHONE_TITLE = "Pair an iPhone";
const COPY_YOUR_PHONE = "Your iPhone (scanned the code)";
const COPY_PHONE_LABEL = "iPhone";
const COPY_ANOTHER_PERSON = "Another person";
const COPY_NOT_VERIFIED = "not verified";

test.describe.configure({ mode: "serial" });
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
let namesBefore: ReturnType<typeof macNames> | undefined;

test.beforeAll(() => {
  namesBefore = macNames();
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
  expect(macNames(), "this Mac's ComputerName / LocalHostName changed during the test").toEqual(namesBefore);
});
test.afterAll(() => {
  writeReport();
});

// ---------------------------------------------------------------- the rig

/** The host: loopback, its own Bonjour type, signed in as the owner through the fake issuer. */
const launchHost = async (): Promise<Instance> => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const inst = await launchInstance("A", {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`,
      AFTERMATH_TEST_OIDC_DISCOVERY: issuer.discoveryUrl,
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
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
  await section.getByTestId("google-client-id").fill(FAKE_CLIENT.clientId);
  await section.getByTestId("google-client-secret").fill(FAKE_CLIENT.clientSecret);
  await section.getByTestId("google-client-save").click();
  await expect(section.getByTestId("sign-in-google")).toHaveText(COPY_SIGN_IN_GOOGLE, { timeout: UI_MS });
  const before = (await capturedUrls(inst)).length;
  await section.getByTestId("sign-in-google").click();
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
const openPhoneWindow = async (t: string): Promise<{ a: Instance; section: Locator; url: URL; host: PhoneHost }> => {
  const a = await launchHost();
  await signInOwner(a);
  const section = await remoteSection(a.page);
  const toggle = section.getByTestId("remote-access-switch");
  await expect(toggle).toBeEnabled({ timeout: UI_MS });
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", "true", { timeout: UI_MS });
  await remoteHost(a.page, (h) => h.on);
  const pairPhone = section.getByTestId("remote-pair-phone");
  await expect(pairPhone).toHaveText(COPY_PAIR_A_PHONE, { timeout: UI_MS });
  await pairPhone.click();
  const host = await remoteHost(a.page, (h) => h.pairing?.phoneUrl !== undefined);
  const qr = section.getByTestId("remote-phone-pairing");
  await expect(qr).toBeVisible({ timeout: UI_MS });
  await expect(qr.getByTestId("remote-phone-qr")).toBeVisible();
  await expect(qr.getByTestId("remote-phone-qr")).toHaveAttribute("aria-label", COPY_PHONE_TITLE);
  await expect(qr.getByTestId("remote-phone-url")).toHaveText(host.pairing!.phoneUrl!);
  await expect(section.getByTestId("remote-pairing-window")).toHaveText(COPY_PHONE_WAITING);
  await screenshot(a.page, t, "a-phone-qr");
  const raw = host.pairing!.phoneUrl!;
  expect(raw.startsWith(PHONE_URL_PREFIX)).toBe(true);
  return { a, section, url: new URL(raw), host };
};

/** The phone: a P-256 signing key (the Secure Enclave's curve) and a push key-agreement key. */
const makePhone = (): { key: KeyObject; devicePub: string; pushKexPub: string } => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const devicePub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, B64), Buffer.from(jwk.y, B64)]).toString(B64);
  const kex = createECDH("prime256v1");
  kex.generateKeys();
  return { key: privateKey, devicePub, pushKexPub: kex.getPublicKey().toString(B64) };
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
const phoneReachesCode = async (url: URL, phone: ReturnType<typeof makePhone>, mac: string | undefined): Promise<{ socket: Socket; code: string }> => {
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
  return { socket, code };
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
  await expect(prompt.getByTestId("pairing-prompt-name")).toHaveText(FAKE_ACCOUNTS.owner.name);
  await expect(prompt.getByTestId("pairing-prompt-verification")).toHaveText(COPY_PHONE_LABEL);
  await expect(prompt.getByTestId("pairing-prompt-device")).toHaveText(PHONE_NAME);
  await expect(prompt.getByTestId("pairing-prompt-kind")).toHaveText(COPY_YOUR_PHONE);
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
type WireWorkspace = { projects: { project: { id: string; name: string }; threads: { id: string; title: string; status: string; updatedAt: string }[] }[] };

// iPhone M2 (spec §3, §7.2): what the app's AftermathKit does once paired, over the same wire. `/hello`
// carries the contract (1.1) and a `Date` the phone takes its clock offset from; the P-256 signed `/rpc`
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

    // SubscribeThread from 0: the whole thread, seq 1.. without gaps, the message and the turn's end.
    const stored = storedEvents(a.dataDir, thread.id);
    const last = stored.at(-1)!.seq;
    const all = session.stream("SubscribeThread", { threadId: thread.id, afterSeq: 0 });
    const events = (await all.waitFor((v) => (v.at(-1) as WireEvent | undefined)?.seq === last, UI_MS)) as WireEvent[];
    all.interrupt();
    expect(events.map((e) => e.seq)).toEqual(stored.map((e) => e.seq));
    expect(events.find((e) => e.body.type === "user-message")?.body.text).toBe(TURN_TEXT);
    expect(events.some((e) => e.body.type === "turn-completed")).toBe(true);

    // A resume after seq k (the phone back from a drop) gets only seq > k.
    const k = Math.floor(last / 2);
    const rest = session.stream("SubscribeThread", { threadId: thread.id, afterSeq: k });
    const resumed = (await rest.waitFor((v) => (v.at(-1) as WireEvent | undefined)?.seq === last, UI_MS)) as WireEvent[];
    rest.interrupt();
    expect(resumed.map((e) => e.seq)).toEqual(stored.filter((e) => e.seq > k).map((e) => e.seq));

    // An unknown thread is NotFound, a typed failure the phone shows as words.
    const missing = session.stream("SubscribeThread", { threadId: "no-such-thread", afterSeq: 0 });
    expect(await missing.ended).toMatchObject({ ok: false, tag: "NotFound" });
  } finally {
    session.close();
  }
  await screenshot(a.page, t, "a-after-phone-rpc");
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

test("phone-pairing-wrong-qr-is-another-person", async () => {
  const t = "phone-pairing-wrong-qr-is-another-person";
  const { a, url } = await openPhoneWindow(t);
  const phone = makePhone();
  const { socket, code } = await phoneReachesCode(url, phone, randomBytes(32).toString(B64));
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  await expect(prompt.getByTestId("pairing-prompt-verification")).toHaveText(COPY_NOT_VERIFIED);
  await expect(prompt.getByTestId("pairing-prompt-device")).toHaveText(PHONE_NAME);
  await expect(prompt.getByTestId("pairing-prompt-kind")).toHaveText(COPY_ANOTHER_PERSON);
  await expect(prompt.getByTestId("pairing-prompt-code")).toHaveText(new RegExp(`^\\s*${code.split("").join("\\s*")}\\s*$`));
  await screenshot(a.page, t, "a-prompt-not-owner");
  // "Codes don't match" from the phone ends it on the host too, and nothing is stored.
  socket.send({ reject: "mismatch" });
  expect(await socket.next()).toEqual({ refused: "mismatch" });
  socket.close();
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  expect(query(join(a.dataDir, DB_FILE), `SELECT id FROM paired_devices WHERE device_kind = 'phone'`)).toHaveLength(0);
});
