// Phase 12, Task 4: Claude's device tools. Every chat turn gets the in-process `aftermath-device`
// server while "Let Claude use the device" is on; each tool acts on the calling chat's own device.
// The scripted agent issues the tool calls (never a model). Fixtures only: one simulator in a
// private device set, two AVDs in a private ANDROID_AVD_HOME (K with a keyboard, as Android Studio
// makes them; N without, for the adb fallback). The app's window stays hidden. Nothing is booted
// up front: the iOS tests (`-ios`) open the simulator, the Android tests (`-android`) the AVDs, and
// the owner's rule runs them apart, iOS first (`--grep -- -ios`, then `--grep -- -android`).
//
// How this can fail (listed with the first version of this spec, which was written after the code
// it tests: a process deviation recorded in the Task 4 report; no red run exists):
// - a tool names its device from an argument, or falls back to another device (another chat's, or
//   this chat's other one) when its own was taken over, closed or shut down;
// - a refusal is silent (isError false, or an empty text), or names nothing the agent can act on;
// - device_screenshot returns no image, a picture of another device, a stale picture, or one larger
//   than 1600 px on its longest side; or a size that is not the one taps are measured in;
// - taps land elsewhere (points vs pixels, iOS scale, the 1600 px fit, a turned device);
// - typing, launching and opening URLs are accepted but do nothing (an Android without a keyboard
//   drops every key event; a three-button navigation bar ignores navigation gestures); typing
//   claims text the field does not hold, types a lost head twice, or refuses where it could type;
// - device_ui_tree returns raw XML, nothing, or bounds in device pixels (not the screenshot's);
// - the setting off only hides the switch: the server is still attached, or a turn that started
//   before still drives the device;
// - Aftermath's adb reaches the owner's emulators, USB phones or wireless devices, or outlives the
//   app (a quit or a SIGKILL); a platform-tools too old (or unreadable) to trust its scope switches
//   still starts adb; a server that found a device on its own keeps running, comes back, or leaves
//   the tools and the Device tab silent about why (fix round 2, listed before the code);
// - a command whose reply was cut off (its connection closed mid-command) is reported as done;
// - the next start's sweep finds something left over after a SIGKILL;
// - an Android rotation is assumed instead of confirmed.
import { expect, test } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ACTIVITY as TYPING_ACTIVITY, buildTypingApk } from "./fixtures/phase-12/typing-app/build.mjs";
import { appKeyHome, FixtureAdb, hostQuery } from "./helpers/fixture-adb";
import { type Launched } from "./helpers/launch";
import { psAll } from "./helpers/packaged";
import { annexB, decodeToPng, diffShare, FFMPEG, p12, pictureStats, removeScratch, scratchDir, sleep, writeBytes } from "./helpers/phase12";
import {
  auditFileOf,
  auditOfApp,
  avdName,
  type AvdHome,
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
  simState,
  sweepStaleAvdHomes,
  until,
  copyAuditRedacted,
} from "./helpers/phase12-app";
import { openColumn } from "./helpers/phase11";
import { openSettings, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";

const { evidence, record, writeReport, artifactDir, screenshot } = p12;
const here = dirname(fileURLToPath(import.meta.url));
const TOOLS_FIXTURES_DIR = resolve(here, "fixtures/agent/phase-12-tools");

const SERVER = "aftermath-device";
const TOOL_NAMES = ["device_screenshot", "device_tap", "device_swipe", "device_type", "device_press", "device_launch_app", "device_open_url", "device_ui_tree"];
/** Spec value: the screenshot's longest side. */
const SCREEN_MAX = 1600;
/** Tool copy (server `DEVICE_TOOL_COPY`). */
const COPY_TAKEN = (title: string) =>
  `This chat's device is now in use by "${title}". Only that chat's tools reach it; the owner can take it back with Take over in this chat's Device tab.`;
const COPY_ENDED = "This chat's device is no longer open (it was closed or shut down). The owner can open it again in this chat's Device tab.";
/** Card 2026-12-08: an owner chat that never opened a device still gets the server; its calls say how to open one. */
const COPY_NONE = "This chat has no device open. Open one with device_list and device_open, or the owner opens one in this chat's Device tab (side panel).";
const COPY_IOS_TREE = "device_ui_tree works on Android only. On iOS, use device_screenshot.";
const COPY_OFF = "The owner turned off Let Claude use the device: the device tools do nothing now.";
const COPY_SETTING = "Let Claude use the device";
// Fix round 2: "Typed" only when the field was read back holding the text; unchecked keys are "Sent".
const COPY_NOT_READ = (n: number) => `Sent ${n} characters; no text field could be read back to check them.`;
const COPY_IOS_TYPED = (n: number) => `Sent ${n} characters; an iOS field cannot be read back to check them.`;
const COPY_GRPC_TYPED = (n: number) => `Sent ${n} characters; the field cannot be read back to check them.`;
const COPY_FAILED = "The device did not answer. Try again.";
/** Server `ADB_COPY`: why Aftermath's adb is off. */
const COPY_ADB_UNREADABLE =
  "Aftermath's adb is off: the Android SDK Platform-Tools version could not be read (platform-tools/source.properties). Reinstall Platform-Tools in Android Studio's SDK Manager.";
const COPY_ADB_OLD = (found: string) =>
  `Aftermath's adb is off: Android SDK Platform-Tools ${found} is older than 36.0.0, the oldest version Aftermath has checked to keep its adb away from your own devices. Update Platform-Tools in Android Studio's SDK Manager.`;
const COPY_ADB_SCOPE =
  "Aftermath's adb is off until Aftermath restarts: its adb server saw a device it was not told to use, so Aftermath stopped it to keep away from your own devices.";
/** The scope copy when Platform-Tools is a newer major than the measured 36 (Task 5): it names the version. */
const COPY_ADB_SCOPE_NEWER = (found: string) =>
  `${COPY_ADB_SCOPE} Your Android SDK Platform-Tools ${found} is newer than 36.x, the version Aftermath checked its adb with, which may be why.`;
/** The server's log line for a reply without its exit status. */
const NO_EXIT_STATUS = /adb: a command ended without its exit status/;
const COPY_SHOWS = (n: number, shown: string) => `Typed ${n} characters; the field now shows "${shown}".`;
const COPY_ASCII_ONLY = "Only plain ASCII text can be typed on this emulator through adb (no keyboard input for other characters).";

const TEST_MS = 900_000;
const OPEN_ANDROID_MS = 660_000;
const OPEN_IOS_MS = 300_000;
const TURN_MS = 90_000;
const SETTLE_MS = 2_500;
const PANEL_WIDTH = 432;
/** No picture for this long: the screen is at rest (the emulator sends one per change). */
const QUIET_MS = 2_000;
/** How long a screen may take to come to rest (a just-booted launcher, a loaded machine). */
const REST_MS = 120_000;
/** A tab that reads nothing for this long while the screen changes falls far behind. */
const STALL_MS = 15_000;
/** A swipe up over the empty workspace (never from an icon: that drags it), as shares of the screen's height, and its pacing. */
const SWIPE_FROM = 0.5;
const SWIPE_TO = 0.1;
const SWIPE_STEP = 0.1;
const SWIPE_STEP_MS = 16;
/** A launcher animation (drawer, Home) ends within this. */
const ANIMATION_MS = 400;
const REAP_MS = 30_000;
/** The same screen, seen twice: at most this share of pixels differ (a clock, a cursor). */
const SAME_SCREEN = 0.06;
/** A screen that changed (another app, another page). */
const CHANGED = 0.15;
/** One iOS Settings page to the next: both white lists (measured 0.128); twice the same-screen ceiling. */
const IOS_PAGE_CHANGED = SAME_SCREEN * 2;
const GIT_RESOLVED = /\[server\] git: /;
const GIT_RESOLVE_MS = 60_000;
const SETTINGS_PKG = "com.android.settings";
const IOS_SETTINGS = "com.apple.Preferences";
const THREE_BUTTON_OVERLAY = "com.android.internal.systemui.navbar.threebutton";
const NAV_THREE_BUTTON = "0";
/** The typing app's mirror line (fix round 3: typing tests type into it, not into Settings). */
const MIRROR = /"(field=[^"]*)" desc="aftermath_mirror"/;
const NO_SERVER = "no aftermath-device server on this turn";
const COPY_EMPTY_AFTER = (n: number) =>
  `Sent ${n} characters, but the focused field is empty afterwards and may not be the field they went to (focus can move on by itself); they were not typed again.`;
const COPY_NOTHING_ARRIVED = (shown: string) =>
  `The focused field shows "${shown}" before and after typing: the keys did not arrive. Check device_screenshot before typing again.`;
