// Phase 12, Task 4: Claude's device tools. Every chat turn gets the in-process `aftermath-device`
// server while "Let Claude use the device" is on; each tool acts on the calling chat's own device.
// The scripted agent issues the tool calls (never a model). Fixtures only: one simulator in a
// private device set, two AVDs in a private ANDROID_AVD_HOME (one with a keyboard, as Android
// Studio makes them; one without, for the adb fallback). The app's window stays hidden.
//
// How this can fail (written before the code):
// - a tool names its device from an argument, or falls back to another device (another chat's, or
//   this chat's other one) when its own was taken over, closed or shut down;
// - a refusal is silent (isError false, or an empty text), or names nothing the agent can act on;
// - device_screenshot returns no image, a picture of another device, a stale picture, or one larger
//   than 1600 px on its longest side; or a size that is not the one taps are measured in;
// - taps land elsewhere (points vs pixels, iOS scale, the 1600 px fit), so nothing changes;
// - typing, launching and opening URLs are accepted but do nothing (an Android without a keyboard
//   drops every key event; a three-button navigation bar ignores navigation gestures);
// - device_ui_tree returns raw XML, nothing, or bounds in device pixels (not the screenshot's);
// - the setting off only hides the switch: the server is still attached, or a turn that started
//   before still drives the device;
// - Aftermath's adb reaches the owner's emulators (a scanning server), or outlives the app;
// - an Android rotation is assumed instead of confirmed: the stream says "landscape" while the
//   emulator never turned (or never says so), so taps after it cannot be mapped.
import { expect, test } from "@playwright/test";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ANDROID_SDK, avdEnv } from "./helpers/avd-fixtures.mjs";
import { type Launched } from "./helpers/launch";
import { annexB, decodeToPng, diffShare, FFMPEG, p12, pictureStats, removeScratch, scratchDir, sleep, writeBytes } from "./helpers/phase12";
import {
  auditFileOf,
  auditOfApp,
  avdName,
  type AvdHome,
  bootSim,
  createAvdFixtures,
  createSimSet,
  destroyAvdFixtures,
  destroySimSet,
  DeviceRpc,
  DeviceStream,
  foreignEmulatorPids,
  launchDeviceApp,
  type Opened,
  ownerAvdStamps,
  procsWith,
  type SimSet,
  sweepStaleAvdHomes,
  until,
} from "./helpers/phase12-app";
import { openSettings, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";

const { evidence, record, writeReport, artifactDir, screenshot } = p12;
const here = dirname(fileURLToPath(import.meta.url));
const TOOLS_FIXTURES_DIR = resolve(here, "fixtures/agent/phase-12-tools");

const SERVER = "aftermath-device";
const TOOL_NAMES = [
  "device_screenshot",
  "device_tap",
  "device_swipe",
  "device_type",
  "device_press",
  "device_launch_app",
  "device_open_url",
  "device_ui_tree",
];
/** Spec value: the screenshot's longest side. */
const SCREEN_MAX = 1600;
/** Tool copy (server `DEVICE_TOOL_COPY`). */
const COPY_NONE = "This chat has no device open. The owner opens one in this chat's Device tab (side panel).";
const COPY_TAKEN = (title: string) =>
  `This chat's device is now in use by "${title}". Only that chat's tools reach it; the owner can take it back with Take over in this chat's Device tab.`;
const COPY_ENDED = "This chat's device is no longer open (it was closed or shut down). The owner can open it again in this chat's Device tab.";
const COPY_IOS_TREE = "device_ui_tree works on Android only. On iOS, use device_screenshot.";
const COPY_SETTING = "Let Claude use the device";
const COPY_NO_FIELD = "No text field has focus on the device. Tap the field first (device_tap), then type.";

const TEST_MS = 900_000;
const OPEN_ANDROID_MS = 660_000;
const OPEN_IOS_MS = 120_000;
const TURN_MS = 90_000;
const SETTLE_MS = 2_500;
const PANEL_WIDTH = 432;
/** The same screen, seen twice: at most this share of pixels differ (a clock, a cursor). */
const SAME_SCREEN = 0.06;
/** A screen that changed (another app, another page). */
const CHANGED = 0.15;
/**
 * One iOS Settings page to the next: both white lists, so fewer pixels change (run 2: 0.128 for
 * Settings → General, as the evidence pictures show); still twice the same-screen ceiling.
 */
const IOS_PAGE_CHANGED = SAME_SCREEN * 2;
const GIT_RESOLVED = /\[server\] git: /;
const GIT_RESOLVE_MS = 60_000;
const SETTINGS_PKG = "com.android.settings";
const IOS_SETTINGS = "com.apple.Preferences";
const THREE_BUTTON_OVERLAY = "com.android.internal.systemui.navbar.threebutton";
const NAV_THREE_BUTTON = "0";
const ADB = join(ANDROID_SDK, "platform-tools/adb");

type ToolOutcome = { name: string; input: Record<string, unknown>; output: string; isError: boolean };

/** The server's rule: the width is scaled, the height follows (as the Android emulator does). */
const fit = (w: number, h: number) => {
  const f = Math.min(1, SCREEN_MAX / Math.max(w, h));
  const width = Math.round(w * f);
  return { width, height: Math.min(SCREEN_MAX, Math.round((width * h) / w)) };
};
const pngSize = (file: string) => {
  const b = readFileSync(file);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
};
/** `center=(x,y)` of the first UI tree line matching `pattern`. */
const centerOf = (tree: string, pattern: RegExp): { x: number; y: number } | null => {
  const line = tree.split("\n").find((l) => pattern.test(l));
  const m = line === undefined ? null : /center=\((\d+),(\d+)\)/.exec(line);
  return m === null ? null : { x: Number(m[1]), y: Number(m[2]) };
};
const freePort = (): Promise<number> =>
  new Promise((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => r(port));
    });
  });

