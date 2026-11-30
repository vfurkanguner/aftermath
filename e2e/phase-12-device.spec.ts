// Phase 12, Task 1: the iOS helper (`apps/device-helper` → `aftermath-device-helper`), driven
// straight from Node over its stdio protocol against a fixture simulator this spec creates
// (`aftermath-e2e-<random>`, in a device set of its own, booted headless with simctl, deleted
// after, also on failure). No app window and no Simulator.app: the private device set keeps the
// fixture out of the owner's devices and out of a running Simulator.app's sight.
//
// How this can fail (written before the code):
// - Xcode moved SimulatorKit (Xcode 27: `Contents/SharedFrameworks`): the helper finds only one
//   location, or crashes (a dlopen/dlsym of nothing, a nil class messaged) instead of reporting
//   `unsupported-xcode` (plan Review Focus 1);
// - `DEVELOPER_DIR` is ignored, so a broken Xcode passes for the installed one;
// - a shut-down or unknown device is streamed anyway, or the helper hangs instead of `not-booted`;
// - the stream starts with no `hello` / `config`, or `config`'s avcC does not describe the units
//   (a decoder given it decodes nothing, or a blank picture);
// - frames arrive only on damage at a few per second (the callback is wrong) or never (callbacks
//   registered on the wrong port), so an animating screen gives fewer than 30 units a second;
// - a touch is sent in the wrong units (pixels for points, or not normalised), lands nowhere and
//   the screen stays the same, or the down never gets its up (the row stays highlighted only);
// - `pause` keeps encoding (units still arrive), or `resume` waits for the next damage instead of
//   sending a keyframe at once (a client attaching to a still screen sees nothing);
// - the helper outlives its stdin (the server's end), leaving an orphan.
//
// Evidence holds counts, sizes, rates, reasons and the redacted paths only; PNGs are the stream's
// last picture as ffmpeg decodes it, and simctl screenshots before and after the tap.
import { expect, test } from "@playwright/test";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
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
  Helper,
  HELPER_BINARY,
  launchApp,
  maxUnitsPerSecond,
  OTHER_BUNDLE,
  p12,
  pictureStats,
  probe,
  removeScratch,
  scratchDir,
  SETTINGS_BUNDLE,
  sleep,
  streamArgs,
  type Fixture,
  terminateApp,
  writeBytes,
  BOOT_MS,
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
/** Pixels of the band that change when the tap navigates to General. */
const MIN_TAP_DIFF = 0.05;
/** Pixels of the band that change with no input at all. */
const MAX_IDLE_DIFF = 0.005;
const PAUSE_WINDOW_MS = 1_000;
/** Frames already encoded when `pause` lands may still arrive. */
const PAUSE_DRAIN_MS = 300;
const TEST_MS = 120_000;

test.describe.configure({ mode: "serial" });

let fixture: Fixture | null = null;
let scratch = "";

