// iPhone M6: the real app on the iOS
// simulator against a real host, four flows in order on one simulator:
// 1. pair: `simctl openurl` the window's pair link → the code on both → the host approves → the
//    phone lists the host's threads;
// 2. watch: a scripted turn started on the host streams to the phone; the phone shows its final text;
// 3. steer: Send from the phone reaches the host's thread; an approval card's Approve resolves it;
// 4. push: the host's captured APNs request (`AFTERMATH_TEST_APNS=capture:<dir>`) is delivered by
//    `simctl push`; the banner shows the Notification Service Extension's rewritten text, and the
//    captured body carries no title in clear;
// 5. new chat (spec §12): the compose button → message → Send; the thread opens on the phone and
//    shows on the Mac;
// 6. notification switches (spec §6.5, §7.3): Settings' per-host switches read and save the host's
//    push prefs; with the APNs key cleared on the Mac the phone says it needs one;
// 7. noise sniffer (iPhone Noise IK follow-up of the Noise spec): over every flow above, the host's
//    LAN tap (`AFTERMATH_TEST_LAN_TAP`, the passive observer's view) shows the phone's signed traffic
//    only inside Noise: its one signed plaintext request is `POST /noise-key`, and no Noise
//    connection carries a plaintext marker (its message, the RPC path, the signing headers);
// 8. approval snapshots (Calm redesign 5): a waiting tool approval, question and plan shot in light
//    and dark beside their design PNGs, then answered on the phone (Deny, answers, Start with Ask);
// 9. queue snapshots (Calm redesign 4): a message queued on the phone while the turn waits, the turn
//    stopped there (the queue pauses), shot in light and dark beside `iOS-Queue.png`, then removed.
//
// How this can fail (written before the code): the build or the simulator never comes up (said in
// words: CoreSimulatorService denied in a sandbox); the pair link opens nothing or no code; the
// phone's code differs from the host prompt's, or the phone is shown as another person though it
// carried the QR token; Approve never reaches the phone; no thread is listed; the turn's text
// arrives only at its end or not at all; the phone's message never reaches the host, or its Approve
// doesn't resolve the request; no push registration (the stand-in token never sent); the capture
// carries the title, command or thread id in clear; the extension leaves "New activity".
//
// The host is the phase-14 rig (loopback, scratch HOME/data/Keychain, signed in to an Aftermath
// account through the fake auth Worker, scripted agent); the phone is the Debug build with a software device key and a stand-in
// APNs token. Device lane: one device test at a time (playwright.config.ts `DEVICE_SPECS`).
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "../helpers/auth-browser";
import { streamValues, workspace } from "../helpers/board";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "../helpers/fake-oidc";
import {
  assertSimulatorReachable,
  buildForTesting,
  conversation,
  createSimulator,
  destroySimulator,
  openUrl,
  push,
  type Rig,
  runUiTest,
  type Sim,
  simScreenshot,
  startRig,
  notificationLog,
} from "../helpers/ios-sim";
import { disposeInstances, type Instance, launchInstance, p14, UI_MS } from "../helpers/phase14";
import { ensureOn, openAdvanced } from "../helpers/phase14-pairing";
import { iosLogsDir } from "../helpers/ios-devices.mjs";
import { isNoiseWire, tapConnections, wireConnections } from "../helpers/lan-tap";
import { createThread, openSettings, rpcDetailed, rpcValue, sendRpc, storedEvents, waitTurnEnd } from "../helpers/phase9";
import { target } from "../helpers/target";
import { macOnlySpec } from "../helpers/platform";

const { screenshot, evidence, record, writeReport } = p14;

/** Building the app and booting a fresh simulator: minutes on a cold cache. */
const SETUP_MS = 25 * 60_000;
/** One flow: an `xcodebuild test-without-building` run (its own launch overhead) plus the flow. */
const FLOW_MS = 8 * 60_000;
/** How long the spec waits for the phone's next step. */
const PHONE_MS = 4 * 60_000;
const TURN_MS = 60_000;
const PUSH_WAIT_MS = 30_000;
const DB_FILE = "aftermath.db";
const B64 = "base64url";

/** Copy (plan-chosen, contracts `PAIRING_COPY`), restated so a drift fails. */
const COPY_SIGN_IN_ACCOUNT = "Sign in";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const COPY_YOUR_PHONE = "Your iPhone (scanned the code)";
const KEY_ID = "ABCDE12345";
const TEAM_ID = "TEAM123456";
const copyKeySet = (count: number) => `Key ${KEY_ID} is set · ${count} iPhone(s) registered`;

/** The scripted agent (`e2e/fixtures/agent`): the fixture is the prompt's first word. */
const LISTED_TITLE = "Phone sim listed";
const WATCH_TITLE = "Phone sim watch";
const WATCH_PROMPT = "stream-watch watch";
/**
 * `stream-watch.json`: "Streaming watch: Lorem ipsum … ea commodo co." in 4-character chunks every
 * 400 ms (about 23 s from the first words to the last). The phone's XCUITest finds text by scanning
 * the whole accessibility tree, which takes seconds on the thread screen: `stream-slow`'s 6 s turn
 * could end between two scans and read as "all-at-once" though the phone streamed it.
 */
const WATCH_FIRST = "Streaming watch";
const WATCH_FINAL = "ea commodo co.";
const STEER_TITLE = "Phone sim steer";
const SEND_TEXT = "echo from the simulator";
/** `echo.json`: "You said: …". */
const REPLY_PREFIX = "You said:";
/** Words only SEND_TEXT's reply carries (not the opener's): the phone waits for its own reply. */
const REPLY_MARK = "from the simulator";
/** `tools.json`: asks to run Bash `pnpm test` (an approval in an ask thread). */
const TOOLS_TEXT = "tools please";
/**
 * What the host stored, as the test typed it. The simulator's keyboard may capitalize a message's
 * first letter ("Echo from the simulator") or leave a trailing space, as it does for anyone typing;
 * the agent still reads the same command (the fixtures' folder is case-insensitive), so only those
 * are set aside.
 */
const asTyped = (text: unknown): string => {
  if (typeof text !== "string") return String(text);
  // The keyboard may also leave a space after an accepted suggestion.
  const t = text.trim();
  return t.length > 0 ? t.charAt(0).toLowerCase() + t.slice(1) : t;
};
/** New chat (spec §12): the first message, the thread's title (one line, under 60 characters). */
const NEW_CHAT_TEXT = "echo new chat from the simulator";
const NEW_CHAT_MARK = "new chat from the simulator";
const NO_PROJECT_TEXT = "echo no project from the simulator";
const NO_PROJECT_MARK = "no project from the simulator";
const ATTACH_TEXT = "echo a pdf from the simulator";
/** The rig's PDF: 2048 bytes, so the phone's chip reads "2 KB". */
const PHONE_PDF_BYTES = 2048;
const PUSH_TITLE = "Phone sim secret push";
const PUSH_BODY = "Needs approval: Bash `pnpm test`";

type PhoneHost = { on: boolean; hostId: string | null; port: number | null; hostName: string; pairing: { phoneUrl?: string } | null };
type Captured = { env: string; path: string; headers: Record<string, string>; body: { aps: { category?: string; alert?: unknown }; e: string } };

// Serial on purpose: beforeAll builds and boots the iPhone app on one simulator that every test
// continues with (device lane, one device test at a time).
test.describe.configure({ mode: "serial" });
macOnlySpec("ios/iphone-sim.spec.ts");
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and call Apple");

