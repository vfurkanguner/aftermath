import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/**
 * A stand-in simctl set with one shut-down simulator (`boot` boots it, `shutdown` shuts it down,
 * every call logged) and a stand-in device helper (probe, hello, exits at stdin EOF).
 */
const standIn = () => {
  const dir = mkdtempSync(join(tmpdir(), "sim-release-"));
  dirs.push(dir);
  const set = join(dir, "set");
  const calls = join(dir, "calls.log");
  const state = join(dir, "state");
  writeFileSync(calls, "");
  writeFileSync(state, "Shutdown");
  mkdirSync(join(dir, "markers"));
  const xcrun = join(dir, "xcrun");
  writeFileSync(
    xcrun,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n");
const verb = args[3];
if (verb === "list") {
  const s = fs.readFileSync(${JSON.stringify(state)}, "utf8");
  process.stdout.write(JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [{ udid: "U1", name: "Sim", state: s, isAvailable: true }] } }));
} else if (verb === "boot") fs.writeFileSync(${JSON.stringify(state)}, "Booted");
else if (verb === "shutdown") fs.writeFileSync(${JSON.stringify(state)}, "Shutdown");
process.exit(0);
`,
    { mode: 0o755 },
  );
  const helper = join(dir, "device-helper");
  writeFileSync(
    helper,
    `#!${process.execPath}
if (process.argv.includes("--probe")) {
  process.stdout.write(JSON.stringify({ ok: true, xcodePath: "stand-in", simulatorKitPath: "stand-in" }) + "\\n");
  process.exit(0);
}
const body = Buffer.from(JSON.stringify({ type: "hello", xcode: "stand-in", screen: { w: 10, h: 20, scale: 1 }, input: true, orientation: "portrait" }));
const head = Buffer.alloc(5); head.writeUInt32BE(body.length + 1, 0); head[4] = 1;
process.stdout.write(Buffer.concat([head, body]));
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  setXcrun(xcrun);
  const manager = new DeviceManager({
    paths: { sdk: null, avdHome: join(dir, "avd"), discoveryDir: join(dir, "discovery"), simSet: set },
    record: { add: () => undefined, remove: () => undefined, flush: () => Promise.resolve() },
    titleOf: () => Promise.resolve("t"),
    markerDir: join(dir, "markers"),
    androidKeyHome: join(dir, "android"),
    simReapEveryMs: null,
    helperOverride: helper,
  });
  const shutdowns = () =>
    readFileSync(calls, "utf8")
      .split("\n")
      .filter((l) => l.includes(" shutdown "));
  const shutDown = async () => {
    const deadline = Date.now() + 10_000;
    while (shutdowns().length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    return shutdowns();
  };
  return { set, manager, shutdowns, shutDown };
};

test("a test run's end shuts down the simulator Aftermath booted for that chat's session", async () => {
  // Follow-ups batch 4: the guard test the hotfix card asked for (item 5), on a real session.
  const { set, manager, shutdowns, shutDown } = standIn();
  try {
    await manager.open("ios", "U1", "thread-1");
    // Another chat's run ending touches nothing.
    expect(manager.releaseChat("thread-2")).toBe(0);
    expect(shutdowns()).toEqual([]);
    expect(manager.releaseChat("thread-1")).toBe(1);
    expect(await shutDown()).toEqual([`simctl --set ${set} shutdown U1`]);
  } finally {
    await manager.stop();
  }
}, 30_000);

test("a run that ends while its chat's turn settles releases the simulator once the turn is over", async () => {
  const { set, manager, shutdowns, shutDown } = standIn();
  let live = true;
  manager.setChatLive(() => live);
  try {
    await manager.open("ios", "U1", "thread-1");
    // The run leaves memory with its test turn still settling (a stop with the interrupt in flight).
    expect(manager.releaseChat("thread-1")).toBe(0);
    expect(manager.releasePending("thread-1")).toBe(true);
    expect(manager.retryPendingReleases()).toBe(0);
    expect(shutdowns()).toEqual([]);
    live = false;
    expect(manager.retryPendingReleases()).toBe(1);
    expect(manager.releasePending("thread-1")).toBe(false);
    expect(await shutDown()).toEqual([`simctl --set ${set} shutdown U1`]);
  } finally {
    await manager.stop();
  }
}, 30_000);

test("a deferred release is dropped when the chat opens its device again, or past the idle time", async () => {
  const { manager } = standIn();
  manager.setChatLive(() => true);
  try {
    await manager.open("ios", "U1", "thread-1");
    expect(manager.releaseChat("thread-1")).toBe(0);
    expect(manager.releasePending("thread-1")).toBe(true);
    // The owner's turn in the card's chat claims the device anew.
    await manager.open("ios", "U1", "thread-1");
    expect(manager.releasePending("thread-1")).toBe(false);
    expect(manager.releaseChat("thread-1")).toBe(0);
    expect(manager.retryPendingReleases(Date.now() + SIM_IDLE_MS)).toBe(0);
    expect(manager.releasePending("thread-1")).toBe(false);
    // A chat that holds no device defers nothing.
    expect(manager.releaseChat("thread-without-device")).toBe(0);
    expect(manager.releasePending("thread-without-device")).toBe(false);
  } finally {
    await manager.stop();
  }
}, 30_000);
