// Phase 12, Task 1: the iOS helper (`apps/device-helper` → `aftermath-device-helper`), driven
// straight from Node over its stdio protocol against a fixture simulator this spec creates
// (`aftermath-e2e-<random>`, in a device set of its own, booted headless with simctl, deleted
// after, also on failure). No app window and no Simulator.app: the private device set keeps the
// fixture out of the owner's devices and out of a running Simulator.app's sight, and the window
// census below proves it after the boot and after streaming.
//
// How this can fail (written before the code):
// - Xcode moved SimulatorKit (Xcode 27: `Contents/SharedFrameworks`): the helper finds only one
//   location, or crashes (a dlopen/dlsym of nothing, a nil class messaged, an unrecognised
//   selector) instead of reporting `unsupported-xcode` (plan Review Focus 1);
// - a SimulatorKit that loads but lacks the Indigo symbols or the HID client passes the probe;
// - `DEVELOPER_DIR` is ignored, or only its exact `…/Contents/Developer` spelling works (a trailing
//   slash or the `.app` path that xcode-select accepts skips the Xcode 27 location);
// - a shut-down or unknown device is streamed anyway, or the helper hangs instead of `not-booted`;
// - the stream starts with no `hello` / `config`, or `config`'s avcC does not describe the units
//   (a decoder given it decodes nothing, or a blank picture);
// - frames arrive only on damage at a few per second (the callback is wrong) or never (callbacks
//   registered on the wrong port), so an animating screen gives fewer than 30 units a second;
// - booting or streaming the fixture opens a window (Simulator.app picks the device up);
// - a touch is sent in the wrong units (pixels for points, or not normalised), lands nowhere or on
//   another row (a different page opens), or the down never gets its up;
// - `pause` keeps encoding (units still arrive) or keeps the frame callbacks running, or `resume`
//   waits for the next damage instead of sending a keyframe at once;
// - a rotation fails silently, so the server's input mapping turns while the device does not;
// - a command split across two writes, a garbage frame or an unknown command breaks the stream,
//   or a broken frame length ends the session as if the server had closed it (exit 0);
// - the helper outlives its stdin (the server's end), also when its stdout is not being read;
// - its hard exit cuts a frame in half, or loses the `error` it was sending, while the server is
//   still reading;
// - a helper ended by its hard exit leaves the device unable to take the next helper (callbacks
//   or the HID client still registered to a dead process);
// - a run killed by a signal leaves its booted fixture behind for every later run, or the sweep
//   that cleans up after it follows a symlink into someone else's directory.
//
// Evidence holds counts, sizes, rates, reasons, window counts and the redacted paths only; PNGs
// are the stream's last picture as ffmpeg decodes it, and simctl screenshots around the tap.
import { expect, test } from "@playwright/test";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  annexB,
  bootHeadless,
  createFixture,
  decodeToPng,
  deleteFixture,
  deviceScreenshot,
  deviceState,
  diffShare,
  frameOf,
  Helper,
  HELPER_BINARY,
  launchApp,
  makeStaleSet,
  makeSymlinkedSet,
  maxUnitsPerSecond,
  OTHER_BUNDLE,
  p12,
  pictureStats,
  probe,
  referenceShot,
  removeScratch,
  scratchDir,
  SETTINGS_BUNDLE,
  simulatorOnscreen,
  sleep,
  streamArgs,
  sweepStaleSets,
  terminateApp,
  windowCensus,
  windowsNamingFixture,
  writeBytes,
  BOOT_MS,
  type Fixture,
  type WindowCensus,
} from "./helpers/phase12";
import { avdEnv, EMULATOR, emulatorsOf } from "./helpers/avd-fixtures.mjs";
import { type Launched } from "./helpers/launch";
import { descendantsOf, killSurvivors, onScreenWindowsOf, psAll, REAP_POLL_MS, stillAlive, waitGone } from "./helpers/packaged";
import {
  avdName,
  type AvdHome,
  bootSim,
  createAvdFixtures,
  createSimSet,
  destroyAvdFixtures,
  destroySimSet,
  DeviceRpc,
  DeviceStream,
  launchDeviceApp,
  listenersOf,
  type Opened,
  ownerAvdStamps,
  ownerSimStates,
  procsWith,
  type SimSet,
  simState,
  auditFileOf,
  auditOfApp,
  foreignEmulatorPids,
  IMAGE_RGB888_DEFLATE,
  writeStateHoldingXcrun,
  writeStubbornHelper,
  sweepStaleAvdHomes,
  until,
} from "./helpers/phase12-app";
import { appKeyHome, FixtureAdb } from "./helpers/fixture-adb";
import { makeGitRepo } from "./helpers/project";

/** A whole picture's identity (its wire bytes hashed; a tail of the PNG is not enough). */
const pictureKey = (p: { wire: Buffer }): string => createHash("sha1").update(p.wire).digest("hex");

const { evidence, record, writeReport, artifactDir } = p12;

/** The brief's floor: access units in one second while the device animates. */
const MIN_UNITS_PER_SECOND = 30;
const HELLO_MS = 20_000;
const CONFIG_MS = 10_000;
/** How long the animation runs while units are counted. */
const ANIMATE_MS = 3_000;
/** How often the spec switches apps to keep the screen animating. */
const SWITCH_EVERY_MS = 600;
/** A picture with real content: luma spread and distinct levels well above a flat fill. */
const MIN_STDDEV = 8;
const MIN_LEVELS = 6;
/**
 * The tap target, as a share of the screen in points: the Settings root's "General" row (iOS 26.5,
 * iPhone 17: 201 × 407 of 402 × 874 points), which navigates to the General page.
 */
const SETTINGS_ROW = { x: 0.5, y: 0.466 };
const TAP_HOLD_MS = 80;
const SETTLE_MS = 2_000;
/** How long the Settings root may keep changing before the tap. */
const SETTLE_LIMIT_MS = 30_000;
/**
 * Where the tap's effect is judged: the list below the account cards (General … StandBy on the
 * root, About … VPN on the General page). It holds still with no input; the account card above
 * it animates on its own (the dotted Apple Account ring), so it is left out.
 */
const LIST_BAND = { top: 0.42, bottom: 0.9 };
/** Pixels of the band that change when the tap navigates. */
const MIN_TAP_DIFF = 0.05;
/** Pixels of the band that change with no input at all. */
const MAX_IDLE_DIFF = 0.005;
/** The after-tap band against the recorded General page: the same page, give or take. */
const MAX_REFERENCE_DIFF = 0.01;
const PAUSE_WINDOW_MS = 1_000;
/** Frames already encoded when `pause` lands may still arrive. */
const PAUSE_DRAIN_MS = 300;
/** A helper that reports an error, or whose stdin closed, is gone within this. */
const EXIT_MS = 5_000;
/**
 * stdin EOF with nobody reading stdout: the helper waits up to 0.5 s for the frame being written,
 * then up to 0.5 s for its own ending, then a 1.5 s backstop `_exit`s; this allows for teardown.
 */
const EOF_UNDER_BACKPRESSURE_MS = 2_500;
/** How long the reader stays away after closing stdin before it resumes reading. */
const READER_RETURNS_MS = 300;
/** A fresh helper after a hard exit: units it must stream while the device animates. */
const MIN_REATTACH_UNITS = 10;
/** Long enough to fill the stdout pipe while nobody reads it. */
const BACKPRESSURE_FILL_MS = 2_000;
/** The gap between the two halves of a split command. */
const SPLIT_GAP_MS = 50;
/** The helper's exit code for a broken inbound frame (distinct from a clean end, 0). */
const PROTOCOL_EXIT = 65;
const STATE_MS = 3_000;
const TEST_MS = 120_000;

// Serial on purpose: beforeAll sets up the app and devices that every test continues with (device
// lane, one device test at a time).
test.describe.configure({ mode: "serial" });

let fixture: Fixture | null = null;
let scratch = "";
let sweptAtStart = { swept: 0, kept: 0 };
/** The window census before this spec booted anything (Simulator.app may hold the owner's windows). */
let windowsBefore: WindowCensus | null = null;

test.beforeAll(() => {
  if (!existsSync(HELPER_BINARY)) throw new Error(`no helper at apps/device-helper/.build/release: run vp run build`);
  sweptAtStart = sweepStaleSets();
  windowsBefore = windowCensus();
  scratch = scratchDir("device");
  fixture = createFixture();
});

test.afterAll(() => {
  if (fixture !== null) deleteFixture(fixture);
  fixture = null;
  if (scratch !== "") removeScratch(scratch);
  writeReport();
});

test.afterEach(async ({}, info) => {
  record(info.title, info.status ?? "unknown", info.duration);
});

const device = (): Fixture => {
  if (fixture === null) throw new Error("no fixture simulator");
  return fixture;
};

/** Switches between two apps for `ms`, so the screen keeps animating. */
async function animate(ms: number): Promise<void> {
  const end = Date.now() + ms;
  let settings = false;
  while (Date.now() < end) {
    launchApp(device(), settings ? SETTINGS_BUNDLE : OTHER_BUNDLE);
    settings = !settings;
    await sleep(SWITCH_EVERY_MS);
  }
}

/** No new on-screen window: Simulator.app has no more than before, the helper has none. */
function expectNoWindow(helperPid?: number): WindowCensus {
  const now = windowCensus(helperPid);
  expect(simulatorOnscreen(now), "a Simulator.app window appeared").toBeLessThanOrEqual(simulatorOnscreen(windowsBefore ?? now));
  if (now.helper !== null) expect(now.helper.windows, "the helper owns a window").toBe(0);
  return now;
}

const unitsArePaced = (h: Helper): boolean => h.units.every((u, i) => i === 0 || u.ptsUs > (h.units[i - 1]?.ptsUs ?? -1n));

test("fixture-sweep", async () => {
  test.setTimeout(TEST_MS);
  // A killed run's leftover (a dead creator pid) goes; this run's own set (a live pid) stays.
  const stale = makeStaleSet();
  // A symlink named like a set, with a dead owner: refused, never followed or removed.
  const target = scratchDir("symlink-target");
  const sentinel = join(target, "keep-me");
  writeFileSync(sentinel, "not a device set\n");
  const link = makeSymlinkedSet(target);
  try {
    const swept = sweepStaleSets();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(device().set)).toBe(true);
    expect(swept.swept).toBeGreaterThanOrEqual(1);
    expect(swept.refused).toBeGreaterThanOrEqual(1);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(sentinel)).toBe(true);
    evidence("fixture-sweep", {
      sweptAtStart,
      sweptNow: swept,
      staleRemoved: !existsSync(stale),
      ownSetKept: existsSync(device().set),
      symlinkRefused: { linkKept: lstatSync(link).isSymbolicLink(), targetUntouched: existsSync(sentinel) },
    });
  } finally {
    unlinkSync(link);
    removeScratch(target);
  }
});