let sim: Sim | undefined;
let rig: Rig | undefined;
let xctestrun = "";
let host: Instance | undefined;
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
let capture = "";
/** The host's LAN tap (the sniffer's view) and, beside it, `<tap>.plain` (the app's view). */
let tap = "";
let projectId = "";
let listedId = "";
let deviceId = "";
/** The stand-in APNs token the phone registers (`-AftermathTestPushToken`), 32 bytes as hex. */
const pushToken = randomBytes(32).toString("hex");
/**
 * The build log and each flow's log, result bundle, screenshots and pushed payloads: kept after the
 * run as its phone-side evidence (the report names them), swept by the next device-lane run once
 * this worker is gone (`sweepStaleIosLogs`).
 */
const logs = iosLogsDir(process.pid);

test.beforeAll(async ({}, info) => {
  info.setTimeout(SETUP_MS);
  assertSimulatorReachable();
  xctestrun = await buildForTesting(join(logs, "build.log"));
  sim = createSimulator();
  rig = await startRig();
  capture = mkdtempSync(join(tmpdir(), "aftermath-apns-"));
  tap = join(capture, "lan.tap");

  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  host = await launchInstance("A", {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_BONJOUR_TYPE: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`,
      AFTERMATH_AUTH_URL: issuer.authUrl,
      AFTERMATH_TEST_OPEN_EXTERNAL: "capture",
      AFTERMATH_TEST_APNS: `capture:${capture}`,
      AFTERMATH_TEST_LAN_TAP: tap,
    },
  });
  await signInOwner(host);
  const section = await remoteSection(host.page);
  await ensureOn(section);
  await remoteHost(host.page, (h) => h.on);
  await setApnsKey(section);

  projectId = (await workspace(host.page)).projects[0]!.project.id;
  listedId = (await usedThread(LISTED_TITLE)).id;
});

test.afterEach(async () => {
  const info = test.info();
  const phoneSide = phoneEvidence.get(info.title);
  if (phoneSide !== undefined) evidence(info.title, { phone: phoneSide });
  record(info.title, info.status ?? "unknown", info.duration);
});

test.afterAll(async () => {
  await disposeInstances([host]);
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  await rig?.close().catch(() => undefined);
  destroySimulator(sim);
  if (capture !== "") rmSync(capture, { recursive: true, force: true });
  writeReport();
});

// ---------------------------------------------------------------- the host side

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

const remoteSection = async (page: Page): Promise<Locator> => {
  const panel = await openSettings(page, "remote");
  const section = panel.getByTestId("settings-remote");
  await expect(section).toBeVisible({ timeout: UI_MS });
  return section;
};

const remoteHost = async (page: Page, until: (h: PhoneHost) => boolean): Promise<PhoneHost> => {
  const values = (await streamValues(page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => until(x as PhoneHost)), ms: UI_MS })) as PhoneHost[];
  const hit = [...values].reverse().find(until);
  if (hit === undefined) throw new Error(`WatchRemoteHost never matched: ${JSON.stringify(values.at(-1))}`);
  return hit;
};

/** Settings → Remote access → iPhone notifications: a P-256 .p8 made here (never stored in the repo). */
const setApnsKey = async (section: Locator, registered = 0): Promise<void> => {
  await openAdvanced(section);
  const notifications = section.getByTestId("iphone-notifications");
  await expect(notifications).toBeVisible({ timeout: UI_MS });
  const p8 = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  await notifications.getByTestId("apns-key-id").fill(KEY_ID);
  await notifications.getByTestId("apns-team-id").fill(TEAM_ID);
  await notifications.getByTestId("apns-p8").fill(p8);
  await notifications.getByTestId("apns-save").click();
  await expect(notifications.getByTestId("iphone-notifications-status")).toHaveText(copyKeySet(registered), { timeout: UI_MS });
};

const query = (sql: string, ...params: string[]): Record<string, unknown>[] => {
  const db = new DatabaseSync(join(host!.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  } finally {
    db.close();
  }
};

const capturedPushes = (): Captured[] =>
  readdirSync(capture)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(capture, f), "utf8")) as Captured);

/** The opening message every flow's thread gets before the phone looks for it (a listed thread has a turn). */
const OPENER = "echo ready for the phone";

/** A thread with one finished turn, so the phone's Threads list has it like any used thread. */
const usedThread = async (title: string, opts: { permissionMode?: "auto" | "ask" | "plan" } = {}) => {
  const a = host!;
  const thread = await createThread(a.page, projectId, title, opts);
  expect((await waitTurnEnd(a.dataDir, thread.id, await sendRpc(a.page, thread.id, OPENER), TURN_MS)).type).toBe("turn-completed");
  return thread;
};

/**
 * Where each flow's phone-side evidence went: its xcodebuild log, its result bundle (the XCUITest's
 * own screenshots are attached there) and the rig's `simctl io` screenshots. They stay beside the
 * logs, outside `e2e/artifacts` (whose PNGs must be page screenshots linked from the index); the
 * flow's evidence JSON names them.
 */
const phoneEvidence = new Map<string, { log: string; results: string; screenshots: string[] }>();

/** One flow's XCUITest, its conversation with the spec, and a simulator screenshot helper. */
const startFlow = (t: string, testName: string, env: Record<string, string>) => {
  rig!.reset();
  const kept = { log: join(logs, `${t}.log`), results: join(logs, `${t}-${Date.now()}.xcresult`), screenshots: [] as string[] };
  phoneEvidence.set(t, kept);
  const running = runUiTest({
    xctestrun,
    sim: sim!,
    test: testName,
    env: { AFTERMATH_RIG: rig!.address, AFTERMATH_E2E_PUSH_TOKEN: pushToken, ...env },
    log: kept.log,
    results: kept.results,
    ms: FLOW_MS,
  });
  const phone = conversation(rig!, running, t, PHONE_MS);
  const simShot = (step: string) => {
    const file = join(logs, `${t}--sim-${step}.png`);
    simScreenshot(sim!, file);
    kept.screenshots.push(file);
  };
  return { phone, simShot };
};

// ---------------------------------------------------------------- the flows

/**
 * The pairing flow: the Mac's "Pair a phone", the phone scans and checks the code, the owner
 * approves. Sets `deviceId`. `ios-sim-pair` runs it as its own test; the later flows call
 * `ensurePaired` instead of failing when they run alone (a re-run of one failed test, a `--grep`).
 */
const pairPhoneFlow = async (t: string): Promise<void> => {
  const a = host!;
  const section = await remoteSection(a.page);
  // Add a device › iPhone: the dialog opens its window and shows the QR.
  await section.getByTestId("remote-add-device").click();
  const dialog = a.page.getByTestId("add-device-dialog");
  await dialog.getByTestId("add-device-phone").click();
  await expect(dialog).toHaveAttribute("data-path", "phone", { timeout: UI_MS });
  await expect(dialog).toHaveAttribute("data-step", "scan", { timeout: UI_MS });
  const opened = await remoteHost(a.page, (h) => h.pairing?.phoneUrl !== undefined);
  const phoneUrl = opened.pairing!.phoneUrl!;
  await expect(dialog.getByTestId("remote-phone-qr")).toBeVisible({ timeout: UI_MS });
  await screenshot(a.page, t, "a-phone-qr");

  const { phone, simShot } = startFlow(t, "testPair", { AFTERMATH_E2E_THREAD_ID: listedId });
  await phone.says("ready");
  simShot("hosts");
  // What the system Camera does with the QR.
  openUrl(sim!, phoneUrl);
  const code = await phone.says("code");
  expect(code).toMatch(/^\d{6}$/);

  // The owner's prompt: an iPhone that scanned the code (the link's token), the same code.
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  await expect(prompt).toHaveAttribute("data-verification", "qr");
  await expect(prompt.getByTestId("pairing-prompt-who")).toContainText(COPY_YOUR_PHONE);
  await expect(prompt.getByTestId("pairing-prompt-code")).toHaveText(new RegExp(`^\\s*${code.split("").join("\\s*")}\\s*$`));
  const approve = prompt.getByTestId("pairing-prompt-approve");
  await expect(approve).toBeDisabled();
  await screenshot(a.page, t, "a-prompt");
  rig!.toPhone("code-checked");

  // The phone's "Codes match" enables Approve; the owner approves.
  await phone.says("waiting-approval");
  await expect(approve).toBeEnabled({ timeout: UI_MS });
  await approve.click();
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  // The dialog ends on Done; closing it leaves the host page free for the next flows.
  await expect(dialog).toHaveAttribute("data-step", "done", { timeout: UI_MS });
  await dialog.getByTestId("add-device-close").click();
  await expect(dialog).toHaveCount(0);
  await phone.says("threads");
  simShot("threads");
  await phone.passed();

  // Stored as the owner's phone, P-256, with a push key; registered with the stand-in token.
  const phones = query(
    `SELECT d.id AS id, d.key_alg AS keyAlg, a.kind AS accountKind FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id WHERE d.device_kind = 'phone' AND d.revoked_at IS NULL`,
  );
  expect(phones).toHaveLength(1);
  expect(phones[0]).toMatchObject({ keyAlg: "p256", accountKind: "owner" });
  deviceId = phones[0]!.id as string;
  expect(query(`SELECT device_id FROM device_push_keys WHERE device_id = ?`, deviceId)).toHaveLength(1);
  await expect.poll(() => query(`SELECT token, env FROM push_registrations WHERE device_id = ?`, deviceId), { timeout: UI_MS }).toEqual([{ token: pushToken, env: "sandbox" }]);
};

/** The phone is paired (by `ios-sim-pair`, or here first when this test runs without it, with one more flow's time). */
const ensurePaired = async (t: string): Promise<void> => {
  if (deviceId !== "") return;
  test.setTimeout(test.info().timeout + FLOW_MS);
  await pairPhoneFlow(`${t}-pair`);
  expect(deviceId, "the phone paired before this flow").not.toBe("");
};

test("ios-sim-pair", async () => {
  test.setTimeout(FLOW_MS);
  await pairPhoneFlow("ios-sim-pair");
});

// AFT-558: the app streams; the XCUITest has to see it. Under `stream-slow` (a ~6 s turn) this
// failed every run with "Expected streamed, Received all-at-once" although the app's own log
// showed every chunk folded and the transcript redrawn (4, 8, … 249 characters, every 100 ms).
// The XCUITest finds text by scanning the whole accessibility tree, seconds per scan on the
// thread screen, so a 6 s turn ends between two scans; 24-character chunks 1.5 s apart (still
// 6 s) failed the same way. Under `stream-watch` (~23 s) it passes, whatever the app's
// spinner, scroll-to-bottom, Markdown or lazy stack (each switched off once, each passed).
test("ios-sim-watch", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-watch";
  await ensurePaired(t);
  const a = host!;
  const thread = await usedThread(WATCH_TITLE);
  const { phone, simShot } = startFlow(t, "testWatch", { AFTERMATH_E2E_THREAD_ID: thread.id, AFTERMATH_E2E_FIRST_TEXT: WATCH_FIRST, AFTERMATH_E2E_FINAL_TEXT: WATCH_FINAL });
  await phone.says("watching");
  const turnId = await sendRpc(a.page, thread.id, WATCH_PROMPT);
  // The phone saw the turn's start before its end: it streamed.
  expect(await phone.says("final")).toBe("streamed");
  simShot("final");
  await phone.passed();
  expect((await waitTurnEnd(a.dataDir, thread.id, turnId, TURN_MS)).type).toBe("turn-completed");
  await screenshot(a.page, t, "a-after");
});

test("ios-sim-steer", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-steer";
  await ensurePaired(t);
  const a = host!;
  const thread = await usedThread(STEER_TITLE, { permissionMode: "ask" });
  const { phone, simShot } = startFlow(t, "testSteer", {
    AFTERMATH_E2E_THREAD_ID: thread.id,
    AFTERMATH_E2E_SEND_TEXT: SEND_TEXT,
    AFTERMATH_E2E_REPLY_PREFIX: REPLY_PREFIX,
    AFTERMATH_E2E_REPLY_MARK: REPLY_MARK,
    AFTERMATH_E2E_TOOLS_TEXT: TOOLS_TEXT,
  });
  const userMessages = () => storedEvents(a.dataDir, thread.id).filter((e) => e.type === "user-message");

  // The phone's message is the host thread's, and its turn ran.
  await phone.says("sent");
  let sent: ReturnType<typeof userMessages>[number] | undefined;
  const reached = await expect
    .poll(() => (sent = userMessages().find((e) => asTyped(e.body.text) === SEND_TEXT)) !== undefined, { timeout: UI_MS })
    .toBe(true)
    .then(
      () => true,
      () => false,
    );
  // Not found: say what the host has, in this thread and in any thread holding the message's words.
  expect(
    reached,
    `the phone's message reached the host's thread; its user messages: ${JSON.stringify(userMessages().map((e) => e.body.text))}; ` +
      `stored anywhere with "${REPLY_MARK}": ${JSON.stringify(query(`SELECT thread_id AS threadId, type, body FROM messages WHERE body LIKE ?`, `%${REPLY_MARK}%`))}; this thread: ${thread.id}`,
  ).toBe(true);
  expect((await waitTurnEnd(a.dataDir, thread.id, sent!.turnId, TURN_MS)).type).toBe("turn-completed");
  simShot("sent");
  rig!.toPhone("sent-checked");

  // Its approval: shown on the phone, approved there, resolved on the host.
  await phone.says("approval-shown");
  simShot("approval");
  const asked = storedEvents(a.dataDir, thread.id).find((e) => e.type === "approval-request");
  expect(asked, "the turn asked for approval").toBeDefined();
  await phone.says("approved");
  await phone.passed();
  await expect
    .poll(() => storedEvents(a.dataDir, thread.id).find((e) => e.type === "approval-resolved")?.body, { timeout: UI_MS })
    .toMatchObject({ requestId: asked!.body.requestId, decision: "approve" });
  expect(userMessages().map((e) => asTyped(e.body.text))).toEqual([OPENER, SEND_TEXT, TOOLS_TEXT]);
  await waitTurnEnd(a.dataDir, thread.id, asked!.turnId, TURN_MS);
  await screenshot(a.page, t, "a-after");
});

// Skipped: a simulator limit (AFT-558; iOS 26.5 runtime, Xcode 26.5). `simctl push` does not take
// the remote-notification path a Notification Service Extension runs on: CoreSimulatorBridge adds
// the payload as a local request, and the banner is posted at once with Apple's placeholder. The
// simulator's log from the push (run of 2026-12-17):
//   CoreSimulatorBridge [co.getaftermath.ios] Creating a user notification center
//   CoreSimulatorBridge [co.getaftermath.ios] Adding notification request 6C9A-012E to destinations: Default
//   usernotificationsd [com.apple.CoreSimulator.CoreSimulatorBridge] Entitlement check success: simulator
//   usernotificationsd [com.apple.CoreSimulator.CoreSimulatorBridge] Forwarding addRequest: co.getaftermath.ios
//   SpringBoard NCBulletinNotificationSource adding bulletin 6C9A-012E … Posting notification 6C9A-012E to destination SBNotificationBannerDestination
// The extension is installed and registered (`pluginkit -m -p com.apple.usernotifications.service`
// lists co.getaftermath.ios.NotificationService), yet nothing launches it: no pkd, launchd_sim or
// NotificationService line after the push. So its entitlements, Keychain group and Debug
// `.debug.dylib` build never come into play here. Not even its own fallback ("New activity on your
// Mac") shows, which it always delivers once it runs. Push is checked on a real phone through
// TestFlight instead (AFT-547).
test.fixme("ios-sim-push", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-push";
  await ensurePaired(t);
  const a = host!;
  const thread = await createThread(a.page, projectId, PUSH_TITLE, { permissionMode: "ask" });
  // ios-sim-pair left this row: only a newer write shows the relaunched app registered again.
  const registeredAt = () => query(`SELECT updated_at AS at FROM push_registrations WHERE device_id = ?`, deviceId)[0]?.at as string | undefined;
  const pairedAt = registeredAt();
  expect(pairedAt, "ios-sim-pair registered").toBeDefined();
  const { phone, simShot } = startFlow(t, "testPush", {
    AFTERMATH_E2E_LISTED_THREAD_ID: listedId,
    AFTERMATH_E2E_PUSH_TITLE: PUSH_TITLE,
    AFTERMATH_E2E_PUSH_BODY: PUSH_BODY,
  });

  // Launched and connected: registered again (a fresh write, not pair's row) with the stand-in token.
  await phone.says("launched");
  await expect
    .poll(() => (registeredAt() ?? "") > pairedAt!, { timeout: UI_MS, message: "the relaunched app registered its token again" })
    .toBe(true);
  expect(query(`SELECT token FROM push_registrations WHERE device_id = ?`, deviceId)).toEqual([{ token: pushToken }]);
  rig!.toPhone("registered");
  await phone.says("home");

  // An approval in an ask thread: the host captures the APNs request it would send to Apple.
  const before = capturedPushes().length;
  const turnId = await sendRpc(a.page, thread.id, TOOLS_TEXT);
  let asked: Captured | undefined;
  await expect
    .poll(
      () => {
        asked = capturedPushes()
          .slice(before)
          .find((c) => c.path === `/3/device/${pushToken}` && c.body.aps.category === "APPROVAL");
        return asked !== undefined;
      },
      { timeout: PUSH_WAIT_MS },
    )
    .toBe(true);
  // What Apple sees: the placeholder, no title, command or thread id in clear.
  expect(asked!.body.aps.alert).toEqual({ title: "Aftermath", body: "New activity" });
  const wire = JSON.stringify(asked);
  for (const secret of [PUSH_TITLE, "pnpm test", thread.id]) expect(wire).not.toContain(secret);
  expect(Buffer.from(asked!.body.e, B64).length).toBeGreaterThan(28);

  // Delivered as Apple would; the phone's extension opens it.
  const pushedAt = new Date(Date.now() - 5_000);
  push(sim!, asked!.body, logs);
  rig!.toPhone("pushed");
  // Evidence for the report whatever the phone finds: the screen a few seconds after delivery.
  await new Promise((done) => setTimeout(done, 6_000));
  simShot("delivered");
  await test.info().attach("push-delivered.png", { path: join(logs, `${t}--sim-delivered.png`), contentType: "image/png" });
  const shown = await phone.says("shown");
  simShot("banner");
  // The banner still says what Apple saw: the extension did not run (its own fallback would name
  // the Mac). The simulator's push log says why; kept beside the flow's logs.
  const extensionLog = shown.includes(PUSH_TITLE) ? "" : notificationLog(sim!, join(logs, `${t}--notification-log.txt`), pushedAt);
  expect(shown, `the Notification Service Extension rewrote the banner; the simulator's push log ends:\n${extensionLog}`).toContain(PUSH_TITLE);
  await phone.passed();
  expect(shown).toContain(PUSH_BODY);
  expect(shown).not.toContain("New activity");

  // Leave nothing pending: deny it on the host, the turn ends.
  const request = storedEvents(a.dataDir, thread.id).find((e) => e.type === "approval-request");
  expect(request).toBeDefined();
  expect((await rpcDetailed(a.page, "RespondToApproval", { threadId: thread.id, requestId: request!.body.requestId, decision: "deny" })).ok).toBe(true);
  await waitTurnEnd(a.dataDir, thread.id, turnId, TURN_MS);
  await screenshot(a.page, t, "a-after");
});

// iPhone spec §12 (contract 1.2): New chat from the phone. The compose button opens the sheet with
// the message focused and the host's options; Send makes the thread with the Mac's defaults, sends
// the first message and opens the thread, whose reply streams in; the thread is on the Mac (its
// sidebar) with that message as its first user message and its title.
// How this can fail: no compose button (the phone reading the host as older than 1.2); the sheet
// without focus or options (`GetNewChatOptions` refused); Send making no thread, or a thread without
// the message; the thread not opening on the phone or not shown on the Mac.
test("ios-sim-new-chat", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-new-chat";
  await ensurePaired(t);
  const a = host!;
  const { phone, simShot } = startFlow(t, "testNewChat", {
    AFTERMATH_E2E_LISTED_THREAD_ID: listedId,
    AFTERMATH_E2E_NEW_CHAT_TEXT: NEW_CHAT_TEXT,
    AFTERMATH_E2E_REPLY_PREFIX: REPLY_PREFIX,
    AFTERMATH_E2E_REPLY_MARK: NEW_CHAT_MARK,
  });
  await phone.says("sent");
  simShot("new-chat-thread");
  await phone.passed();

  // The thread the phone made: in this project, titled by its message, run on the Mac's defaults.
  type MadeThread = { id: string; title: string; projectId: string; permissionMode: string };
  const made = ((await workspace(a.page)).projects.flatMap((p) => p.threads) as unknown as MadeThread[]).find((x) => asTyped(x.title) === NEW_CHAT_TEXT);
  expect(made, "the phone's new chat is in the host's workspace").toBeDefined();
  expect(made).toMatchObject({ projectId, permissionMode: "auto" });
  const userMessages = storedEvents(a.dataDir, made!.id).filter((e) => e.type === "user-message");
  expect(userMessages.map((e) => asTyped(e.body.text))).toEqual([NEW_CHAT_TEXT]);
  expect((await waitTurnEnd(a.dataDir, made!.id, userMessages[0]!.turnId, TURN_MS)).type).toBe("turn-completed");
  // And on the Mac: its sidebar lists it.
  await expect(a.page.locator(`[data-testid="thread-row"][data-thread-id="${made!.id}"]`)).toBeVisible({ timeout: UI_MS });
  await screenshot(a.page, t, "a-after");
});

// A chat without a project: "No project" in the new chat's project list; the host keeps the thread in
// its daily threads (the General project), not in the rig's project.
// How this can fail: no such row; Send staying off without a project; the thread landing in the
// project, or refused by the host.
test("ios-sim-new-chat-no-project", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-new-chat-no-project";
  await ensurePaired(t);
  const a = host!;
  const { phone, simShot } = startFlow(t, "testNewChatNoProject", {
    AFTERMATH_E2E_LISTED_THREAD_ID: listedId,
    AFTERMATH_E2E_NEW_CHAT_TEXT: NO_PROJECT_TEXT,
    AFTERMATH_E2E_REPLY_PREFIX: REPLY_PREFIX,
    AFTERMATH_E2E_REPLY_MARK: NO_PROJECT_MARK,
  });
  await phone.says("sent");
  simShot("new-chat-no-project-thread");
  await phone.passed();

  const entry = (await workspace(a.page)).projects.find((p) => p.threads.some((x) => asTyped(x.title) === NO_PROJECT_TEXT));
  expect(entry, "the phone's new chat is in the host's workspace").toBeDefined();
  expect(entry!.project).toMatchObject({ kind: "general" });
  expect(entry!.project.id).not.toBe(projectId);
  await screenshot(a.page, t, "a-after");
});