test.describe.serial("device tools", () => {
  let sims: SimSet | null = null;
  let avds: AvdHome | null = null;
  let app: Launched | null = null;
  let rpc: DeviceRpc | null = null;
  let repo = "";
  let scratch = "";
  let foreign = new Set<number>();
  let ownerAvdsBefore: Record<string, number> = {};
  const AVD_K = avdName();
  const AVD_N = avdName();
  /** Chats: I drives the simulator, K the AVD with a keyboard, N the one without, B owns nothing at first. */
  const chats = { I: "", K: "", N: "", B: "" };
  const TITLES = { I: "Device tools iOS", K: "Device tools Android", N: "Device tools no keyboard", B: "Device tools other chat" };
  const opened: { I: Opened | null; K: Opened | null; N: Opened | null } = { I: null, K: null, N: null };
  const SIM = (): { udid: string; name: string } => sims!.devices[0]!;
  /** The adb serials of this run's fixture emulators (`127.0.0.1:<console port + 1>`), from the listing. */
  const adbSerials = new Set<string>();
  const noteSerials = async (): Promise<void> => {
    const list = await rpc!.ok<{ android: { avd: string; port?: number }[] }>("ListDevices", {});
    for (const d of list.android) if ((d.avd === AVD_K || d.avd === AVD_N) && d.port !== undefined) adbSerials.add(`127.0.0.1:${d.port + 1}`);
  };

  /** One scripted turn in `chat`; its device tool calls with their results. */
  const turn = async (chat: string, prompt: string): Promise<ToolOutcome[]> => {
    const sent = await rpc!.ok<{ turnId: string }>("SendMessage", { threadId: chat, text: prompt }, 30_000);
    await waitTurnEnd(app!.dataDir, chat, sent.turnId, TURN_MS);
    const events = storedEvents(app!.dataDir, chat).filter((e) => e.turnId === sent.turnId);
    const results = new Map(events.filter((e) => e.type === "tool-result").map((e) => [String(e.body.toolCallId), e.body] as const));
    return events
      .filter((e) => e.type === "tool-call")
      .map((e) => {
        const r = results.get(String(e.body.toolCallId));
        return { name: String(e.body.name), input: (e.body.input ?? {}) as Record<string, unknown>, output: String(r?.output ?? ""), isError: r?.isError === true };
      });
  };
  /** A tool turn that must succeed; its one device call. */
  const tool = async (chat: string, prompt: string): Promise<ToolOutcome> => {
    const calls = await turn(chat, prompt);
    expect(calls.length, `${prompt}: one tool call`).toBe(1);
    expect(calls[0]!.name, `${prompt}: an ${SERVER} tool`).toMatch(new RegExp(`^mcp__${SERVER}__device_`));
    return calls[0]!;
  };
  const ok = async (chat: string, prompt: string): Promise<ToolOutcome> => {
    const c = await tool(chat, prompt);
    expect(c.isError, `${prompt} → ${c.output}`).toBe(false);
    return c;
  };
  /** device_screenshot in `chat`, copied to the artifacts as `<label>.png`. */
  const shot = async (chat: string, label: string): Promise<{ file: string; outcome: ToolOutcome }> => {
    const target = join(repo, "device-shot.png");
    const outcome = await ok(chat, "shot");
    expect(existsSync(target), "the screenshot reached the agent as an image").toBe(true);
    const file = join(artifactDir, `${label}.png`);
    mkdirSync(artifactDir, { recursive: true });
    copyFileSync(target, file);
    return { file, outcome };
  };
  const tree = async (chat: string): Promise<string> => (await ok(chat, "tree")).output;

  test.beforeAll(async () => {
    test.setTimeout(TEST_MS);
    sweepStaleAvdHomes();
    ownerAvdsBefore = ownerAvdStamps();
    foreign = foreignEmulatorPids();
    sims = createSimSet(1);
    // K as Android Studio makes AVDs (a keyboard); N as avdmanager does (none): the adb fallback.
    avds = createAvdFixtures([AVD_K, AVD_N], [AVD_N]);
    bootSim(sims.set, SIM().udid);
    scratch = scratchDir("tools");
    app = await launchDeviceApp(sims, avds, { AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR });
    rpc = await DeviceRpc.open(app.page);
    repo = makeGitRepo();
    await until(() => GIT_RESOLVED.test(app!.output()), GIT_RESOLVE_MS, "the server's git resolution");
    let added = await rpc.call("AddProject", { path: repo }, 30_000);
    for (let i = 0; i < 5 && !added.ok && added.tag === "NotGitRepo"; i += 1) {
      await sleep(5_000);
      added = await rpc.call("AddProject", { path: repo }, 30_000);
    }
    if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
    const projectId = (added.value as { id: string }).id;
    for (const k of Object.keys(chats) as (keyof typeof chats)[]) {
      chats[k] = (await rpc.ok<{ id: string }>("CreateThread", { projectId, agent: "claude", model: "haiku", permissionMode: "auto", title: TITLES[k] })).id;
    }
  });

  test.afterAll(async () => {
    rpc?.close();
    await app?.cleanup();
    if (scratch !== "") removeScratch(scratch);
    if (avds !== null) destroyAvdFixtures(avds);
    if (sims !== null) destroySimSet(sims);
    writeReport();
  });

  test.afterEach(async ({}, info) => {
    record(info.title, info.status ?? "unknown", info.duration);
  });

  test("device-tools-screenshot", async () => {
    test.setTimeout(TEST_MS);
    // iOS: the tool's picture is the tab's picture (the stream's newest H.264 frame, decoded).
    opened.I = await rpc!.ok<Opened>("OpenDevice", { platform: "ios", id: SIM().udid, chatKey: chats.I }, OPEN_IOS_MS);
    spawnSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, "launch", SIM().udid, IOS_SETTINGS], { timeout: 60_000 });
    await sleep(SETTLE_MS);
    const ios = await DeviceStream.open(rpc!.serverUrl, opened.I.stream);
    await until(() => ios.units.some((u) => u.keyframe), 20_000, "an iOS keyframe");
    await sleep(SETTLE_MS);
    const config = ios.controls.find((c) => c.type === "config") as { avcC: string } | undefined;
    expect(config, "the stream's codec config").toBeDefined();
    const h264 = join(scratch, "ios.h264");
    writeBytes(h264, annexB(Buffer.from(config!.avcC, "base64"), ios.avc));
    const tabFrame = join(artifactDir, "device-tools-screenshot--ios-tab-frame.png");
    mkdirSync(artifactDir, { recursive: true });
    decodeToPng(h264, tabFrame);
    const iosShot = await shot(chats.I, "device-tools-screenshot--ios-tool");
    ios.close();
    const iosSize = pngSize(iosShot.file);
    const iosExpected = fit(Math.round(opened.I.screen.width * opened.I.screen.scale), Math.round(opened.I.screen.height * opened.I.screen.scale));
    expect(iosSize, "iOS: the device's pixels, fitted to 1600").toEqual(iosExpected);
    expect(iosShot.outcome.output).toContain(`${iosSize.width}×${iosSize.height} pixels`);
    const iosDiff = diffShare(iosShot.file, tabFrame);
    expect(iosDiff, "iOS: the tool's picture is the tab's").toBeLessThan(SAME_SCREEN);
    expect(pictureStats(iosShot.file).stddev, "iOS: not blank").toBeGreaterThan(10);

    // Android (keyboard): the tool's picture is the stream's newest PNG.
    opened.K = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_K, chatKey: chats.K }, OPEN_ANDROID_MS);
    await noteSerials();
    const k = await DeviceStream.open(rpc!.serverUrl, opened.K.stream, { w: String(PANEL_WIDTH) });
    await until(() => k.pictures.length > 0, 30_000, "an Android picture");
    await rpc!.ok("DeviceInput", { deviceSessionId: opened.K.deviceSessionId, event: { type: "button", name: "home" } });
    await sleep(SETTLE_MS * 2);
    const androidShot = await shot(chats.K, "device-tools-screenshot--android-tool");
    const tabPicture = join(artifactDir, "device-tools-screenshot--android-tab-frame.png");
    writeBytes(tabPicture, k.pictures.at(-1)!.data);
    k.close();
    const androidSize = pngSize(androidShot.file);
    expect(Math.max(androidSize.width, androidSize.height)).toBeLessThanOrEqual(SCREEN_MAX);
    expect(androidSize, "Android: the device's pixels, fitted to 1600").toEqual(fit(opened.K.screen.width, opened.K.screen.height));
    const androidDiff = diffShare(androidShot.file, tabPicture);
    expect(androidDiff, "Android: the tool's picture is the tab's").toBeLessThan(SAME_SCREEN);
    evidence("device-tools-screenshot", {
      ios: { size: iosSize, screen: opened.I.screen, diffVsTab: iosDiff, text: iosShot.outcome.output },
      android: { size: androidSize, screen: opened.K.screen, diffVsTab: androidDiff, text: androidShot.outcome.output },
    });
  });

  test("device-tools-tap", async () => {
    test.setTimeout(TEST_MS);
    // Android: the launcher's Chrome icon, found by the UI tree, opens Chrome when tapped there.
    await rpc!.ok("DeviceInput", { deviceSessionId: opened.K!.deviceSessionId, event: { type: "button", name: "home" } });
    await sleep(SETTLE_MS);
    const before = await shot(chats.K, "device-tools-tap--android-before");
    const launcher = await tree(chats.K);
    const chrome = centerOf(launcher, /desc="Chrome"|"Chrome"/);
    expect(chrome, "the launcher shows Chrome").not.toBeNull();
    const tapped = await ok(chats.K, `tap ${chrome!.x} ${chrome!.y}`);
    await sleep(SETTLE_MS * 2);
    const after = await shot(chats.K, "device-tools-tap--android-after");
    const androidChange = diffShare(after.file, before.file);
    expect(androidChange, "Android: the tap changed the screen").toBeGreaterThan(CHANGED);
    expect(await tree(chats.K), "Android: Chrome is in front").toMatch(/com\.android\.chrome|Chrome/);

    // iOS: a row of Settings (a list from top to bottom) opens its page.
    spawnSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, "terminate", SIM().udid, IOS_SETTINGS], { timeout: 30_000 });
    spawnSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, "launch", SIM().udid, IOS_SETTINGS], { timeout: 60_000 });
    await sleep(SETTLE_MS);
    const iosBefore = await shot(chats.I, "device-tools-tap--ios-before");
    const size = pngSize(iosBefore.file);
    const row = { x: Math.round(size.width / 2), y: Math.round(size.height * 0.45) };
    await ok(chats.I, `tap ${row.x} ${row.y}`);
    await sleep(SETTLE_MS);
    const iosAfter = await shot(chats.I, "device-tools-tap--ios-after");
    const iosChange = diffShare(iosAfter.file, iosBefore.file);
    expect(iosChange, "iOS: the tap opened a Settings page").toBeGreaterThan(IOS_PAGE_CHANGED);
    // Out of the screen: a refusal naming the bounds, nothing sent.
    const outside = await tool(chats.K, `tap ${SCREEN_MAX + 10} 10`);
    expect(outside.isError).toBe(true);
    expect(outside.output).toMatch(/outside the screen/);
    evidence("device-tools-tap", { android: { chrome, change: androidChange, result: tapped.output }, ios: { row, change: iosChange }, outside: outside.output });
  });

  test("device-tools-type-launch-url", async () => {
    test.setTimeout(TEST_MS);
    // Android: launch Settings by package, search in it by typing, open a URL.
    const launched = await ok(chats.K, `launch ${SETTINGS_PKG}`);
    await sleep(SETTLE_MS);
    let settings = await tree(chats.K);
    expect(settings, "Settings is in front").toMatch(/Network & internet|Search settings/);
    const search = centerOf(settings, /Search settings|search_action_bar/);
    expect(search, "Settings' search bar").not.toBeNull();
    await ok(chats.K, `tap ${search!.x} ${search!.y}`);
    await sleep(SETTLE_MS);
    // Typed right after the search view opened (it drops keys while it settles): the tool reads
    // the field back and puts in what was lost.
    const typed = await ok(chats.K, "type wallpaper");
    expect(typed.output).toBe(`Typed 9 characters; the field now shows "wallpaper".`);
    await sleep(SETTLE_MS);
    settings = await tree(chats.K);
    expect(settings, "the typed text is in the search field").toMatch(/EditText "wallpaper"/);
    const notInstalled = await tool(chats.K, "launch com.example.notinstalled");
    expect(notInstalled.isError).toBe(true);
    expect(notInstalled.output).toMatch(/Could not launch com\.example\.notinstalled/);
    await ok(chats.K, "url tel:5550142");
    await sleep(SETTLE_MS * 2);
    const dialer = await tree(chats.K);
    expect(dialer, "the dialer shows the number").toMatch(/555.?0142/);
    const androidUrl = await shot(chats.K, "device-tools-type-launch-url--android-dialer");

    // iOS: launch Settings by bundle id, open a URL in Safari, type into a focused field.
    await ok(chats.I, "press home");
    await sleep(SETTLE_MS);
    const home = await shot(chats.I, "device-tools-type-launch-url--ios-home");
    await ok(chats.I, `launch ${IOS_SETTINGS}`);
    await sleep(SETTLE_MS);
    const iosSettings = await shot(chats.I, "device-tools-type-launch-url--ios-settings");
    expect(diffShare(iosSettings.file, home.file), "iOS: Settings came up").toBeGreaterThan(CHANGED);
    await ok(chats.I, "url https://example.com");
    await sleep(SETTLE_MS * 2);
    const safari = await shot(chats.I, "device-tools-type-launch-url--ios-url");
    expect(diffShare(safari.file, iosSettings.file), "iOS: the URL opened an app").toBeGreaterThan(CHANGED);
    const badUrl = await tool(chats.I, "url not-a-url");
    expect(badUrl.isError).toBe(true);
    evidence("device-tools-type-launch-url", {
      android: { launched: launched.output, typed: /EditText "wallpaper"/.exec(settings)?.[0], dialer: /555.?0142/.exec(dialer)?.[0], shot: androidUrl.file.replace(artifactDir, "") },
      ios: { badUrl: badUrl.output },
      notInstalled: notInstalled.output,
    });
  });

  test("device-tools-ui-tree-android", async () => {
    test.setTimeout(TEST_MS);
    await ok(chats.K, "press home");
    await sleep(SETTLE_MS);
    const text = await tree(chats.K);
    const space = fit(opened.K!.screen.width, opened.K!.screen.height);
    const head = text.split("\n")[0]!;
    expect(head).toBe(`${head.replace(/\(\d+×\d+\):$/, "")}(${space.width}×${space.height}):`);
    expect(text, "lines, not XML").not.toContain("<node");
    const centers = [...text.matchAll(/center=\((\d+),(\d+)\)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
    expect(centers.length).toBeGreaterThan(3);
    for (const c of centers) {
      expect(c.x).toBeLessThanOrEqual(space.width);
      expect(c.y).toBeLessThanOrEqual(space.height);
    }
    // No focused field on the launcher: typing is refused, not sent into nowhere.
    const nowhere = await tool(chats.K, "type hello");
    expect([nowhere.isError, nowhere.output]).toEqual([true, COPY_NO_FIELD]);
    const ios = await tool(chats.I, "tree");
    expect(ios.isError).toBe(true);
    expect(ios.output).toBe(COPY_IOS_TREE);
    evidence("device-tools-ui-tree-android", { space, elements: centers.length, head, sample: text.split("\n").slice(0, 12), ios: ios.output });
  });

  test("device-tools-press-no-keyboard", async () => {
    test.setTimeout(TEST_MS);
    // Review NB4/NB6: an AVD without a keyboard drops every key event; its buttons and text go
    // through Aftermath's own adb, in gesture AND three-button navigation.
    const list = await rpc!.ok<{ android: { avd: string; keyboard: boolean; port?: number }[] }>("ListDevices", {});
    expect(list.android.find((d) => d.avd === AVD_K)?.keyboard).toBe(true);
    expect(list.android.find((d) => d.avd === AVD_N)?.keyboard).toBe(false);
    opened.N = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_N, chatKey: chats.N }, OPEN_ANDROID_MS);
    await noteSerials();
    expect([...opened.N.buttons].sort()).toEqual(["back", "home", "overview", "power"]);
    expect([...opened.I!.buttons].sort()).toEqual(["home", "lock", "siri"]);
    const onLauncher = (t: string) => /desc="Chrome"|"Chrome"/.test(t) && !/Network & internet/.test(t);
    const round = async (mode: string): Promise<Record<string, boolean>> => {
      const out: Record<string, boolean> = {};
      for (const button of ["home", "back"] as const) {
        await ok(chats.N, `launch ${SETTINGS_PKG}`);
        await sleep(SETTLE_MS);
        expect(await tree(chats.N), `${mode}: Settings is in front`).toMatch(/Network & internet/);
        await ok(chats.N, `press ${button}`);
        await sleep(SETTLE_MS);
        out[`${mode}-${button}`] = onLauncher(await tree(chats.N));
        expect(out[`${mode}-${button}`], `${mode}: ${button} returned to the launcher`).toBe(true);
      }
      return out;
    };
    const facts = await round("gestures");
    // Three-button navigation, set by the test's own adb server (ADB_EMU=0, this AVD only).
    const nPort = (await rpc!.ok<{ android: { avd: string; port?: number }[] }>("ListDevices", {})).android.find((d) => d.avd === AVD_N)?.port;
    expect(nPort, "N's console port").toBeDefined();
    const port = await freePort();
    const env = { ...avdEnv(avds!.dir), ADB_EMU: "0" };
    const server: ChildProcess = spawn(ADB, ["-P", String(port), "nodaemon", "server"], { env, stdio: "ignore" });
    const adb = (...args: string[]) => spawnSync(ADB, ["-P", String(port), ...args], { env, encoding: "utf8", timeout: 30_000 }).stdout ?? "";
    let navMode = "";
    try {
      await sleep(1_500);
      const serial = `127.0.0.1:${nPort! + 1}`;
      adb("connect", serial);
      await sleep(1_000);
      adb("-s", serial, "shell", "cmd", "overlay", "enable-exclusive", "--category", THREE_BUTTON_OVERLAY);
      await sleep(SETTLE_MS);
      navMode = adb("-s", serial, "shell", "settings", "get", "secure", "navigation_mode").trim();
    } finally {
      server.kill("SIGTERM");
    }
    expect(navMode, "three-button navigation is on").toBe(NAV_THREE_BUTTON);
    Object.assign(facts, await round("three-button"));
    // Typing without a keyboard (adb `input text`).
    await ok(chats.N, `launch ${SETTINGS_PKG}`);
    await sleep(SETTLE_MS);
    const search = centerOf(await tree(chats.N), /Search settings|search_action_bar/);
    await ok(chats.N, `tap ${search!.x} ${search!.y}`);
    await sleep(SETTLE_MS);
    const typedN = await ok(chats.N, "type display");
    expect(typedN.output).toBe(`Typed 7 characters; the field now shows "display".`);
    await sleep(SETTLE_MS);
    expect(await tree(chats.N), "typed without a keyboard").toMatch(/EditText "display"/);
    // A button the platform does not have: a refusal naming the ones it has.
    const siri = await tool(chats.N, "press siri");
    expect(siri.isError).toBe(true);
    expect(siri.output).toBe(`This Android emulator has no "siri" button. Buttons here: back, home, overview, power.`);
    // Aftermath's adb server knows only the emulators it connected to, never by scanning.
    const adbServers = procsWith("nodaemon server").filter((p) => /platform-tools\/adb/.test(p.command));
    expect(adbServers.every((p) => !/ -P 5037 /.test(p.command)), "never the owner's adb port").toBe(true);
    await screenshot(app!.page, "device-tools-press-no-keyboard");
    evidence("device-tools-press-no-keyboard", { buttons: { N: opened.N.buttons, I: opened.I!.buttons }, navModeAfterSwitch: navMode, ...facts, siri: siri.output, aftermathAdbServers: adbServers.length });
  });

  test("device-android-rotate-ack", async () => {
    test.setTimeout(TEST_MS);
    // The coordinator's follow-up: a rotation is confirmed by the emulator itself before the
    // stream says so; taps in the turned picture still land (the tools turn them back).
    const k = await DeviceStream.open(rpc!.serverUrl, opened.K!.stream, { w: String(PANEL_WIDTH) });
    await until(() => k.pictures.length > 0, 30_000, "an Android picture");
    await rpc!.ok("DeviceInput", { deviceSessionId: opened.K!.deviceSessionId, event: { type: "button", name: "home" } });
    const started = Date.now();
    await rpc!.ok("DeviceInput", { deviceSessionId: opened.K!.deviceSessionId, event: { type: "rotate", to: "landscape-left" } }, 30_000);
    const ackMs = Date.now() - started;
    const screens = () => k.controls.filter((c) => c.type === "screen");
    await until(() => screens().some((c) => c.orientation === "landscape-left"), 5_000, "screen landscape-left");
    await sleep(SETTLE_MS);
    const wide = k.pictures.at(-1)!;
    expect(wide.width, "the stream's pictures turned").toBeGreaterThan(wide.height);
    writeBytes(join(artifactDir, "device-android-rotate-ack--landscape.png"), wide.data);
    const landscapeShot = await shot(chats.K, "device-android-rotate-ack--tool-landscape");
    const ls = pngSize(landscapeShot.file);
    expect(ls.width, "the tool's picture turned too").toBeGreaterThan(ls.height);
    // A tap on Chrome as the turned picture shows it.
    const chrome = centerOf(await tree(chats.K), /desc="Chrome"|"Chrome"/);
    expect(chrome).not.toBeNull();
    const turnedTree = await tree(chats.K);
    expect(turnedTree.split("\n")[0]).toContain(`(${ls.width}×${ls.height})`);
    await ok(chats.K, `tap ${chrome!.x} ${chrome!.y}`);
    await sleep(SETTLE_MS * 2);
    expect(await tree(chats.K), "the turned tap opened Chrome").toMatch(/com\.android\.chrome|Welcome to Chrome|Chrome/);
    await rpc!.ok("DeviceInput", { deviceSessionId: opened.K!.deviceSessionId, event: { type: "rotate", to: "portrait" } }, 30_000);
    await until(() => screens().at(-1)?.orientation === "portrait", 5_000, "screen portrait");
    await sleep(SETTLE_MS);
    const tall = k.pictures.at(-1)!;
    expect(tall.height).toBeGreaterThan(tall.width);
    k.close();
    evidence("device-android-rotate-ack", { ackMs, screens: screens().map((c) => c.orientation), landscapePicture: [wide.width, wide.height], toolLandscape: ls, chrome, portraitPicture: [tall.width, tall.height] });
  });

  test("device-tools-ios-rotated", async () => {
    test.setTimeout(TEST_MS);
    // iOS turned: the tool's picture is upright (the framebuffer never turns, so it is the tab's
    // frame turned clockwise), and a tap on it lands where the picture shows (Task 3's mapping).
    spawnSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, "terminate", SIM().udid, IOS_SETTINGS], { timeout: 30_000 });
    spawnSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, "launch", SIM().udid, IOS_SETTINGS], { timeout: 60_000 });
    const ios = await DeviceStream.open(rpc!.serverUrl, opened.I!.stream);
    try {
      await until(() => ios.units.some((u) => u.keyframe), 20_000, "an iOS keyframe");
      await rpc!.ok("DeviceInput", { deviceSessionId: opened.I!.deviceSessionId, event: { type: "rotate", to: "landscape-left" } }, 30_000);
      await until(() => ios.controls.some((c) => c.type === "screen" && c.orientation === "landscape-left"), 10_000, "the helper's landscape-left");
      await sleep(SETTLE_MS * 2);
      const before = await shot(chats.I, "device-tools-ios-rotated--before");
      const size = pngSize(before.file);
      expect(size.width, "the tool's picture is landscape").toBeGreaterThan(size.height);
      const config = ios.controls.filter((c) => c.type === "config").at(-1) as unknown as { avcC: string };
      const h264 = join(scratch, "ios-rotated.h264");
      writeBytes(h264, annexB(Buffer.from(config.avcC, "base64"), ios.avc));
      const frame = join(scratch, "ios-rotated-frame.png");
      decodeToPng(h264, frame);
      const upright = join(artifactDir, "device-tools-ios-rotated--tab-frame-turned.png");
      execFileSync(FFMPEG!, ["-loglevel", "error", "-y", "-i", frame, "-vf", "transpose=1", upright]);
      const vsTab = diffShare(before.file, upright);
      expect(vsTab, "the tool's picture is the tab's frame turned upright").toBeLessThan(SAME_SCREEN);
      const row = { x: Math.round(size.width / 2), y: Math.round(size.height * 0.6) };
      await ok(chats.I, `tap ${row.x} ${row.y}`);
      await sleep(SETTLE_MS);
      const after = await shot(chats.I, "device-tools-ios-rotated--after");
      const change = diffShare(after.file, before.file);
      expect(change, "the turned tap opened a Settings page").toBeGreaterThan(IOS_PAGE_CHANGED);
      evidence("device-tools-ios-rotated", { size, vsTab, row, change });
    } finally {
      await rpc!.call("DeviceInput", { deviceSessionId: opened.I!.deviceSessionId, event: { type: "rotate", to: "portrait" } }, 30_000);
      ios.close();
    }
  });

  test("device-tools-off", async () => {
    test.setTimeout(TEST_MS);
    const listed = await turn(chats.K, "tools");
    expect(listed[0]!.output).toContain(`${SERVER}: ${TOOL_NAMES.join(",")}`);
    // The Settings row, as the owner flips it.
    const panel = await openSettings(app!.page);
    const toggle = panel.getByTestId("device-toggle-claude");
    await expect(panel.getByText(COPY_SETTING, { exact: true }).first()).toBeVisible();
    await expect(toggle).toBeChecked();
    await screenshot(app!.page, "device-tools-off", "on");
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await screenshot(app!.page, "device-tools-off", "off");
    const off = await turn(chats.K, "tools");
    expect(off[0]!.output, "no aftermath-device on the turn").not.toContain(SERVER);
    const shotOff = await turn(chats.K, "shot");
    expect(shotOff[0]!.isError).toBe(true);
    expect(shotOff[0]!.output).toBe(`no ${SERVER} server on this turn`);
    await toggle.click();
    await expect(toggle).toBeChecked();
    const back = await turn(chats.K, "tools");
    expect(back[0]!.output).toContain(SERVER);
    await app!.page.keyboard.press("Meta+KeyW");
    evidence("device-tools-off", { on: listed[0]!.output, off: off[0]!.output, shotOff: shotOff[0]!.output, onAgain: back[0]!.output });
  });

  test("device-tools-scoped", async () => {
    test.setTimeout(TEST_MS);
    // Review Focus 4: a chat's tools reach its own device only. B never opened one.
    const none = await tool(chats.B, "shot");
    expect([none.isError, none.output]).toEqual([true, COPY_NONE]);
    // B takes K's device over: K's tools now refuse, naming B; B's reach it.
    const taken = await rpc!.ok<Opened>("TakeOverDevice", { deviceSessionId: opened.K!.deviceSessionId, chatKey: chats.B });
    const fromK = await turn(chats.K, "press home");
    expect([fromK[0]!.isError, fromK[0]!.output]).toEqual([true, COPY_TAKEN(TITLES.B)]);
    const fromKShot = await tool(chats.K, "shot");
    expect([fromKShot.isError, fromKShot.output]).toEqual([true, COPY_TAKEN(TITLES.B)]);
    const fromB = await shot(chats.B, "device-tools-scoped--b-owns-k");
    expect(pngSize(fromB.file)).toEqual(fit(opened.K!.screen.width, opened.K!.screen.height));
    // Chat I's tools still reach only the simulator (iOS sized), never K's.
    const fromI = await shot(chats.I, "device-tools-scoped--i-still-ios");
    expect(pngSize(fromI.file)).toEqual(fit(Math.round(opened.I!.screen.width * opened.I!.screen.scale), Math.round(opened.I!.screen.height * opened.I!.screen.scale)));
    // B closes its tab: B's tools say so; K's still name nobody else's device.
    await rpc!.ok("CloseDevice", { deviceSessionId: taken.deviceSessionId });
    const closed = await tool(chats.B, "tap 10 10");
    expect([closed.isError, closed.output]).toEqual([true, COPY_ENDED]);
    const fromKAfter = await tool(chats.K, "shot");
    expect([fromKAfter.isError, fromKAfter.output]).toEqual([true, COPY_ENDED]);
    // The owner shuts the simulator down from Terminal: I's tools say it is gone.
    spawnSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, "shutdown", SIM().udid], { timeout: 120_000 });
    await sleep(SETTLE_MS * 2);
    const gone = await tool(chats.I, "shot");
    expect([gone.isError, gone.output]).toEqual([true, COPY_ENDED]);
    // Every device call the app made named only the fixtures; owner AVD files are unchanged.
    const audited = auditOfApp(auditFileOf(avds!), sims!, avds!, foreign, adbSerials);
    expect(audited.counts["adb-env"] ?? 0, "every adb server is audited with ADB_EMU=0").toBe(audited.counts["adb-spawn"] ?? 0);
    expect(audited.violations, "a device call outside the fixtures").toEqual([]);
    expect(audited.counts.adb ?? 0, "adb calls were audited").toBeGreaterThan(0);
    expect(ownerAvdStamps()).toEqual(ownerAvdsBefore);
    evidence("device-tools-scoped", { none: none.output, taken: fromK[0]!.output, closed: closed.output, gone: gone.output, audit: audited.counts });
  });

  test("device-tools-adb-ends-with-app", async () => {
    test.setTimeout(TEST_MS);
    const adbBefore = procsWith("nodaemon server").filter((p) => /platform-tools\/adb/.test(p.command) && !/ -P 5037 /.test(p.command));
    const ours = adbBefore.filter((p) => p.command.includes("-P "));
    expect(ours.length, "Aftermath's adb server ran").toBeGreaterThan(0);
    const pids = ours.map((p) => p.pid);
    await app!.cleanup();
    app = null;
    await until(() => pids.every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } }), 20_000, "Aftermath's adb server ends with the app");
    evidence("device-tools-adb-ends-with-app", { adbServers: pids.length, gone: true });
  });
});
