import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { DeviceManager, type DeviceOpener, simslimSource, visibleDeviceList } from "./device-service.js";
import { setXcrun } from "./discovery.js";
import {
  findSimslim,
  LightweightPrefs,
  parseMeasure,
  SIMSLIM_KEEP,
  simslimOffArgs,
  simslimOnArgs,
  simslimOverride,
  slimPersistsBeforeBoot,
} from "./simslim.js";

/*
 * Card 2026-12-11: Lightweight mode through simslim, on a stand-in simctl set and a fake `simslim`
 * (every call logged). The real simulator path is checked by hand.
 */

const dirs: string[] = [];
afterEach(() => {
  setXcrun(undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "simslim-"));
  dirs.push(dir);
  return dir;
};

test("the args: Aftermath's set, the kept daemons, before boot or on the running boot", () => {
  expect(SIMSLIM_KEEP).toEqual(["com.apple.apsd", "com.apple.swcd", "com.apple.searchd", "com.apple.storekitd"]);
  const on = simslimOnArgs("/data/simulators", "U1", "pre-boot");
  expect(on.slice(0, 2)).toEqual(["--set", "/data/simulators"]);
  expect(on).toContain("on");
  expect(on[on.indexOf("--keep") + 1]).toBe("com.apple.apsd,com.apple.swcd,com.apple.searchd,com.apple.storekitd");
  expect(on.at(-1)).toBe("--preserve-boot-state");
  expect(simslimOnArgs("/s", "U1", "no-reboot").at(-1)).toBe("--no-reboot");
  const off = simslimOffArgs("/s", "U1");
  expect(off.slice(0, 2)).toEqual(["--set", "/s"]);
  expect(off.slice(-3)).toEqual(["off", "U1", "--preserve-boot-state"]);
});

test("a profile written before boot persists from iOS 18.5", () => {
  expect(slimPersistsBeforeBoot("iOS 26.5")).toBe(true);
  expect(slimPersistsBeforeBoot("iOS 18.5")).toBe(true);
  expect(slimPersistsBeforeBoot("iOS 18.4")).toBe(false);
  expect(slimPersistsBeforeBoot("iOS 17.0")).toBe(false);
  expect(slimPersistsBeforeBoot("iOS 19")).toBe(true);
  expect(slimPersistsBeforeBoot("")).toBe(false);
});

test("measure's footprint is read from its line", () => {
  expect(parseMeasure("iPhone 17: 70 processes, 912.4 MB memory footprint (phys_footprint)\n")).toBe("912.4 MB");
  expect(parseMeasure("nothing here")).toBeNull();
});

test("simslim is found on PATH or in the extra dirs; not installed is null", () => {
  const dir = tempDir();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  expect(findSimslim({ PATH: bin }, [])).toBeNull();
  const brew = join(dir, "brew-simslim");
  writeFileSync(brew, "#!/bin/sh\n", { mode: 0o755 });
  expect(findSimslim({ PATH: bin }, [brew])).toBe(brew);
  writeFileSync(join(bin, "simslim"), "#!/bin/sh\n", { mode: 0o755 });
  expect(findSimslim({ PATH: bin }, [brew])).toBe(join(bin, "simslim"));
  // Not executable: not it.
  chmodSync(join(bin, "simslim"), 0o644);
  expect(findSimslim({ PATH: bin }, [])).toBeNull();
});

test("which simslim runs: the e2e switch, none under the e2e test set, else the host's", () => {
  expect(simslimSource({ testSimslim: "none" })()).toBeNull();
  expect(simslimSource({ testSimslim: "none", testDeviceSet: "/s" })()).toBeNull();
  expect(simslimSource({ testSimslim: "/fake/simslim", testDeviceSet: "/s" })()).toBe("/fake/simslim");
  expect(simslimSource({ testDeviceSet: "/s" })()).toBeNull();
});