// Any file from the phone (card "iPhone composer: attach any file"): Attach files adds a PDF to the
// new chat as a chip with its name and size; Send uploads it through Begin/Append/CommitAttachment
// and the host judges it `pdf` by its bytes; the first message carries it and the phone's thread
// shows it as a file row. The system document picker runs out of process, so the rig's PDF stands
// in for the pick (`-AftermathTestPickFile`, a Debug-only switch); the upload and send are real.
// How this can fail: no Attach files button; the chip without the name or size; the upload sent
// with a wrong mime or refused; the message without the attachment, or it judged other than `pdf`.
test("ios-sim-attach-pdf", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-attach-pdf";
  await ensurePaired(t);
  const a = host!;
  const dir = mkdtempSync(join(tmpdir(), "aftermath-phone-pdf-"));
  const pdfName = "Phone spec.pdf";
  const head = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");
  writeFileSync(join(dir, pdfName), Buffer.concat([head, Buffer.alloc(PHONE_PDF_BYTES - head.length, 0x20)]));
  const { phone, simShot } = startFlow(t, "testAttachFile", {
    AFTERMATH_E2E_LISTED_THREAD_ID: listedId,
    AFTERMATH_E2E_PDF_PATH: join(dir, pdfName),
    AFTERMATH_E2E_PDF_SIZE: "2 KB",
    AFTERMATH_E2E_ATTACH_TEXT: ATTACH_TEXT,
  });
  await phone.says("sent");
  simShot("attach-file-thread");
  await phone.passed();

  type MadeThread = { id: string; title: string };
  // Typed on the simulator's keyboard, like the new-chat flow's: its title is matched as typed, and
  // case aside (the keyboard may also autocorrect "pdf" to "PDF").
  const threads = ((await workspace(a.page)).projects.flatMap((p) => p.threads) as unknown as MadeThread[]);
  const made = threads.find((x) => asTyped(x.title) === ATTACH_TEXT || (typeof x.title === "string" && x.title.trim().toLowerCase() === ATTACH_TEXT));
  expect(made, `the phone's new chat is in the host's workspace; its threads: ${JSON.stringify(threads.map((x) => x.title))}`).toBeDefined();
  const userMessages = storedEvents(a.dataDir, made!.id).filter((e) => e.type === "user-message");
  expect(userMessages).toHaveLength(1);
  expect(userMessages[0]!.body.attachments).toEqual([
    expect.objectContaining({ name: pdfName, kind: "pdf", mime: "application/pdf", size: PHONE_PDF_BYTES }),
  ]);
  rmSync(dir, { recursive: true, force: true });
  await screenshot(a.page, t, "a-after");
});