// Device final wave (review M5, carried "sweep protection depends on the checkout folder name"):
// the server's start-up sweep of picture-file dirs (`aftermath-frames-<pid>-<start>-<rand>` in its
// temp dir) decides by the pid's process alone, never by a command line naming "aftermath".
// How this can fail (written before the code):
// - a live server whose recorded start drifted (slow to start) and whose command line does not
//   name the checkout (a renamed clone, another app name) loses its dir, and its streams fall to gRPC;
// - a dir whose pid is gone, or now belongs to a process started after the dir was made (a reused
//   pid), is kept for ever.
test("device-frames-sweep", async () => {
  test.setTimeout(TEST_MS * 3);
  const SETTLE_S = 3;
  const root = tmpdir();
  const dirFor = (pid: number, startS: number) => join(root, `aftermath-frames-${pid}-${startS}-e2e${randomBytes(3).toString("hex")}`);
  const sleeper = () => spawn("/bin/sleep", ["600"], { stdio: "ignore", detached: false });
  const nowS = () => Math.floor(Date.now() / 1000);
  // 1. Gone: a pid that has exited.
  const gonePid = spawnSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  const gone = dirFor(Number(gonePid), nowS());
  mkdirSync(gone);
  // 2. Live, started before its dir, a start in the name that drifted, a command naming nothing of
  //    Aftermath (`/bin/sleep`): the stand-in for a live server in a checkout of another name.
  const live = sleeper();
  await sleep(SETTLE_S * 1000);
  const kept = dirFor(live.pid!, nowS() - 60);
  mkdirSync(kept);
  // 3. Reused: the dir exists before its pid's process started.
  const early = join(root, `aftermath-frames-e2e-pending-${randomBytes(3).toString("hex")}`);
  mkdirSync(early);
  await sleep(SETTLE_S * 1000);
  const reusedProc = sleeper();
  const reused = dirFor(reusedProc.pid!, nowS() - 60);
  renameSync(early, reused);
  const sims = createSimSet(0);
  const avds = createAvdFixtures([]);
  let app: Launched | null = null;
  try {
    app = await launchDeviceApp(sims, avds);
    // The device service (and its start-up sweep) is up once it answers.
    const rpc = await DeviceRpc.open(app.page);
    await rpc.ok("ListDevices", {});
    rpc.close();
    await until(() => !existsSync(gone) && !existsSync(reused), 30_000, "the start-up sweep");
    expect(existsSync(kept), "a live process's dir is kept, whatever its command line").toBe(true);
    evidence("device-frames-sweep", {
      gone: { removed: !existsSync(gone) },
      liveOtherCommand: { command: "/bin/sleep", startInNameDrifted: true, kept: existsSync(kept) },
      reusedPid: { removed: !existsSync(reused) },
    });
  } finally {
    await app?.cleanup();
    live.kill("SIGKILL");
    reusedProc.kill("SIGKILL");
    for (const dir of [gone, kept, reused, early]) rmSync(dir, { recursive: true, force: true });
    destroyAvdFixtures(avds);
    destroySimSet(sims);
  }
});

test("helper-framework-probe", async () => {
  test.setTimeout(TEST_MS);
  const real = probe();
  expect(real.status).toBe(0);
  expect(real.json.ok).toBe(true);
  const xcodeApp = String(real.json.xcodePath);
  expect(xcodeApp).toMatch(/\.app$/);
  expect(existsSync(String(real.json.simulatorKitPath))).toBe(true);

  // DEVELOPER_DIR as people write it: a trailing slash, or the `.app` that xcode-select accepts.
  const slashed = probe({ ...process.env, DEVELOPER_DIR: `${xcodeApp}/Contents/Developer/` });
  expect(slashed.json.ok).toBe(true);
  expect(slashed.json.xcodePath).toBe(xcodeApp);
  const appOnly = probe({ ...process.env, DEVELOPER_DIR: xcodeApp });
  expect(appOnly.json.ok).toBe(true);
  expect(appOnly.json.xcodePath).toBe(xcodeApp);

  // A DEVELOPER_DIR with no Xcode in it: reported, never a crash.
  const fake = join(scratch, "Fake.app", "Contents", "Developer");
  mkdirSync(fake, { recursive: true });
  const fakeEnv = { ...process.env, DEVELOPER_DIR: fake };
  const broken = probe(fakeEnv);
  expect(broken.signal).toBeNull();
  expect(broken.status).toBe(0);
  expect(broken.json.ok).toBe(false);
  expect(broken.json.reason).toBe("unsupported-xcode");

  // Xcode 27's layout: SimulatorKit only in `Contents/SharedFrameworks`, none in the developer dir,
  // reached both through `…/Contents/Developer` and through the `.app` path.
  const x27 = join(scratch, "Xcode27.app", "Contents");
  mkdirSync(join(x27, "Developer"), { recursive: true });
  mkdirSync(join(x27, "SharedFrameworks"), { recursive: true });
  const realKit = String(real.json.simulatorKitPath).replace(/\/SimulatorKit$/, "");
  symlinkSync(realKit, join(x27, "SharedFrameworks", "SimulatorKit.framework"));
  const moved = probe({ ...process.env, DEVELOPER_DIR: join(x27, "Developer") });
  expect(moved.signal).toBeNull();
  expect(moved.json.ok).toBe(true);
  expect(String(moved.json.simulatorKitPath)).toContain("/Contents/SharedFrameworks/SimulatorKit.framework/");
  const movedApp = probe({ ...process.env, DEVELOPER_DIR: join(scratch, "Xcode27.app") });
  expect(movedApp.json.ok).toBe(true);

  // A SimulatorKit that loads but is not one (no Indigo builders, no HID client): reported.
  const hollow = join(scratch, "Hollow.app", "Contents");
  mkdirSync(join(hollow, "Developer"), { recursive: true });
  const hollowKit = join(hollow, "SharedFrameworks", "SimulatorKit.framework");
  mkdirSync(hollowKit, { recursive: true });
  execFileSync("/usr/bin/xcrun", ["clang", "-dynamiclib", "-x", "c", "-o", join(hollowKit, "SimulatorKit"), "/dev/null"]);
  const missing = probe({ ...process.env, DEVELOPER_DIR: join(hollow, "Developer") });
  expect(missing.signal).toBeNull();
  expect(missing.status).toBe(0);
  expect(missing.json.ok).toBe(false);
  expect(missing.json.reason).toBe("unsupported-xcode");
  expect(String(missing.json.detail)).toContain("IndigoHIDMessageForMouseNSEvent");
  expect(String(missing.json.detail)).toContain("SimDeviceLegacyHIDClient");

  // The stream entry point reports the same, as a protocol error, and exits without a signal.
  const streamBroken = new Helper(streamArgs(device()), fakeEnv);
  const brokenExit = await streamBroken.waitExit(EXIT_MS);
  expect(brokenExit.signal).toBeNull();
  expect(streamBroken.message("error")?.reason).toBe("unsupported-xcode");

  // A shut-down device: `not-booted`, then exit.
  expect(deviceState(device())).toBe("Shutdown");
  const notBooted = new Helper(streamArgs(device()));
  const notBootedExit = await notBooted.waitExit(EXIT_MS);
  expect(notBootedExit.signal).toBeNull();
  expect(notBooted.message("error")?.reason).toBe("not-booted");

  evidence("helper-framework-probe", {
    installed: real,
    trailingSlash: slashed,
    appPath: appOnly,
    fakeDeveloperDir: broken,
    xcode27Layout: moved,
    xcode27AppPath: movedApp,
    simulatorKitWithoutSymbols: missing,
    streamWithFakeDeveloperDir: { exit: brokenExit, messages: streamBroken.messages },
    streamShutDownDevice: { exit: notBootedExit, messages: notBooted.messages },
  });
});

test("helper-streams-frames", async () => {
  test.setTimeout(BOOT_MS + TEST_MS);
  const bootStarted = Date.now();
  bootHeadless(device());
  const bootMs = Date.now() - bootStarted;
  const afterBoot = expectNoWindow();
  const namedAfterBoot = windowsNamingFixture(device());
  expect(namedAfterBoot.matching, "a window names the fixture").toBe(0);

  const h = new Helper(streamArgs(device()));
  try {
    const hello = await h.waitMessage("hello", HELLO_MS);
    const screen = hello.screen as { w: number; h: number; scale: number };
    expect(hello.input).toBe(true);
    expect(hello.orientation).toBe("portrait");
    expect(["screen", "legacy"]).toContain(hello.callbacks);
    expect(screen.w).toBeGreaterThan(0);
    expect(screen.h).toBeGreaterThan(screen.w);
    expect(screen.scale).toBeGreaterThanOrEqual(2);
    const config = await h.waitMessage("config", CONFIG_MS);
    const avcC = Buffer.from(String(config.avcC), "base64");
    expect(avcC[0]).toBe(1);

    const start = performance.now();
    await animate(ANIMATE_MS);
    const during = h.unitsSince(start);
    const perSecond = maxUnitsPerSecond(during);
    expect(perSecond).toBeGreaterThanOrEqual(MIN_UNITS_PER_SECOND);
    expect(unitsArePaced(h)).toBe(true);
    const afterStreaming = expectNoWindow(h.child.pid);
    const namedAfterStreaming = windowsNamingFixture(device());
    expect(namedAfterStreaming.matching, "a window names the fixture").toBe(0);

    // The stream from its last keyframe to the end, decoded with only `config`'s avcC: every unit
    // decodes, and the last picture (the app the animation ended on) has real content.
    const lastKey = h.units.findLastIndex((u) => u.keyframe);
    expect(lastKey).toBeGreaterThanOrEqual(0);
    const tail = h.units.slice(lastKey).map((u) => u.data);
    const stream = join(scratch, "tail.h264");
    writeBytes(stream, annexB(avcC, tail));
    const png = join(artifactDir, "helper-streams-frames--decoded.png");
    mkdirSync(artifactDir, { recursive: true });
    const decoded = decodeToPng(stream, png);
    expect(decoded).toBe(tail.length);
    const stats = pictureStats(png);
    expect(stats.stddev).toBeGreaterThan(MIN_STDDEV);
    expect(stats.levels).toBeGreaterThan(MIN_LEVELS);

    const exit = await h.close();
    expect(exit).toEqual({ code: 0, signal: null });
    evidence("helper-streams-frames", {
      bootMs,
      hello,
      avcCBytes: avcC.length,
      unitsTotal: h.units.length,
      keyframes: h.units.filter((u) => u.keyframe).length,
      animateMs: ANIMATE_MS,
      unitsWhileAnimating: during.length,
      maxUnitsInOneSecond: perSecond,
      floor: MIN_UNITS_PER_SECOND,
      decodedFromLastKeyframe: { units: tail.length, pictures: decoded, keyframeBytes: tail[0]?.length ?? 0 },
      lastPicture: stats,
      exitOnStdinEnd: exit,
      windows: { beforeBoot: windowsBefore, afterBoot, afterStreaming, namingFixture: { afterBoot: namedAfterBoot, afterStreaming: namedAfterStreaming } },
    });
  } finally {
    await h.close();
  }
});