test.beforeAll(() => {
  if (!existsSync(HELPER_BINARY)) throw new Error(`no helper at apps/device-helper/.build/release: run vp run build`);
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

const unitsArePaced = (h: Helper): boolean => h.units.every((u, i) => i === 0 || u.ptsUs > (h.units[i - 1]?.ptsUs ?? -1n));

test("helper-framework-probe", async () => {
  test.setTimeout(TEST_MS);
  const real = probe();
  expect(real.status).toBe(0);
  expect(real.json.ok).toBe(true);
  expect(String(real.json.xcodePath)).toMatch(/\.app$/);
  expect(existsSync(String(real.json.simulatorKitPath))).toBe(true);

  // A DEVELOPER_DIR with no Xcode in it: reported, never a crash.
  const fake = join(scratch, "Fake.app", "Contents", "Developer");
  mkdirSync(fake, { recursive: true });
  const fakeEnv = { ...process.env, DEVELOPER_DIR: fake };
  const broken = probe(fakeEnv);
  expect(broken.signal).toBeNull();
  expect(broken.status).toBe(0);
  expect(broken.json.ok).toBe(false);
  expect(broken.json.reason).toBe("unsupported-xcode");

  // Xcode 27's layout: SimulatorKit only in `Contents/SharedFrameworks`, none in the developer dir.
  const x27 = join(scratch, "Xcode27.app", "Contents");
  mkdirSync(join(x27, "Developer"), { recursive: true });
  mkdirSync(join(x27, "SharedFrameworks"), { recursive: true });
  const realKit = String(real.json.simulatorKitPath).replace(/\/SimulatorKit$/, "");
  symlinkSync(realKit, join(x27, "SharedFrameworks", "SimulatorKit.framework"));
  const moved = probe({ ...process.env, DEVELOPER_DIR: join(x27, "Developer") });
  expect(moved.signal).toBeNull();
  expect(moved.json.ok).toBe(true);
  expect(String(moved.json.simulatorKitPath)).toContain("/Contents/SharedFrameworks/SimulatorKit.framework/");

  // The stream entry point reports the same, as a protocol error, and exits without a signal.
  const streamBroken = new Helper(streamArgs(device()), fakeEnv);
  await streamBroken.waitExit();
  const brokenError = streamBroken.message("error");
  expect(streamBroken.exit?.signal).toBeNull();
  expect(brokenError?.reason).toBe("unsupported-xcode");

  // A shut-down device: `not-booted`, then exit.
  expect(deviceState(device())).toBe("Shutdown");
  const notBooted = new Helper(streamArgs(device()));
  await notBooted.waitExit();
  expect(notBooted.exit?.signal).toBeNull();
  expect(notBooted.message("error")?.reason).toBe("not-booted");

  evidence("helper-framework-probe", {
    installed: real,
    fakeDeveloperDir: broken,
    xcode27Layout: moved,
    streamWithFakeDeveloperDir: { exit: streamBroken.exit, messages: streamBroken.messages },
    streamShutDownDevice: { exit: notBooted.exit, messages: notBooted.messages },
  });
});

test("helper-streams-frames", async () => {
  test.setTimeout(BOOT_MS + TEST_MS);
  const bootStarted = Date.now();
  bootHeadless(device());
  const bootMs = Date.now() - bootStarted;

  const h = new Helper(streamArgs(device()));
  try {
    const hello = await h.waitMessage("hello", HELLO_MS);
    const screen = hello.screen as { w: number; h: number; scale: number };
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
    });
  } finally {
    await h.close();
  }
});

test("helper-touch", async () => {
  test.setTimeout(TEST_MS);
  const h = new Helper(streamArgs(device()));
  try {
    const hello = await h.waitMessage("hello", HELLO_MS);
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
    expect(h.message("error")).toBeUndefined();

    evidence("helper-touch", { screen, tapPoints: point, band: LIST_BAND, settleRounds, idleDiff, maxIdleDiff: MAX_IDLE_DIFF, tapDiff, minTapDiff: MIN_TAP_DIFF });
  } finally {
    await h.close();
  }
});

test("helper-pause", async () => {
  test.setTimeout(TEST_MS);
  const h = new Helper(streamArgs(device()));
  try {
    await h.waitMessage("config", HELLO_MS + CONFIG_MS);
    h.send({ type: "pause" });
    await sleep(PAUSE_DRAIN_MS);
    const pausedAt = performance.now();
    await animate(PAUSE_WINDOW_MS);
    const whilePaused = h.unitsSince(pausedAt).length;
    expect(whilePaused).toBe(0);

    h.send({ type: "resume" });
    const resumedAt = performance.now();
    await animate(PAUSE_WINDOW_MS);
    const afterResume = h.unitsSince(resumedAt);
    expect(afterResume.length).toBeGreaterThan(0);
    // A client attaching mid-stream can only start from a keyframe.
    expect(afterResume[0]?.keyframe).toBe(true);
    expect(h.message("error")).toBeUndefined();

    evidence("helper-pause", {
      pauseWindowMs: PAUSE_WINDOW_MS,
      unitsWhilePaused: whilePaused,
      unitsInSecondAfterResume: afterResume.length,
      firstAfterResumeIsKeyframe: afterResume[0]?.keyframe ?? null,
    });
  } finally {
    await h.close();
  }
});