// iPhone M5 follow-up (spec §6.5, §7.3): Settings → the host's Notifications group. The phone reads
// its switches (`GetPushPrefs`) and saves a flip (`SetPushPrefs`) into the host's `push_prefs`; with
// the host's APNs key cleared it says "<host> can't send notifications: it has no APNs key." instead.
// How this can fail: no group, or no switches with a key set (`configured` misread); a flip that
// never reaches `push_prefs`, or touches the other switches; the switches still shown without a key,
// or the no-key words without the host's name; the saved switch not read back after the key returns.
// (Permission denied on the phone is not driven here: the simulator's grant can't be revoked from the
// rig; `PushSettingsState` covers it in AftermathKit's tests.)
test("ios-sim-notification-switches", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-notification-switches";
  await ensurePaired(t);
  const a = host!;
  const { hostId, hostName } = await remoteHost(a.page, (h) => h.hostId !== null);
  const prefs = () => query(`SELECT approvals, turns, cards FROM push_prefs WHERE device_id = ?`, deviceId);
  const { phone, simShot } = startFlow(t, "testNotificationSwitches", { AFTERMATH_E2E_LISTED_THREAD_ID: listedId, AFTERMATH_E2E_HOST_ID: hostId! });

  // Key set: the three switches, all on.
  await phone.says("switches");
  simShot("switches");

  // Turns off from the phone: saved on the host, the others untouched.
  await phone.says("turns-off");
  await expect.poll(prefs, { timeout: UI_MS, message: "the phone's flip reached push_prefs" }).toEqual([{ approvals: 1, turns: 0, cards: 1 }]);

  // The owner clears the APNs key on the Mac.
  const section = await remoteSection(a.page);
  await openAdvanced(section);
  const notifications = section.getByTestId("iphone-notifications");
  await notifications.getByTestId("iphone-notifications-clear").click();
  await expect(notifications.getByTestId("iphone-notifications-status")).toHaveAttribute("data-configured", "false", { timeout: UI_MS });
  await screenshot(a.page, t, "a-key-cleared");
  rig!.toPhone("key-cleared");

  // The phone says the key is missing, naming the host, instead of the switches.
  expect(await phone.says("nokey")).toBe(`${hostName} can't send notifications: it has no APNs key.`);
  simShot("nokey");

  // Key back (this phone is registered): the switches return with Turns still off; the phone turns it on.
  await setApnsKey(section, 1);
  rig!.toPhone("key-set");
  await phone.says("turns-on");
  simShot("restored");
  await phone.passed();
  await expect.poll(prefs, { timeout: UI_MS, message: "turning it back on reached push_prefs" }).toEqual([{ approvals: 1, turns: 1, cards: 1 }]);
});

