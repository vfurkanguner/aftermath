import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { DeviceManager } from "./device-service.js";
import { setXcrun } from "./discovery.js";
import { SIM_IDLE_MS, sessionIdle, type SimView, simsToShutDown } from "./sim-reaper.js";

/*
 * Hotfix 2026-12-09 (owner): every finished test closes everything it started, simulators
 * included. A simulator of Aftermath's set that nothing owns for `SIM_IDLE_MS` is shut down; one a
 * live session owns, or one that is down, is never touched; nothing outside Aftermath's set ever is.
 */

const dirs: string[] = [];
afterEach(() => {
  setXcrun(undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sim = (over: Partial<SimView> = {}): SimView => ({ key: "ios:U1", udid: "U1", up: true, tracked: false, owned: false, ...over });

test("an up, unowned simulator is shut down once it has been so for the idle time", () => {
  const since = new Map<string, number>();
  expect(simsToShutDown([sim()], since, 0)).toEqual([]);
  expect(simsToShutDown([sim()], since, SIM_IDLE_MS - 1)).toEqual([]);
  expect(simsToShutDown([sim()], since, SIM_IDLE_MS).map((s) => s.udid)).toEqual(["U1"]);
  // Its clock starts again after.
  expect(since.has("ios:U1")).toBe(false);
});

test("an owned or down simulator restarts its clock; a deleted one is forgotten", () => {
  const since = new Map<string, number>();
  simsToShutDown([sim()], since, 0);
  // Owned for a moment (a run opened it again): the idle time counts from scratch.
  expect(simsToShutDown([sim({ owned: true })], since, SIM_IDLE_MS / 2)).toEqual([]);
  expect(simsToShutDown([sim()], since, SIM_IDLE_MS)).toEqual([]);
  expect(simsToShutDown([sim()], since, SIM_IDLE_MS * 2 - 1)).toEqual([]);
  expect(simsToShutDown([sim()], since, SIM_IDLE_MS * 2).map((s) => s.udid)).toEqual(["U1"]);
  simsToShutDown([sim({ up: false })], since, 0);
  expect(since.size).toBe(0);
  simsToShutDown([sim()], since, 0);
  simsToShutDown([], since, 1);
  expect(since.size).toBe(0);
});

test("a session is idle only with no live turn, no tab watching and no use for the idle time", () => {
  const s = { live: false, watched: false, lastActive: 0 };
  expect(sessionIdle(s, SIM_IDLE_MS)).toBe(true);
  expect(sessionIdle({ ...s, lastActive: 1 }, SIM_IDLE_MS)).toBe(false);
  expect(sessionIdle({ ...s, watched: true }, SIM_IDLE_MS * 10)).toBe(false);
  // Review round 2: a live turn (a 12-minute build without a device tool) keeps its device.
  expect(sessionIdle({ ...s, live: true }, SIM_IDLE_MS * 10)).toBe(false);
});

test("the device service shuts down an idle booted simulator of its own set, and only that", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sim-reaper-"));
  dirs.push(dir);
  const set = join(dir, "set");
  const calls = join(dir, "calls.log");
  writeFileSync(calls, "");
  const devices = {
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
        { udid: "U1", name: "Idle", state: "Booted", isAvailable: true },
        { udid: "U2", name: "Down", state: "Shutdown", isAvailable: true },
      ],
    },
  };
  writeFileSync(join(dir, "devices.json"), JSON.stringify(devices));
  // A stand-in `xcrun`: every call is logged; `list` answers the set above.
  const xcrun = join(dir, "xcrun");
  writeFileSync(
    xcrun,
    `#!/bin/sh\necho "$*" >> '${calls}'\nif [ "$4" = list ]; then cat '${join(dir, "devices.json")}'; fi\nexit 0\n`,
  );
  chmodSync(xcrun, 0o755);
  setXcrun(xcrun);
  const manager = new DeviceManager({
    paths: { sdk: null, avdHome: join(dir, "avd"), discoveryDir: join(dir, "discovery"), simSet: set },
    record: { add: () => undefined, remove: () => undefined, flush: () => Promise.resolve() },
    titleOf: () => Promise.resolve("t"),
    markerDir: join(dir, "markers"),
    androidKeyHome: join(dir, "android"),
    simReapEveryMs: null,
  });
  try {
    const t0 = Date.now();
    expect(await manager.reapIdle(t0)).toBe(0);
    expect(await manager.reapIdle(t0 + SIM_IDLE_MS - 1)).toBe(0);
    expect(await manager.reapIdle(t0 + SIM_IDLE_MS)).toBe(1);
    const lines = readFileSync(calls, "utf8").trim().split("\n");
    // Every call names Aftermath's set; the only shutdown is the idle booted one.
    for (const line of lines) expect(line.startsWith(`simctl --set ${set} `)).toBe(true);
    expect(lines.filter((l) => l.includes(" shutdown "))).toEqual([`simctl --set ${set} shutdown U1`]);
    // Review round 3: an ended test run of a chat that holds nothing releases nothing; a chat with
    // a live turn is never released.
    expect(manager.releaseChat("thread-without-device")).toBe(0);
    manager.setChatLive(() => true);
    expect(manager.releaseChat("thread-without-device")).toBe(0);
  } finally {
    await manager.stop();
  }
});