const GATE_TITLE = "Device tools adb gate";
/** How long after the app's audit line the exit-status test cuts the connection. */
const CUT_AFTER_MS = 60;
const UI_MS = 15_000;
/** The adb server process of a port, and its guard `sh` (whose argv carries the same words). */
const adbServerRows = (port: number) => psAll().filter((r) => r.command.includes(`platform-tools/adb -P ${port} nodaemon server`));

const TYPE_PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,user-scalable=no">
<style>html,body{margin:0;height:100%}textarea{box-sizing:border-box;width:100%;height:100vh;font:48px -apple-system;border:0;background:#fff;color:#000}</style></head><body>
<textarea id="t" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false"></textarea>
<script>
const t = document.getElementById("t");
fetch("/loaded", { cache: "no-store" });
t.addEventListener("input", () => fetch("/typed?v=" + encodeURIComponent(t.value), { cache: "no-store" }));
</script></body></html>`;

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
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test.describe.serial("device tools", () => {
  let sims: SimSet | null = null;
  let avds: AvdHome | null = null;
  let app: Launched | null = null;
  let rpc: DeviceRpc | null = null;
  let repo = "";
  let scratch = "";
  let noAdbFile = "";
  let typingApk = "";
  let pages: Server | null = null;
  let pagesPort = 0;
  const typedOnPage: string[] = [];
  let pageLoads = 0;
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
  const serialOf = async (avd: string): Promise<string> => {
    const list = await rpc!.ok<{ android: { avd: string; port?: number }[] }>("ListDevices", {});
    const port = list.android.find((d) => d.avd === avd)?.port;
    if (port === undefined) throw new Error(`${avd} has no console port`);
    const serial = `127.0.0.1:${port + 1}`;
    adbSerials.add(serial);
    return serial;
  };

  const send = (chat: string, prompt: string): Promise<{ turnId: string }> =>
    rpc!.ok<{ turnId: string }>("SendMessage", { threadId: chat, text: prompt }, 30_000);
  const callsOf = (chat: string, turnId: string): ToolOutcome[] => {
    const events = storedEvents(app!.dataDir, chat).filter((e) => e.turnId === turnId);
    const results = new Map(events.filter((e) => e.type === "tool-result").map((e) => [String(e.body.toolCallId), e.body] as const));
    return events
      .filter((e) => e.type === "tool-call")
      .map((e) => {
        const r = results.get(String(e.body.toolCallId));
        return { name: String(e.body.name), input: (e.body.input ?? {}) as Record<string, unknown>, output: String(r?.output ?? ""), isError: r?.isError === true };
      });
  };
  /** One scripted turn in `chat`; its device tool calls with their results. */
  const turn = async (chat: string, prompt: string): Promise<ToolOutcome[]> => {
    const sent = await send(chat, prompt);
    await waitTurnEnd(app!.dataDir, chat, sent.turnId, TURN_MS);
    return callsOf(chat, sent.turnId);
  };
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
    rmSync(target, { force: true });
    const outcome = await ok(chat, "shot");
    expect(existsSync(target), "the screenshot reached the agent as an image").toBe(true);
    const file = join(artifactDir, `${label}.png`);
    mkdirSync(artifactDir, { recursive: true });
    copyFileSync(target, file);
    return { file, outcome };
  };
  const tree = async (chat: string): Promise<string> => (await ok(chat, "tree")).output;
  /** The typing app's mirror line in a UI tree (`field=…|field2=…|clicks=n`), or null. */
  const mirrorOf = (t: string): string | null => MIRROR.exec(t)?.[1] ?? null;
  /**
   * The typing app (fix round 3: Settings' search view moved and closed on its own, runs
   * f2and–f8and and both round-2 evidence attempts) on `serial`, freshly started in `mode`:
   * installed once per serial and started by the spec's own scoped adb, with the app's key. Waits
   * until the tool's UI tree shows it with its field focused (or its target, in `target` mode).
   */
  const typingInstalled = new Set<string>();
  const typingApp = async (chat: string, serial: string, mode: string): Promise<string> => {
    const adb = await FixtureAdb.start(appKeyHome(app!.dataDir));
    try {
      await adb.connect(serial);
      if (!typingInstalled.has(serial)) {
        await adb.install(serial, typingApk);
        typingInstalled.add(serial);
      }
      await adb.shell(serial, "am", "start", "-W", "-S", "-n", TYPING_ACTIVITY, "--es", "mode", mode);
    } finally {
      adb.stop();
    }
    const by = Date.now() + 30_000;
    for (;;) {
      const t = await tree(chat);
      if (mirrorOf(t) !== null && (mode === "target" || /EditText[^\n]*focused/.test(t))) return t;
      if (Date.now() > by) throw new Error(`the typing app (${mode}) did not come up focused`);
      await sleep(1_000);
    }
  };
  const simctl = (...args: string[]) => spawnSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, ...args], { timeout: 120_000 });
  const homeK = () => rpc!.ok("DeviceInput", { deviceSessionId: opened.K!.deviceSessionId, event: { type: "button", name: "home" } });
  const inputK = (event: unknown) => rpc!.ok("DeviceInput", { deviceSessionId: opened.K!.deviceSessionId, event });
  /** One swipe up from the launcher's lower edge (opens the app drawer), in device pixels. */
  const swipeUpK = async (): Promise<void> => {
    const { width, height } = opened.K!.screen;
    const x = Math.round(width / 2);
    await inputK({ type: "touch", phase: "down", x, y: Math.round(height * SWIPE_FROM) });
    for (let f = SWIPE_FROM; f >= SWIPE_TO; f -= SWIPE_STEP) {
      await inputK({ type: "touch", phase: "move", x, y: Math.round(height * f) });
      await sleep(SWIPE_STEP_MS);
    }
    await inputK({ type: "touch", phase: "up", x, y: Math.round(height * SWIPE_TO) });
  };
  /** Drawer open, Home, again, for `ms`: the screen keeps changing. Returns the swipes made. */
  const animateK = async (ms: number): Promise<number> => {
    const t0 = Date.now();
    let swipes = 0;
    while (Date.now() - t0 < ms) {
      await swipeUpK();
      await sleep(ANIMATION_MS);
      await homeK();
      await sleep(ANIMATION_MS);
      swipes += 1;
    }
    return swipes;
  };
  /**
   * device_screenshot of a screen provably at rest. The emulator sends a picture only when the
   * screen changes and the server always delivers the newest one, so a stream `s` that receives
   * nothing for QUIET_MS shows the screen as it is. The shot counts only when nothing arrived
   * from the start of that quiet window to QUIET_MS after the shot (a picture still in flight when
   * the shot was taken has arrived by then); otherwise the screen moved, and it is taken again.
   */
  const shotAtRest = async (s: DeviceStream, label: string): Promise<{ androidShot: Awaited<ReturnType<typeof shot>>; rounds: number }> => {
    const by = Date.now() + REST_MS;
    for (let rounds = 1; ; rounds += 1) {
      let n = s.pictures.length;
      for (;;) {
        await sleep(QUIET_MS);
        if (s.pictures.length === n) break;
        n = s.pictures.length;
        if (Date.now() > by) throw new Error(`${label}: the screen did not come to rest within ${REST_MS} ms`);
      }
      const androidShot = await shot(chats.K, label);
      await sleep(QUIET_MS);
      if (s.pictures.length === n) return { androidShot, rounds };
      if (Date.now() > by) throw new Error(`${label}: the screen kept changing around the shot for ${REST_MS} ms`);
    }
  };

  /** Aftermath's adb server of the app now running: from its own audit line, then its live process. */
  const appAdbServer = (): { port: number; pid: number; guardPid: number; env: string } => {
    const lines = readFileSync(auditFileOf(avds!), "utf8").split("\n").filter((l) => l.startsWith("adb-spawn\t"));
    const fields = lines.at(-1)?.split("\t") ?? [];
    const port = Number(fields[fields.indexOf("-P") + 1]);
    expect(port, "an adb-spawn line names the server's port").toBeGreaterThan(0);
    const rows = psAll();
    // The adb process itself (its guard `sh` carries the same words in its own argv).
    const server = rows.find((r) => new RegExp(`^\\S*platform-tools/adb -P ${port} nodaemon server`).test(r.command));
    expect(server, "the app's adb server process").toBeDefined();
    const env = execFileSync("/bin/ps", ["-E", "-ww", "-o", "command=", "-p", String(server!.pid)], { encoding: "utf8" });
    return { port, pid: server!.pid, guardPid: server!.ppid, env };
  };

  test.beforeAll(async () => {
    test.setTimeout(TEST_MS);
    typingApk = buildTypingApk();
    sweepStaleAvdHomes();
    ownerAvdsBefore = ownerAvdStamps();
    foreign = foreignEmulatorPids();
    sims = createSimSet(1);
    // K as Android Studio makes AVDs (a keyboard); N as avdmanager does (none): the adb fallback.
    avds = createAvdFixtures([AVD_K, AVD_N], [AVD_N]);
    scratch = scratchDir("tools");
    noAdbFile = join(scratch, "no-adb");
    pages = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      res.setHeader("cache-control", "no-store");
      if (url.pathname === "/type") {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(TYPE_PAGE);
        return;
      }
      if (url.pathname === "/typed") typedOnPage.push(url.searchParams.get("v") ?? "");
      if (url.pathname === "/loaded") pageLoads += 1;
      res.statusCode = 204;
      res.end();
    });
    await new Promise<void>((r) => pages!.listen(0, "127.0.0.1", r));
    pagesPort = (pages.address() as { port: number }).port;
    app = await launchDeviceApp(sims, avds, { AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR, AFTERMATH_TEST_NO_ADB_FILE: noAdbFile });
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
    // The device-call audit goes into the evidence before the fixture dir (where it lives) is swept.
    if (avds !== null && existsSync(auditFileOf(avds))) {
      mkdirSync(artifactDir, { recursive: true });
      copyAuditRedacted(avds, join(artifactDir, "device-audit.tsv"));
    }
    await new Promise<void>((r) => (pages === null ? r() : pages.close(() => r())));
    if (scratch !== "") removeScratch(scratch);
    if (avds !== null) destroyAvdFixtures(avds);
    if (sims !== null) destroySimSet(sims);
    writeReport();
  });

  test.afterEach(async ({}, info) => {
    record(info.title, info.status ?? "unknown", info.duration);
  });

  // ------------------------------------------------------------------ iOS

  test("device-tools-screenshot-ios", async () => {
    test.setTimeout(TEST_MS);
    // The tool's picture is the tab's picture (the stream's newest H.264 frame, decoded).
    opened.I = await rpc!.ok<Opened>("OpenDevice", { platform: "ios", id: SIM().udid, chatKey: chats.I }, OPEN_IOS_MS);
    expect([...opened.I.buttons].sort()).toEqual(["home", "lock", "siri"]);
    simctl("launch", SIM().udid, IOS_SETTINGS);
    await sleep(SETTLE_MS);
    const ios = await DeviceStream.open(rpc!.serverUrl, opened.I.stream);
    await until(() => ios.units.some((u) => u.keyframe), 20_000, "an iOS keyframe");
    await sleep(SETTLE_MS);
    const config = ios.controls.find((c) => c.type === "config") as unknown as { avcC: string } | undefined;
    expect(config, "the stream's codec config").toBeDefined();
    const h264 = join(scratch, "ios.h264");
    writeBytes(h264, annexB(Buffer.from(config!.avcC, "base64"), ios.avc));
    const tabFrame = join(artifactDir, "device-tools-screenshot-ios--tab-frame.png");
    mkdirSync(artifactDir, { recursive: true });
    decodeToPng(h264, tabFrame);
    const iosShot = await shot(chats.I, "device-tools-screenshot-ios--tool");
    ios.close();
    const iosSize = pngSize(iosShot.file);
    expect(iosSize, "the device's pixels, fitted to 1600").toEqual(fit(Math.round(opened.I.screen.width * opened.I.screen.scale), Math.round(opened.I.screen.height * opened.I.screen.scale)));
    expect(iosShot.outcome.output).toContain(`${iosSize.width}×${iosSize.height} pixels`);
    const iosDiff = diffShare(iosShot.file, tabFrame);
    expect(iosDiff, "the tool's picture is the tab's").toBeLessThan(SAME_SCREEN);
    expect(pictureStats(iosShot.file).stddev, "not blank").toBeGreaterThan(10);
    const iosTree = await tool(chats.I, "tree");
    expect([iosTree.isError, iosTree.output]).toEqual([true, COPY_IOS_TREE]);
    evidence("device-tools-screenshot-ios", { size: iosSize, screen: opened.I.screen, diffVsTab: iosDiff, text: iosShot.outcome.output, tree: iosTree.output });
  });

  test("device-tools-tap-ios", async () => {
    test.setTimeout(TEST_MS);
    // A row of Settings (a list from top to bottom) opens its page.
    simctl("terminate", SIM().udid, IOS_SETTINGS);
    simctl("launch", SIM().udid, IOS_SETTINGS);
    await sleep(SETTLE_MS);
    const before = await shot(chats.I, "device-tools-tap-ios--before");
    const size = pngSize(before.file);
    const row = { x: Math.round(size.width / 2), y: Math.round(size.height * 0.45) };
    await ok(chats.I, `tap ${row.x} ${row.y}`);
    await sleep(SETTLE_MS);
    const after = await shot(chats.I, "device-tools-tap-ios--after");
    const change = diffShare(after.file, before.file);
    expect(change, "the tap opened a Settings page").toBeGreaterThan(IOS_PAGE_CHANGED);
    const outside = await tool(chats.I, `tap ${SCREEN_MAX + 10} 10`);
    expect(outside.isError).toBe(true);
    expect(outside.output).toMatch(/outside the screen/);
    evidence("device-tools-tap-ios", { row, change, outside: outside.output });
  });

  test("device-tools-type-launch-url-ios", async () => {
    test.setTimeout(TEST_MS);
    // Launch by bundle id; open a URL; type into a page's field (review M5: iOS typing via the tool,
    // judged by what the page itself reports).
    await ok(chats.I, "press home");
    await sleep(SETTLE_MS);
    const home = await shot(chats.I, "device-tools-type-launch-url-ios--home");
    await ok(chats.I, `launch ${IOS_SETTINGS}`);
    await sleep(SETTLE_MS);
    const settings = await shot(chats.I, "device-tools-type-launch-url-ios--settings");
    expect(diffShare(settings.file, home.file), "Settings came up").toBeGreaterThan(CHANGED);
    const loadsBefore = pageLoads;
    await ok(chats.I, `url http://127.0.0.1:${pagesPort}/type?r=${Date.now()}`);
    // Safari shows its Start Page until the page has loaded (seen: run f1ios); the page says when.
    await until(() => pageLoads > loadsBefore, 60_000, "Safari to load the typing page");
    await sleep(SETTLE_MS);
    const page = await shot(chats.I, "device-tools-type-launch-url-ios--page");
    const size = pngSize(page.file);
    // A fresh Safari shows a first-run tip over the page (run f2ios): the first tap only dismisses
    // it, so the field is tapped again before typing.
    for (let i = 0; i < 2; i += 1) {
      await ok(chats.I, `tap ${Math.round(size.width / 2)} ${Math.round(size.height / 3)}`);
      await sleep(SETTLE_MS);
    }
    await shot(chats.I, "device-tools-type-launch-url-ios--focused");
    const typed = await ok(chats.I, "type hello");
    expect(typed.output).toBe(COPY_IOS_TYPED(5));
    await until(() => typedOnPage.at(-1) === "hello", 15_000, `the page to report "hello" (it reported ${JSON.stringify(typedOnPage.slice(-3))})`);
    await shot(chats.I, "device-tools-type-launch-url-ios--typed");
    const badUrl = await tool(chats.I, "url not-a-url");
    expect(badUrl.isError).toBe(true);
    evidence("device-tools-type-launch-url-ios", { typed: typed.output, pageReported: typedOnPage.at(-1), badUrl: badUrl.output });
  });

  test("device-tools-ios-rotated", async () => {
    test.setTimeout(TEST_MS);
    // Turned: the tool's picture is upright (the framebuffer never turns, so it is the tab's frame
    // turned clockwise), and a tap on it lands where the picture shows (Task 3's mapping).
    simctl("terminate", SIM().udid, IOS_SETTINGS);
    simctl("launch", SIM().udid, IOS_SETTINGS);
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

  test("device-tools-scoped-ios", async () => {
    test.setTimeout(TEST_MS);
    // Review Focus 4: a chat's tools reach its own device only. Card 2026-12-08: these are owner
    // chats, so every turn gets the server (device_open is how Claude opens one); a call without a
    // device of the chat's own is refused saying why. B never opened one. I's turn is running when
    // the owner shuts the simulator down from Terminal: its next call says so, and so does I's next turn.
    const none = await turn(chats.B, "shot");
    expect([none[0]!.isError, none[0]!.output]).toEqual([true, COPY_NONE]);
    const mid = await send(chats.I, "midtoggle");
    await until(() => callsOf(chats.I, mid.turnId).some((c) => c.output !== ""), TURN_MS, "the turn's first screenshot");
    simctl("shutdown", SIM().udid);
    await sleep(SETTLE_MS * 2);
    await send(chats.B, "release");
    await waitTurnEnd(app!.dataDir, chats.I, mid.turnId, TURN_MS);
    const midCalls = callsOf(chats.I, mid.turnId);
    expect(midCalls.map((c) => [c.isError, c.isError ? c.output : "ok"])).toEqual([
      [false, "ok"],
      [true, COPY_ENDED],
    ]);
    const after = await turn(chats.I, "shot");
    expect([after[0]!.isError, after[0]!.output]).toEqual([true, COPY_ENDED]);
    expect(simState(sims!.set, SIM().udid), "no fixture simulator left booted").toBe("shutdown");
    evidence("device-tools-scoped-ios", { none: none[0]!.output, midTurnAfterShutdown: midCalls[1]!.output, nextTurn: after[0]!.output });
  });

  // ------------------------------------------------------------------ Android

  test("device-tools-screenshot-android", async () => {
    test.setTimeout(TEST_MS);
    // The tool's picture is the stream's newest PNG.
    opened.K = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_K, chatKey: chats.K }, OPEN_ANDROID_MS);
    await serialOf(AVD_K);
    const k = await DeviceStream.open(rpc!.serverUrl, opened.K.stream, { w: String(PANEL_WIDTH) });
    await until(() => k.pictures.length > 0, 30_000, "an Android picture");
    await homeK();
    // Full run 6 (load ≈ 30): the just-booted launcher drew its wallpaper after a fixed wait, so
    // the two pictures were of two screens. Both are now taken of a screen at rest.
    const { androidShot, rounds } = await shotAtRest(k, "device-tools-screenshot-android--tool");
    const tabPicture = join(artifactDir, "device-tools-screenshot-android--tab-frame.png");
    writeBytes(tabPicture, k.pictures.at(-1)!.data);
    k.close();
    const size = pngSize(androidShot.file);
    expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(SCREEN_MAX);
    expect(size, "the device's pixels, fitted to 1600").toEqual(fit(opened.K.screen.width, opened.K.screen.height));
    const diff = diffShare(androidShot.file, tabPicture);
    expect(diff, "the tool's picture is the tab's").toBeLessThan(SAME_SCREEN);
    evidence("device-tools-screenshot-android", { size, screen: opened.K.screen, diffVsTab: diff, restRounds: rounds, text: androidShot.outcome.output });
  });

  test("device-tools-tab-after-stall-android", async () => {
    test.setTimeout(TEST_MS);
    // A tab that fell behind while the screen made its last change still ends on that screen: the
    // emulator sends a picture only when the screen changes, so a newest picture the server skipped
    // for the backlog (full run 6: the wallpaper's) was never sent, and the tab kept an old screen.
    await homeK();
    const k = await DeviceStream.open(rpc!.serverUrl, opened.K.stream, { w: String(opened.K!.screen.width) });
    await until(() => k.pictures.length > 0, 30_000, "an Android picture");
    k.setReading(false);
    const swipes = await animateK(STALL_MS);
    // The last change, made while the tab still reads nothing: the app drawer, left open.
    await swipeUpK();
    await sleep(SETTLE_MS);
    const beforeResume = k.pictures.length;
    k.setReading(true);
    const { androidShot, rounds } = await shotAtRest(k, "device-tools-tab-after-stall-android--tool");
    const tabPicture = join(artifactDir, "device-tools-tab-after-stall-android--tab-frame.png");
    writeBytes(tabPicture, k.pictures.at(-1)!.data);
    const dropped = k.controls.filter((c) => c.type === "dropped").reduce((n, c) => n + Number(c.count), 0);
    k.close();
    await homeK();
    const diff = diffShare(androidShot.file, tabPicture);
    evidence("device-tools-tab-after-stall-android", { swipes, beforeResume, pictures: k.pictures.length, dropped, restRounds: rounds, diffVsTab: diff });
    expect(diff, "the tab's newest picture is the screen at rest").toBeLessThan(SAME_SCREEN);
    // The stall did make the server skip pictures (else this proves nothing about skipping).
    expect(dropped, "pictures skipped while the tab read nothing").toBeGreaterThan(0);
  });

  test("device-tools-tap-android", async () => {
    test.setTimeout(TEST_MS);
    // The launcher's Chrome icon, found by the UI tree, opens Chrome when tapped there.
    await homeK();
    await sleep(SETTLE_MS);
    const before = await shot(chats.K, "device-tools-tap-android--before");
    const chrome = centerOf(await tree(chats.K), /desc="Chrome"|"Chrome"/);
    expect(chrome, "the launcher shows Chrome").not.toBeNull();
    const tapped = await ok(chats.K, `tap ${chrome!.x} ${chrome!.y}`);
    await sleep(SETTLE_MS * 2);
    const after = await shot(chats.K, "device-tools-tap-android--after");
    const change = diffShare(after.file, before.file);
    expect(change, "the tap changed the screen").toBeGreaterThan(CHANGED);
    expect(await tree(chats.K), "Chrome is in front").toMatch(/com\.android\.chrome/);
    evidence("device-tools-tap-android", { chrome, change, result: tapped.output });
  });

  test("device-tools-type-launch-url-android", async () => {
    test.setTimeout(TEST_MS);
    // Launch by package (Settings); typing into the typing app (fix round 3), read back by the tool
    // and checked again against the app's own mirror line:
    // - plain: a literal `%s` is typed as given;
    // - drop:2: the field drops the first keys (an app still settling): the tool puts in the head;
    // - advance: focus moves on once the field is full: the empty field afterwards is not retyped;
    // - clear: the field empties itself: "the keys did not arrive", never "Typed".
    // A URL opens the dialer; on the launcher (no field) the keys are sent and said so.
    const launched = await ok(chats.K, `launch ${SETTINGS_PKG}`);
    await sleep(SETTLE_MS);
    expect(await tree(chats.K), "Settings is in front").toMatch(/com\.android\.settings/);
    const serial = await serialOf(AVD_K);
    await typingApp(chats.K, serial, "plain");
    const typed = await ok(chats.K, "type wall%sp");
    expect(typed.output, "typed as given, %s included").toBe(COPY_SHOWS(7, "wall%sp"));
    expect(mirrorOf(await tree(chats.K))).toBe("field=wall%sp|field2=|clicks=0");
    await typingApp(chats.K, serial, "drop:2");
    const repaired = await ok(chats.K, "type wallpaper");
    expect(repaired.output, "the dropped head was put in").toBe(COPY_SHOWS(9, "wallpaper"));
    expect(mirrorOf(await tree(chats.K))).toBe("field=wallpaper|field2=|clicks=0");
    await typingApp(chats.K, serial, "advance");
    const advanced = await ok(chats.K, "type 1234");
    expect(advanced.output, "an empty field afterwards: not retyped").toBe(COPY_EMPTY_AFTER(4));
    expect(mirrorOf(await tree(chats.K)), "typed once, into the first field").toBe("field=1234|field2=|clicks=0");
    await typingApp(chats.K, serial, "clear");
    const cleared = await tool(chats.K, "type abc");
    expect([cleared.isError, cleared.output]).toEqual([true, COPY_NOTHING_ARRIVED("")]);
    await shot(chats.K, "device-tools-type-launch-url-android--typing-app");
    const notInstalled = await tool(chats.K, "launch com.example.notinstalled");
    expect(notInstalled.isError).toBe(true);
    expect(notInstalled.output).toBe("Could not launch com.example.notinstalled: it is not installed on this emulator.");
    await ok(chats.K, "url tel:5550142");
    await sleep(SETTLE_MS * 2);
    const dialer = await tree(chats.K);
    expect(dialer, "the dialer shows the number").toMatch(/555.?0142/);
    await shot(chats.K, "device-tools-type-launch-url-android--dialer");
    // No field uiautomator can see (the launcher): typed anyway, and said so (review I4).
    await homeK();
    await sleep(SETTLE_MS);
    const blind = await ok(chats.K, "type hello");
    expect(blind.output).toBe(COPY_NOT_READ(5));
    evidence("device-tools-type-launch-url-android", {
      launched: launched.output,
      plain: typed.output,
      drop2: repaired.output,
      advance: advanced.output,
      clear: cleared.output,
      dialer: /555.?0142/.exec(dialer)?.[0],
      notInstalled: notInstalled.output,
      blind: blind.output,
    });
  });

  test("device-tools-ui-tree-android", async () => {
    test.setTimeout(TEST_MS);
    await homeK();
    await sleep(SETTLE_MS);
    const text = await tree(chats.K);
    const space = fit(opened.K!.screen.width, opened.K!.screen.height);
    const head = text.split("\n")[0]!;
    expect(head).toMatch(new RegExp(`\\(${space.width}×${space.height}\\):$`));
    expect(text, "lines, not XML").not.toContain("<node");
    const centers = [...text.matchAll(/center=\((\d+),(\d+)\)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
    expect(centers.length).toBeGreaterThan(3);
    for (const c of centers) {
      expect(c.x).toBeLessThanOrEqual(space.width);
      expect(c.y).toBeLessThanOrEqual(space.height);
    }
    evidence("device-tools-ui-tree-android", { space, elements: centers.length, head, sample: text.split("\n").slice(0, 12) });
  });

  test("device-tools-grpc-typing-android", async () => {
    test.setTimeout(TEST_MS);
    // Review M5: typing on an AVD with a keyboard when there is no adb goes as the emulator's gRPC
    // text key event (unverified, and said so). adb is switched off for the app with the dev-only
    // file switch, then on again to read the field.
    await typingApp(chats.K, await serialOf(AVD_K), "plain");
    writeFileSync(noAdbFile, "");
    let typed: ToolOutcome;
    try {
      typed = await ok(chats.K, "type battery");
    } finally {
      rmSync(noAdbFile, { force: true });
    }
    expect(typed.output).toBe(COPY_GRPC_TYPED(7));
    await sleep(SETTLE_MS);
    // Every character, the first included (re-review minor: "attery" is a dropped key, not a pass).
    expect(mirrorOf(await tree(chats.K)), "gRPC typing reached the field whole").toBe("field=battery|field2=|clicks=0");
    evidence("device-tools-grpc-typing-android", { typed: typed.output });
  });

  test("device-tools-press-no-keyboard-android", async () => {
    test.setTimeout(TEST_MS);
    // Review NB4/NB6: an AVD without a keyboard drops every key event; its buttons and text go
    // through Aftermath's own adb, in gesture AND three-button navigation.
    const list = await rpc!.ok<{ android: { avd: string; keyboard: boolean }[] }>("ListDevices", {});
    expect(list.android.find((d) => d.avd === AVD_K)?.keyboard).toBe(true);
    expect(list.android.find((d) => d.avd === AVD_N)?.keyboard).toBe(false);
    opened.N = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_N, chatKey: chats.N }, OPEN_ANDROID_MS);
    const serial = await serialOf(AVD_N);
    expect([...opened.N.buttons].sort()).toEqual(["back", "home", "overview", "power"]);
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
    // Three-button navigation, set by the spec's own scoped adb (this AVD's serial only).
    const adb = await FixtureAdb.start(appKeyHome(app!.dataDir));
    let navMode = "";
    try {
      await adb.connect(serial);
      await adb.shell(serial, "cmd", "overlay", "enable-exclusive", "--category", THREE_BUTTON_OVERLAY);
      await sleep(SETTLE_MS);
      navMode = (await adb.shell(serial, "settings", "get", "secure", "navigation_mode")).trim();
    } finally {
      adb.stop();
    }
    expect(navMode, "three-button navigation is on").toBe(NAV_THREE_BUTTON);
    Object.assign(facts, await round("three-button"));
    // Typing without a keyboard (adb `input text`), read back, into the typing app.
    await typingApp(chats.N, serial, "plain");
    const typedN = await ok(chats.N, "type display");
    expect(typedN.output).toBe(COPY_SHOWS(7, "display"));
    // Non-ASCII has no adb path: refused before anything is typed (review M1).
    const accented = await tool(chats.N, "type café");
    expect([accented.isError, accented.output]).toEqual([true, COPY_ASCII_ONLY]);
    expect(mirrorOf(await tree(chats.N)), "nothing more was typed").toBe("field=display|field2=|clicks=0");
    const siri = await tool(chats.N, "press siri");
    expect([siri.isError, siri.output]).toEqual([true, `This Android emulator has no "siri" button. Buttons here: back, home, overview, power.`]);
    await screenshot(app!.page, "device-tools-press-no-keyboard-android");
    evidence("device-tools-press-no-keyboard-android", { buttons: opened.N.buttons, navModeAfterSwitch: navMode, ...facts, typed: typedN.output, accented: accented.output, siri: siri.output });
  });

  test("device-tools-adb-scope-android", async () => {
    test.setTimeout(TEST_MS);
    // Review I3, observed rather than declared: the app's adb server lists only this run's fixture
    // serials, and its live environment carries no USB, no mDNS and no emulator scan.
    const server = appAdbServer();
    // A connection can be dropped between calls (the emulator's adb port also answers other
    // servers on this machine); a tool call reconnects it, so the listing is taken right after one.
    let listed: string[] = [];
    let raw = "";
    for (let attempt = 0; attempt < 5 && listed.length === 0; attempt += 1) {
      await tree(chats.K);
      raw = await hostQuery(server.port, "host:devices-l");
      listed = raw.split("\n").map((l) => l.trim().split(/\s+/)[0]!).filter((s) => s !== "");
    }
    expect(listed.length, `the server on ${server.port} (pid ${server.pid}) is connected to the fixture emulators; devices-l ${JSON.stringify(raw)}, version ${JSON.stringify(await hostQuery(server.port, "host:version").catch((e: unknown) => String(e)))}`).toBeGreaterThan(0);
    expect(listed.filter((s) => !adbSerials.has(s)), "a device outside the fixture emulators").toEqual([]);
    for (const switchOn of ["ADB_USB=0", "ADB_MDNS=0", "ADB_EMU=0"]) expect(server.env, `the server runs with ${switchOn}`).toContain(` ${switchOn}`);
    expect(server.env, "no wireless auto-connect").toMatch(/ ADB_MDNS_AUTO_CONNECT=( |$)/);
    expect(server.env.includes(" ANDROID_SERIAL="), "no inherited ANDROID_SERIAL").toBe(false);
    // Fix round 2: its key is the app's own (a private HOME), never the owner's `~/.android`.
    const keyHome = appKeyHome(app!.dataDir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(server.env, "the app's private key home").toMatch(new RegExp(` HOME=${keyHome}(\\s|$)`));
    expect(server.env.includes(" ADB_VENDOR_KEYS="), "no inherited vendor keys").toBe(false);
    // Its scope gate saw only what it was told about: it never tripped.
    expect(readFileSync(auditFileOf(avds!), "utf8")).not.toMatch(/^adb-scope-broken\t/m);
    evidence("device-tools-adb-scope-android", { port: server.port, devices: listed, fixtureSerials: [...adbSerials], switches: ["ADB_USB=0", "ADB_MDNS=0", "ADB_EMU=0", "ADB_MDNS_AUTO_CONNECT="] });
  });

  test("device-tools-adb-exit-status-android", async () => {
    test.setTimeout(TEST_MS);
    // Fix round 2 (re-review item 2): a reply cut off mid-command is a failure, never a success.
    // The connection is closed from outside while `am start -W` runs (it waits for the page's
    // activity to be drawn): just after the app's own audit shows the call begin, its adb server is
    // SIGKILLed, which closes the reply's socket. Before the exit-status marker, the cut-off reply
    // read as "Opened".
    const server = appAdbServer();
    const auditText = () => readFileSync(auditFileOf(avds!), "utf8");
    const auditMark = auditText().length;
    const outputMark = app!.output().length;
    const url = `http://127.0.0.1:${pagesPort}/type?cut=${Date.now()}`;
    const sending = send(chats.K, `url ${url}`);
    const by = Date.now() + 60_000;
    while (!/^adb\t[^\n]*am start -W/m.test(auditText().slice(auditMark))) {
      if (Date.now() > by) throw new Error("the app never started am start");
      await sleep(5);
    }
    // Past the scope check and the transport (loopback round trips), inside the command.
    await sleep(CUT_AFTER_MS);
    process.kill(server.pid, "SIGKILL");
    const { turnId } = await sending;
    await waitTurnEnd(app!.dataDir, chats.K, turnId, TURN_MS);
    const calls = callsOf(chats.K, turnId);
    expect(calls.map((c) => [c.name, c.isError, c.output])).toEqual([[`mcp__${SERVER}__device_open_url`, true, COPY_FAILED]]);
    expect(app!.output().slice(outputMark), "the server saw no exit status").toMatch(NO_EXIT_STATUS);
    // The server ended on its own (not the scope gate): the next call ends its guard, starts a new
    // one and works.
    const after = await tree(chats.K);
    expect(after.split("\n")[0]).toMatch(/^UI elements on screen/);
    await until(() => adbServerRows(server.port).length === 0, REAP_MS, "the killed server's guard to end");
    const respawned = appAdbServer();
    expect(respawned.port).not.toBe(server.port);
    evidence("device-tools-adb-exit-status-android", { killedPort: server.port, result: calls[0]!.output, log: NO_EXIT_STATUS.source, respawnedPort: respawned.port });
  });

  test("device-tools-foreign-adb-android", async () => {
    test.setTimeout(TEST_MS);
    // Fix round 3: another adb server with a key of its own (the spec's, standing in for the owner's
    // 5037 server, which is never touched) connects to K: what does it see, and does the guest show
    // its "Allow USB debugging?" prompt over the app on screen? Recorded either way; a prompt is
    // dismissed. Measured: the fixture's google_apis image has ro.adb.secure=0 and authorizes ANY
    // key, so this proves nothing about key checks. A key-checking (Google Play) image, which trusts
    // Aftermath's key and the owner's public key and refuses a stranger's, is measured by
    // phase-12-perf's device-android-secure-image (Task 5).
    const serial = await serialOf(AVD_K);
    await typingApp(chats.K, serial, "plain");
    const otherKeyHome = join(scratch, "other-adb-key");
    mkdirSync(otherKeyHome, { recursive: true });
    const other = await FixtureAdb.start(otherKeyHome);
    const states: string[] = [];
    let secure = "";
    try {
      for (let i = 0; i < 4; i += 1) {
        states.push(await other.attach(serial, adbSerials));
        await sleep(1_000);
      }
      // Whether the image checks keys at all (measured: the fixture's google_apis image does not).
      for (let i = 0; i < 5 && states.includes("device") && secure === ""; i += 1) {
        await other.attach(serial, adbSerials);
        secure = (await other.shell(serial, "getprop", "ro.adb.secure").catch(() => "")).trim();
        if (secure === "") await sleep(1_000);
      }
    } finally {
      other.stop();
    }
    await sleep(SETTLE_MS);
    const seen = await tree(chats.K);
    const dialog = /Allow USB debugging|UsbDebugging|usb_debugging|RSA key fingerprint/i.test(seen);
    const picture = await shot(chats.K, "device-tools-foreign-adb-android--after");
    if (dialog) await ok(chats.K, "press back");
    // The app's own server reaches K again on its next call (it reconnects), and the field is intact.
    expect(mirrorOf(await tree(chats.K)), "the app in front is untouched").toBe("field=|field2=|clicks=0");
    // A server with another key is authorized only by an image that checks no keys (ro.adb.secure=0):
    // then no prompt can appear either. On a secure image it stays unauthorized.
    if (states.includes("device")) {
      expect(secure, `another key was authorized (states ${states.join(",")}): only an image without key checks may do that`).toBe("0");
      expect(dialog, "no prompt on an image without key checks").toBe(false);
    }
    evidence("device-tools-foreign-adb-android", { otherServerStates: states, roAdbSecure: secure || "(not read: never authorized)", dialogShown: dialog, picture: picture.file.split("/").pop(), treeHead: seen.split("\n").slice(0, 3) });
  });

  test("device-android-rotate-ack", async () => {
    test.setTimeout(TEST_MS);
    // A rotation is confirmed by the emulator itself before the stream says so; taps in the turned
    // picture still land (the tools turn them back).
    const k = await DeviceStream.open(rpc!.serverUrl, opened.K!.stream, { w: String(PANEL_WIDTH) });
    await until(() => k.pictures.length > 0, 30_000, "an Android picture");
    await homeK();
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
    const turnedTree = await tree(chats.K);
    expect(turnedTree.split("\n")[0]).toContain(`(${ls.width}×${ls.height})`);
    const chrome = centerOf(turnedTree, /desc="Chrome"|"Chrome"/);
    expect(chrome).not.toBeNull();
    await ok(chats.K, `tap ${chrome!.x} ${chrome!.y}`);
    await sleep(SETTLE_MS * 2);
    expect(await tree(chats.K), "the turned tap opened Chrome").toMatch(/com\.android\.chrome/);
    await rpc!.ok("DeviceInput", { deviceSessionId: opened.K!.deviceSessionId, event: { type: "rotate", to: "portrait" } }, 30_000);
    await until(() => screens().at(-1)?.orientation === "portrait", 5_000, "screen portrait");
    await sleep(SETTLE_MS);
    const tall = k.pictures.at(-1)!;
    expect(tall.height).toBeGreaterThan(tall.width);
    k.close();
    evidence("device-android-rotate-ack", { ackMs, screens: screens().map((c) => c.orientation), landscapePicture: [wide.width, wide.height], toolLandscape: ls, chrome, portraitPicture: [tall.width, tall.height] });
  });

  test("device-tools-off-android", async () => {
    test.setTimeout(TEST_MS);
    const listed = await turn(chats.K, "tools");
    expect(listed[0]!.output).toContain(`${SERVER}: ${TOOL_NAMES.join(",")}`);
    // The Settings row, as the owner flips it.
    const panel = await openSettings(app!.page, "device");
    const toggle = panel.getByTestId("device-toggle-claude");
    await expect(panel.getByText(COPY_SETTING, { exact: true }).first()).toBeVisible();
    await expect(toggle).toBeChecked();
    await screenshot(app!.page, "device-tools-off-android", "on");
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await screenshot(app!.page, "device-tools-off-android", "off");
    const off = await turn(chats.K, "tools");
    expect(off[0]!.output, "no aftermath-device on the turn").not.toContain(SERVER);
    const shotOff = await turn(chats.K, "shot");
    expect([shotOff[0]!.isError, shotOff[0]!.output]).toEqual([true, NO_SERVER]);
    await toggle.click();
    await expect(toggle).toBeChecked();
    // Review M5: turned off in the middle of a turn: its next call is refused.
    const mid = await send(chats.K, "midtoggle");
    await until(() => callsOf(chats.K, mid.turnId).some((c) => c.output !== ""), TURN_MS, "the turn's first screenshot");
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await send(chats.B, "release");
    await waitTurnEnd(app!.dataDir, chats.K, mid.turnId, TURN_MS);
    const midCalls = callsOf(chats.K, mid.turnId);
    expect(midCalls.map((c) => c.isError), "first allowed, second refused").toEqual([false, true]);
    expect(midCalls[1]!.output).toBe(COPY_OFF);
    await toggle.click();
    await expect(toggle).toBeChecked();
    const back = await turn(chats.K, "tools");
    expect(back[0]!.output).toContain(SERVER);
    await app!.page.keyboard.press("Escape");
    evidence("device-tools-off-android", { on: listed[0]!.output, off: off[0]!.output, shotOff: shotOff[0]!.output, midTurn: midCalls.map((c) => c.output.slice(0, 80)), onAgain: back[0]!.output });
  });

  test("device-tools-scoped-android", async () => {
    test.setTimeout(TEST_MS);
    // Review Focus 4: a chat's tools reach its own device only. Card 2026-12-08: these owner chats
    // get the server on every turn, so a chat without a device of its own is refused per call,
    // saying why (none, taken by whom, ended), never handed another device. What happens during a
    // turn (a take-over, a close) is refused per call likewise (the `midtoggle` turn: a screenshot,
    // a barrier that another chat's `release` turn opens, a second screenshot).
    const midTurn = async (chat: string, between: () => Promise<void>, releaser: string): Promise<ToolOutcome[]> => {
      const mid = await send(chat, "midtoggle");
      await until(() => callsOf(chat, mid.turnId).some((c) => c.output !== ""), TURN_MS, "the turn's first screenshot");
      await between();
      await send(releaser, "release");
      await waitTurnEnd(app!.dataDir, chat, mid.turnId, TURN_MS);
      return callsOf(chat, mid.turnId);
    };
    const none = await turn(chats.B, "shot");
    expect([none[0]!.isError, none[0]!.output], "a chat without a device is told how to open one").toEqual([true, COPY_NONE]);
    // B takes K's device over during K's turn: K's next call refuses, naming B.
    let takenK: Opened | null = null;
    const fromK = await midTurn(chats.K, async () => {
      takenK = await rpc!.ok<Opened>("TakeOverDevice", { deviceSessionId: opened.K!.deviceSessionId, chatKey: chats.B });
    }, chats.B);
    expect(fromK.map((c) => [c.isError, c.isError ? c.output : "ok"])).toEqual([
      [false, "ok"],
      [true, COPY_TAKEN(TITLES.B)],
    ]);
    const kNext = await turn(chats.K, "press home");
    expect([kNext[0]!.isError, kNext[0]!.output], "K owns no device now").toEqual([true, COPY_TAKEN(TITLES.B)]);
    const fromB = await shot(chats.B, "device-tools-scoped-android--b-owns-k");
    expect(pngSize(fromB.file)).toEqual(fit(opened.K!.screen.width, opened.K!.screen.height));
    // Review I5: B also takes N, then closes N's tab during a turn while K stays open in B: B's
    // tools say N is closed; they never move to K on their own (B's next turn is told N ended).
    const takenN = await rpc!.ok<Opened>("TakeOverDevice", { deviceSessionId: opened.N!.deviceSessionId, chatKey: chats.B });
    const fromBClosing = await midTurn(chats.B, async () => {
      await rpc!.ok("CloseDevice", { deviceSessionId: takenN.deviceSessionId });
    }, chats.K);
    expect(fromBClosing.map((c) => [c.isError, c.isError ? c.output : "ok"]), "closed: no hand-over to the chat's other device").toEqual([
      [false, "ok"],
      [true, COPY_ENDED],
    ]);
    const bNext = await turn(chats.B, "tap 10 10");
    expect([bNext[0]!.isError, bNext[0]!.output], "no hand-over to K").toEqual([true, COPY_ENDED]);
    // B opens K again in its tab: the tools reach K again.
    const reopened = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_K, chatKey: chats.B }, 60_000);
    expect(reopened.deviceSessionId).toBe(takenK!.deviceSessionId);
    await shot(chats.B, "device-tools-scoped-android--b-reopened-k");
    // B closes K too: no device of its own; K's chat names nobody else's device.
    await rpc!.ok("CloseDevice", { deviceSessionId: takenK!.deviceSessionId });
    const closed = await turn(chats.B, "tap 10 10");
    expect([closed[0]!.isError, closed[0]!.output]).toEqual([true, COPY_ENDED]);
    const fromKAfter = await turn(chats.K, "shot");
    expect([fromKAfter[0]!.isError, fromKAfter[0]!.output]).toEqual([true, COPY_ENDED]);
    // Every device call the app made named only the fixtures; owner AVD files are unchanged.
    const audited = auditOfApp(auditFileOf(avds!), sims!, avds!, foreign, adbSerials);
    expect(audited.violations, "a device call outside the fixtures").toEqual([]);
    expect(audited.counts.adb ?? 0, "adb calls were audited").toBeGreaterThan(0);
    expect(ownerAvdStamps()).toEqual(ownerAvdsBefore);
    evidence("device-tools-scoped-android", {
      none: none[0]!.output,
      takenMidTurn: fromK[1]!.output,
      kNextTurn: kNext[0]!.output,
      closedMidTurn: fromBClosing[1]!.output,
      bNextTurn: bNext[0]!.output,
      closed: closed[0]!.output,
      audit: audited.counts,
    });
  });

  test("device-tools-adb-ends-with-app-android", async () => {
    test.setTimeout(TEST_MS);
    // Review I2: Aftermath's own adb server (found by its port in the app's own audit, never by a
    // machine-wide search) ends with the app, on a quit and on a SIGKILL of the main process.
    const quit = appAdbServer();
    expect(alive(quit.pid) && alive(quit.guardPid)).toBe(true);
    rpc!.close();
    await app!.cleanup();
    app = null;
    await until(() => !alive(quit.pid) && !alive(quit.guardPid), REAP_MS, "the adb server and its guard to end after a quit");
    // The emulators the app started end with it too (their guards stop them, within their grace).
    const emulatorsOf = (avd: string) => psAll().filter((r) => r.command.includes(`-avd ${avd}`) && /qemu-system/.test(r.command));
    await until(() => emulatorsOf(AVD_K).length === 0 && emulatorsOf(AVD_N).length === 0, REAP_MS * 2, "the emulators to end after the quit");
    // SIGKILL: a new app on the same fixtures; N opened again, a button through adb starts the server.
    app = await launchDeviceApp(sims!, avds!, { AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR });
    rpc = await DeviceRpc.open(app.page);
    const n = await rpc.ok<Opened>("OpenDevice", { platform: "android", id: AVD_N, chatKey: "sigkill-check" }, OPEN_ANDROID_MS);
    await rpc.ok("DeviceInput", { deviceSessionId: n.deviceSessionId, event: { type: "button", name: "home" } });
    await until(() => readFileSync(auditFileOf(avds!), "utf8").split("\n").filter((l) => l.startsWith("adb-spawn\t")).length >= 2, 20_000, "the second app's adb server");
    // The audit line is written as the server is spawned: wait for its process.
    await until(() => {
      const fields = readFileSync(auditFileOf(avds!), "utf8").split("\n").filter((l) => l.startsWith("adb-spawn\t")).at(-1)?.split("\t") ?? [];
      const port = fields[fields.indexOf("-P") + 1];
      return psAll().some((r) => new RegExp(`^\\S*platform-tools/adb -P ${port} nodaemon server`).test(r.command));
    }, 20_000, "the second app's adb server process");
    const killed = appAdbServer();
    expect(killed.port).not.toBe(quit.port);
    const killedApp = app;
    const mainPid = app.app.process().pid!;
    rpc.close();
    process.kill(mainPid, "SIGKILL");
    await until(() => !alive(killed.pid) && !alive(killed.guardPid), REAP_MS, "the adb server and its guard to end after a SIGKILL");
    await until(() => emulatorsOf(AVD_N).length === 0, REAP_MS * 2, "the emulator to end after the SIGKILL");
    app = null;
    rpc = null;
    // The next start on the same data dir: its sweep had pids to check (the killed app recorded
    // them and never removed them) and found none of them alive (re-review minor).
    const record = JSON.parse(readFileSync(join(killedApp.dataDir, "device-pids"), "utf8")) as { procs: { pid: number }[] };
    const recordedPids = record.procs.map((p) => p.pid);
    expect(recordedPids, "the killed app's record names its adb server and emulator").toEqual(expect.arrayContaining([killed.pid, killed.guardPid]));
    const sweepsBefore = (readFileSync(auditFileOf(avds!), "utf8").match(/^sweep-signal\t/gm) ?? []).length;
    const checksBefore = readFileSync(auditFileOf(avds!), "utf8").split("\n").filter((l) => l.startsWith("sweep-checked\t")).length;
    const next = await launchDeviceApp(sims!, avds!, { AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR }, { dataDir: killedApp.dataDir });
    let sweep: { recorded: number[]; checked: string[]; signalled: number; logged: boolean };
    try {
      const nextRpc = await DeviceRpc.open(next.page);
      // The device layer (and its sweep) is built before the listener answers.
      await nextRpc.ok("ListDevices", {});
      nextRpc.close();
      const sweepsAfter = (readFileSync(auditFileOf(avds!), "utf8").match(/^sweep-signal\t/gm) ?? []).length;
      // Proof that the sweep ran on this record (fix round 3): its own audit line, read count and alive count.
      const checks = readFileSync(auditFileOf(avds!), "utf8").split("\n").filter((l) => l.startsWith("sweep-checked\t")).slice(checksBefore);
      sweep = { recorded: recordedPids, checked: checks.map((l) => l.split("\t").slice(1).join(" ")), signalled: sweepsAfter - sweepsBefore, logged: /device sweep ended/.test(next.output()) };
    } finally {
      await next.cleanup();
    }
    expect(sweep.checked, "the next start's sweep read the whole record (ps answered) and found none alive").toEqual([`${recordedPids.length} 0 ps`]);
    expect(sweep.signalled, "the next start's sweep signalled nothing").toBe(0);
    expect(sweep.logged, "the next start's sweep ended nothing").toBe(false);
    await killedApp.cleanup().catch(() => undefined);
    evidence("device-tools-adb-ends-with-app-android", { quit: { port: quit.port, gone: true }, sigkill: { port: killed.port, gone: true }, nextStartSweep: sweep });
  });

  test("device-tools-adb-gate-android", async () => {
    test.setTimeout(TEST_MS);
    // Fix round 2: Aftermath's adb fails closed, proven without a phone. One app with two dev-only
    // switches: a stand-in `source.properties` (the version gate) and `AFTERMATH_TEST_ADB_EMU_SCAN`
    // (its adb server scans the local emulator ports, as a server ignoring `ADB_EMU=0` would).
    // 1. unreadable, then 35.0.2: no adb server starts; tools and the tab's buttons say why;
    // 2. 36.0.0: the server starts, finds N (a fixture emulator it was not told about) on its own,
    //    and the scope gate kills it: tools and the tab say so, the serial is logged, and it never
    //    starts again in this app run.
    // The scan must reach only this run's fixture: nothing else may be emulating now.
    // An emulator this spec just ended may still be exiting (seen once: one qemu for under a minute
    // after the SIGKILL test); anything still there after that is refused, never scanned.
    const quietBy = Date.now() + REAP_MS * 2;
    while (procsWith("qemu-system").length > 0 && Date.now() < quietBy) await sleep(1_000);
    const emulating = procsWith("qemu-system").map((p) => `${p.pid} ${p.command.slice(0, 160)}`);
    expect(emulating, "no emulator runs before the scanning server starts (it must never reach one that is not this run's)").toEqual([]);
    const props = join(scratch, "source.properties");
    rmSync(props, { force: true });
    const spawnLines = (): string[] => readFileSync(auditFileOf(avds!), "utf8").split("\n").filter((l) => l.startsWith("adb-spawn\t"));
    const spawnsBefore = spawnLines().length;
    app = await launchDeviceApp(sims!, avds!, { AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR, AFTERMATH_TEST_ADB_SOURCE_PROPERTIES: props, AFTERMATH_TEST_ADB_EMU_SCAN: "1" });
    rpc = await DeviceRpc.open(app.page);
    const gateRepo = makeGitRepo();
    await until(() => GIT_RESOLVED.test(app!.output()), GIT_RESOLVE_MS, "the server's git resolution");
    let added = await rpc.call("AddProject", { path: gateRepo }, 30_000);
    for (let i = 0; i < 5 && !added.ok && added.tag === "NotGitRepo"; i += 1) {
      await sleep(5_000);
      added = await rpc.call("AddProject", { path: gateRepo }, 30_000);
    }
    if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
    const gate = (await rpc.ok<{ id: string }>("CreateThread", { projectId: (added.value as { id: string }).id, agent: "claude", model: "haiku", permissionMode: "auto", title: GATE_TITLE })).id;
    const home = (id: string) => rpc!.call("DeviceInput", { deviceSessionId: id, event: { type: "button", name: "home" } }, 30_000);
    const refusedWith = (r: Awaited<ReturnType<typeof home>>) => (r.ok ? "ok" : `${r.tag}:${String(r.error?.reason)}:${String(r.error?.detail)}`);

    // 1a. The version cannot be read.
    const n1 = await rpc.ok<Opened>("OpenDevice", { platform: "android", id: AVD_N, chatKey: gate }, OPEN_ANDROID_MS);
    await serialOf(AVD_N);
    expect(n1.buttons, "no buttons without adb").toEqual([]);
    const unreadable = { press: await tool(gate, "press home"), tree: await tool(gate, "tree"), tab: refusedWith(await home(n1.deviceSessionId)) };
    expect([unreadable.press.isError, unreadable.press.output]).toEqual([true, COPY_ADB_UNREADABLE]);
    expect([unreadable.tree.isError, unreadable.tree.output]).toEqual([true, COPY_ADB_UNREADABLE]);
    expect(unreadable.tab).toBe(`DeviceInputFailed:adb-off:${COPY_ADB_UNREADABLE}`);
    // 1b. Too old.
    writeFileSync(props, "Pkg.UserSrc=false\nPkg.Revision=35.0.2\n");
    const old = { tree: await tool(gate, "tree"), tab: refusedWith(await home(n1.deviceSessionId)) };
    expect([old.tree.isError, old.tree.output]).toEqual([true, COPY_ADB_OLD("35.0.2")]);
    expect(old.tab).toBe(`DeviceInputFailed:adb-off:${COPY_ADB_OLD("35.0.2")}`);
    expect(spawnLines().length, "no adb server was started").toBe(spawnsBefore);

    // 2. A version the switches were measured on: the server may start. N is opened again in the
    // chat's Device tab (its buttons now go through adb), and Home is pressed there.
    writeFileSync(props, "Pkg.UserSrc=false\nPkg.Revision=36.0.0\n");
    await rpc.ok("CloseDevice", { deviceSessionId: n1.deviceSessionId });
    const page = app.page;
    await page.getByTestId("thread-row").filter({ hasText: GATE_TITLE }).first().click();
    await openColumn(page);
    const tabRoot = page.getByTestId("device-tab");
    if ((await tabRoot.count()) === 0) {
      const card = page.locator('[data-testid="side-kind-card"][data-kind="device"]');
      if ((await card.count()) === 0) await page.getByTestId("side-new-tab").click();
      await card.click();
    }
    await expect(tabRoot).toHaveAttribute("data-state", "picker", { timeout: UI_MS });
    await page.locator(`[data-testid="device-row"][data-id="${AVD_N}"]`).click();
    await expect(tabRoot).toHaveAttribute("data-state", "live", { timeout: OPEN_ANDROID_MS });
    const homeButton = page.locator('[data-testid="device-button"][data-name="home"]');
    await expect(homeButton, "adb may be used now: the buttons are back").toBeVisible({ timeout: UI_MS });
    const notice = page.getByTestId("device-input-notice");
    // The gate trips when the fresh server lists N (its ready check), before any command, or at the
    // latest on its next check (each exec, every 2 s): a press or two.
    for (let i = 0; i < 5 && (await notice.count()) === 0; i += 1) {
      await homeButton.click();
      await sleep(3_000);
    }
    await expect(notice).toHaveText(COPY_ADB_SCOPE, { timeout: UI_MS });
    await screenshot(page, "device-tools-adb-gate-android", "tab-notice");
    const spawned = spawnLines().slice(spawnsBefore);
    expect(spawned.length, "one adb server was started").toBe(1);
    const fields = spawned[0]!.split("\t");
    const port = Number(fields[fields.indexOf("-P") + 1]);
    expect(port, "the server's own port").toBeGreaterThan(0);
    await until(() => adbServerRows(port).length === 0, REAP_MS, "the scanning adb server and its guard to be gone");
    const broken = readFileSync(auditFileOf(avds!), "utf8").split("\n").filter((l) => l.startsWith("adb-scope-broken\t"));
    expect(broken.length, "the scope break was audited once").toBe(1);
    const foreignSerials = broken[0]!.split("\t").slice(1);
    expect(foreignSerials.length).toBeGreaterThan(0);
    expect(app.output(), "the foreign serials are logged").toContain(`adb: the server listed device(s) it was not told to use (${foreignSerials.join(", ")})`);
    // Every adb way in says so now, and the server is never started again in this run.
    const after = { press: await tool(gate, "press home"), tree: await tool(gate, "tree"), url: await tool(gate, "url tel:5550142") };
    for (const [what, c] of Object.entries(after)) expect([what, c.isError, c.output]).toEqual([what, true, COPY_ADB_SCOPE]);
    const tabSession = (await page.getByTestId("device-view").getAttribute("data-session-id")) ?? "";
    expect(refusedWith(await home(tabSession))).toBe(`DeviceInputFailed:adb-off:${COPY_ADB_SCOPE}`);
    // Task 5: with a newer Platform-Tools than the measured 36.x installed, the same copy names it.
    writeFileSync(props, "Pkg.UserSrc=false\nPkg.Revision=37.1.0\n");
    const newer = await tool(gate, "tree");
    expect([newer.isError, newer.output]).toEqual([true, COPY_ADB_SCOPE_NEWER("37.1.0")]);
    expect(refusedWith(await home(tabSession))).toBe(`DeviceInputFailed:adb-off:${COPY_ADB_SCOPE_NEWER("37.1.0")}`);
    await sleep(SETTLE_MS * 2);
    expect(spawnLines().length - spawnsBefore, "never restarted").toBe(1);
    const audited = auditOfApp(auditFileOf(avds!), sims!, avds!, foreign, adbSerials);
    expect(audited.violations, "a device call outside the fixtures").toEqual([]);
    evidence("device-tools-adb-gate-android", {
      unreadable: { press: unreadable.press.output, tree: unreadable.tree.output, tab: unreadable.tab },
      old: { tree: old.tree.output, tab: old.tab },
      scope: { port, foreignSerials, tools: Object.fromEntries(Object.entries(after).map(([k, c]) => [k, c.output])), notice: COPY_ADB_SCOPE },
      scopeNewer: { platformTools: "37.1.0", tree: newer.output },
      adbSpawns: spawned.length,
    });
    rpc.close();
    rpc = null;
    await app.cleanup();
    app = null;
    await until(() => procsWith(`-avd ${AVD_N}`).filter((p) => /qemu-system/.test(p.command)).length === 0, REAP_MS * 2, "N's emulator to end with the app");
  });
});