// iPhone UI uplift (2026-12-08): a screenshot of each main screen in light and in dark, for the
// report. The phone walks the screens (`testSnapshots`) and waits at each for the rig's own
// `simctl io` shot (`<screen>-<appearance>`), kept in the flow's evidence beside the XCUITest's.
// Calm redesign 2: Board, Settings and Macs are reached by their tabs in the floating tab bar (the
// old `board-button`, `settings-button` and `hosts-button` identifiers name the tabs), the thread
// by a row of the Chats tab, and New chat by the Chats header's "New" pill.
// How this can fail: a screen's identifier lost in the restyle (the walk stops there), the splash
// never giving way to the threads, the appearance switch not applying, the tab bar not answering.
// Calm redesign 6: the new-card sheet (from the board's "Card" pill) and the new-chat project list
// (from the new-chat sheet's project chip) are shot too.
const SNAPSHOT_SCREENS = ["threads", "thread", "board", "new-card", "new-chat", "new-chat-project", "settings", "hosts"];
test("ios-sim-ui-snapshots", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-ui-snapshots";
  await ensurePaired(t);
  const thread = await usedThread("Phone sim snapshots");
  const { phone, simShot } = startFlow(t, "testSnapshots", { AFTERMATH_E2E_LISTED_THREAD_ID: listedId, AFTERMATH_E2E_THREAD_ID: thread.id });
  for (const appearance of ["light", "dark"]) {
    for (const screen of SNAPSHOT_SCREENS) {
      const name = `${screen}-${appearance}`;
      await phone.says(`shot-${name}`);
      simShot(name);
      rig!.toPhone(`taken-${name}`);
    }
  }
  await phone.says("done");
  await phone.passed();
  expect(phoneEvidence.get(t)!.screenshots).toHaveLength(SNAPSHOT_SCREENS.length * 2);

  await pairWithDesign(t, Object.fromEntries(SNAPSHOT_SCREENS.map((screen) => [screen, CALM_DESIGN_SCREEN[screen]!])));
  expectBothSchemes(t, SNAPSHOT_SCREENS);
});

