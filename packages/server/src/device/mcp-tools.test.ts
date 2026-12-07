import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DEVICE_SANDBOXED_BUILD_COPY, DeviceInUse, type DeviceList, DeviceUnavailable } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterAll, describe, expect, test } from "vite-plus/test";
import type { DeviceManager } from "./device-service.js";
import { deviceLaneHolder, type LaneHolder } from "./lane-lock.js";
import { DEVICE_TOOL_COPY, type DeviceToolsTurn, deviceToolsProvider } from "./mcp-tools.js";

/*
 * Card 2026-12-08: the owner's chats get the device panel tools (device_list, device_boot,
 * device_open) with the browser tools' caller rules; the panel's list is the only source of devices;
 * an e2e device lane holding the simulators is never fought.
 */

const LIST: DeviceList = {
  ios: [
    { udid: "AAAA-1111", name: "iPhone 17 Pro", runtime: "iOS 26.1", state: "shutdown" },
    { udid: "BBBB-2222", name: "iPhone 17 Pro", runtime: "iOS 26.0", state: "booted" },
  ],
  android: [{ avd: "Pixel_9", name: "Pixel 9", api: 35, state: "running", keyboard: true }],
};

const OWNER: DeviceToolsTurn = { threadId: "t1", roots: [], sandboxed: false, caller: "local", cardTurn: false, unattended: false };

/** A device manager that knows `LIST`: `hasDevice` for the chats in `withDevice`; `open` recorded or failing with `openError`. */
const fakeDevices = (o: { withDevice?: string[]; openError?: unknown; holders?: Record<string, string> } = {}) => {
  const opened: { platform: string; id: string; chatKey: string }[] = [];
  const devices = {
    list: async () => LIST,
    hasDevice: (chatKey: string) => (o.withDevice ?? []).includes(chatKey),
    holderOf: (_p: string, id: string) => o.holders?.[id],
    toolTarget: async () => ({ kind: "none" as const }),
    ownedBy: () => true,
    open: async (platform: string, id: string, chatKey: string) => {
      if (o.openError !== undefined) throw o.openError;
      opened.push({ platform, id, chatKey });
      return { deviceSessionId: "s1", screen: { width: 1, height: 1, scale: 1 }, stream: "", buttons: [] };
    },
  };
  return { devices: devices as unknown as DeviceManager, opened };
};

const staging = mkdtempSync(join(tmpdir(), "device-tools-test-"));
afterAll(() => rmSync(staging, { recursive: true, force: true }));

const serversFor = (devices: DeviceManager, turn: DeviceToolsTurn = OWNER, o: { enabled?: boolean; lane?: LaneHolder | null } = {}) =>
  deviceToolsProvider({ devices, enabled: () => o.enabled ?? true, stagingDir: join(staging, "s"), laneHolder: () => o.lane ?? null })(turn);

const names = (servers: ReturnType<typeof serversFor>): string[] => servers.flatMap((s) => s.tools.map((t) => t.name));

const call = (servers: ReturnType<typeof serversFor>, name: string, input: Record<string, unknown> = {}) => {
  const tool = servers[0]?.tools.find((t) => t.name === name);
  if (tool === undefined) throw new Error(`no ${name}`);
  return Effect.runPromise(tool.call(input));
};

describe("who gets the device tools", () => {
  test("an owner chat: listed with the panel tools, with or without a device open", () => {
    const { devices } = fakeDevices();
    const servers = serversFor(devices);
    expect(servers.map((s) => s.name)).toEqual(["aftermath-device"]);
    expect(names(servers)).toEqual(expect.arrayContaining(["device_list", "device_boot", "device_open", "device_install_app", "device_launch_app", "device_open_url", "device_screenshot", "device_tap", "device_type"]));
    expect(names(serversFor(devices, { ...OWNER, caller: "remote-owner" }))).toContain("device_open");
  });
  test("absent in a scheduled run, for a remote grantee, and with the setting off", () => {
    const { devices } = fakeDevices();
    expect(serversFor(devices, { ...OWNER, unattended: true })).toEqual([]);
    expect(serversFor(devices, { ...OWNER, caller: "remote-non-owner" })).toEqual([]);
    expect(serversFor(devices, OWNER, { enabled: false })).toEqual([]);
  });
  test("a card turn: only while its chat owns a device, and never the panel tools", () => {
    expect(serversFor(fakeDevices().devices, { ...OWNER, cardTurn: true })).toEqual([]);
    const card = names(serversFor(fakeDevices({ withDevice: ["t1"] }).devices, { ...OWNER, cardTurn: true }));
    expect(card).toContain("device_screenshot");
    for (const n of ["device_list", "device_boot", "device_open"]) expect(card).not.toContain(n);
    // A scheduled run with a device open keeps today's tools, still without the panel tools.
    expect(names(serversFor(fakeDevices({ withDevice: ["t1"] }).devices, { ...OWNER, unattended: true }))).not.toContain("device_open");
  });
});