test("the e2e switch: a fake or none in dev; an e2e launch without it gets none; packaged ignores it", () => {
  expect(simslimOverride("dev", { AFTERMATH_TEST_SIMSLIM: "/fake/simslim" })).toBe("/fake/simslim");
  expect(simslimOverride("dev", { AFTERMATH_TEST_SIMSLIM: "none" })).toBe("none");
  expect(simslimOverride("dev", { AFTERMATH_TEST_SIMSLIM: "relative/simslim" })).toBeUndefined();
  expect(simslimOverride("dev", {})).toBeUndefined();
  // Every app the e2e launcher starts: no host simslim unless a spec passes a fake.
  expect(simslimOverride("dev", { AFTERMATH_E2E_HIDDEN: "1" })).toBe("none");
  expect(simslimOverride("dev", { AFTERMATH_E2E_HIDDEN: "1", AFTERMATH_TEST_SIMSLIM: "/fake/simslim" })).toBe("/fake/simslim");
  expect(simslimOverride("packaged", { AFTERMATH_TEST_SIMSLIM: "/fake/simslim" })).toBeUndefined();
  expect(simslimOverride("packaged", { AFTERMATH_TEST_SIMSLIM: "/fake/simslim", AFTERMATH_E2E_HIDDEN: "1" })).toBe("none");
});

test("the choices persist per simulator", () => {
  const file = join(tempDir(), "simslim.json");
  const prefs = new LightweightPrefs(file);
  prefs.set("U1", { on: true, applied: true });
  prefs.set("U2", { on: false, applied: false });
  prefs.delete("U2");
  const again = new LightweightPrefs(file);
  expect(again.get("U1")).toEqual({ on: true, applied: true });
  expect(again.get("U2")).toBeUndefined();
});

/**
 * A stand-in set with one shut-down simulator of `runtime`, a stand-in helper, and a fake simslim
 * (`fail`: exits 1; a `--preserve-boot-state` run leaves a failed boot up when `leaveUp`).
 */