// Calm redesign card 7 (2026-12-16): the setup's steps, Add a Mac's steps and the Unpair
// confirmation, light and dark, each beside its design PNG. The phone opens each on a fresh launch
// with Debug-only arguments (`-AftermathTestOnboardingStep`, `-AftermathTestPairPhase`, a stand-in
// flow that pairs nothing) and forces the scheme with `-AftermathTestAppearance`: the simulator's
// own appearance switch (XCUIDevice, `simctl ui`) left the screen light.
// How this can fail: a step's identifier lost in the restyle (the walk stops there), the test step
// argument not opening the setup on a paired phone, the Unpair dialog's Cancel unpairing.
const CALM_SETUP_SCREENS: Record<string, string> = {
  // Held by -AftermathTestHoldSplash once the mark is drawn. iOS-NotificationsAsk.png has no shot:
  // it is Apple's own permission alert over the Notifications step (shot above), and whether the
  // simulator shows it depends on a permission state simctl cannot reset.
  splash: "Splash",
  "setup-welcome": "Welcome",
  "setup-sign-in": "SignIn",
  "setup-no-answer": "NoAnswer",
  "setup-notifications": "Notifications",
  "pair-scan": "PairScan",
  "pair-code": "PairCode",
  "pair-wait": "PairWait",
  "pair-done": "PairDone",
  unpair: "Unpair",
};
test("ios-sim-calm-setup-snapshots", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-calm-setup-snapshots";
  expect(deviceId, "needs ios-sim-pair").not.toBe("");
  const { hostId } = await remoteHost(host!.page, (h) => h.hostId !== null);
  const { phone, simShot } = startFlow(t, "testCalmSetupSnapshots", { AFTERMATH_E2E_HOST_ID: hostId! });
  try {
    for (const appearance of ["light", "dark"]) {
      for (const screen of Object.keys(CALM_SETUP_SCREENS)) {
        const name = `${screen}-${appearance}`;
        await phone.says(`shot-${name}`);
        simShot(name);
        rig!.toPhone(`taken-${name}`);
      }
    }
  } catch (error) {
    // Evidence in the report (the phone's own logs are swept by the next simulator run).
    simShot("failure");
    await test.info().attach("calm-setup-failure.png", { path: join(logs, `${t}--sim-failure.png`), contentType: "image/png" });
    // Also kept outside the logs folder, which the next simulator run sweeps: the screen and the
    // phone's result bundle (its "App UI hierarchy" attachment names every element).
    const kept = join(tmpdir(), "aftermath-calm-setup-evidence");
    rmSync(kept, { recursive: true, force: true });
    mkdirSync(kept, { recursive: true });
    copyFileSync(join(logs, `${t}--sim-failure.png`), join(kept, "failure.png"));
    const results = phoneEvidence.get(t)?.results;
    if (results !== undefined && existsSync(results)) cpSync(results, join(kept, "phone.xcresult"), { recursive: true });
    throw error;
  }
  await phone.says("done");
  await phone.passed();
  // Cancel kept the pairing: the phone is still the host's.
  expect(query(`SELECT id FROM paired_devices WHERE id = ? AND revoked_at IS NULL`, deviceId)).toHaveLength(1);
  await pairWithDesign(t, CALM_SETUP_SCREENS);
  expectBothSchemes(t, Object.keys(CALM_SETUP_SCREENS));
  // The review set: each screen's light and dark shot beside its design PNG.
  const review = join(logs, "calm-review");
  for (const design of Object.values(CALM_SETUP_SCREENS)) {
    for (const appearance of ["dark", "light"]) {
      expect(existsSync(join(review, `${design}-sim-${appearance}.png`)), `calm-review has ${design}-sim-${appearance}.png`).toBe(true);
    }
    if (existsSync(join(CALM_DESIGN_PNGS, `iOS-${design}.png`))) {
      expect(existsSync(join(review, `iOS-${design}.png`)), `calm-review has iOS-${design}.png beside its shots`).toBe(true);
    }
  }
});

/**
 * Each screen's dark shot is not its light one: the scheme switch reached the screen (a first run
 * of card 7 saved two light shots, byte for byte the same, as the "dark" and "light" pair).
 */
const expectBothSchemes = (t: string, screens: string[]) => {
  for (const screen of screens) {
    const light = readFileSync(join(logs, `${t}--sim-${screen}-light.png`));
    const dark = readFileSync(join(logs, `${t}--sim-${screen}-dark.png`));
    expect(dark.equals(light), `the ${screen} dark shot differs from the light one`).toBe(false);
  }
};

/** The design's screen name (`iOS-<Screen>.png`) for each snapshot screen. */
const CALM_DESIGN_SCREEN: Record<string, string> = {
  threads: "Chats",
  thread: "Thread",
  board: "Board",
  "new-card": "NewCard",
  "new-chat": "NewChat",
  "new-chat-project": "NewChatProject",
  settings: "Settings",
  hosts: "Macs",
};
const CALM_DESIGN_PNGS = process.env.AFTERMATH_IOS_DESIGN_PNGS ?? "/Volumes/Development/aftermath-docs/design/ios/png";

/** Copies `<t>--sim-<screen>-<appearance>.png` as `<Design>-sim-<appearance>.png` beside `iOS-<Design>.png`. */
const pairWithDesign = async (t: string, screens: Record<string, string>) => {
  const review = join(logs, "calm-review");
  mkdirSync(review, { recursive: true });
  for (const [screen, design] of Object.entries(screens)) {
    const png = join(CALM_DESIGN_PNGS, `iOS-${design}.png`);
    if (existsSync(png)) {
      copyFileSync(png, join(review, `iOS-${design}.png`));
      await test.info().attach(`iOS-${design}.png`, { path: png, contentType: "image/png" });
    }
    for (const appearance of ["dark", "light"]) {
      const shot = join(logs, `${t}--sim-${screen}-${appearance}.png`);
      expect(existsSync(shot), `the ${screen} ${appearance} shot was taken`).toBe(true);
      expect(statSync(shot).size, `the ${screen} ${appearance} shot is an image`).toBeGreaterThan(0);
      const named = join(review, `${design}-sim-${appearance}.png`);
      copyFileSync(shot, named);
      await test.info().attach(`${design}-sim-${appearance}.png`, { path: named, contentType: "image/png" });
    }
  }
};

// Calm redesign 5 (the approval card, the question, the plan): three ask threads each waiting on
// the phone (a Bash approval, an `AskUserQuestion`, an `ExitPlanMode`), shot in light and dark
// beside `iOS-Thread.png`, `iOS-Question.png` and `iOS-Plan.png`; then the phone answers each
// (Deny, two answers and Send, Start with Ask), plus four more waiting threads answered with
// Always allow, Allow this folder, Start with Auto and Revise; the host resolves each as decided.
// How this can fail: a card never shows its action (the redesign lost an identifier); a tap
// resolves nothing or the wrong decision; a waiting card stays after it is answered.
const APPROVAL_SCREENS: Record<string, string> = { approval: "Thread", question: "Question", plan: "Plan" };
// Calm redesign 3: first, the Chats list with those three rows waiting on the phone; the phone
// checks each row's warning dot ("Waiting for approval") before the shot. It is paired as
// `Chats-sim-<appearance>.png`, replacing the idle list from ios-sim-ui-snapshots, as it is the
// state iOS-Chats.png draws. (ChatsMenu: no long-press menu, its actions don't all exist yet;
// ChooseMac: needs a signed-in account, which this rig has none of.)
const WAITING_SCREENS: Record<string, string> = { "chats-waiting": "Chats", ...APPROVAL_SCREENS };
/** What the phone's Revise sends back to the plan. */
const REVISE_TEXT = "Cover the last lane too";

