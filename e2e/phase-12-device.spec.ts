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
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