test("helper-touch", async () => {
  test.setTimeout(TEST_MS);
  const reference = referenceShot(device(), "settings-general");
  const h = new Helper(streamArgs(device()));
  try {
    const hello = await h.waitMessage("hello", HELLO_MS);
    expect(hello.input).toBe(true);
    const screen = hello.screen as { w: number; h: number; scale: number };
    terminateApp(device(), OTHER_BUNDLE);
    terminateApp(device(), SETTINGS_BUNDLE);
    launchApp(device(), SETTINGS_BUNDLE);
    await sleep(SETTLE_MS);

    const before = join(artifactDir, "helper-touch--before.png");
    const idle = join(artifactDir, "helper-touch--idle.png");
    const after = join(artifactDir, "helper-touch--after.png");
    // A fresh device keeps changing for a while after boot (a notification banner, the Apple
    // Intelligence row inserted into the list): wait until two screenshots a second apart agree,
    // so the change after the tap can only be the tap's.
    const settleDeadline = Date.now() + SETTLE_LIMIT_MS;
    let idleDiff = Number.POSITIVE_INFINITY;
    let settleRounds = 0;
    deviceScreenshot(device(), idle);
    while (idleDiff > MAX_IDLE_DIFF && Date.now() < settleDeadline) {
      await sleep(1_000);
      deviceScreenshot(device(), before);
      idleDiff = diffShare(idle, before, LIST_BAND);
      settleRounds += 1;
      if (idleDiff > MAX_IDLE_DIFF) deviceScreenshot(device(), idle);
    }
    expect(idleDiff).toBeLessThanOrEqual(MAX_IDLE_DIFF);

    const point = { x: Math.round(screen.w * SETTINGS_ROW.x), y: Math.round(screen.h * SETTINGS_ROW.y) };
    h.send({ type: "touch", phase: "down", ...point });
    await sleep(TAP_HOLD_MS);
    h.send({ type: "touch", phase: "up", ...point });
    await sleep(SETTLE_MS);
    deviceScreenshot(device(), after);
    const tapDiff = diffShare(before, after, LIST_BAND);
    expect(tapDiff).toBeGreaterThanOrEqual(MIN_TAP_DIFF);
    // Not just "something changed": the page that opened is General (a row off opens another).
    const referenceDiff = diffShare(reference, after, LIST_BAND);
    expect(referenceDiff).toBeLessThanOrEqual(MAX_REFERENCE_DIFF);
    expect(h.message("error")).toBeUndefined();

    evidence("helper-touch", {
      screen,
      tapPoints: point,
      band: LIST_BAND,
      settleRounds,
      idleDiff,
      maxIdleDiff: MAX_IDLE_DIFF,
      tapDiff,
      minTapDiff: MIN_TAP_DIFF,
      reference: reference.replace(/^.*\/e2e\//, "e2e/"),
      referenceDiff,
      maxReferenceDiff: MAX_REFERENCE_DIFF,
    });
  } finally {
    await h.close();
  }
});

test("helper-pause", async () => {
  test.setTimeout(TEST_MS);
  const h = new Helper(streamArgs(device()));
  try {
    await h.waitMessage("config", HELLO_MS + CONFIG_MS);
    const mark = h.messages.length;
    h.send({ type: "pause" });
    // Paused means the frame callbacks are unregistered too, not only that encoding stops.
    const paused = await h.waitMessageAfter(mark, "state", STATE_MS, (m) => m.paused === true);
    expect(paused.callbacksRegistered).toBe(false);
    await sleep(PAUSE_DRAIN_MS);
    const pausedAt = performance.now();
    await animate(PAUSE_WINDOW_MS);
    const whilePaused = h.unitsSince(pausedAt).length;
    expect(whilePaused).toBe(0);

    const resumeMark = h.messages.length;
    h.send({ type: "resume" });
    const resumedAt = performance.now();
    const resumed = await h.waitMessageAfter(resumeMark, "state", STATE_MS, (m) => m.paused === false);
    expect(resumed.callbacksRegistered).toBe(true);
    await animate(PAUSE_WINDOW_MS);
    const afterResume = h.unitsSince(resumedAt);
    expect(afterResume.length).toBeGreaterThan(0);
    // A client attaching mid-stream can only start from a keyframe.
    expect(afterResume[0]?.keyframe).toBe(true);
    expect(h.message("error")).toBeUndefined();

    evidence("helper-pause", {
      pauseWindowMs: PAUSE_WINDOW_MS,
      statePaused: paused,
      unitsWhilePaused: whilePaused,
      stateResumed: resumed,
      unitsInSecondAfterResume: afterResume.length,
      firstAfterResumeIsKeyframe: afterResume[0]?.keyframe ?? null,
    });
  } finally {
    await h.close();
  }
});

test("helper-rotate", async () => {
  test.setTimeout(TEST_MS);
  const h = new Helper(streamArgs(device()));
  try {
    await h.waitMessage("hello", HELLO_MS);
    launchApp(device(), SETTINGS_BUNDLE);
    const results: Record<string, unknown>[] = [];
    for (const to of ["landscape-left", "portrait", "sideways"]) {
      const mark = h.messages.length;
      h.send({ type: "rotate", to });
      const ack = await h.waitMessageAfter(mark, "rotated", STATE_MS, (m) => m.to === to);
      const state = await h.waitMessageAfter(mark, "state", STATE_MS);
      results.push({ to, ack, state });
      if (to === "sideways") {
        expect(ack.ok).toBe(false);
        expect(state.orientation).toBe("portrait");
      } else {
        expect(ack.ok).toBe(true);
        expect(state.orientation).toBe(to);
      }
    }
    expect(h.message("error")).toBeUndefined();
    evidence("helper-rotate", { results });
  } finally {
    await h.close();
  }
});

test("helper-input-framing", async () => {
  test.setTimeout(TEST_MS);
  const h = new Helper(streamArgs(device()));
  try {
    await h.waitMessage("config", HELLO_MS + CONFIG_MS);
    // Garbage JSON, an unknown command and a command split across two writes: skipped, skipped,
    // then the split `pause` takes effect.
    const garbage = Buffer.concat([Buffer.from([0, 0, 0, 5, 1]), Buffer.from("{oops", "utf8")]);
    garbage.writeUInt32BE(garbage.length - 4, 0);
    h.writeRaw(garbage);
    h.writeRaw(frameOf({ type: "dance" }));
    const mark = h.messages.length;
    const pause = frameOf({ type: "pause" });
    h.writeRaw(pause.subarray(0, 7));
    await sleep(SPLIT_GAP_MS);
    h.writeRaw(pause.subarray(7));
    const paused = await h.waitMessageAfter(mark, "state", STATE_MS, (m) => m.paused === true);
    expect(h.exit).toBeNull();
    expect(h.message("error")).toBeUndefined();

    // A zero-length frame is a broken stream: `error protocol` and a distinct exit code.
    h.writeRaw(Buffer.from([0, 0, 0, 0]));
    const exit = await h.waitExit(EXIT_MS);
    expect(exit).toEqual({ code: PROTOCOL_EXIT, signal: null });
    expect(h.message("error")?.reason).toBe("protocol");
    evidence("helper-input-framing", { pausedAfterSplit: paused, brokenFrameExit: exit, error: h.message("error") });
  } finally {
    await h.close();
  }
});

test("helper-exits-on-eof-under-backpressure", async () => {
  test.setTimeout(TEST_MS);
  // 1. The server stops reading (a slow WebSocket, a closed tab) while frames keep coming, so the
  //    helper blocks writing; then it closes stdin and never reads again. The helper must still go.
  const gone = new Helper(streamArgs(device()));
  let neverRead: Record<string, unknown> = {};
  try {
    await gone.waitMessage("config", HELLO_MS + CONFIG_MS);
    gone.child.stdout.pause();
    await animate(BACKPRESSURE_FILL_MS);
    const closedAt = performance.now();
    gone.child.stdin.end();
    const exit = await gone.waitExit(EOF_UNDER_BACKPRESSURE_MS);
    expect(exit.signal).toBeNull();
    neverRead = { exit, exitMs: Math.round(performance.now() - closedAt) };
  } finally {
    gone.child.stdout.resume();
    await gone.close();
  }

  // 2. The same, but the reader comes back: the frame in flight is finished, never cut.
  const back = new Helper(streamArgs(device()));
  let readerReturns: Record<string, unknown> = {};
  try {
    await back.waitMessage("config", HELLO_MS + CONFIG_MS);
    back.child.stdout.pause();
    await animate(BACKPRESSURE_FILL_MS);
    const closedAt = performance.now();
    back.child.stdin.end();
    await sleep(READER_RETURNS_MS);
    back.child.stdout.resume();
    const exit = await back.waitExit(EOF_UNDER_BACKPRESSURE_MS);
    await sleep(100);
    expect(exit).toEqual({ code: 0, signal: null });
    expect(back.parseError).toBeNull();
    expect(back.trailingBytes).toBe(0);
    readerReturns = { exit, exitMs: Math.round(performance.now() - closedAt), units: back.units.length, trailingBytes: back.trailingBytes };
  } finally {
    await back.close();
  }

  // 3. After two hard exits the device takes a fresh helper: hello, config, units.
  const fresh = new Helper(streamArgs(device()));
  try {
    const hello = await fresh.waitMessage("hello", HELLO_MS);
    expect(hello.input).toBe(true);
    await fresh.waitMessage("config", CONFIG_MS);
    const start = performance.now();
    await animate(PAUSE_WINDOW_MS);
    const units = fresh.unitsSince(start).length;
    expect(units).toBeGreaterThanOrEqual(MIN_REATTACH_UNITS);
    expect(fresh.message("error")).toBeUndefined();
    evidence("helper-exits-on-eof-under-backpressure", {
      fillMs: BACKPRESSURE_FILL_MS,
      limitMs: EOF_UNDER_BACKPRESSURE_MS,
      neverRead,
      readerReturns,
      reattach: { input: hello.input, unitsInOneSecond: units, floor: MIN_REATTACH_UNITS },
    });
  } finally {
    await fresh.close();
  }
});

test("helper-not-booted-mid-stream", async () => {
  test.setTimeout(TEST_MS);
  // Last: it shuts the fixture down. The `error` arrives whole, after whole frames, then exit 2.
  const h = new Helper(streamArgs(device()));
  try {
    await h.waitMessage("config", HELLO_MS + CONFIG_MS);
    await animate(PAUSE_WINDOW_MS);
    // Asynchronously: this process keeps reading the helper's stdout throughout (a synchronous
    // simctl would stall the reader for seconds, which is the never-reading case, not this one).
    await promisify(execFile)("/usr/bin/xcrun", ["simctl", "--set", device().set, "shutdown", device().udid], { timeout: TEST_MS });
    const exit = await h.waitExit(EXIT_MS * 2);
    await sleep(100);
    expect(exit).toEqual({ code: 2, signal: null });
    expect(h.parseError).toBeNull();
    expect(h.trailingBytes).toBe(0);
    const last = h.messages.at(-1);
    expect(last?.type).toBe("error");
    expect(last?.reason).toBe("not-booted");
    evidence("helper-not-booted-mid-stream", { exit, units: h.units.length, lastMessage: last, trailingBytes: h.trailingBytes });
  } finally {
    await h.close();
  }
});

// ================================================================ Task 2: the server device service
//
// The app's device service, driven through its RPCs (`ListDevices`, `OpenDevice`, `TakeOverDevice`,
// `CloseDevice`, `DeviceInput`) and its `/device?cap=…` stream, against fixtures only: two
// simulators in one private device set (handed to the app with the dev-profile switch
// `AFTERMATH_TEST_DEVICE_SET`), one booted by this spec before the app starts (the stand-in for a
// device the owner booted) and one left shut down for the app to boot; and two AVDs in a private
// `ANDROID_AVD_HOME`, whose `home/` is the app's `HOME` too (so every emulator's discovery file,
// console token and `.android` state stay inside the fixture dir).
//
// How this can fail (written before the code):
// - the server lists the owner's simulators or AVDs instead of (or beside) the fixtures, or boots,
//   shuts down or writes one of them;
// - an AVD is booted with a window, without `-grpc`, with gRPC on every interface, or without
//   the emulator's token auth (any local process could drive it), or with an allow-all access file;
// - the stream endpoint accepts a missing, guessed or revoked capability, or needs the server
//   token (so it would have to travel in a URL a page can see);
// - frames never arrive, arrive at the device's full size instead of the panel's, or stop after
//   the first (the screenshot stream is not kept open);
// - a second chat gets the device (two owners), or gets no way to take it over; a take-over
//   leaves the old owner's stream running, or its capability still valid; the new owner's stream
//   starts on a delta frame it cannot decode (no config, no keyframe first);
// - a chat title is taken from the request instead of the database (a stale or forged title);
// - an emulator the server did not start (the owner's) is driven, stopped or restarted instead of
//   being reported `foreign-emulator`;
// - quitting the app, or SIGKILLing it, leaves a helper, an emulator the app started (or its
//   netsimd/crashpad children) or a simulator the app booted running; or it shuts down a device
//   that was booted before the app started (plan Review Focus 2);
// - a helper's last frame is cut at its exit and the server's parser hangs or throws on the
//   partial frame instead of dropping it;
// - a boot shows a window (Simulator.app picks the device up, or the emulator's own window).
//
// Evidence: counts, rates, states, ports (never a token), command flags, PNGs of the Android
// stream as received.
test.describe("device service", () => {
  /** A cold boot of the fixture AVD: ≈ 25 s on an idle machine, 163 s measured at load 50. */
  const ANDROID_BOOT_MS = 600_000;
  /** A cold simulator boot measured 55 s idle here (bootstatus), longer under load; the server allows 240 s. */
  const OPEN_IOS_MS = 300_000;
  const SERVICE_TEST_MS = 900_000;
  const NO_ORPHANS_TEST_MS = 2_400_000;
  /** How long a just-booted launcher may take to draw, and the PNG size that means content. */
  const LAUNCHER_MS = 120_000;
  const RICH_PNG_BYTES = 20_000;
  /** Distinct pictures one 2 s round of swipes must produce for the launcher to count as ready. */
  const LAUNCHER_READY_DISTINCT = 4;
  /** `dumpsys window`'s focused-window line, and a launcher's window in it (Launcher3 and Pixel's). */
  const FOCUS_LINE = "mCurrentFocus=";
  const LAUNCHER_WINDOW = /mCurrentFocus=.*(launcher3|nexuslauncher|\.launcher)/i;
  /** Panel width asked of the Android stream, in device pixels. */
  const PANEL_WIDTH = 432;
  const STREAM_MS = 3_000;
  /** Whole swipe-and-Home cycles the picture window holds at least (an idle machine fits 3 in STREAM_MS). */
  const STREAM_CYCLES = 3;
  /**
   * Floor for the functional check (pictures keep coming while the screen changes); the perf
   * budget (≥ 30 fps p50) is Task 5's. The rate here is paced by this spec's one-at-a-time input
   * RPCs: 12/s idle-ish, 8/s at load ≈ 12 (round 1), so the floor proves flow, not speed.
   */
  const MIN_PICTURES_PER_SECOND = 5;
  /** After quit or SIGKILL: helpers end at once (0.5 s hard exit), emulators within their grace. */
  const REAP_MS = 30_000;
  const OWNER_AVDS = ["a32_api33", "hk_test"];
  const CHAT_TITLE = "Device chat one";
  /** The server's log line once its boot-time git resolution has settled (either way). */
  const GIT_RESOLVED = /\[server\] git: /;
  const GIT_RESOLVE_FAILED = /\[server\] git: none \(resolution failed or timed out/;
  /** The resolution's own deadline is 10 s; this allows for a slow boot before it starts. */
  const GIT_RESOLVE_MS = 60_000;
  /**
   * A stalled reader: long enough for an unread stream to pass the 8 MiB backlog many times over,
   * even when a loaded machine renders only a few full-size pictures a second (15 s was not
   * enough at load ≈ 100; a standalone run dropped 26 pictures in 12 swipes).
   */
  const STALL_MS = 40_000;
  const STREAM_BACKLOG_BYTES = 8 * 1024 * 1024;
  /** What can sit in the loopback socket buffers on top of the server's backlog when it starts dropping. */
  const SOCKET_BUFFER_SLACK_BYTES = 8 * 1024 * 1024;
  const CANCEL_MS = 30_000;
  /** The server's stop waits 1 s for helpers to exit on EOF, then SIGKILLs them. */
  const STOP_KILL_MS = 10_000;
  let gitRetried = false;
  /** Sockets attached one after another (6 rounds reproduced the loss within 3, at 2 s each). */
  const REATTACH_ROUNDS = 6;
  const REATTACH_ANIMATE_MS = 2_000;
  const REATTACH_GAP_MS = 500;
  /** After a button or a swipe, the screen settles within this (animations ≈ 300 ms). */
  const BUTTON_SETTLE_MS = 2_000;
  /** Share of pixels that differ between two different screens (drawer vs home ≈ 0.98 measured). */
  const MIN_SCREEN_CHANGE = 0.2;
  /** Share of pixels that may differ between two shots of the same screen (clock, cursor). */
  const MAX_SAME_SCREEN = 0.05;
  /** Emulators running before this spec started anything (the owner's, other sessions'). */
  let foreignEmulators = new Set<number>();
  /** The first frame of each of three streams opened together, on a machine that may be loaded. */
  const FIRST_FRAMES_MS = 120_000;
  /** While this file exists, the app's liveness `ps` gives no answer (re-review N1). */
  let psFailFile = "";
  let psScratch = "";
  /** Liveness ticks every 2 s: this many seconds of `ps` failures is several ticks. */
  const PS_FAIL_MS = 8_000;

  let sims: SimSet | null = null;
  let avds: AvdHome | null = null;
  let app: Launched | null = null;
  let rpc: DeviceRpc | null = null;
  let chat1 = "";
  const chat2 = "draft:device-chat-two";
  let ownerSimsBefore: Record<string, string> = {};
  let ownerAvdsBefore: Record<string, number> = {};
  let avdSwept = { swept: 0, kept: 0, refused: 0 };
  let androidSession: Opened | null = null;
  const AVD_A = avdName();
  const AVD_F = avdName();

  const P = (): { udid: string; name: string } => sims!.devices[0]!;
  const S = (): { udid: string; name: string } => sims!.devices[1]!;
  /** A third fixture, shut down, for the quit-during-boot leg (re-review N7). */
  const R = (): { udid: string; name: string } => sims!.devices[2]!;

  test.beforeAll(async () => {
    test.setTimeout(SERVICE_TEST_MS);
    avdSwept = sweepStaleAvdHomes();
    ownerSimsBefore = ownerSimStates();
    ownerAvdsBefore = ownerAvdStamps();
    foreignEmulators = foreignEmulatorPids();
    sims = createSimSet(3);
    // Both as Android Studio makes AVDs (a keyboard: buttons are keys); F stands for one
    // the owner might have started by hand (the foreign-emulator test).
    avds = createAvdFixtures([AVD_A, AVD_F]);
    // P stands for a device the owner booted before Aftermath started.
    bootSim(sims.set, P().udid);
    psScratch = scratchDir("ps");
    psFailFile = join(psScratch, "ps-fails");
    app = await launchDeviceApp(sims, avds, { AFTERMATH_TEST_PS_FAIL_FILE: psFailFile });
    rpc = await DeviceRpc.open(app.page);
    const repo = makeGitRepo();
    // Setup, not the subject. The server resolves git once at boot; AddProject is sent after that
    // resolution has reported. A boot resolution that overran its deadline (a loaded machine) is
    // no answer, and the server resolves again on the next git call (git/binary.ts), so exactly
    // that case is asked once more; anything else fails here.
    await until(() => GIT_RESOLVED.test(app!.bootLog()), GIT_RESOLVE_MS, "the server's git resolution");
    let added = await rpc.call("AddProject", { path: repo }, 30_000);
    if (!added.ok && added.tag === "NotGitRepo" && GIT_RESOLVE_FAILED.test(app.bootLog())) {
      gitRetried = true;
      added = await rpc.call("AddProject", { path: repo }, 30_000);
    }
    if (!added.ok) throw new Error(`AddProject failed: ${added.tag}`);
    const project = added.value as { id: string };
    const thread = await rpc.ok<{ id: string }>("CreateThread", {
      projectId: project.id,
      agent: "claude",
      model: "haiku",
      permissionMode: "auto",
      title: CHAT_TITLE,
    });
    chat1 = thread.id;
  });

  test.afterAll(async () => {
    rpc?.close();
    await app?.cleanup();
    if (psScratch !== "") removeScratch(psScratch);
    if (avds !== null) destroyAvdFixtures(avds);
    if (sims !== null) destroySimSet(sims);
  });

  /**
   * The owner's devices are untouched by the app. Other sessions on this machine boot and shut
   * down their own simulators in the default set during a run (one did, run t2r2-2), so a state
   * change alone proves nothing: every changed owner simulator must be absent from every process
   * the app started that is still running (its helpers and guards name the UDID they act on), and
   * the server only ever lists the private fixture set (`device-list`). Owner AVD files must not
   * change at all.
   */
  /**
   * The owner's devices are untouched (re-review N6). The proof is what the app DID: every device
   * call it and its guards made is in the audit file (`AFTERMATH_TEST_DEVICE_AUDIT`, written by the
   * server and by the guards themselves, so it survives a quit and a SIGKILL), and every line must
   * name only the private set and its devices, or this run's fixture AVDs under the private AVD
   * home, and signal no foreign emulator. Owner AVD definitions must not change. Default-set state
   * changes are recorded as evidence only: other sessions boot their own simulators meanwhile.
   */
  const expectOwnerUntouched = (): { sims: number; avdFiles: number; changedElsewhere: string[]; audit: Record<string, number> } => {
    const now = ownerSimStates();
    const changed = Object.keys({ ...ownerSimsBefore, ...now }).filter((udid) => ownerSimsBefore[udid] !== now[udid]);
    const audited = auditOfApp(auditFileOf(avds!), sims!, avds!, foreignEmulators);
    expect(audited.violations, "the app made a device call outside the fixtures").toEqual([]);
    expect(audited.lines.length, "the device-call audit is empty (switch not working)").toBeGreaterThan(0);
    expect(ownerAvdStamps(), "an owner AVD definition changed").toEqual(ownerAvdsBefore);
    return {
      sims: Object.keys(ownerSimsBefore).length,
      avdFiles: Object.keys(ownerAvdsBefore).length,
      changedElsewhere: changed.map((udid) => `${ownerSimsBefore[udid] ?? "absent"} → ${now[udid] ?? "absent"}`),
      audit: audited.counts,
    };
  };

  test("device-list", async () => {
    test.setTimeout(SERVICE_TEST_MS);
    const list = await rpc!.ok<{ ios: { udid: string; name: string; runtime: string; state: string }[]; android: { avd: string; name: string; api: number; state: string; port?: number }[] }>("ListDevices", {});
    // Exactly the fixture set: the owner's default-set devices are not listed.
    expect(list.ios.map((d) => d.udid).sort()).toEqual([P().udid, S().udid, R().udid].sort());
    expect(list.ios.find((d) => d.udid === P().udid)).toMatchObject({ name: P().name, state: "booted" });
    expect(list.ios.find((d) => d.udid === S().udid)).toMatchObject({ name: S().name, state: "shutdown" });
    for (const d of list.ios) expect(d.runtime).toMatch(/^iOS \d+(\.\d+)*$/);
    expect(list.android.map((d) => d.avd).sort()).toEqual([AVD_A, AVD_F].sort());
    for (const d of list.android) {
      expect(d.state).toBe("stopped");
      expect(d.api).toBe(avds!.avds[0]!.api);
      expect(d.port).toBeUndefined();
    }
    for (const owner of OWNER_AVDS) expect(list.android.some((d) => d.avd === owner)).toBe(false);
    const owner = expectOwnerUntouched();
    evidence("device-list", { list, owner, avdSwept, gitRetried, ownerAvdsNamed: OWNER_AVDS.filter((n) => `${n}.ini` in ownerAvdsBefore) });
  });

  test("device-open-android", async () => {
    test.setTimeout(SERVICE_TEST_MS);
    const opened = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_A, chatKey: chat1 }, ANDROID_BOOT_MS);
    androidSession = opened;
    // pixel_5: 1080 × 2340 pixels at 440 dpi.
    expect(opened.screen).toEqual({ width: 1080, height: 2340, scale: 2.75 });
    expect(opened.stream).toMatch(/^\/device\?cap=[A-Za-z0-9_-]{43}$/);

    // The emulator: headless, gRPC on loopback with token auth, never an allow-all access file.
    const emulators = procsWith(`-avd ${AVD_A}`).filter((p) => /qemu-system/.test(p.command));
    expect(emulators).toHaveLength(1);
    const emu = emulators[0]!;
    const argv = emu.command.split(/\s+/);
    expect(argv).toContain("-no-window");
    expect(argv).toContain("-grpc-use-token");
    expect(argv).not.toContain("-grpc-allowlist");
    const grpcPort = Number(argv[argv.indexOf("-grpc") + 1]);
    expect(Number.isInteger(grpcPort) && grpcPort > 0).toBe(true);
    const listeners = listenersOf(emu.pid);
    const grpcListeners = listeners.filter((l) => l.endsWith(`:${grpcPort}`));
    expect(grpcListeners.length).toBeGreaterThan(0);
    for (const l of grpcListeners) expect(l).toMatch(/^(127\.0\.0\.1|\[::1\]):\d+$/);
    // No window: none owned by the emulator, none titled with the AVD's name.
    const windows = onScreenWindowsOf(emu.pid);
    expect(windows.windows).toBe(0);
    const named = windowsNamingFixture({ name: AVD_A, udid: AVD_A } as Fixture);
    expect(named.matching).toBe(0);

    // The stream: refused without, or with a wrong, capability; never asks for the server token.
    const { serverUrl } = rpc!;
    const none = await DeviceStream.open(serverUrl, "/device");
    const wrong = await DeviceStream.open(serverUrl, `/device?cap=${"A".repeat(43)}`);
    expect([none.status, wrong.status]).toEqual([404, 404]);
    const stream = await DeviceStream.open(serverUrl, opened.stream, { w: String(PANEL_WIDTH) });
    expect(stream.open).toBe(true);
    await until(() => stream.pictures.length > 0, 20_000, "a first picture");
    expect(stream.controls[0]).toMatchObject({ type: "screen", screen: opened.screen });
    // A just-booted emulator can draw black frames for a while before its launcher: the timed
    // window starts once a picture with content has arrived (a black 432 px PNG is a few KiB).
    // It must also answer input: right after a boot the wallpaper can show for a while before the
    // launcher responds (a swipe then changes nothing). Ready = a round of input changes the picture.
    // Task 5 fix round 2: under heavy load a live wallpaper alone satisfied the picture checks, so
    // the launcher's own window must have focus first (`dumpsys window`, through an adb server that
    // uses Aftermath's key home and connects only this run's fixture serial).
    const launcherBy = Date.now() + LAUNCHER_MS;
    const devices = await rpc!.ok<{ android: { avd: string; port?: number }[] }>("ListDevices", {});
    const consolePort = devices.android.find((d) => d.avd === AVD_A)?.port;
    expect(consolePort, "the fixture emulator's console port").toBeDefined();
    const serial = `127.0.0.1:${consolePort! + 1}`;
    const adb = await FixtureAdb.start(appKeyHome(app!.dataDir));
    let focus = "";
    try {
      await adb.connect(serial);
      for (;;) {
        if (Date.now() > launcherBy) throw new Error(`the launcher's window had no focus within ${LAUNCHER_MS} ms (last: ${focus})`);
        focus = (await adb.shell(serial, "dumpsys", "window")).split("\n").find((l) => l.includes(FOCUS_LINE))?.trim() ?? "";
        if (LAUNCHER_WINDOW.test(focus)) break;
        await animateAndroid(opened, 2_000);
      }
    } finally {
      adb.stop();
    }
    const distinctSince = (from: number) => new Set(stream.pictures.slice(from).map((p) => pictureKey(p))).size;
    for (;;) {
      if (Date.now() > launcherBy) throw new Error(`the launcher did not answer input within ${LAUNCHER_MS} ms`);
      const from = stream.pictures.length;
      await animateAndroid(opened, 2_000);
      if (stream.pictures.some((p) => p.data.length > RICH_PNG_BYTES) && distinctSince(from) >= LAUNCHER_READY_DISTINCT) break;
    }
    // Keep the screen moving: swipe the launcher's drawer open, Home closes it again.
    const started = stream.pictures.length;
    const t0 = Date.now();
    // Final wave (the carried flake, root cause): the distinct-picture floor counts the screens the
    // swipes produce, but the window was wall-clock only, so under load (slow input RPCs) it held
    // fewer swipe cycles and fewer distinct screens (6-8 distinct of 29-39 pictures measured, the
    // floor is > 5). The window now also runs to a fixed number of whole cycles; the floors are as before.
    let cycles = 0;
    while (Date.now() - t0 < STREAM_MS || cycles < STREAM_CYCLES) {
      const input = (event: unknown) => rpc!.ok("DeviceInput", { deviceSessionId: opened.deviceSessionId, event });
      await input({ type: "touch", phase: "down", x: 540, y: 1900 });
      for (let y = 1800; y >= 700; y -= 220) {
        await input({ type: "touch", phase: "move", x: 540, y });
        await sleep(16);
      }
      await input({ type: "touch", phase: "up", x: 540, y: 700 });
      await sleep(400);
      await input({ type: "button", name: "home" });
      await sleep(400);
      cycles += 1;
    }
    const windowMs = Date.now() - t0;
    const counted = stream.pictures.slice(started);
    const perSecond = Math.max(...counted.map((p) => counted.filter((q) => q.at >= p.at && q.at < p.at + 1000).length));
    expect(perSecond).toBeGreaterThanOrEqual(MIN_PICTURES_PER_SECOND);
    for (const p of counted) {
      expect(p.format).toBe(IMAGE_RGB888_DEFLATE);
      expect(p.width).toBe(PANEL_WIDTH);
      expect(p.height).toBe(Math.round((PANEL_WIDTH * 2340) / 1080));
      // A whole width × height RGB888 picture once inflated (the helper's PNG of it).
      expect(p.data.subarray(1, 4).toString("latin1")).toBe("PNG");
    }
    mkdirSync(artifactDir, { recursive: true });
    const first = join(artifactDir, "device-open-android--first.png");
    const last = join(artifactDir, "device-open-android--richest.png");
    writeFileSync(first, stream.pictures[0]!.data);
    // The richest picture (largest PNG): a launcher that has just booted may still draw black
    // frames for a while, and the last one received can be one of them.
    const richest = counted.reduce((best, p) => (p.data.length > best.data.length ? p : best), counted[0]!);
    writeFileSync(last, richest.data);
    const stats = pictureStats(last);
    expect(stats.stddev).toBeGreaterThan(MIN_STDDEV);
    const distinct = new Set(counted.map((p) => pictureKey(p))).size;
    expect(distinct).toBeGreaterThan(5);
    const listed = await rpc!.ok<{ android: { avd: string; state: string; port?: number }[] }>("ListDevices", {});
    expect(listed.android.find((d) => d.avd === AVD_A)).toMatchObject({ state: "running" });
    expect(listed.android.find((d) => d.avd === AVD_A)?.port).toBeGreaterThan(0);
    stream.close();
    // Review M5: the server's picture-file dir, removed under a live server, is made again: the
    // next stream still travels by picture file (a dir for this server exists again), not gRPC.
    const serverPid = (await rpc!.ok<{ pid: number }>("GetAppInfo", {})).pid;
    const framesDirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith(`aftermath-frames-${serverPid}-`));
    const framesBefore = framesDirs();
    expect(framesBefore.length, "the stream used a picture file (this server's frames dir exists)").toBe(1);
    rmSync(join(tmpdir(), framesBefore[0]!), { recursive: true, force: true });
    const again = await DeviceStream.open(serverUrl, opened.stream, { w: String(PANEL_WIDTH - 2) });
    const againFrom = Date.now();
    while (again.pictures.length < 2 && Date.now() - againFrom < 20_000) await animateAndroid(opened, 1_000);
    const framesAfter = framesDirs();
    again.close();
    expect(again.pictures.length, "pictures after the frames dir was removed").toBeGreaterThan(0);
    expect(framesAfter.length, "the frames dir was made again (still the picture file, not gRPC)").toBe(1);
    evidence("device-open-android", {
      launcherFocus: focus.replace(/\s+/g, " ").slice(0, 200),
      window: { ms: windowMs, cycles, minCycles: STREAM_CYCLES },
      framesDirRecreated: { before: framesBefore.length, removed: true, after: framesAfter.length, picturesAfter: again.pictures.length },
      screen: opened.screen,
      flags: argv.filter((a) => a.startsWith("-")),
      grpcListeners,
      windows,
      named,
      refusedStatus: { none: none.status, wrong: wrong.status },
      pictures: counted.length,
      bestSecond: perSecond,
      distinct,
      lastStats: stats,
    });
  });


  /** Swipes the launcher's drawer open and presses Home, for `ms`: the screen keeps changing. */
  const animateAndroid = async (session: Opened, ms: number): Promise<number> => {
    const input = (event: unknown) => rpc!.ok("DeviceInput", { deviceSessionId: session.deviceSessionId, event });
    const t0 = Date.now();
    let swipes = 0;
    while (Date.now() - t0 < ms) {
      await input({ type: "touch", phase: "down", x: 540, y: 1900 });
      for (let y = 1800; y >= 700; y -= 220) {
        await input({ type: "touch", phase: "move", x: 540, y });
        await sleep(16);
      }
      await input({ type: "touch", phase: "up", x: 540, y: 700 });
      await sleep(400);
      await input({ type: "button", name: "home" });
      await sleep(400);
      swipes += 1;
    }
    return swipes;
  };

  test("device-stream-backpressure", async () => {
    test.setTimeout(SERVICE_TEST_MS);
    // A renderer that stops reading: the server must skip pictures (Task 5: once one picture is
    // unsent, the socket's own buffer counted; the 8 MiB backlog stays the outer bound), say how
    // many, and carry on once the reader is back.
    const session = androidSession!;
    const opened = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_A, chatKey: chat1 });
    expect(opened.deviceSessionId).toBe(session.deviceSessionId);
    // Full-size pictures: an unread stream outgrows the backlog in seconds.
    const stream = await DeviceStream.open(rpc!.serverUrl, opened.stream, { w: "1080" });
    await until(() => stream.pictures.length > 0, 20_000, "a first picture");
    stream.setReading(false);
    const stalledAt = Date.now();
    const swipes = await animateAndroid(opened, STALL_MS);
    const bytesWhileStalled = stream.bytes;
    stream.setReading(true);
    const resumedAt = Date.now();
    // What was queued before the drops drains, then the `dropped` report and fresh pictures.
    await until(() => stream.controls.some((c) => c.type === "dropped"), 30_000, "a dropped report");
    await animateAndroid(opened, 3_000);
    const drained = stream.bytes;
    const dropped = stream.controls.filter((c) => c.type === "dropped").reduce((n, c) => n + Number(c.count), 0);
    // Pictures before the first `dropped` report: what the server sent before it began skipping.
    const reportAt = stream.picturesBefore[stream.controls.findIndex((c) => c.type === "dropped")]!;
    const after = stream.pictures.slice(reportAt);
    expect(dropped).toBeGreaterThan(0);
    expect(after.length).toBeGreaterThan(0);
    // Everything in flight when the reader stopped is bounded: the server's backlog limit, plus
    // what the two loopback socket buffers held, plus a few pictures.
    // Wire bytes (Task 5: deflated pictures, at most one unsent before the server skips).
    const firstPictureBytes = stream.pictures[0]!.wire.length;
    const delivered = stream.pictures.slice(0, reportAt).reduce((n, p) => n + p.wire.length, 0);
    expect(delivered).toBeLessThan(STREAM_BACKLOG_BYTES + SOCKET_BUFFER_SLACK_BYTES + 4 * firstPictureBytes);
    stream.close();
    evidence("device-stream-backpressure", {
      stalledMs: resumedAt - stalledAt,
      swipes,
      bytesWhileStalled,
      deliveredAroundStall: delivered,
      bytesTotal: drained,
      pictureBytes: firstPictureBytes,
      dropped,
      picturesAfterResume: after.length,
    });
  });

  test("device-android-buttons", async () => {
    test.setTimeout(SERVICE_TEST_MS);
    // Task 3 found Home/Back doing nothing (the fixture AVD had no keyboard, so the emulator
    // dropped the keys). Home and Back must visibly act: the launcher's drawer is opened by a
    // swipe, and each button must close it again (the screen returns to the home screen).
    const opened = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_A, chatKey: chat1 });
    const stream = await DeviceStream.open(rpc!.serverUrl, opened.stream, { w: String(PANEL_WIDTH) });
    const input = (event: unknown) => rpc!.ok("DeviceInput", { deviceSessionId: opened.deviceSessionId, event });
    const latest = async (label: string): Promise<string> => {
      await sleep(BUTTON_SETTLE_MS);
      const file = join(artifactDir, `device-android-buttons--${label}.png`);
      writeFileSync(file, stream.pictures.at(-1)!.data);
      return file;
    };
    const openDrawer = async () => {
      await input({ type: "touch", phase: "down", x: 540, y: 1900 });
      for (let y = 1800; y >= 700; y -= 220) {
        await input({ type: "touch", phase: "move", x: 540, y });
        await sleep(16);
      }
      await input({ type: "touch", phase: "up", x: 540, y: 700 });
    };
    try {
      mkdirSync(artifactDir, { recursive: true });
      await until(() => stream.pictures.length > 0, 20_000, "a first picture");
      await input({ type: "button", name: "home" });
      const home = await latest("home");
      const facts: Record<string, number> = {};
      for (const button of ["home", "back"] as const) {
        await openDrawer();
        const drawer = await latest(`${button}-drawer`);
        await input({ type: "button", name: button });
        const after = await latest(`${button}-after`);
        facts[`${button}DrawerVsHome`] = diffShare(drawer, home);
        facts[`${button}AfterVsDrawer`] = diffShare(after, drawer);
        facts[`${button}AfterVsHome`] = diffShare(after, home);
        expect(facts[`${button}DrawerVsHome`], "the drawer did not open").toBeGreaterThan(MIN_SCREEN_CHANGE);
        expect(facts[`${button}AfterVsDrawer`], `${button} did not change the screen`).toBeGreaterThan(MIN_SCREEN_CHANGE);
        expect(facts[`${button}AfterVsHome`], `${button} did not return to the home screen`).toBeLessThan(MAX_SAME_SCREEN);
      }
      evidence("device-android-buttons", { avd: "hw.keyboard=yes", ...facts });
    } finally {
      stream.close();
    }
  });

  test("device-liveness-survives-ps-failure", async () => {
    test.setTimeout(SERVICE_TEST_MS);
    // A `ps` that gives no answer (timed out under load) proves nothing about the emulator: the
    // app must not stop a healthy emulator it started, nor end its session (re-review N1).
    const opened = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_A, chatKey: chat1 });
    const emulator = emulatorsOf(avds!.dir).find((e) => e.avd === AVD_A);
    expect(emulator).toBeDefined();
    const stream = await DeviceStream.open(rpc!.serverUrl, opened.stream, { w: String(PANEL_WIDTH) });
    await until(() => stream.pictures.length > 0, 20_000, "a first picture");
    writeFileSync(psFailFile, "");
    try {
      await animateAndroid(opened, PS_FAIL_MS);
    } finally {
      unlinkSync(psFailFile);
    }
    const before = stream.pictures.length;
    await animateAndroid(opened, 2_000);
    expect(stream.closed).toBeNull();
    expect(stream.controls.some((c) => c.type === "ended")).toBe(false);
    expect(stream.pictures.length).toBeGreaterThan(before);
    expect(emulatorsOf(avds!.dir).find((e) => e.avd === AVD_A)).toEqual(emulator);
    stream.close();
    evidence("device-liveness-survives-ps-failure", { psFailedMs: PS_FAIL_MS, picturesAfter: stream.pictures.length - before, emulatorStill: "the same pid and start time" });
  });

  test("device-ownership", async () => {
    test.setTimeout(SERVICE_TEST_MS);
    const { serverUrl } = rpc!;
    const opened = await rpc!.ok<Opened>("OpenDevice", { platform: "ios", id: P().udid, chatKey: chat1 }, OPEN_IOS_MS);
    expect(opened.screen.width).toBeGreaterThan(0);
    const first = await DeviceStream.open(serverUrl, opened.stream);
    await until(() => first.units.length > 0, 20_000, "the first owner's first unit");
    expect(first.controls.find((c) => c.type === "config")).toBeDefined();
    expect(first.units[0]!.keyframe).toBe(true);

    // A second chat: in use, named by the first chat's stored title.
    const refused = await rpc!.call("OpenDevice", { platform: "ios", id: P().udid, chatKey: chat2 }, OPEN_IOS_MS);
    expect(refused.ok).toBe(false);
    expect(refused.ok ? null : refused.error).toMatchObject({ _tag: "DeviceInUse", reason: "in-use", chatKey: chat1, title: CHAT_TITLE, deviceSessionId: opened.deviceSessionId });
    // The Android device opened by chat 1 is in use for chat 2 as well.
    const androidRefused = await rpc!.call("OpenDevice", { platform: "android", id: AVD_A, chatKey: chat2 }, OPEN_IOS_MS);
    expect(androidRefused.ok ? null : androidRefused.error).toMatchObject({ _tag: "DeviceInUse", chatKey: chat1 });

    // Take over: the old stream ends (taken-over, 4000), its capability dies, the new one starts on a keyframe.
    const moved = await rpc!.ok<Opened>("TakeOverDevice", { deviceSessionId: opened.deviceSessionId, chatKey: chat2 });
    expect(moved.deviceSessionId).toBe(opened.deviceSessionId);
    expect(moved.stream).not.toBe(opened.stream);
    await until(() => first.closed !== null, 5_000, "the old owner's stream to close");
    expect(first.closed?.code).toBe(4000);
    expect(first.controls.at(-1)).toEqual({ type: "ended", reason: "taken-over" });
    const stale = await DeviceStream.open(serverUrl, opened.stream);
    expect(stale.status).toBe(404);
    const second = await DeviceStream.open(serverUrl, moved.stream);
    await until(() => second.units.length > 0, 20_000, "the new owner's first unit");
    expect(second.controls[0]?.type).toBe("screen");
    expect(second.controls.find((c) => c.type === "config")).toBeDefined();
    expect(second.units[0]!.keyframe).toBe(true);
    // Chat 1 now sees chat 2 as the owner (a draft: "New chat").
    const back = await rpc!.call("OpenDevice", { platform: "ios", id: P().udid, chatKey: chat1 }, OPEN_IOS_MS);
    expect(back.ok ? null : back.error).toMatchObject({ _tag: "DeviceInUse", chatKey: chat2, title: "New thread" });
    // Input reaches the device; the stream keeps flowing while it is watched.
    await rpc!.ok("DeviceInput", { deviceSessionId: moved.deviceSessionId, event: { type: "button", name: "home" } });
    const before = second.units.length;
    await sleep(1_500);
    const perSecond = maxUnitsPerSecondOf(second.units);
    // Close: the stream ends (closed), the device booted before the app stays booted.
    await rpc!.ok("CloseDevice", { deviceSessionId: moved.deviceSessionId });
    await until(() => second.closed !== null, 5_000, "the stream to close on CloseDevice");
    expect(second.controls.at(-1)).toEqual({ type: "ended", reason: "closed" });
    expect(simState(sims!.set, P().udid)).toBe("booted");
    await rpc!.ok("CloseDevice", { deviceSessionId: moved.deviceSessionId });
    evidence("device-ownership", {
      inUse: refused.ok ? null : refused.error,
      androidInUse: androidRefused.ok ? null : androidRefused.tag,
      takenOver: first.closed,
      staleCapStatus: stale.status,
      secondUnits: second.units.length,
      unitsAfterHome: second.units.length - before,
      bestSecond: perSecond,
      after: back.ok ? null : back.error,
    });
    expect(perSecond).toBeGreaterThan(0);
  });

  test("device-ios-reattach", async () => {
    test.setTimeout(SERVICE_TEST_MS);
    // Task 3 found a re-attached socket getting no H.264 at all: the helper's encoder kept the frames
    // that were in flight at a `pause` counted against its in-flight cap for good, so after the
    // `resume` every frame was dropped. Socket after socket on fresh capabilities, each closed
    // while the screen animates, must each get units again, starting with a keyframe.
    const counts: number[] = [];
    const firstIsKeyframe: boolean[] = [];
    for (let round = 0; round < REATTACH_ROUNDS; round += 1) {
      const opened = await rpc!.ok<Opened>("OpenDevice", { platform: "ios", id: P().udid, chatKey: chat1 }, OPEN_IOS_MS);
      const stream = await DeviceStream.open(rpc!.serverUrl, opened.stream);
      const end = Date.now() + REATTACH_ANIMATE_MS;
      let settings = false;
      while (Date.now() < end) {
        spawnSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, "launch", P().udid, settings ? SETTINGS_BUNDLE : OTHER_BUNDLE], { stdio: "ignore", timeout: 20_000 });
        settings = !settings;
        await sleep(SWITCH_EVERY_MS);
      }
      counts.push(stream.units.length);
      firstIsKeyframe.push(stream.units[0]?.keyframe === true);
      // Closed while frames are still in flight: the pause that follows is the one that broke it.
      stream.close();
      await sleep(REATTACH_GAP_MS);
    }
    const last = await rpc!.ok<Opened>("OpenDevice", { platform: "ios", id: P().udid, chatKey: chat1 }, OPEN_IOS_MS);
    await rpc!.ok("CloseDevice", { deviceSessionId: last.deviceSessionId });
    evidence("device-ios-reattach", { counts, firstIsKeyframe });
    expect(counts.every((n) => n > 0), `units per re-attached socket: ${JSON.stringify(counts)}`).toBe(true);
    expect(firstIsKeyframe.every(Boolean)).toBe(true);
  });

  test("device-foreign-emulator", async () => {
    test.setTimeout(SERVICE_TEST_MS);
    // Started by this spec, not by the app: no `-grpc` (the emulator's own default auth).
    const child = spawn(EMULATOR, ["-avd", AVD_F, "-no-window", "-no-audio", "-no-snapshot-save", "-no-boot-anim"], {
      env: avdEnv(avds!.dir),
      stdio: "ignore",
    });
    try {
      await until(() => emulatorsOf(avds!.dir).some((e) => e.avd === AVD_F), 60_000, "the foreign emulator's discovery file");
      const foreign = emulatorsOf(avds!.dir).find((e) => e.avd === AVD_F)!;
      const list = await rpc!.ok<{ android: { avd: string; state: string }[] }>("ListDevices", {});
      expect(list.android.find((d) => d.avd === AVD_F)?.state).toBe("running");
      const refused = await rpc!.call("OpenDevice", { platform: "android", id: AVD_F, chatKey: chat1 }, 30_000);
      expect(refused.ok ? null : refused.error).toMatchObject({ _tag: "DeviceUnavailable", reason: "foreign-emulator" });
      // Untouched: the same process still runs.
      expect(emulatorsOf(avds!.dir).find((e) => e.avd === AVD_F)).toEqual(foreign);
      expect(procsWith(`-avd ${AVD_F}`).filter((p) => /qemu-system/.test(p.command)).map((p) => p.pid)).toEqual([foreign.pid]);
      evidence("device-foreign-emulator", { refused: refused.ok ? null : refused.error, foreignPid: "recorded", listed: list.android.find((d) => d.avd === AVD_F) });
    } finally {
      child.kill("SIGTERM");
      await until(() => child.exitCode !== null || child.signalCode !== null, 15_000, "the foreign emulator to exit").catch(() => child.kill("SIGKILL"));
    }
  });


  test("device-open-cancel", async () => {
    test.setTimeout(SERVICE_TEST_MS);
    // A boot in progress shows as `booting`, and `CancelDeviceOpen` abandons it: the open fails
    // `cancelled` and the emulator it started is gone.
    expect(emulatorsOf(avds!.dir).filter((e) => e.avd === AVD_F)).toEqual([]);
    const opening = rpc!.call("OpenDevice", { platform: "android", id: AVD_F, chatKey: chat1 }, ANDROID_BOOT_MS);
    const seen: string[] = [];
    const deadline = Date.now() + 60_000;
    for (;;) {
      const list = await rpc!.ok<{ android: { avd: string; state: string }[] }>("ListDevices", {});
      const state = list.android.find((d) => d.avd === AVD_F)?.state ?? "missing";
      if (seen.at(-1) !== state) seen.push(state);
      if (state === "booting" && emulatorsOf(avds!.dir).some((e) => e.avd === AVD_F)) break;
      if (Date.now() > deadline) throw new Error(`never saw the emulator booting: ${seen.join(" → ")}`);
      await sleep(250);
    }
    // Another chat cannot cancel it.
    await rpc!.ok("CancelDeviceOpen", { platform: "android", id: AVD_F, chatKey: chat2 });
    await sleep(1_000);
    expect(emulatorsOf(avds!.dir).some((e) => e.avd === AVD_F)).toBe(true);
    const cancelledAt = Date.now();
    await rpc!.ok("CancelDeviceOpen", { platform: "android", id: AVD_F, chatKey: chat1 });
    const result = await opening;
    const answeredMs = Date.now() - cancelledAt;
    expect(result.ok ? null : result.error).toMatchObject({ _tag: "DeviceUnavailable", reason: "cancelled" });
    expect(answeredMs).toBeLessThan(CANCEL_MS);
    await until(() => !emulatorsOf(avds!.dir).some((e) => e.avd === AVD_F) && procsWith(`-avd ${AVD_F}`).length === 0, CANCEL_MS, "the cancelled emulator to end");
    const listed = await rpc!.ok<{ android: { avd: string; state: string }[] }>("ListDevices", {});
    expect(listed.android.find((d) => d.avd === AVD_F)?.state).toBe("stopped");
    evidence("device-open-cancel", { states: seen, cancelledAnswerMs: answeredMs, goneMs: Date.now() - cancelledAt });
  });

  test("device-no-orphans", async () => {
    test.setTimeout(NO_ORPHANS_TEST_MS);
    const baseline = windowCensus();
    const facts: Record<string, unknown> = {};
    for (const ending of ["quit", "sigkill"] as const) {
      if (ending === "sigkill") {
        // A fresh app on the same fixtures; P is still booted from before the first launch.
        app = await launchDeviceApp(sims!, avds!);
        rpc = await DeviceRpc.open(app.page);
        androidSession = null;
      }
      // Streaming everything at once: P (booted before the app), S (the app boots it), the AVD.
      const s = await rpc!.ok<Opened>("OpenDevice", { platform: "ios", id: S().udid, chatKey: chat1 }, OPEN_IOS_MS);
      const p = await rpc!.ok<Opened>("OpenDevice", { platform: "ios", id: P().udid, chatKey: chat2 }, OPEN_IOS_MS);
      // Always opened again: an open by the same chat mints a fresh capability and revokes the one
      // an earlier test was given (a session that already runs answers at once).
      const a = await rpc!.ok<Opened>("OpenDevice", { platform: "android", id: AVD_A, chatKey: chat1 }, ANDROID_BOOT_MS);
      const streams = await Promise.all([s, p, a].map((o) => DeviceStream.open(rpc!.serverUrl, o.stream, { w: String(PANEL_WIDTH) })));
      expect(streams.map((st) => st.status), "a stream was refused").toEqual([null, null, null]);
      await until(() => streams[0]!.units.length > 0 && streams[1]!.units.length > 0 && streams[2]!.pictures.length > 0, FIRST_FRAMES_MS, "all three streams").catch((error: unknown) => {
        throw new Error(`${String(error)}; units S ${streams[0]!.units.length}, P ${streams[1]!.units.length}, pictures A ${streams[2]!.pictures.length}`);
      });
      expect(simState(sims!.set, S().udid)).toBe("booted");
      const census = windowCensus();
      expect(simulatorOnscreen(census), "a Simulator.app window appeared").toBeLessThanOrEqual(simulatorOnscreen(baseline));
      const rows = psAll();
      const mainPid = app!.app.process().pid!;
      const tree = descendantsOf(mainPid, rows);
      const helpers = tree.filter((r) => r.command.includes("aftermath-device-helper"));
      const emulator = rows.filter((r) => r.command.includes(`-avd ${AVD_A}`) && /qemu-system/.test(r.command));
      expect(helpers).toHaveLength(2);
      expect(emulator).toHaveLength(1);
      // The emulator's own children (netsimd) and the crash handlers it spawned around its start.
      const emuChildren = descendantsOf(emulator[0]!.pid, rows);
      const crashpad = rows.filter((r) => r.ppid === 1 && r.command.includes("emulator/crashpad_handler") && Math.abs(r.startedAt - emulator[0]!.startedAt) <= 2_000);
      // The guards (an emulator's, and the shutdown guard of S) and their `cat`: they finish their
      // job once the server is gone, then end; none may stay. Aftermath's own adb server has a
      // guard too once a test before this one used adb (Task 4's keyboardless buttons): at most
      // one, watched like the rest (its adb server is among the guard's children).
      const guards = tree.filter((r) => r.command.includes("aftermath-device-guard"));
      const guardChildren = guards.flatMap((g) => descendantsOf(g.pid, rows)).filter((r) => !emulator.some((e) => e.pid === r.pid) && !emuChildren.some((c) => c.pid === r.pid));
      const isAdbGuard = (r: { command: string }) => / nodaemon server$/.test(r.command) && r.command.includes("platform-tools/adb");
      expect(guards.filter((r) => !isAdbGuard(r))).toHaveLength(2);
      expect(guards.filter(isAdbGuard).length).toBeLessThanOrEqual(1);
      const watched = [...helpers, ...emulator, ...emuChildren, ...crashpad, ...guards, ...guardChildren];
      const serverRow = tree.find((r) => r.command.includes("packages/server/dist/main.js") || r.command.includes("--type=utility"));
      const endedAt = Date.now();
      if (ending === "quit") await app!.app.close();
      else process.kill(mainPid, "SIGKILL");
      rpc!.close();
      const reap = await waitGone(watched, REAP_MS, REAP_POLL_MS);
      const survivors = reap.survivors.map((r) => r.command.slice(0, 80));
      killSurvivors(reap.survivors);
      await until(() => simState(sims!.set, S().udid) === "shutdown", REAP_MS, "the app-booted simulator to shut down");
      const shutdownMs = Date.now() - endedAt;
      expect(survivors, `${ending}: processes the app started outlived it`).toEqual([]);
      expect(simState(sims!.set, P().udid), "the device booted before the app was shut down").toBe("booted");
      expect(procsWith(`--set ${sims!.set}`).filter((r) => r.command.includes("aftermath-device-helper"))).toEqual([]);
      expect(emulatorsOf(avds!.dir).filter((e) => e.avd === AVD_A)).toEqual([]);
      if (serverRow !== undefined) expect(stillAlive(serverRow)).toBe(false);
      facts[ending] = {
        watched: watched.map((r) =>
          r.command.includes("aftermath-device-helper")
            ? "helper"
            : r.command.includes("aftermath-device-guard")
              ? "guard"
              : r.command.includes("qemu-system")
                ? "emulator"
                : r.command.includes("netsimd")
                  ? "netsimd"
                  : r.command.includes("crashpad")
                    ? "crashpad"
                    : r.command.split(/\s+/)[0]!.split("/").at(-1)!,
        ),
        reapMs: reap.ms,
        simulatorShutdownMs: shutdownMs,
        preBootedState: simState(sims!.set, P().udid),
        simulatorOnscreen: simulatorOnscreen(census),
      };
      for (const st of streams) st.close();
      if (ending === "quit") {
        await app!.cleanup();
        app = null;
      }
    }
    const owner = expectOwnerUntouched();
    // The guards' own calls are in the audit (written after the app was gone): S's shutdown, twice.
    const shutdowns = auditOfApp(auditFileOf(avds!), sims!, avds!, foreignEmulators).lines.filter((l) => l.who === "guard-shutdown" && l.fields.includes(S().udid));
    expect(shutdowns.length).toBeGreaterThanOrEqual(2);
    evidence("device-no-orphans", { ...facts, owner, guardShutdownsOfS: shutdowns.length });
  });

  test("device-boot-states-and-stop-kill", async () => {
    test.setTimeout(SERVICE_TEST_MS);
    // A stand-in helper that ignores its stdin EOF: only the server's own SIGKILL at its stop ends
    // it (Review I1). The server's simctl runs through a pass-through xcrun that holds a fixture's
    // reported state, so each branch of the boot is driven, never raced (re-review N3), and each
    // branch must log that it ran:
    // - booting: S is booted by this spec and held at `Booting` → the app waits, never adopts it;
    // - shutting-down: P is shut down by this spec and held at `Shutting Down` → the app waits it
    //   out, then boots it under its guard;
    // - the boot race: S (booted by this spec) is reported `Shutdown` → the app's `simctl boot`
    //   answers "current state: Booted" → the app drops its guard and does not adopt it.
    const dir = scratchDir("stub");
    const stub = writeStubbornHelper(dir);
    const states = writeStateHoldingXcrun(dir);
    const BRANCH_LOG_MS = 30_000;
    /** How long the wrapper holds the app's `simctl boot` of R (the server's stop waits ≤ 5 s for it). */
    const BOOT_HOLD_MS = 3_000;
    const logged = (re: RegExp) => () => re.test(stubApp.output());
    expect(simState(sims!.set, P().udid)).toBe("booted");
    expect(simState(sims!.set, S().udid)).toBe("shutdown");
    const stubApp = await launchDeviceApp(sims!, avds!, { AFTERMATH_TEST_DEVICE_HELPER: stub, AFTERMATH_TEST_XCRUN: states.path });
    const stubRpc = await DeviceRpc.open(stubApp.page);
    /** The test body's own failure, kept when the cleanup also finds a stuck guard (re-review NB1). */
    let failure: unknown = null;
    try {
      // Booting: S booted by the spec, reported `Booting` until the app has logged that it waits.
      execFileSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, "boot", S().udid], { timeout: 60_000 });
      states.hold({ [S().udid]: "Booting" });
      const sOpening = stubRpc.call("OpenDevice", { platform: "ios", id: S().udid, chatKey: chat1 }, OPEN_IOS_MS);
      await until(logged(/waiting for a simulator boot Aftermath did not start/), BRANCH_LOG_MS, "the app's not-adopting wait");
      states.hold({});
      const sOpened = await sOpening;
      expect(sOpened.ok).toBe(true);
      expect(simState(sims!.set, S().udid)).toBe("booted");

      // Shutting down: P held at `Shutting Down` through its real shutdown, until the app has
      // logged its wait; then reported as it is (shut down), and the app boots it under its guard.
      states.hold({ [P().udid]: "Shutting Down" });
      execFileSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, "shutdown", P().udid], { timeout: 60_000 });
      const pOpening = stubRpc.call("OpenDevice", { platform: "ios", id: P().udid, chatKey: chat2 }, OPEN_IOS_MS);
      await until(logged(/waiting out a simulator that is shutting down/), BRANCH_LOG_MS, "the app's shutting-down wait");
      expect(simState(sims!.set, P().udid)).toBe("shutdown");
      states.hold({});
      const pOpened = await pOpening;
      expect(pOpened.ok).toBe(true);
      expect(simState(sims!.set, P().udid)).toBe("booted");

      // The boot race: S (booted by the spec, its session closed) reported `Shutdown`.
      await stubRpc.ok("CloseDevice", { deviceSessionId: (sOpened as { value: Opened }).value.deviceSessionId });
      states.hold({ [S().udid]: "Shutdown" });
      const raced = await stubRpc.call("OpenDevice", { platform: "ios", id: S().udid, chatKey: chat1 }, OPEN_IOS_MS);
      states.hold({});
      expect(raced.ok).toBe(true);
      expect(stubApp.output()).toMatch(/a simulator was booted by someone else first; not adopting it/);

      // Graceful quit: the open stubs (P's and S's second session) ignore their EOF, so only the
      // server's kill ends them (S's first one was ended by CloseDevice's own kill timer).
      await until(() => procsWith(stub).length === 2, 10_000, "exactly the two open stand-in helpers");
      // Quit during `simctl boot` (re-review N7): the app's boot of R is held in the wrapper; the
      // spec boots R itself meanwhile (the owner, in the same window), then quits the app. The
      // app's boot then answers "current state: Booted": not ours, its guard must not shut R down.
      states.delayBoot(BOOT_HOLD_MS);
      const rOpening = stubRpc.call("OpenDevice", { platform: "ios", id: R().udid, chatKey: chat1 }, OPEN_IOS_MS).catch(() => null);
      await until(() => existsSync(states.bootWaiting), BRANCH_LOG_MS, "the app's boot of R to be held");
      execFileSync("/usr/bin/xcrun", ["simctl", "--set", sims!.set, "boot", R().udid], { timeout: 60_000 });
      // The quit must land while the app's boot of R is still held (re-review NB2): the wrapper
      // that holds it is still running at the quit, and the stop logs that it waits for it.
      const heldPid = Number(readFileSync(states.bootWaiting, "utf8"));
      const heldAtQuit = procsWith("state-holding-xcrun").some((p) => p.pid === heldPid);
      expect(heldAtQuit, "the app's simctl boot of R was no longer held at the quit").toBe(true);
      const quitAt = Date.now();
      stubRpc.close();
      await stubApp.app.close();
      void rOpening;
      states.delayBoot(0);
      await until(() => procsWith(stub).length === 0, STOP_KILL_MS, "the stand-in helpers to be killed");
      const stubsGoneMs = Date.now() - quitAt;
      expect(stubApp.output()).toMatch(/device stop: SIGKILLed 2 helper\(s\) still running after their stdin closed/);
      expect(stubApp.output(), "the stop did not wait for the held simctl boot").toMatch(/device stop: waiting for 1 simctl boot call\(s\)/);
      // P was booted by the app: shut down by its guard. S was never the app's: still booted.
      await until(() => simState(sims!.set, P().udid) === "shutdown", REAP_MS, "P (app-booted) to shut down");
      await sleep(5_000);
      expect(simState(sims!.set, S().udid)).toBe("booted");
      expect(simState(sims!.set, R().udid), "R (booted by the spec during the app's boot) was shut down").toBe("booted");
      const audited = auditOfApp(auditFileOf(avds!), sims!, avds!, foreignEmulators);
      expect(audited.lines.filter((l) => l.who === "guard-shutdown" && l.fields.includes(R().udid))).toEqual([]);
      expect(audited.lines.filter((l) => l.who === "guard-shutdown" && l.fields.includes(P().udid)).length).toBeGreaterThanOrEqual(1);
      expect(procsWith("aftermath-device-guard").filter((r) => r.command.includes(sims!.set))).toEqual([]);
      evidence("device-boot-states-and-stop-kill", {
        branchesLogged: {
          booting: /waiting for a simulator boot Aftermath did not start/.test(stubApp.output()),
          shuttingDown: /waiting out a simulator that is shutting down/.test(stubApp.output()),
          bootRace: /booted by someone else first/.test(stubApp.output()),
        },
        stubsGoneMs,
        after: { S: simState(sims!.set, S().udid), P: simState(sims!.set, P().udid), R: simState(sims!.set, R().udid) },
      });
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      states.hold({});
      stubRpc.close();
      await stubApp.cleanup();
      for (const p of procsWith(stub)) process.kill(p.pid, "SIGKILL");
      // P's shutdown guard runs the wrapper after the app is gone: the dir stays until it is done.
      // A guard that never ends is an orphan (re-review N8): the test fails, after the cleanup.
      const stuck = await until(() => procsWith("aftermath-device-guard").filter((r) => r.command.includes(sims!.set)).length === 0, REAP_MS, "the guards").then(
        () => null,
        (error: unknown) => error,
      );
      removeScratch(dir);
      if (stuck !== null) {
        const guardFailure = `a device guard outlived the app: ${String(stuck)}`;
        // The body's own failure stays the one reported, with this one attached; alone, it fails the test.
        if (failure instanceof Error) failure.message = `${failure.message}\n(also: ${guardFailure})`;
        else if (failure === null) throw new Error(guardFailure);
      }
    }
  });
});

function maxUnitsPerSecondOf(units: { at: number }[]): number {
  return units.length === 0 ? 0 : Math.max(...units.map((u) => units.filter((v) => v.at >= u.at && v.at < u.at + 1000).length));
}