describe("the panel tools", () => {
  test("device_list names the panel's devices, their state and holder, and what is never used", async () => {
    const { devices } = fakeDevices({ holders: { Pixel_9: "t1", "BBBB-2222": "other" } });
    const r = await call(serversFor(devices), "device_list");
    expect(r.isError).toBe(false);
    expect(r.text).toContain("- iPhone 17 Pro · iOS 26.1 · shutdown · id AAAA-1111");
    expect(r.text).toContain("- iPhone 17 Pro · iOS 26.0 · booted · open in another chat · id BBBB-2222");
    expect(r.text).toContain("- Pixel 9 · API 35 · running · open in this chat · id Pixel_9");
    expect(r.text).toContain("Xcode's default set");
  });
  test("device_open of an unlisted device is refused with the list; nothing is opened", async () => {
    const { devices, opened } = fakeDevices();
    const r = await call(serversFor(devices), "device_open", { device: "iPhone 15 Pro" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`"iPhone 15 Pro" is not a device the Device panel lists`);
    expect(r.text).toContain("id AAAA-1111");
    // An ambiguous name (two "iPhone 17 Pro") is not a pick either.
    expect((await call(serversFor(devices), "device_open", { device: "iPhone 17 Pro" })).isError).toBe(true);
    expect(opened).toEqual([]);
  });
  test("device_open opens a listed device for the calling chat (by id, or by a unique name)", async () => {
    const { devices, opened } = fakeDevices();
    const r = await call(serversFor(devices), "device_open", { device: "aaaa-1111" });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/^Booted and opened iPhone 17 Pro \(iOS 26\.1\) in this chat's Device tab, in front/);
    const boot = await call(serversFor(devices), "device_boot", { device: "Pixel 9" });
    expect(boot.text).toMatch(/^Opened Pixel 9 \(Android Pixel_9\) in this chat's Device tab:/);
    expect(opened).toEqual([
      { platform: "ios", id: "AAAA-1111", chatKey: "t1" },
      { platform: "android", id: "Pixel_9", chatKey: "t1" },
    ]);
  });
  test("a device another chat holds, or one that fails to start, is refused in words", async () => {
    const inUse = new DeviceInUse({ reason: "in-use", chatKey: "t2", title: "Other chat", deviceSessionId: "s9" });
    const r = await call(serversFor(fakeDevices({ openError: inUse }).devices), "device_open", { device: "Pixel_9" });
    expect(r).toEqual({ isError: true, text: DEVICE_TOOL_COPY.inUse("Other chat") });
    const failed = await call(serversFor(fakeDevices({ openError: new DeviceUnavailable({ reason: "boot-failed" }) }).devices), "device_open", { device: "Pixel_9" });
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain("did not start");
  });
  test("while the e2e device lane holds the simulators: nothing boots, installs or launches", async () => {
    const { devices, opened } = fakeDevices();
    const lane = { pid: 4242, since: "2026-12-08T10:00:00.000Z" };
    const servers = serversFor(devices, OWNER, { lane });
    const r = await call(servers, "device_open", { device: "Pixel_9" });
    expect(r).toEqual({ isError: true, text: DEVICE_TOOL_COPY.lane(lane) });
    expect(r.text).toContain("pid 4242");
    expect(opened).toEqual([]);
    // device_list still answers, and says so.
    expect((await call(servers, "device_list")).text).toContain(DEVICE_TOOL_COPY.lane(lane));
  });
  test("with no device open, the acting tools say how to open one", async () => {
    const r = await call(serversFor(fakeDevices().devices), "device_launch_app", { app: "com.example.App" });
    expect(r).toEqual({ isError: true, text: DEVICE_TOOL_COPY.none });
    expect(r.text).toContain("device_open");
  });
});

describe("device_install_app from an Xcode project", () => {
  test("a sandboxed chat never gets a build", async () => {
    const target = {
      sessionId: "s1",
      platform: "ios",
      deviceId: "AAAA-1111",
      screen: { width: 1, height: 1, scale: 1 },
      orientation: "portrait",
      buttons: [],
      simSet: "/x",
      android: null,
      helper: null,
    };
    const { devices } = fakeDevices();
    (devices as unknown as { toolTarget: () => Promise<unknown> }).toolTarget = async () => target;
    const r = await call(serversFor(devices, { ...OWNER, sandboxed: true }), "device_install_app", { project: "/p/App.xcodeproj", scheme: "App" });
    expect(r).toEqual({ isError: true, text: DEVICE_SANDBOXED_BUILD_COPY });
  });
});

describe("the device lane's lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-lock-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "owner.json");
  /** No ancestors beyond this process (`ps` is not asked). */
  const noParents = () => null;

  test("no lock, a dead owner, or this process's own lane: free", () => {
    expect(deviceLaneHolder(join(dir, "missing.json"), noParents)).toBeNull();
    writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, since: "x" }));
    expect(deviceLaneHolder(file, noParents)).toBeNull();
    writeFileSync(file, JSON.stringify({ pid: process.pid, since: "x" }));
    expect(deviceLaneHolder(file, noParents), "the lane that launched this app is the test itself").toBeNull();
  });
  test("a live process that is not an ancestor holds it", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      await new Promise((r) => child.once("spawn", r));
      writeFileSync(file, JSON.stringify({ pid: child.pid, since: "2026-12-08T10:00:00.000Z" }));
      expect(deviceLaneHolder(file, noParents)).toEqual({ pid: child.pid, since: "2026-12-08T10:00:00.000Z" });
    } finally {
      child.kill();
    }
  });
});
