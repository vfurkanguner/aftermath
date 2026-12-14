// Phase 12, Task 5b: the PACKAGED app (the probe copy of the shipped `.app`) keeps its simulators
// in its own set, `<HOME>/Library/Application Support/Aftermath/simulators`. With the private set,
// the packaged iOS check no longer needs Simulator.app to be quit: Simulator.app watches only the
// default set, so a device the packaged app boots opens no window even while it runs (before
// 5b, `device-packaged-ios` booted a default-set fixture and refused to run while Simulator.app
// ran, because each such boot brought a Simulator window on screen, measured 2026-12-01).
//
// How this can fail (written before the code):
// - the packaged server uses the default set (a simctl call without `--set`), or honours the
//   dev-only `AFTERMATH_TEST_DEVICE_SET` (set here to a decoy set) or its audit file;
// - `CreateSimulator` puts the device elsewhere, or the shipped helper streams without `--set`;
// - a Simulator.app window appears while the packaged app boots and streams (Simulator.app
//   running or not; the evidence says which);
// - the device Aftermath booted is still booted after the app quits, or its helper outlives it;
// - the device shows in `xcrun simctl list` (the owner's default set).
//
// Evidence holds counts, states and a decoded PNG only.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { type Launched } from "./helpers/launch";
import { descendantsOf, expectProbeHidden } from "./helpers/packaged";
import { annexB, decodeToPng, p12, pictureStats, simulatorOnscreen, sleep, windowCensus } from "./helpers/phase12";
import { createSimSet, destroySimSet, DeviceRpc, DeviceStream, type Opened, ownerSimStates, type SimSet, until } from "./helpers/phase12-app";
import { isolationEnv, launchPackaged } from "./helpers/phase12-packaged";
import { type AppRoot, createPackagedRoot, defaultSetUdids, destroyRoot, expectedDefault, setDevices, simulatorAppRunning } from "./helpers/phase12-sim-set";
import { PROBE_APP } from "./helpers/target";

const { evidence, record, writeReport, artifactDir } = p12;

const HELPER = "aftermath-device-helper";
const OPEN_IOS_MS = 300_000;
const TEST_MS = 900_000;
const UI_MS = 15_000;
const REAP_MS = 30_000;
/** The stream's access units before decoding (the screen animates between two apps). */
const MIN_UNITS = 30;
/** A decoded picture with real content: luma spread well above a flat fill. */
const MIN_STDDEV = 8;
const FIXTURE_NAME = "aftermath-e2e-pkg-private";

// One test, in the device lane (one device test at a time): serial changes nothing here.
test.describe.configure({ mode: "serial" });

let root: AppRoot | null = null;
let decoy: SimSet | null = null;
let app: Launched | null = null;
let rpc: DeviceRpc | null = null;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test.afterAll(async () => {
  rpc?.close();
  await app?.cleanup().catch(() => undefined);
  if (root !== null) destroyRoot(root);
  if (decoy !== null) destroySimSet(decoy);
  writeReport();
});

test.afterEach(async ({}, info) => {
  record(info.title, info.status ?? "unknown", info.duration);
});