test("ios-sim-approval-snapshots", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-approval-snapshots";
  await ensurePaired(t);
  const a = host!;
  const asked = (threadId: string) => storedEvents(a.dataDir, threadId).find((e) => e.type === "approval-request");
  const resolved = (threadId: string) => storedEvents(a.dataDir, threadId).find((e) => e.type === "approval-resolved");
  const waiting = async (title: string, prompt: string, permissionMode: "auto" | "ask" | "plan" = "ask") => {
    const thread = await usedThread(title, { permissionMode });
    await sendRpc(a.page, thread.id, prompt);
    await expect.poll(() => asked(thread.id) !== undefined, { timeout: TURN_MS, message: `${title} asks the phone` }).toBe(true);
    return thread;
  };
  // Shot, then answered: Deny, two answers and Send, Start with Ask.
  const tool = await waiting("Phone sim approval", TOOLS_TEXT);
  const question = await waiting("Phone sim question", "phone-question please");
  const plan = await waiting("Phone sim plan", "phone-plan please", "plan");
  // Answered only: Always allow (an ask-mode Bash), Allow this folder (an Ask-mode write outside the
  // project, `write-outside.json`), Start with Auto, and Revise with words. The folder thread asks in
  // Ask mode: this spec's project sits in the temp dir, so `../outside.txt` is in a writable root,
  // which Auto lets through unasked and Ask asks about with "Allow this folder" (`approval-gate.ts`).
  const always = await waiting("Phone sim always", TOOLS_TEXT);
  const folder = await waiting("Phone sim folder", "write-outside", "ask");
  const planAuto = await waiting("Phone sim plan auto", "phone-plan please", "plan");
  const planRevise = await waiting("Phone sim plan revise", "phone-plan please", "plan");
  expect(asked(always.id)!.body, "an owner's ask-mode Bash offers Always").toMatchObject({ allowAlways: true });
  expect(asked(folder.id)!.body, "a write outside the project offers its folder").toMatchObject({ reason: "outside-cwd", allowAlways: "folder" });
  const { phone, simShot } = startFlow(t, "testApprovalSnapshots", {
    AFTERMATH_E2E_LISTED_THREAD_ID: listedId,
    AFTERMATH_E2E_TOOL_THREAD_ID: tool.id,
    AFTERMATH_E2E_QUESTION_THREAD_ID: question.id,
    AFTERMATH_E2E_PLAN_THREAD_ID: plan.id,
    AFTERMATH_E2E_ALWAYS_THREAD_ID: always.id,
    AFTERMATH_E2E_FOLDER_THREAD_ID: folder.id,
    AFTERMATH_E2E_PLAN_AUTO_THREAD_ID: planAuto.id,
    AFTERMATH_E2E_PLAN_REVISE_THREAD_ID: planRevise.id,
    AFTERMATH_E2E_REVISE_TEXT: REVISE_TEXT,
  });
  for (const appearance of ["light", "dark"]) {
    for (const screen of Object.keys(WAITING_SCREENS)) {
      const name = `${screen}-${appearance}`;
      await phone.says(`shot-${name}`);
      simShot(name);
      rig!.toPhone(`taken-${name}`);
    }
  }
  await phone.says("done");
  await phone.passed();
  expect(phoneEvidence.get(t)!.screenshots).toHaveLength(Object.keys(WAITING_SCREENS).length * 2);

  const decided = (id: string) => resolved(id)?.body as Record<string, unknown> | undefined;
  const expectDecided = async (id: string, what: string, body: Record<string, unknown>) => {
    await expect.poll(() => decided(id) !== undefined, { timeout: UI_MS, message: `the phone's ${what} resolved its request` }).toBe(true);
    expect(decided(id), what).toMatchObject({ requestId: asked(id)!.body.requestId, ...body });
  };
  await expectDecided(tool.id, "Deny", { decision: "deny" });
  await expectDecided(always.id, "Always allow", { decision: "approve-always" });
  await expectDecided(folder.id, "Allow this folder", { decision: "approve-folder" });
  await expectDecided(question.id, "answers", {
    decision: "approve",
    answers: {
      "Where should a card dropped on the gap go?": "Nearest lane",
      "Which tests should run after the fix?": "lane-drag e2e, Board unit tests",
    },
  });
  await expectDecided(plan.id, "Start with Ask", { decision: "approve", mode: "ask" });
  await expectDecided(planAuto.id, "Start with Auto", { decision: "approve", mode: "auto" });
  await expectDecided(planRevise.id, "Revise", { decision: "deny", feedback: REVISE_TEXT });
  await pairWithDesign(t, WAITING_SCREENS);
  expectBothSchemes(t, Object.keys(WAITING_SCREENS));
});

// Calm redesign 4 (the queue): a thread waiting on an approval; the phone queues a message, stops
// the turn (the queue pauses: "Paused: the last turn was stopped" with Send now), and is shot in
// light and dark with words typed in the composer beside `iOS-Queue.png`; then it removes the
// queued message, and the host's queue never sent it.
// How this can fail: Send doesn't queue while the turn runs; Stop leaves the queue unpaused; the
// restyle lost `composer-stop`, `queue-send-now` or `queue-remove-*`; Remove leaves the message.
const QUEUE_TEXT = "Then run the visual snapshots too";
const DRAFT_TEXT = "Also check the drag ghost on Safari";
test("ios-sim-queue-snapshots", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-queue-snapshots";
  await ensurePaired(t);
  const a = host!;
  const thread = await usedThread("Phone sim queue", { permissionMode: "ask" });
  await sendRpc(a.page, thread.id, TOOLS_TEXT);
  await expect
    .poll(() => storedEvents(a.dataDir, thread.id).some((e) => e.type === "approval-request"), { timeout: TURN_MS, message: "the turn waits on its approval" })
    .toBe(true);
  const { phone, simShot } = startFlow(t, "testQueueSnapshots", {
    AFTERMATH_E2E_LISTED_THREAD_ID: listedId,
    AFTERMATH_E2E_THREAD_ID: thread.id,
    AFTERMATH_E2E_QUEUE_TEXT: QUEUE_TEXT,
    AFTERMATH_E2E_DRAFT_TEXT: DRAFT_TEXT,
  });
  await phone.says("paused");
  await expect
    .poll(() => storedEvents(a.dataDir, thread.id).some((e) => e.type === "turn-interrupted"), { timeout: UI_MS, message: "the phone's Stop interrupted the turn" })
    .toBe(true);
  for (const appearance of ["light", "dark"]) {
    const name = `queue-${appearance}`;
    await phone.says(`shot-${name}`);
    simShot(name);
    rig!.toPhone(`taken-${name}`);
  }
  await phone.says("done");
  await phone.passed();
  // Removed while paused: the queued words never became a message of the thread.
  const texts = storedEvents(a.dataDir, thread.id).filter((e) => e.type === "user-message").map((e) => asTyped(e.body.text));
  expect(texts, "the removed message was never sent").not.toContain(asTyped(QUEUE_TEXT));
  expect(texts, "the draft stays a draft").not.toContain(asTyped(DRAFT_TEXT));
  await pairWithDesign(t, { queue: "Queue" });
  expectBothSchemes(t, ["queue"]);
});