const standIn = (
  opts: {
    runtime?: string;
    fail?: boolean;
    /** Only `off` exits 1. */
    failOff?: boolean;
    /** `on`/`off` wait for this file to exist before exiting (a long run). */
    gate?: boolean;
    leaveUp?: boolean;
    hang?: boolean;
    installed?: boolean;
    card?: boolean;
  } = {},
) => {
  const dir = tempDir();
  const set = join(dir, "set");
  const calls = join(dir, "calls.log");
  const slimCalls = join(dir, "simslim.log");
  const state = join(dir, "state");
  /** Whether the boot marker existed each time simslim ran (`on`/`off`). */
  const markerSeen = join(dir, "marker-seen.log");
  writeFileSync(markerSeen, "");
  writeFileSync(calls, "");
  writeFileSync(slimCalls, "");
  writeFileSync(state, "Shutdown");
  mkdirSync(join(dir, "markers"));
  const runtimeKey = `com.apple.CoreSimulator.SimRuntime.iOS-${(opts.runtime ?? "26.5").replace(".", "-")}`;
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
  process.stdout.write(JSON.stringify({ devices: { ${JSON.stringify(runtimeKey)}: [{ udid: "U1", name: "Sim", state: s, isAvailable: true }] } }));
} else if (verb === "boot") fs.writeFileSync(${JSON.stringify(state)}, "Booted");
else if (verb === "shutdown") fs.writeFileSync(${JSON.stringify(state)}, "Shutdown");
process.exit(0);
`,
    { mode: 0o755 },
  );
  const simslim = join(dir, "simslim");
  writeFileSync(
    simslim,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(slimCalls)}, args.join(" ") + "\\n");
if (!args.includes("measure")) fs.appendFileSync(${JSON.stringify(markerSeen)}, String(fs.existsSync(${JSON.stringify(join(dir, "markers", "U1.booted"))})) + "\\n");
if (args.includes("measure")) { process.stdout.write("Sim: 70 processes, 912 MB memory footprint (phys_footprint)\\n"); process.exit(0); }
${opts.leaveUp === true ? `if (args.includes("--preserve-boot-state")) fs.writeFileSync(${JSON.stringify(state)}, "Booted");` : ""}
${opts.hang === true ? "setInterval(() => undefined, 1000); return;" : ""}
const finish = () => {
  if (${opts.fail === true} || (${opts.failOff === true} && args.includes("off"))) { process.stderr.write("simslim: boom\\n"); process.exit(1); }
  process.exit(0);
};
if (${opts.gate === true}) { const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(join(dir, "gate"))})) { clearInterval(t); finish(); } }, 20); return; }
finish();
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
  const prefsFile = join(dir, "simslim.json");
  const manager = new DeviceManager({
    paths: { sdk: null, avdHome: join(dir, "avd"), discoveryDir: join(dir, "discovery"), simSet: set },
    record: { add: () => undefined, remove: () => undefined, flush: () => Promise.resolve() },
    titleOf: () => Promise.resolve("t"),
    markerDir: join(dir, "markers"),
    androidKeyHome: join(dir, "android"),
    simReapEveryMs: null,
    helperOverride: helper,
    simslim: () => (opts.installed === false ? null : simslim),
    simslimPrefsFile: prefsFile,
    isCardChat: (chatKey) => Promise.resolve(opts.card === true && chatKey.startsWith("card-")),
  });
  const slimLines = (): string[] => readFileSync(slimCalls, "utf8").split("\n").filter((l) => l !== "");
  const simctlLines = (): string[] => readFileSync(calls, "utf8").split("\n").filter((l) => l !== "");
  const open = (chatKey: string, opener: DeviceOpener = "panel") => manager.open("ios", "U1", chatKey, undefined, false, opener);
  const markerLines = (): string[] => readFileSync(markerSeen, "utf8").split("\n").filter((l) => l !== "");
  /** Lets a `gate` run finish. */
  const openGate = () => writeFileSync(join(dir, "gate"), "");
  return { set, manager, slimLines, simctlLines, open, prefsFile, markerLines, openGate };
};

/**
 * Waits for `check` (it gives up quietly: the assertion after it says what was missing). Every
 * stand-in is a fresh node process, slow to start on a loaded runner: 15 s, not 5 (the Test stage
 * repeats this file).
 */
const until = async (check: () => boolean): Promise<void> => {
  const deadline = Date.now() + 15_000;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
};

test("an agent's boot slims the simulator before boot, in Aftermath's set, and remembers it", async () => {
  const { set, manager, slimLines, simctlLines, open, prefsFile, markerLines } = standIn();
  try {
    await open("thread-1", "agent");
    // Review finding 2: simslim ran with the boot marker in place (its shutdown guard armed), and
    // the guard was cancelled after, not run: no shutdown before Aftermath's own boot.
    expect(markerLines()).toEqual(["true"]);
    const lines = simctlLines();
    expect(lines.slice(0, lines.indexOf(`simctl --set ${set} boot U1`)).filter((l) => l.includes(" shutdown "))).toEqual([]);
    const [first] = slimLines();
    expect(first).toBe(`--set ${set} --boot-timeout 4m on U1 --keep ${SIMSLIM_KEEP.join(",")} --preserve-boot-state`);
    // simslim ran before Aftermath's own boot.
    expect(simctlLines().some((l) => l === `simctl --set ${set} boot U1`)).toBe(true);
    await until(() => slimLines().some((l) => l.includes(" measure U1")));
    expect(slimLines()[1]).toBe(`--set ${set} measure U1`);
    for (const line of slimLines()) expect(line.startsWith(`--set ${set} `)).toBe(true);
    await until(() => (manager as unknown as { measured: Map<string, string> }).measured.has("U1"));
    const listed = await manager.list();
    expect(listed.simslim).toBe(true);
    expect(listed.ios[0]).toMatchObject({ udid: "U1", lightweight: true, memory: "912 MB" });
    expect(listed.ios[0]?.lightweightFailed).toBeUndefined();
    expect(JSON.parse(readFileSync(prefsFile, "utf8"))).toEqual({ U1: { on: true, applied: true } });
  } finally {
    await manager.stop();
  }
}, 30_000);

test("the owner's own open defaults to stock; a card chat's to Lightweight", async () => {
  const owner = standIn({ card: true });
  try {
    await owner.open("thread-1");
    expect(owner.slimLines()).toEqual([]);
    expect((await owner.manager.list()).ios[0]).toMatchObject({ lightweight: false });
  } finally {
    await owner.manager.stop();
  }
  const card = standIn({ card: true });
  try {
    await card.open("card-thread");
    expect(card.slimLines()[0]).toContain(" on U1 ");
  } finally {
    await card.manager.stop();
  }
}, 30_000);

test("turning it off runs simslim off before the next boot", async () => {
  const { set, manager, slimLines, open, prefsFile } = standIn();
  try {
    await open("thread-1", "agent");
    // Turned off while it runs: nothing happens to the running simulator.
    await manager.setLightweight("U1", false);
    expect(slimLines().filter((l) => l.includes(" off "))).toEqual([]);
    expect(JSON.parse(readFileSync(prefsFile, "utf8"))).toEqual({ U1: { on: false, applied: true } });
    // The run ends (its simulator is shut down), and the next open boots it again.
    expect(manager.releaseChat("thread-1")).toBe(1);
    let down = false;
    await until(() => {
      void manager.list().then((l) => (down = l.ios[0]?.state === "shutdown"));
      return down;
    });
    await open("thread-2");
    expect(slimLines().filter((l) => l.includes(" off "))).toEqual([`--set ${set} --boot-timeout 4m off U1 --preserve-boot-state`]);
    expect(JSON.parse(readFileSync(prefsFile, "utf8"))).toEqual({ U1: { on: false, applied: false } });
    expect((await manager.list()).ios[0]).toMatchObject({ lightweight: false });
  } finally {
    await manager.stop();
  }
}, 30_000);

test("a simslim failure never blocks the boot: it boots stock and the row shows a notice", async () => {
  const { set, manager, simctlLines, open } = standIn({ fail: true, leaveUp: true });
  try {
    await open("thread-1", "agent");
    // simslim left it up: Aftermath shut it down, then booted it itself (under its guard).
    const lines = simctlLines();
    const down = lines.indexOf(`simctl --set ${set} shutdown U1`);
    const boot = lines.indexOf(`simctl --set ${set} boot U1`);
    expect(down).toBeGreaterThanOrEqual(0);
    expect(boot).toBeGreaterThan(down);
    const listed = await manager.list();
    expect(listed.ios[0]).toMatchObject({ lightweight: true, lightweightFailed: true });
    expect(listed.ios[0]?.memory).toBeUndefined();
  } finally {
    await manager.stop();
  }
}, 30_000);

test("the switch flipped off during a long simslim run stays off (follow-up finding)", async () => {
  const { manager, slimLines, open, prefsFile, openGate } = standIn({ gate: true });
  const opening = open("thread-1", "agent");
  try {
    await until(() => slimLines().some((l) => l.includes(" on U1 ")));
    await manager.setLightweight("U1", false);
    openGate();
    await opening;
    // simslim did write the profile (applied), but the owner's choice is kept: off at the next boot.
    expect(JSON.parse(readFileSync(prefsFile, "utf8"))).toEqual({ U1: { on: false, applied: true } });
    expect((await manager.list()).ios[0]).toMatchObject({ lightweight: false });
  } finally {
    openGate();
    await opening.catch(() => undefined);
    await manager.stop();
  }
}, 30_000);

test("a failed `simslim off` says it booted lightweight still, not normally (follow-up finding)", async () => {
  const { manager, slimLines, open, prefsFile } = standIn({ failOff: true });
  try {
    await open("thread-1", "agent");
    await manager.setLightweight("U1", false);
    expect(manager.releaseChat("thread-1")).toBe(1);
    let down = false;
    await until(() => {
      void manager.list().then((l) => (down = l.ios[0]?.state === "shutdown"));
      return down;
    });
    await open("thread-2");
    expect(slimLines().filter((l) => l.includes(" off "))).toHaveLength(1);
    // The profile stays written: still applied, and the row says so.
    expect(JSON.parse(readFileSync(prefsFile, "utf8"))).toEqual({ U1: { on: false, applied: true } });
    const row = (await manager.list()).ios[0];
    expect(row).toMatchObject({ lightweight: false, lightweightOffFailed: true });
    expect(row?.lightweightFailed).toBeUndefined();
  } finally {
    await manager.stop();
  }
}, 30_000);

test("an older runtime is slimmed after boot, for that boot only", async () => {
  const { set, manager, slimLines, simctlLines, open } = standIn({ runtime: "18.4" });
  try {
    await open("thread-1", "agent");
    expect(slimLines()[0]).toBe(`--set ${set} --boot-timeout 4m on U1 --keep ${SIMSLIM_KEEP.join(",")} --no-reboot`);
    expect(simctlLines().includes(`simctl --set ${set} boot U1`)).toBe(true);
  } finally {
    await manager.stop();
  }
}, 30_000);

test("ListDevices' filtered list keeps the simslim flag (review finding 1)", async () => {
  const all = {
    ios: [
      { udid: "U1", name: "A", runtime: "iOS 26.5", state: "booted" as const, lightweight: true },
      { udid: "U2", name: "B", runtime: "iOS 26.5", state: "shutdown" as const },
    ],
    android: [],
    simslim: true,
  };
  const seen = await Effect.runPromise(visibleDeviceList(all, (_platform, id) => Effect.succeed(id !== "U2")));
  expect(seen).toEqual({ ios: [all.ios[0]], android: [], simslim: true });
  const notInstalled = await Effect.runPromise(visibleDeviceList({ ...all, simslim: false }, () => Effect.succeed(true)));
  expect(notInstalled.simslim).toBe(false);
});

test("a server that dies while simslim has the simulator up shuts it down (the guard runs)", async () => {
  // A simslim that hangs with the simulator booted, as a long `--preserve-boot-state` run does.
  const { set, manager, simctlLines } = standIn({ leaveUp: true, hang: true });
  const opening = manager.open("ios", "U1", "thread-1", undefined, false, "agent").catch(() => undefined);
  try {
    await until(() => simctlLines().length > 0 && existsSync(join(set, "..", "markers", "U1.booted")));
    expect(existsSync(join(set, "..", "markers", "U1.booted"))).toBe(true);
  } finally {
    // The server's stop releases the simslim run's guard (as a server gone closes its stdin).
    await manager.stop();
    await until(() => simctlLines().includes(`simctl --set ${set} shutdown U1`));
    expect(simctlLines()).toContain(`simctl --set ${set} shutdown U1`);
    await opening;
  }
}, 30_000);

test("not installed: nothing runs and the feature is hidden", async () => {
  const { manager, slimLines, open, prefsFile } = standIn({ installed: false });
  try {
    await open("thread-1", "agent");
    expect(slimLines()).toEqual([]);
    const listed = await manager.list();
    expect(listed.simslim).toBe(false);
    expect(listed.ios[0]?.lightweight).toBeUndefined();
    await expect(manager.setLightweight("U1", true)).rejects.toMatchObject({ reason: "invalid" });
    expect(existsSync(prefsFile)).toBe(false);
  } finally {
    await manager.stop();
  }
}, 30_000);