test("sim-set-packaged-ios", async () => {
  test.setTimeout(TEST_MS);
  const simulatorApp = simulatorAppRunning();
  const ownerBefore = ownerSimStates();
  const censusBefore = windowCensus();
  root = createPackagedRoot();
  decoy = createSimSet(1);
  const traps = join(root.root, "traps");
  mkdirSync(traps, { recursive: true });
  const auditTrap = join(traps, "device-audit.tsv");
  app = await launchPackaged({ ...isolationEnv(root.root), AFTERMATH_TEST_DEVICE_SET: decoy.set, AFTERMATH_TEST_DEVICE_AUDIT: auditTrap }, root.home, { target: "packaged" });
  rpc = await DeviceRpc.open(app.page);
  const serverPid = (await rpc.ok<{ pid: number }>("GetAppInfo", {})).pid;
  const hidden = await expectProbeHidden(app);

  // Its own set, made at boot and empty; the decoy (dev switch) is not used.
  expect(existsSync(root.set), "the packaged server made <dataDir>/simulators").toBe(true);
  expect((await rpc.ok<{ ios: { udid: string }[] }>("ListDevices", {})).ios, "no iOS device listed (not the default set, not the decoy)").toEqual([]);

  // New simulator, as the picker does it: the default choice.
  const want = expectedDefault();
  const options = await rpc.ok<{ defaultChoice: { runtime: string; deviceType: string } | null }>("ListSimulatorOptions", {}, 60_000);
  expect(options.defaultChoice).toEqual({ runtime: want.runtime, deviceType: want.deviceType });
  const made = await rpc.ok<{ udid: string; name: string; state: string }>("CreateSimulator", { ...options.defaultChoice!, name: FIXTURE_NAME }, 120_000);
  expect(setDevices(root.set).map((d) => d.udid), "created in the packaged app's set").toEqual([made.udid]);

  // Open: booted headless in its set and streamed by the shipped helper with `--set`.
  const opened = await rpc.ok<Opened>("OpenDevice", { platform: "ios", id: made.udid, chatKey: "packaged-ios-private" }, OPEN_IOS_MS);
  const stream = await DeviceStream.open(rpc.serverUrl, opened.stream);
  expect(stream.status, "the stream socket opened").toBeNull();
  const simctl = (...args: string[]) => execFileSync("/usr/bin/xcrun", ["simctl", "--set", root!.set, ...args], { timeout: 60_000, stdio: "ignore" });
  simctl("launch", made.udid, "com.apple.Preferences");
  await sleep(1_500);
  simctl("launch", "--terminate-running-process", made.udid, "com.apple.MobileAddressBook");
  await until(() => stream.units.length >= MIN_UNITS && stream.avc.length > 0, UI_MS * 2, "the packaged stream's access units");
  const config = stream.controls.find((c) => c.type === "config") as { avcC?: string } | undefined;
  expect(config, "the stream's codec config").toBeDefined();
  const h264 = join(root.root, "packaged.h264");
  writeFileSync(h264, annexB(Buffer.from(String(config!.avcC), "base64"), stream.avc));
  mkdirSync(artifactDir, { recursive: true });
  const png = join(artifactDir, "sim-set-packaged-ios--decoded.png");
  const decoded = decodeToPng(h264, png);
  expect(decoded, "pictures decoded from the packaged stream").toBeGreaterThan(0);
  expect(pictureStats(png).stddev, "a real picture, not a flat fill").toBeGreaterThan(MIN_STDDEV);
  const units = stream.units.length;
  stream.close();

  const helperPath = join(PROBE_APP, "Contents/Resources", HELPER);
  const helpers = descendantsOf(serverPid).filter((r) => r.command.includes(HELPER));
  expect(helpers.map((r) => r.command), "the shipped helper streams it, in Aftermath's set").toEqual([`${helperPath} --udid ${made.udid} --set ${root.set}`]);
  expect(setDevices(root.set)[0]?.state, "booted in Aftermath's set").toBe("booted");
  const listed = defaultSetUdids();
  expect(listed.json, "not in the default set").not.toContain(made.udid);
  expect(listed.text.includes(made.udid), "not in `xcrun simctl list`").toBe(false);
  const census = windowCensus(helpers[0]!.pid);
  expect(census.helper?.onscreen ?? 0, "the helper has no on-screen window").toBe(0);
  // The window proof needs Simulator.app running (it watches the default set only): without it,
  // no window could appear either way, so the assertion is skipped and the run says so.
  const windowProof = simulatorApp && simulatorAppRunning();
  if (windowProof) expect(simulatorOnscreen(census), "no Simulator.app window appeared").toBeLessThanOrEqual(simulatorOnscreen(censusBefore));
  else test.info().annotations.push({ type: "not-proven", description: "Simulator.app was not running: the no-window assertion was skipped (start Simulator.app and run again to prove it)" });
  expect(existsSync(auditTrap), "the dev-only audit is inert when packaged").toBe(false);
  expect(setDevices(decoy.set).every((d) => d.state === "shutdown"), "the decoy set is untouched").toBe(true);

  // Quit: the helper ends, the simulator the app booted shuts down.
  rpc.close();
  rpc = null;
  await app.cleanup();
  app = null;
  await until(() => helpers.every((r) => !alive(r.pid)), REAP_MS, "the helper to end with the app");
  await until(() => setDevices(root!.set)[0]?.state === "shutdown", REAP_MS * 4, "the simulator the app booted to shut down");
  const ownerAfter = ownerSimStates();
  // The owner's default set by state, not count: a change is allowed only where another session's
  // own simulator moved (never the device this run made, which is not in the default set at all).
  const changed = Object.keys({ ...ownerBefore, ...ownerAfter }).filter((k) => ownerBefore[k] !== ownerAfter[k]);
  expect(changed, "this run's device never appears in the default set").not.toContain(made.udid);
  // Fix round 2 (M5): nothing in the owner's default set changed state during the run.
  expect(changed, "the owner's default set is unchanged (by state)").toEqual([]);
  const sim = spawnSync("/usr/bin/pgrep", ["-x", "Simulator"], { encoding: "utf8" }).stdout.trim() !== "";
  evidence("sim-set-packaged-ios", {
    simulatorAppRunning: { atStart: simulatorApp, atEnd: sim },
    simulatorAppOnscreen: { before: simulatorOnscreen(censusBefore), whileStreaming: simulatorOnscreen(census) },
    simulatorWindowAppeared: simulatorOnscreen(census) > simulatorOnscreen(censusBefore),
    windowProof: windowProof ? "proven (Simulator.app running)" : "not proven (Simulator.app not running)",
    hidden,
    set: "<HOME>/Library/Application Support/Aftermath/simulators",
    units,
    decodedPictures: decoded,
    picture: png.split("/").pop(),
    helper: { path: "<probe>/Contents/Resources/aftermath-device-helper", args: ["--udid", "<created>", "--set", "<aftermath set>"] },
    inDefaultSet: false,
    devTestSetHonoured: false,
    ownerDefaultSet: { before: Object.keys(ownerBefore).length, after: Object.keys(ownerAfter).length, stateChangesElsewhere: changed.length },
    afterQuit: { helper: "gone", simulator: "shutdown" },
  });
});