// AFT-539: after a turn ends, the phone offers the desktop composer's suggested next message
// (AFT-530) as a chip over the input; shot in light and dark. A tap fills the input and sends
// nothing; typing hides it; Settings › Chat › "Suggest next message" off on the Mac hides it.
// How this can fail: AftermathKit still reads `suggestion` as unknown (no chip); the chip shows the
// suggestion as a turn part; a tap sends the message; typing leaves it up; the phone never reads
// the Mac's setting (the chip stays when it is off).
/** `e2e/fixtures/agent/suggest.json`: its reply, then the suggestion the agent reports after it. */
const SUGGEST_PROMPT = "suggest the next step";
const SUGGESTION = "Run the tests";
test("ios-sim-suggestion-chip", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-suggestion-chip";
  await ensurePaired(t);
  const a = host!;
  const thread = await createThread(a.page, projectId, "Phone sim suggestion");
  expect((await waitTurnEnd(a.dataDir, thread.id, await sendRpc(a.page, thread.id, SUGGEST_PROMPT), TURN_MS)).type).toBe("turn-completed");
  const suggestions = () => storedEvents(a.dataDir, thread.id).filter((e) => e.type === "suggestion").map((e) => (e.body as { text: string }).text);
  await expect.poll(suggestions, { timeout: 5_000, message: "the turn's suggestion is stored" }).toEqual([SUGGESTION]);
  const userMessages = () => storedEvents(a.dataDir, thread.id).filter((e) => e.type === "user-message").length;
  const setSuggest = (suggestNext: boolean) => rpcValue(a.page, "UpdateSettings", { chat: { suggestNext } });

  const { phone, simShot } = startFlow(t, "testSuggestionChip", {
    AFTERMATH_E2E_LISTED_THREAD_ID: listedId,
    AFTERMATH_E2E_THREAD_ID: thread.id,
    AFTERMATH_E2E_SUGGESTION: SUGGESTION,
  });
  for (const appearance of ["light", "dark"]) {
    const name = `suggestion-${appearance}`;
    await phone.says(`shot-${name}`);
    simShot(name);
    rig!.toPhone(`taken-${name}`);
  }
  await phone.says("filled");
  // Filling is not sending: the thread still holds its one message.
  await new Promise((r) => setTimeout(r, 1_000));
  expect(userMessages(), "a tap on the chip sends nothing").toBe(1);
  rig!.toPhone("nothing-sent");
  await phone.says("turn-off");
  await setSuggest(false);
  rig!.toPhone("off");
  await phone.says("turn-on");
  await setSuggest(true);
  rig!.toPhone("on");
  await phone.says("done");
  await phone.passed();
  expect(userMessages(), "nothing was sent from the phone").toBe(1);
  evidence(t, { suggestion: SUGGESTION, shots: ["suggestion-light", "suggestion-dark"] });
});

// The Board's lanes swiped sideways, and voice mode in the phone's own language.
// How this can fail: a swipe scrolls the lane instead of turning the page, the switcher does not
// follow it, a lane picked in the switcher leaves the page behind; a message can only be
// copied whole; voice mode hears English on a phone set to Turkish, or downloads a voice unasked.
test("ios-sim-board-swipe", async () => {
  test.setTimeout(FLOW_MS);
  const t = "ios-sim-board-swipe";
  await ensurePaired(t);
  // Its own thread: the first one may be below the rows the list has made by now.
  const thread = await usedThread("Phone sim swipe");
  const cards: string[] = [];
  for (const title of ["Swipe card one", "Swipe card two"]) {
    cards.push((await rpcValue<{ id: string }>(host!.page, "CreateCard", { projectId, column: "backlog", title })).id);
  }
  const { phone, simShot } = startFlow(t, "testBoardSwipe", {
    AFTERMATH_E2E_LISTED_THREAD_ID: thread.id,
    AFTERMATH_E2E_CARD_ID: cards[0]!,
    AFTERMATH_E2E_WORDS: OPENER.slice(0, 12),
    // 139 MB over the network: only when asked.
    AFTERMATH_E2E_VOICE_DOWNLOAD: process.env.AFTERMATH_E2E_VOICE_DOWNLOAD ?? "0",
  });
  const shots = ["board-backlog", "board-between", "board-todo", "select", "voice-tr", "voice-sheet"];
  for (const name of shots) {
    await phone.says(`shot-${name}`);
    simShot(name);
    rig!.toPhone(`taken-${name}`);
  }
  await phone.says("done");
  await phone.passed();
  evidence(t, { shots });
});

// The phone's Noise initiator (follow-up of the Noise spec): the phone paired in plaintext (`/pair`,
// protected by the code and the owner's Approve), registered its static once (`POST /noise-key`),
// then every connection of the flows above was Noise. Read from the tap the whole run wrote.
// How this can fail: the phone never registers (no `noise_pub`, its `/rpc` stays signed plaintext
// under the iPhone transition); it registers but keeps dialing in plaintext; a Noise connection
// leaks a marker (the encryption is not applied to what the app sends); the app's view of the Noise
// connections is not HTTP (the tap decrypts nothing: the check would be vacuous).
test("ios-sim-noise-sniffer", async () => {
  const t = "ios-sim-noise-sniffer";
  await ensurePaired(t);
  const registered = query(`SELECT noise_pub AS pub FROM paired_devices WHERE id = ?`, deviceId);
  expect(registered[0]?.pub, "the phone registered its Noise static").toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{43}$/));

  const app = tapConnections(tap);
  const wire = wireConnections(tap);
  const signedPlain: string[] = [];
  const noiseConns: number[] = [];
  for (const [conn, bytes] of wire) {
    if (isNoiseWire(bytes.in)) {
      noiseConns.push(conn);
      continue;
    }
    const head = bytes.in.toString("latin1");
    const headers = head.slice(0, Math.max(0, head.indexOf("\r\n\r\n"))).toLowerCase();
    if (headers.includes("aftermath-sig:")) signedPlain.push(head.split("\r\n")[0] ?? "");
  }
  // The registration is the phone's only signed plaintext request.
  expect(signedPlain).toEqual(["POST /noise-key HTTP/1.1"]);
  expect(noiseConns.length).toBeGreaterThan(3);
  // Typed texts without their first letter (the keyboard may capitalize it).
  const markers = [SEND_TEXT.slice(1), NEW_CHAT_TEXT.slice(1), TOOLS_TEXT.slice(1), "aftermath-sig", "Aftermath-Sig", "/rpc", "SubscribeThread", "HTTP/1.1"];
  for (const conn of noiseConns) {
    const bytes = wire.get(conn)!;
    for (const m of markers) {
      expect(bytes.in.includes(m), `conn ${conn} in: ${m}`).toBe(false);
      expect(bytes.out.includes(m), `conn ${conn} out: ${m}`).toBe(false);
    }
    // The app's view of the same connection is HTTP: the decrypted tap lines up with the wire.
    expect(app.get(conn)?.in.toString("latin1")).toMatch(/^(GET|POST) \//);
  }
  // Not vacuous: the phone's signed `/rpc` upgrades crossed those connections, readable only by the
  // host (its WebSocket frames are client-masked, so the message text itself is not matched here).
  const signedRpc = noiseConns.filter((c) => /^GET \/rpc HTTP\/1\.1\r\n/.test(app.get(c)!.in.toString("latin1")) && app.get(c)!.in.toString("latin1").toLowerCase().includes("aftermath-sig:"));
  expect(signedRpc.length).toBeGreaterThan(0);
  await screenshot(host!.page, t, "a-after");
  evidence(t, { noiseConnections: noiseConns.length, signedRpcOverNoise: signedRpc.length, signedPlain, markers });
});
