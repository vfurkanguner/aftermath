import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, sep } from "node:path";
import {
  DEVICE_REF_PARAM,
  DEVICE_SANDBOXED_BUILD_COPY,
  DEVICE_SERVER_NAME,
  withSideRevealParam,
  DEVICE_TOOL_SCREEN_MAX,
  type DeviceButton,
  DeviceInUse,
  type DeviceInputEvent,
  type DeviceList,
  DeviceUnavailable,
  type ListedDevice,
  listedDevices,
  resolveListedDevice,
  type TurnTool,
  type TurnToolParam,
  type TurnToolResult,
  type TurnToolServer,
} from "@aftermath/contracts";
import { Cause, Effect } from "effect";
import { ADB_COPY, AdbCommandFailed, AdbUnavailable, shellQuote } from "./adb.js";
import { type AndroidDeviceHandle as AndroidHandle, DeviceActionUnsupported } from "./android-session.js";
import type { DeviceManager, NoToolTarget, ToolTarget } from "./device-service.js";
import { run, simctlArgs, xcrun } from "./discovery.js";
import type { TurnCaller } from "../chat/chat-service.js";
import { TEMP_WRITE_DIRS } from "../sandbox/policy.js";
import { takeApprovedInstall } from "./install-approvals.js";
import { deviceLaneHolder, type LaneHolder } from "./lane-lock.js";
import { redactHostPaths } from "./redact.js";

/*
 * Claude's device tools (plan 2026-11-30-device-panel, Task 4): the in-process MCP server
 * `aftermath-device`, attached to a turn only while "Let Claude use the device" is on.
 *
 * Every call resolves its device from the calling turn's chat (`chatKey` = the turn's thread id),
 * never from an argument: the newest device session that chat owns right now. A chat whose device
 * was closed, shut down or taken over by another chat gets a tool error saying so (Review Focus 4),
 * never another device. Ownership is checked again right before the action.
 *
 * Coordinates are the pixels of `device_screenshot`'s picture: the device's screen in pixels,
 * scaled so its longest side is at most `DEVICE_TOOL_SCREEN_MAX` (portrait). The tools convert them
 * to the device's input units (iOS points, Android pixels).
 */

const SIPS = "/usr/bin/sips";
const SIPS_MS = 15_000;
const SIMCTL_MS = 30_000;
/** How long a finger stays down for a tap. */
const TAP_HOLD_MS = 60;
const SWIPE_DEFAULT_MS = 300;
const SWIPE_MIN_MS = 50;
const SWIPE_MAX_MS = 5_000;
const SWIPE_STEP_MS = 16;
/** The device service takes at most this much text per key event. */
const KEY_TEXT_MAX = 1024;
const TYPE_TEXT_MAX = 4096;
const SHELL_MS = 20_000;
const UI_DUMP_MS = 20_000;
const UI_DUMP_ATTEMPTS = 4;
const READ_BACK_ATTEMPTS = 3;
/** The read before typing: one dump (fix round 3). */
const PRE_READ_ATTEMPTS = 1;
const UI_DUMP_RETRY_MS = 1_000;
const UI_TREE_MAX_LINES = 600;
const URL_MAX = 4096;
const PNG_SIGNATURE_BYTES = 8;
const PNG_WIDTH_OFFSET = 16;
const PNG_HEIGHT_OFFSET = 20;

const IOS_BUNDLE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
/** A first install copies the bundle into the simulator; an .apk is streamed to the emulator. */
const INSTALL_MS = 180_000;
const PLUTIL = "/usr/bin/plutil";
const PATH_MAX_CHARS = 4096;
/** Every project's Xcode builds: never an install source (fix round 2), whatever the roots say. */
const OUTSIDE_ROOTS =
  "That build is outside this chat's folders (its folder, its project and worktrees, or a temp dir). Build into this chat's folder (xcodebuild -derivedDataPath ./build) and install from there.";
const DERIVED_DATA = "Library/Developer/Xcode/DerivedData";
/** Absolute paths in a tool's stderr, replaced before the agent sees it (`redact.ts`). */
const redact = redactHostPaths;

/** An Xcode build for the simulator: a cold build of a real app takes minutes. */
const XCODE_BUILD_MS = 20 * 60_000;
const XCODE_PROJECT = /\.(xcodeproj|xcworkspace)$/;
const XCODE_SCHEME = /^[A-Za-z0-9 _.+-]{1,128}$/;
const BUILD_CONFIGURATION = "Debug";
const BUILD_DIR_HASH_CHARS = 16;
const ERROR_LINE_MAX = 300;
const BUILD_ERROR_LINES = 5;

/** What the Device panel lists, said in every owner-chat tool's description (card 2026-12-08). */
const PANEL_SCOPE =
  "The Device panel lists Aftermath's own iOS simulators (its private simulator set: every installed iOS runtime, made with New simulator in the Device tab) and the Android emulators (AVDs) of the AVD home. Simulators of Xcode's default set (Simulator.app, plain xcrun simctl) are not listed and never used: do not boot, install or open apps with simctl or Simulator.app yourself.";

/** Why `DeviceManager.open` failed, as the agent reads it. */
const OPEN_COPY: Record<DeviceUnavailable["reason"], string> = {
  "unsupported-xcode": "The Device panel does not support this Xcode version yet.",
  "foreign-emulator": "An emulator Aftermath did not start runs this AVD. Ask the owner to quit it, then open it again.",
  "not-found": "That device is gone. List again with device_list.",
  "boot-failed": "The device did not start. Try again, or ask the owner to check it in the Device tab.",
  "helper-missing": "This Aftermath build has no device helper: the Device panel cannot show simulators.",
  "sdk-missing": "The Android SDK was not found.",
  busy: "The device is starting or stopping. Try again in a moment.",
  cancelled: "The owner cancelled the boot in the Device tab.",
  "server-stopping": "Aftermath is quitting.",
  "owner-only": "Only the owner can start this device.",
};

/** Tool copy (fixed text; the E2E checks it). */
export const DEVICE_TOOL_COPY = {
  none: "This chat has no device open. Open one with device_list and device_open, or the owner opens one in this chat's Device tab (side panel).",
  notListed: (ref: string, list: string) => `"${ref.slice(0, 200)}" is not a device the Device panel lists, so Aftermath does not use it. ${list}`,
  inUse: (title: string) =>
    `That device is open in another chat ("${title}"). Aftermath never takes it from there; the owner can Take over in this chat's Device tab.`,
  lane: (h: LaneHolder) =>
    `An e2e test run (pid ${h.pid}${h.since === null ? "" : `, since ${h.since}`}) is using the simulators now (its device lane). Aftermath does not boot, open, build, install, launch, open a URL or send taps, swipes, keys or text while it runs, so it never disturbs the test; try again once it has ended.`,
  taken: (title: string) =>
    `This chat's device is now in use by "${title}". Only that chat's tools reach it; the owner can take it back with Take over in this chat's Device tab.`,
  ended: "This chat's device is no longer open (it was closed or shut down). The owner can open it again in this chat's Device tab.",
  off: "The owner turned off Let Claude use the device: the device tools do nothing now.",
  iosTree: "device_ui_tree works on Android only. On iOS, use device_screenshot.",
  failed: "The device did not answer. Try again.",
} as const;

const log = (line: string): void => console.error(`[server] ${line}`);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A refusal: the text is the tool error the agent sees. */
class Refused extends Error {}

const ok = (text: string): TurnToolResult => ({ text, isError: false });
const refused = (text: string): TurnToolResult => ({ text, isError: true });

/** The device's screen in pixels, portrait. */
const pixelsOf = (t: ToolTarget): { width: number; height: number } =>
  t.platform === "ios"
    ? { width: Math.round(t.screen.width * t.screen.scale), height: Math.round(t.screen.height * t.screen.scale) }
    : { width: t.screen.width, height: t.screen.height };

/**
 * A size fitted so its longest side is at most `DEVICE_TOOL_SCREEN_MAX`: the width is scaled and
 * the height follows from it, as the Android emulator derives a screenshot's height (measured:
 * 1080 × 2340 asked at 738 × 1600 comes back 738 × 1599), so the size asked for is the size given.
 */
const fit = (width: number, height: number): { width: number; height: number } => {
  const f = Math.min(1, DEVICE_TOOL_SCREEN_MAX / Math.max(width, height));
  const w = Math.max(1, Math.round(width * f));
  return { width: w, height: Math.max(1, Math.min(DEVICE_TOOL_SCREEN_MAX, Math.round((w * height) / width))) };
};

const sideways = (orientation: string): boolean => orientation.startsWith("landscape");

/** The tools' coordinate space (the screenshot's pixels), turned with the device. */
const toolSpace = (t: ToolTarget) => {
  const px = pixelsOf(t);
  const portrait = fit(px.width, px.height);
  return sideways(t.orientation) ? { width: portrait.height, height: portrait.width } : portrait;
};

/**
 * The one rotation mapper (review M3). Screenshots are the natural (portrait) screen turned some
 * quarter turns counter-clockwise; touches always take the natural frame.
 * - Android, measured on the emulator: `landscape-left` shows the portrait top along the picture's
 *   left edge, so its picture is turned `TURNS[o]` counter-clockwise.
 * - iOS: the framebuffer never turns; the tool turns it clockwise by `TURNS[o]` to show the UI
 *   upright (Task 3's `TURN_OF`), which is `4 - TURNS[o]` counter-clockwise.
 */
const TURNS: Record<string, number> = { portrait: 0, "landscape-left": 1, "portrait-upside-down": 2, "landscape-right": 3 };
const QUARTER_DEGREES = 90;
const pictureTurns = (platform: "ios" | "android", orientation: string): number => {
  const turns = TURNS[orientation] ?? 0;
  return platform === "ios" ? (4 - turns) % 4 : turns;
};

/** A point of a frame turned `k` quarter turns (counter-clockwise) from the natural `w × h` one, in natural coordinates. */
const toNatural = (k: number, x: number, y: number, w: number, h: number): { x: number; y: number } => {
  switch (((k % 4) + 4) % 4) {
    case 1:
      return { x: w - y, y: x };
    case 2:
      return { x: w - x, y: h - y };
    case 3:
      return { x: y, y: h - x };
    default:
      return { x, y };
  }
};
/** The inverse: a natural point in a frame turned `k` quarter turns. */
const fromNatural = (k: number, x: number, y: number, w: number, h: number): { x: number; y: number } => {
  switch (((k % 4) + 4) % 4) {
    case 1:
      return { x: y, y: w - x };
    case 2:
      return { x: w - x, y: h - y };
    case 3:
      return { x: h - y, y: x };
    default:
      return { x, y };
  }
};

const pngSize = (png: Buffer): { width: number; height: number } | null =>
  png.length > PNG_HEIGHT_OFFSET + 4 && png.readUInt32BE(0) === 0x89504e47
    ? { width: png.readUInt32BE(PNG_WIDTH_OFFSET), height: png.readUInt32BE(PNG_HEIGHT_OFFSET) }
    : null;

const execFileOk = (file: string, args: ReadonlyArray<string>, timeout: number): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout }, (error) => (error === null ? resolve() : reject(error)));
  });

const num = (input: Readonly<Record<string, unknown>>, name: string, required = true): number | undefined => {
  const raw = input[name];
  if (raw === undefined || raw === "") {
    if (required) throw new Refused(`${name} is required.`);
    return undefined;
  }
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) throw new Refused(`${name} must be a number.`);
  return n;
};

const str = (input: Readonly<Record<string, unknown>>, name: string): string => {
  const raw = input[name];
  if (typeof raw !== "string" || raw === "") throw new Refused(`${name} is required.`);
  return raw;
};

const chars = (n: number): string => `${n} character${n === 1 ? "" : "s"}`;
/** Said only when the field was read back and holds the text. */
const typed = (text: string): string => `Typed ${chars(text.length)}`;
/** Said when the keys went out but nothing could confirm they arrived (fix round 2: never "Typed"). */
const sent = (text: string): string => `Sent ${chars(text.length)}`;

const whyNot = (t: NoToolTarget): string =>
  t.kind === "none" ? DEVICE_TOOL_COPY.none : t.kind === "taken" ? DEVICE_TOOL_COPY.taken(t.title) : DEVICE_TOOL_COPY.ended;

export interface DeviceToolsOptions {
  readonly devices: DeviceManager;
  /** "Let Claude use the device", read on every turn start and every call. */
  readonly enabled: () => boolean;
  /**
   * Fix round 2: where a build is copied before it is installed, so the install reads exactly what
   * was checked. Under the data dir, which a sandboxed turn cannot write (R9-1).
   */
  readonly stagingDir: string;
  /** Where `device_install_app` builds an Xcode project (one DerivedData per project). Default: under the temp dir. */
  readonly buildsDir?: string;
  /** The e2e device lane's live holder, or null (a test seam; default `deviceLaneHolder`). */
  readonly laneHolder?: () => LaneHolder | null;
}

/** The turn the tools are made for (`TurnToolsProvider`'s input). */
export interface DeviceToolsTurn {
  readonly threadId: string;
  /** The chat's folders: its cwd, its project root and that project's worktrees. */
  readonly roots: ReadonlyArray<string>;
  /** The turn runs sandboxed: its installs were asked, and must match what the owner approved. */
  readonly sandboxed: boolean;
  readonly caller: TurnCaller;
  /** A card's thread (implement, review or test run). */
  readonly cardTurn: boolean;
  /** An unattended scheduled chat. */
  readonly unattended: boolean;
}

/**
 * Who gets `aftermath-device` (fix round 2, ruling c): the owner's own turns, from this Mac or the
 * owner's remote Mac; never a turn another paired account started. Task 12 widens this hook
 * (a non-owner's turn on a device session opened from its own chats).
 */
export const deviceToolsAllowedFor = (caller: TurnCaller): boolean => caller !== "remote-non-owner";

/**
 * The owner's own chat (card 2026-12-08), with the browser tools' caller rules: from this Mac or
 * the owner's remote Mac, never a card turn, an unattended scheduled run or a remote grantee.
 * Only these get the panel tools (`device_list`, `device_boot`, `device_open`), and get
 * `aftermath-device` whether or not a device is open yet.
 */
export const ownerChatDeviceTools = (turn: Pick<DeviceToolsTurn, "caller" | "cardTurn" | "unattended">): boolean =>
  deviceToolsAllowedFor(turn.caller) && !turn.cardTurn && !turn.unattended;

/**
 * The provider the chat service asks at each turn start, while the setting is on:
 * - an owner chat: always `aftermath-device`, with the panel tools (card 2026-12-08);
 * - any other turn the caller rule allows (a card turn): only while the chat owns an open device
 *   (plan Task 4; fix round 3: a card turn without one gets no device server at all), without the
 *   panel tools.
 * A device closed, shut down or taken over during the turn is refused per call with copy saying so;
 * never another device.
 */
export const deviceToolsProvider = (opts: DeviceToolsOptions) => {
  // Fix round 3: copies a crash left mid-install are swept once, at the server's start.
  rmSync(opts.stagingDir, { recursive: true, force: true });
  return (turn: DeviceToolsTurn): ReadonlyArray<TurnToolServer> => {
    if (!opts.enabled() || !deviceToolsAllowedFor(turn.caller)) return [];
    const owner = ownerChatDeviceTools(turn);
    return owner || opts.devices.hasDevice(turn.threadId) ? [deviceToolServer(opts, turn, owner)] : [];
  };
};

/** Fix round 3: any symlink inside a copied build (a leaf swapped in, or a link out of the bundle) refuses it. */
const hasSymlink = async (path: string): Promise<boolean> => {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return true;
  if (!info.isDirectory()) return false;
  for (const entry of await readdir(path)) if (await hasSymlink(join(path, entry))) return true;
  return false;
};

/** `path` is at or under `root` (both real paths). */
const under = (root: string, path: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** Real paths of the roots that resolve (one that does not exist allows nothing). */
const realRoots = (roots: ReadonlyArray<string>): string[] =>
  roots.flatMap((r) => {
    try {
      return [realpathSync(r)];
    } catch {
      return [];
    }
  });

/** One listed device, as `device_list` and the refusals name it. */
const deviceLine = (d: ListedDevice, holder: string | undefined, chatKey: string): string => {
  const detail = d.platform === "ios" ? d.device.runtime : d.device.api > 0 ? `API ${d.device.api}` : "Android";
  const state = d.platform === "ios" ? d.device.state.replace("-", " ") : d.device.state;
  const where = holder === undefined ? "" : holder === chatKey ? " · open in this chat" : " · open in another chat";
  return `- ${d.name} · ${detail} · ${state}${where} · id ${d.id}`;
};

/** The Device panel's list as text: the only devices the tools use (card 2026-12-08). */
export const deviceListText = (list: DeviceList, holderOf: (d: ListedDevice) => string | undefined, chatKey: string): string => {
  const all = listedDevices(list);
  const ios = all.filter((d) => d.platform === "ios");
  const android = all.filter((d) => d.platform === "android");
  return [
    "Devices in Aftermath's Device panel (the only ones the device tools use; pass an id to device_open):",
    "iOS simulators (Aftermath's own simulator set, every installed iOS runtime):",
    ...(ios.length === 0 ? ["- none: ask the owner to add one with New simulator in the Device tab."] : ios.map((d) => deviceLine(d, holderOf(d), chatKey))),
    "Android emulators (AVDs):",
    ...(android.length === 0 ? ["- none"] : android.map((d) => deviceLine(d, holderOf(d), chatKey))),
    "Simulators of Xcode's default set (Simulator.app, plain xcrun simctl) are not listed and are never used.",
  ].join("\n");
};

const deviceToolServer = (opts: DeviceToolsOptions, turn: DeviceToolsTurn, ownerChat: boolean): TurnToolServer => {
  const chatKey = turn.threadId;
  const { devices } = opts;
  const laneHolder = opts.laneHolder ?? (() => deviceLaneHolder());

  /**
   * Card 2026-12-08: nothing that boots, builds, installs, launches or acts on a device (a URL, a
   * tap, a swipe, keys, text) while the e2e device lane runs. A device a chat opened before the lane
   * started may not be the test's, but a deep link launches an app and input lands somewhere: the
   * lane's run is never disturbed. Reading (screenshot, UI tree, list) stays allowed.
   */
  const laneFree = (): void => {
    const holder = laneHolder();
    if (holder !== null) throw new Refused(DEVICE_TOOL_COPY.lane(holder));
  };
  const holderOf = (d: ListedDevice): string | undefined => devices.holderOf(d.platform, d.id);

  const list = async (): Promise<TurnToolResult> => {
    const listed = await devices.list();
    const holder = laneHolder();
    const text = deviceListText(listed, holderOf, chatKey);
    return ok(holder === null ? text : `${text}\n${DEVICE_TOOL_COPY.lane(holder)}`);
  };

  /**
   * `device_open` / `device_boot`: the listed device `device` names, opened (booted when needed) as
   * this chat's device, exactly as the owner's pick in the Device tab would. Never one the panel
   * does not list, never one another chat holds. The web gives the chat's Device tab the session
   * once the result is in (`device-auto-open.ts`): `device_open` brings it to the front.
   */
  const openListed = async (input: Readonly<Record<string, unknown>>, front: boolean): Promise<TurnToolResult> => {
    const ref = str(input, DEVICE_REF_PARAM);
    const listed = await devices.list();
    const d = resolveListedDevice(listed, ref);
    if (d === null) throw new Refused(DEVICE_TOOL_COPY.notListed(ref, deviceListText(listed, holderOf, chatKey)));
    const label = `${d.name} (${d.platform === "ios" ? d.device.runtime : `Android ${d.device.avd}`})`;
    const current = await devices.toolTarget(chatKey);
    const already = !("kind" in current) && current.platform === d.platform && current.deviceId === d.id;
    const shown = front ? "in this chat's Device tab, in front" : "in this chat's Device tab";
    const next = "device_install_app, device_launch_app, device_open_url, device_screenshot, device_tap and device_type act on it now.";
    if (already) return ok(`${label} is already this chat's device; it shows ${shown}. ${next}`);
    laneFree();
    const running = d.platform === "ios" ? d.device.state === "booted" : d.device.state === "running";
    try {
      // Card 2026-12-11: an agent's boot defaults its simulator to Lightweight mode.
      await devices.open(d.platform, d.id, chatKey, undefined, false, "agent");
    } catch (error) {
      if (error instanceof DeviceInUse) throw new Refused(DEVICE_TOOL_COPY.inUse(error.title));
      if (error instanceof DeviceUnavailable) throw new Refused(OPEN_COPY[error.reason]);
      throw error;
    }
    return ok(`${running ? "Opened" : "Booted and opened"} ${label} ${shown}: the owner sees it live. ${next}`);
  };

  /** The chat's device now, or a refusal. */
  const target = async (): Promise<ToolTarget> => {
    const t = await devices.toolTarget(chatKey);
    if ("kind" in t) throw new Refused(whyNot(t));
    return t;
  };
  /**
   * The chat's device for a tool that ACTS on it (taps, keys, launches): refused while Android shows
   * its "Allow USB debugging?" prompt for another adb (Task 5), so a tap can never answer it.
   */
  const actTarget = async (): Promise<ToolTarget> => {
    const t = await target();
    if (t.android !== null && (await t.android.otherAdbPrompt())) throw new Refused(ADB_COPY.otherPrompt);
    return t;
  };
  /** Right before acting: the device is still this chat's. */
  const stillOwned = (t: ToolTarget): void => {
    if (!devices.ownedBy(t.sessionId, chatKey)) throw new Refused(DEVICE_TOOL_COPY.ended);
  };

  /** Sends one event, unchecked (a gesture checks ownership once, before it starts). */
  const push = async (t: ToolTarget, event: DeviceInputEvent): Promise<void> => {
    if (t.android !== null) {
      await t.android.apply(event);
      return;
    }
    await devices.input(t.sessionId, event);
  };
  const send = async (t: ToolTarget, event: DeviceInputEvent): Promise<void> => {
    stillOwned(t);
    await push(t, event);
  };

  /** Tool space → input units (portrait), clamped to the screen. */
  const toInput = (t: ToolTarget, x: number, y: number): { x: number; y: number } => {
    const space = toolSpace(t);
    const share = toNatural(pictureTurns(t.platform, t.orientation), x / space.width, y / space.height, 1, 1);
    const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));
    return { x: clamp(share.x * t.screen.width, t.screen.width - 1), y: clamp(share.y * t.screen.height, t.screen.height - 1) };
  };
  const checkPoint = (t: ToolTarget, x: number, y: number): void => {
    const space = toolSpace(t);
    if (x < 0 || y < 0 || x >= space.width || y >= space.height) {
      throw new Refused(`(${x}, ${y}) is outside the screen: x 0–${space.width - 1}, y 0–${space.height - 1} (device_screenshot's pixels).`);
    }
  };

  const screenshot = async (): Promise<TurnToolResult> => {
    const t = await target();
    const space = toolSpace(t);
    stillOwned(t);
    let png: Buffer;
    if (t.android !== null) {
      png = await t.android.screenshot(space.width, space.height);
    } else {
      // iOS: simctl's own screenshot (a still PNG of the framebuffer), scaled by sips.
      const dir = await mkdtemp(join(tmpdir(), "aftermath-device-shot-"));
      try {
        const file = join(dir, "screen.png");
        const shot = await run(xcrun(), simctlArgs(t.simSet, ["io", t.deviceId, "screenshot", "--type=png", file]), SIMCTL_MS);
        if (!shot.ok) throw new Error("simctl screenshot failed");
        let raw = pngSize(await readFile(file));
        // The simulator's framebuffer never turns (a turned UI is drawn sideways into it): it is
        // turned clockwise by the orientation's quarter turns to show the UI upright, as the
        // Device tab draws it (Task 3, measured by device-input-mapping).
        const turns = TURNS[t.orientation] ?? 0;
        if (raw !== null && turns !== 0 && raw.width < raw.height) {
          await execFileOk(SIPS, ["-r", String(turns * QUARTER_DEGREES), file], SIPS_MS);
          raw = pngSize(await readFile(file));
        }
        const size = raw === null ? space : fit(raw.width, raw.height);
        if (raw === null || raw.width !== size.width || raw.height !== size.height) {
          await execFileOk(SIPS, ["-z", String(size.height), String(size.width), file], SIPS_MS);
        }
        png = await readFile(file);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const size = pngSize(png) ?? space;
    if (png.length < PNG_SIGNATURE_BYTES) throw new Error("no picture");
    return {
      text: `The ${t.platform === "ios" ? "iOS simulator" : "Android emulator"}'s screen, ${size.width}×${size.height} pixels. device_tap and device_swipe take coordinates in these pixels.`,
      isError: false,
      image: { data: png.toString("base64"), mimeType: "image/png" },
    };
  };

  const tap = async (input: Readonly<Record<string, unknown>>): Promise<TurnToolResult> => {
    const t = await actTarget();
    laneFree();
    const x = num(input, "x")!;
    const y = num(input, "y")!;
    checkPoint(t, x, y);
    const p = toInput(t, x, y);
    // Review M2: ownership is checked once; a gesture that started always lifts its finger, even
    // if another chat takes the device over meanwhile.
    stillOwned(t);
    await push(t, { type: "touch", phase: "down", x: p.x, y: p.y });
    try {
      await sleep(TAP_HOLD_MS);
    } finally {
      await push(t, { type: "touch", phase: "up", x: p.x, y: p.y });
    }
    return ok(`Tapped (${x}, ${y}).`);
  };

  const swipe = async (input: Readonly<Record<string, unknown>>): Promise<TurnToolResult> => {
    const t = await actTarget();
    laneFree();
    const fromX = num(input, "fromX")!;
    const fromY = num(input, "fromY")!;
    const toX = num(input, "toX")!;
    const toY = num(input, "toY")!;
    checkPoint(t, fromX, fromY);
    checkPoint(t, toX, toY);
    const duration = Math.max(SWIPE_MIN_MS, Math.min(SWIPE_MAX_MS, num(input, "durationMs", false) ?? SWIPE_DEFAULT_MS));
    const steps = Math.max(2, Math.round(duration / SWIPE_STEP_MS));
    const a = toInput(t, fromX, fromY);
    const b = toInput(t, toX, toY);
    stillOwned(t);
    await push(t, { type: "touch", phase: "down", x: a.x, y: a.y });
    let last = a;
    try {
      for (let i = 1; i <= steps; i += 1) {
        await sleep(duration / steps);
        last = { x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps };
        await push(t, { type: "touch", phase: "move", x: last.x, y: last.y });
      }
    } finally {
      await push(t, { type: "touch", phase: "up", x: last.x, y: last.y });
    }
    return ok(`Swiped from (${fromX}, ${fromY}) to (${toX}, ${toY}).`);
  };

  const type = async (input: Readonly<Record<string, unknown>>): Promise<TurnToolResult> => {
    const t = await actTarget();
    laneFree();
    const text = str(input, "text");
    if (text.length > TYPE_TEXT_MAX) throw new Refused(`text is longer than ${TYPE_TEXT_MAX} characters.`);
    if (t.android !== null && t.android.hasAdb() && !text.includes("\n")) return typeVerified(t, t.android, text);
    for (let i = 0; i < text.length; i += KEY_TEXT_MAX) {
      const part = text.slice(i, i + KEY_TEXT_MAX);
      if (t.android !== null) {
        stillOwned(t);
        await t.android.typeText(part);
      } else await send(t, { type: "key", text: part });
    }
    return ok(`${sent(text)}; ${t.android === null ? "an iOS field" : "the field"} cannot be read back to check them.`);
  };

  /** One uiautomator dump (retried while no window is found); refused when none comes. */
  const dump = async (android: AndroidHandle, attempts = UI_DUMP_ATTEMPTS): Promise<string> => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      // A dump that ran and failed (no idle window yet) is tried again; a reply without its exit
      // status (the connection closed early) is not: it propagates.
      const xml = await android.shell("uiautomator dump /dev/tty", UI_DUMP_MS).then(
        (out) => out.toString("utf8"),
        (error: unknown) => {
          if (error instanceof AdbCommandFailed) return "";
          throw error;
        },
      );
      if (xml.includes("<hierarchy")) return xml;
      if (attempt < attempts - 1) await sleep(UI_DUMP_RETRY_MS);
    }
    throw new Refused("uiautomator found no window on the screen. Try again in a moment.");
  };
  /**
   * The focused field after typing, or null when uiautomator cannot tell. One dump; another only
   * when that dump itself failed (uiautomator gives no tree while the screen is still changing, as
   * a search list updating under the typed text: run f1and), up to `READ_BACK_ATTEMPTS`.
   */
  const readBack = async (android: AndroidHandle, attempts = READ_BACK_ATTEMPTS): Promise<FocusedField | null> => {
    const xml = await dump(android, attempts).catch(() => null);
    return xml === null ? null : focusedField(xml);
  };

  /**
   * Android typing, checked where it can be (review I4, M1; fix round 2): the focused field is read
   * before the keys and after them (one uiautomator dump each).
   * - No focused field uiautomator can see afterwards (custom views, WebViews, games, a screen that
   *   never idles): the keys were sent, and the result says they could not be checked.
   * - The same field shows the same text before and after: nothing arrived. Said so, never "Typed".
   * - The field ends with the text: done.
   * - The field holds exactly a tail of the text: an app still settling its field dropped the first
   *   keys (measured on Settings' search: "allpaper"). The cursor at its end is moved to its start
   *   (never past it), the lost head is typed there, and the field is read back once more.
   * - The field is EMPTY: the head is typed again only when the dump before proves it is the same
   *   field that had focus then. Otherwise focus may have moved on (a field that advances when
   *   full: card, OTP and date segments), so nothing is typed again and the result says so.
   * - Anything else is an error naming what the field shows; nothing is typed again.
   * A password field cannot be read back and is not checked.
   */
  const typeVerified = async (t: ToolTarget, android: AndroidHandle, text: string): Promise<TurnToolResult> => {
    stillOwned(t);
    // One dump only (fix round 3): a screen that never idles must not hold the keys back for long.
    const before = await readBack(android, PRE_READ_ATTEMPTS);
    stillOwned(t);
    await android.typeText(text);
    let field = await readBack(android);
    if (field === null) {
      log("device_type: no focused field could be read back");
      return ok(`${sent(text)}; no text field could be read back to check them.`);
    }
    if (field.password) return ok(`${sent(text)} into a password field (not read back).`);
    const sameField = before !== null && before.identity === field.identity;
    if (sameField && before.text === field.text) {
      throw new Refused(`The focused field shows "${field.text}" before and after typing: the keys did not arrive. Check device_screenshot before typing again.`);
    }
    if (field.text.endsWith(text)) {
      // Unread before typing, the field may have held the text already: no "Typed" claim then.
      if (before === null) return ok(`${sent(text)}; the field now shows "${field.text}" (it could not be read before typing, so it may have held that already).`);
      return ok(`${typed(text)}; the field now shows "${field.text}".`);
    }
    const got = field.text;
    if (got.length >= text.length || !text.endsWith(got)) {
      throw new Refused(`After typing, the focused field shows "${got}"; it should end with "${text}".`);
    }
    if (got === "" && !sameField) {
      log("device_type: the focused field is empty afterwards and may not be the one typed into");
      return ok(`${sent(text)}, but the focused field is empty afterwards and may not be the field they went to (focus can move on by itself); they were not typed again.`);
    }
    const missing = text.slice(0, text.length - got.length);
    stillOwned(t);
    if (got.length > 0) await android.shell(`input keyevent ${Array(got.length).fill("KEYCODE_DPAD_LEFT").join(" ")}`, SHELL_MS);
    await android.typeText(missing);
    if (got.length > 0) await android.shell("input keyevent KEYCODE_MOVE_END", SHELL_MS);
    field = await readBack(android);
    if (field !== null && field.text === text) {
      log(`device_type: the field dropped ${missing.length} leading character(s); typed them again`);
      return ok(`${typed(text)}; the field now shows "${field.text}".`);
    }
    throw new Refused(`After typing, the focused field shows "${field?.text ?? "(unreadable)"}", not "${text}".`);
  };

  const press = async (input: Readonly<Record<string, unknown>>): Promise<TurnToolResult> => {
    const t = await actTarget();
    laneFree();
    const button = str(input, "button");
    if (!t.buttons.includes(button as DeviceButton)) {
      const platform = t.platform === "ios" ? "This iOS simulator" : "This Android emulator";
      // No buttons because adb is off: the copy says why (fix round 2).
      const adbOff = t.android !== null && t.buttons.length === 0 ? t.android.adbProblem() : null;
      if (adbOff !== null) throw new Refused(adbOff);
      throw new Refused(
        t.buttons.length === 0
          ? `${platform} has no buttons Aftermath can press (no keyboard, hw.keyboard=no, and no adb).`
          : `${platform} has no "${button}" button. Buttons here: ${t.buttons.join(", ")}.`,
      );
    }
    await send(t, { type: "button", name: button as DeviceButton });
    return ok(`Pressed ${button}.`);
  };

  const launchApp = async (input: Readonly<Record<string, unknown>>): Promise<TurnToolResult> => {
    const t = await actTarget();
    const app = str(input, "app").trim();
    laneFree();
    if (t.android === null) {
      if (!IOS_BUNDLE.test(app)) throw new Refused(`"${app}" is not a bundle id (like com.example.App).`);
      stillOwned(t);
      const r = await run(xcrun(), simctlArgs(t.simSet, ["launch", t.deviceId, app]), SIMCTL_MS);
      if (!r.ok) throw new Refused(`Could not launch ${app}: is it installed on this simulator? (${r.stderr.trim().split("\n").pop() ?? ""})`);
      return ok(`Launched ${app}.`);
    }
    if (!ANDROID_PACKAGE.test(app)) throw new Refused(`"${app}" is not a package name (like com.example.app).`);
    stillOwned(t);
    // `--pct-syskeys 0`: monkey refuses outright on an AVD without hardware keys otherwise
    // ("SYS_KEYS has no physical keys but with factor 2.0%", run 8); one launch event, no keys.
    // A non-zero exit is an answer here (monkey: no launcher activity; pm path: not installed).
    const answer = (error: unknown): Buffer => {
      if (error instanceof AdbCommandFailed) return error.stdout;
      throw error;
    };
    const out = (await t.android.shell(`monkey --pct-syskeys 0 -p ${app} -c android.intent.category.LAUNCHER 1`, SHELL_MS).catch(answer)).toString("utf8");
    if (/Events injected: 1/.test(out)) return ok(`Launched ${app}.`);
    const installed = /^package:/m.test((await t.android.shell(`pm path ${app}`, SHELL_MS).catch(answer)).toString("utf8"));
    if (!installed) throw new Refused(`Could not launch ${app}: it is not installed on this emulator.`);
    const why = out.trim().split("\n").filter((l) => l.trim() !== "").pop() ?? "";
    throw new Refused(`Could not launch ${app}${why === "" ? "." : `: ${why.slice(0, 200)}`}`);
  };

  const openUrl = async (input: Readonly<Record<string, unknown>>): Promise<TurnToolResult> => {
    const t = await actTarget();
    laneFree();
    const url = str(input, "url").trim();
    if (url.length > URL_MAX || !URL_SCHEME.test(url) || /[\s]/.test(url)) throw new Refused(`"${url.slice(0, 200)}" is not a URL (scheme://…, no spaces).`);
    stillOwned(t);
    if (t.android === null) {
      const r = await run(xcrun(), simctlArgs(t.simSet, ["openurl", t.deviceId, url]), SIMCTL_MS);
      if (!r.ok) throw new Refused(`The simulator could not open ${url}: no app handles it.`);
      return ok(`Opened ${url}.`);
    }
    const out = await t.android.shell(`am start -W -a android.intent.action.VIEW -d ${shellQuote(url)}`, SHELL_MS).then(
      (b) => b.toString("utf8"),
      (error: unknown) => {
        if (error instanceof AdbCommandFailed) return `Error: exit ${error.status}`;
        throw error;
      },
    );
    if (/Error|unable to resolve/i.test(out)) throw new Refused(`The emulator could not open ${url}: no app handles it.`);
    return ok(`Opened ${url}.`);
  };

  /**
   * Task 5b fix round 1: installs a build on the chat's own device, never another: an iOS `.app`
   * into Aftermath's own simulator set (`simctl --set <set> install <udid>`), an Android `.apk`
   * through Aftermath's own scoped adb. The path is an absolute host path; it is never run.
   */
  const installApp = async (input: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<TurnToolResult> => {
    const t = await actTarget();
    const project = typeof input.project === "string" ? input.project.trim() : "";
    const given = typeof input.path === "string" ? input.path.trim() : "";
    if (project !== "" && given === "") {
      laneFree();
      return installFrom(t, await buildProject(t, project, typeof input.scheme === "string" ? input.scheme.trim() : "", signal), true);
    }
    const raw = str(input, "path").trim();
    laneFree();
    return installFrom(t, raw, false);
  };

  /**
   * Card 2026-12-08: builds an Xcode project (or workspace) of the chat's folders for the simulator
   * with `xcodebuild`, Debug, into one DerivedData per project under Aftermath's builds dir (as the
   * iPhone M6 lane does), and returns the built `.app`. Never for a sandboxed chat (the server
   * would run the project's build scripts outside its sandbox), never for an Android device.
   * `signal`: the tool call's own, aborted when the turn or the chat is stopped, so a cold build
   * stops with it instead of compiling on for up to `XCODE_BUILD_MS`.
   */
  const buildProject = async (t: ToolTarget, raw: string, scheme: string, signal?: AbortSignal): Promise<string> => {
    if (turn.sandboxed) throw new Refused(DEVICE_SANDBOXED_BUILD_COPY);
    if (t.android !== null) throw new Refused("This chat's device is an Android emulator: Xcode projects build for iOS simulators. Give the path of an .apk.");
    if (raw.length > PATH_MAX_CHARS || !isAbsolute(raw) || !XCODE_PROJECT.test(raw)) {
      throw new Refused(`"${raw.slice(0, 200)}" is not an absolute path to an .xcodeproj or .xcworkspace.`);
    }
    if (!XCODE_SCHEME.test(scheme)) throw new Refused("scheme is required with project: the Xcode scheme that builds the app.");
    const path = await realpath(raw).catch(() => null);
    if (path === null) throw new Refused(`There is no Xcode project at ${raw.slice(0, 200)}.`);
    if (!realRoots(turn.roots).some((root) => under(root, path))) {
      throw new Refused("That project is outside this chat's folders (its folder, its project and worktrees).");
    }
    const derived = join(opts.buildsDir ?? join(tmpdir(), "aftermath-device-builds"), createHash("sha256").update(path).digest("hex").slice(0, BUILD_DIR_HASH_CHARS));
    const kind = path.endsWith(".xcworkspace") ? "-workspace" : "-project";
    const built = await run(
      xcrun(),
      ["xcodebuild", "build", "-quiet", kind, path, "-scheme", scheme, "-configuration", BUILD_CONFIGURATION, "-sdk", "iphonesimulator", "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", derived],
      XCODE_BUILD_MS,
      signal,
    );
    if (signal?.aborted === true) throw new Refused("The build was stopped.");
    if (!built.ok) {
      const errors = `${built.stdout}\n${built.stderr}`.split("\n").filter((l) => /error:/.test(l)).slice(0, BUILD_ERROR_LINES);
      const why = errors.length > 0 ? errors : [built.stderr.trim().split("\n").pop() ?? ""];
      throw new Refused(`xcodebuild did not build ${scheme}:\n${why.map((l) => redact(l.trim()).slice(0, ERROR_LINE_MAX)).join("\n")}`);
    }
    const products = join(derived, "Build", "Products", `${BUILD_CONFIGURATION}-iphonesimulator`);
    const apps = (await readdir(products).catch(() => [] as string[])).filter((f) => f.endsWith(".app"));
    const app = apps.includes(`${scheme}.app`) ? `${scheme}.app` : apps.length === 1 ? apps[0] : undefined;
    if (app === undefined) {
      throw new Refused(apps.length === 0 ? `xcodebuild built ${scheme} but made no .app.` : `xcodebuild made several apps (${apps.join(", ")}); pass the one to install as path.`);
    }
    return join(products, app);
  };

  /** Installs the build at `raw`; `built`: Aftermath's own build output (no roots or approval check). */
  const installFrom = async (t: ToolTarget, raw: string, built: boolean): Promise<TurnToolResult> => {
    if (raw.length === 0 || raw.length > PATH_MAX_CHARS || !isAbsolute(raw)) throw new Refused(`"${raw.slice(0, 200)}" is not an absolute path to a build.`);
    const path = await realpath(raw).catch(() => null);
    const info = path === null ? null : await stat(path).catch(() => null);
    if (path === null || info === null) throw new Refused(`There is no build at ${raw.slice(0, 200)}.`);
    // Fix round 2 (a): only from the chat's own folders or the temp dirs, by real path (a symlink
    // in the cwd that leads out is outside), never the shared DerivedData.
    const roots = realRoots([...turn.roots, ...TEMP_WRITE_DIRS]);
    const derived = realRoots([join(homedir(), DERIVED_DATA)]);
    if (!built && (!roots.some((root) => under(root, path)) || derived.some((d) => under(d, path)))) throw new Refused(OUTSIDE_ROOTS);
    // Fix round 3: a sandboxed turn's install was approved for one resolved path; only that one installs.
    if (!built && turn.sandboxed && takeApprovedInstall(chatKey, raw) !== path) {
      throw new Refused("The build is not the one the owner approved (its path resolves elsewhere now). Ask again.");
    }
    // The install reads a private copy (under the data dir), so what was checked is what installs.
    await mkdir(opts.stagingDir, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(opts.stagingDir, "install-"));
    try {
      const copy = join(staging, basename(path));
      await cp(path, copy, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
      if (await hasSymlink(copy)) throw new Refused("That build holds a symbolic link; Aftermath installs only builds without links.");
      return await installCopy(t, copy, info.isDirectory());
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const installCopy = async (t: ToolTarget, path: string, isDirectory: boolean): Promise<TurnToolResult> => {
    if (t.android === null) {
      if (!path.endsWith(".app") || !isDirectory) throw new Refused("This chat's device is an iOS simulator: give the path of a simulator build's .app folder.");
      const bundle = await new Promise<string>((resolve) =>
        execFile(PLUTIL, ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(path, "Info.plist")], { timeout: SIMCTL_MS, encoding: "utf8" }, (error, stdout) =>
          resolve(error === null ? String(stdout).trim() : ""),
        ),
      );
      if (!IOS_BUNDLE.test(bundle)) throw new Refused("That folder is not an app bundle (its Info.plist names no bundle id).");
      stillOwned(t);
      const r = await run(xcrun(), simctlArgs(t.simSet, ["install", t.deviceId, path]), INSTALL_MS);
      if (!r.ok) throw new Refused(`The simulator did not install it: ${redact(r.stderr.trim().split("\n").pop() ?? "").slice(0, 300)}`);
      return ok(`Installed ${bundle} on this chat's simulator. Launch it with device_launch_app ${bundle}.`);
    }
    if (!path.endsWith(".apk") || isDirectory) throw new Refused("This chat's device is an Android emulator: give the path of an .apk file.");
    stillOwned(t);
    await devices.installApk(t.deviceId, path, INSTALL_MS).catch((error: unknown) => {
      if (error instanceof AdbCommandFailed) {
        const why = error.stdout.toString("utf8").trim().split("\n").filter((l) => l.trim() !== "").pop() ?? "";
        throw new Refused(`The emulator did not install it${why === "" ? "." : `: ${redact(why).slice(0, 300)}`}`);
      }
      throw error;
    });
    return ok("Installed the .apk on this chat's emulator. Launch it with device_launch_app and its package name.");
  };

  const uiTree = async (): Promise<TurnToolResult> => {
    const t = await target();
    if (t.android === null) throw new Refused(DEVICE_TOOL_COPY.iosTree);
    stillOwned(t);
    const xml = await dump(t.android);
    return ok(uiTreeText(xml, { width: t.screen.width, height: t.screen.height }, pictureTurns(t.platform, t.orientation), toolSpace(t)));
  };

  /** A handler that never fails: a refusal is its text; anything else is logged by tool name only. */
  const guarded =
    (name: string, call: (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<TurnToolResult>) =>
    (input: Readonly<Record<string, unknown>>): Effect.Effect<TurnToolResult> =>
      Effect.suspend(() =>
        opts.enabled()
          ? Effect.tryPromise({ try: (signal) => call(input, signal), catch: (error) => error })
          : Effect.succeed(refused(DEVICE_TOOL_COPY.off)),
      ).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          const error = Cause.squash(cause);
          if (error instanceof Refused || error instanceof DeviceActionUnsupported || error instanceof AdbUnavailable) return Effect.succeed(refused(error.message));
          return Effect.sync(() => log(`device tool ${name} failed`)).pipe(Effect.as(refused(DEVICE_TOOL_COPY.failed)));
        }),
        Effect.tap((r) => Effect.sync(() => log(`device tool ${name} ${r.isError ? "refused" : "ok"}`))),
      ) as Effect.Effect<TurnToolResult>;

  const n = (name: string, description: string, required = true): TurnToolParam => ({ name, description, required, type: "number" });
  const s = (name: string, description: string, values?: ReadonlyArray<string>): TurnToolParam => ({
    name,
    description,
    required: true,
    ...(values === undefined ? {} : { values }),
  });
  const COORDS = "in device_screenshot's pixels";
  const tools: TurnTool[] = [
    {
      name: "device_screenshot",
      description: `A PNG of this chat's device screen (the iOS simulator or Android emulator in its Device tab), longest side at most ${DEVICE_TOOL_SCREEN_MAX} pixels. Other device tools take coordinates in its pixels.`,
      params: [],
      call: guarded("device_screenshot", () => screenshot()),
    },
    {
      name: "device_tap",
      description: "Taps this chat's device screen at (x, y), in device_screenshot's pixels.",
      params: [n("x", `x ${COORDS}`), n("y", `y ${COORDS}`)],
      call: guarded("device_tap", tap),
    },
    {
      name: "device_swipe",
      description: "Swipes on this chat's device screen from (fromX, fromY) to (toX, toY), in device_screenshot's pixels.",
      params: [
        n("fromX", `start x ${COORDS}`),
        n("fromY", `start y ${COORDS}`),
        n("toX", `end x ${COORDS}`),
        n("toY", `end y ${COORDS}`),
        n("durationMs", `how long the swipe takes (default ${SWIPE_DEFAULT_MS} ms)`, false),
      ],
      call: guarded("device_swipe", swipe),
    },
    {
      name: "device_type",
      description: "Types text into the focused field of this chat's device (tap the field first).",
      params: [s("text", "the text to type")],
      call: guarded("device_type", type),
    },
    {
      name: "device_press",
      description: "Presses a button of this chat's device. iOS: home, lock, siri. Android: back, home, overview, power.",
      params: [s("button", "the button", ["home", "lock", "siri", "back", "overview", "power"])],
      call: guarded("device_press", press),
    },
    {
      name: "device_launch_app",
      description: "Launches an installed app on this chat's device by its iOS bundle id or Android package name. Install a build first with device_install_app.",
      params: [s("app", "the bundle id (iOS) or package name (Android)")],
      call: guarded("device_launch_app", launchApp),
    },
    {
      name: "device_open_url",
      description: "Opens a URL (https://…, or an app's own scheme) on this chat's device.",
      params: [s("url", "the URL")],
      call: guarded("device_open_url", openUrl),
    },
    {
      name: "device_ui_tree",
      description: "Android only: the screen's UI elements (uiautomator), each with its text, id, description and bounds in device_screenshot's pixels.",
      params: [],
      call: guarded("device_ui_tree", () => uiTree()),
    },
    {
      name: "device_install_app",
      description: ownerChat
        ? "Installs a build on this chat's device (only this one): a simulator build's .app folder on iOS, an .apk on Android. Give its absolute path (inside this chat's folder, its project, a worktree, or a temp dir), or, for iOS, an Xcode project or workspace with its scheme: Aftermath builds it for the simulator (Debug) and installs the app. This is the only way to reach this device: it is not in the default simulator list or adb's devices."
        : "Installs a build on this chat's device (only this one): a simulator build's .app folder on iOS, an .apk on Android. Give its absolute path; it must be inside this chat's folder (or its project, a worktree, or a temp dir). For iOS, build into this folder with xcodebuild -derivedDataPath ./build, then pass the .app under build/Build/Products. This is the only way to reach this device: it is not in the default simulator list or adb's devices.",
      params: ownerChat
        ? [
            { ...s("path", "the absolute path of the .app (iOS) or .apk (Android); or leave it out and give project and scheme"), required: false },
            { ...s("project", "iOS: the absolute path of an .xcodeproj or .xcworkspace to build for the simulator"), required: false },
            { ...s("scheme", "with project: the Xcode scheme that builds the app"), required: false },
          ]
        : [s("path", "the absolute path of the .app (iOS) or .apk (Android)")],
      call: guarded("device_install_app", installApp),
    },
  ];
  if (ownerChat) {
    const ref = s(DEVICE_REF_PARAM, "the device's id from device_list (a simulator's UDID or an AVD's name)");
    tools.push(
      {
        name: "device_list",
        description: `The devices of Aftermath's Device panel, with their state, and which is open in this chat. ${PANEL_SCOPE}`,
        params: [],
        call: guarded("device_list", () => list()),
      },
      {
        name: "device_boot",
        description: `Starts a device the Device panel lists (booting it when it is not running) as this chat's device, and puts it in this chat's Device tab without bringing the tab to the front. Use device_open to show it to the owner. ${PANEL_SCOPE}`,
        params: [ref],
        call: guarded("device_boot", (input) => openListed(input, false)),
      },
      {
        name: "device_open",
        description: `Opens a device the Device panel lists (booting it when needed) as this chat's device and shows it live in this chat's Device tab (side panel), which the owner sees. The other device tools then act on it. To show the owner an app: device_open, device_install_app, device_launch_app. A simulator cannot scan a QR code: open such a link with device_open_url. ${PANEL_SCOPE}`,
        params: [ref],
        call: guarded("device_open", (input) => openListed(input, true)),
      },
    );
  }
  return { name: DEVICE_SERVER_NAME, tools: withSideRevealParam(DEVICE_SERVER_NAME, tools) };
};

// ---------------------------------------------------------------- the UI tree as text

const ATTR = /([A-Za-z-]+)="([^"]*)"/g;
const BOUNDS = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;
const unescapeXml = (v: string): string =>
  v.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#10;/g, " ").replace(/&amp;/g, "&");

/**
 * One line per element worth naming (text, description, id, or clickable), indented by depth, with
 * its bounds and centre in device_screenshot's pixels. uiautomator's bounds are in the display's
 * own frame (turned by `<hierarchy rotation>`, which follows the app in front); the screenshot is
 * the natural screen turned by the device's orientation (`turns`), which may differ (a launcher
 * that stays portrait on a turned device).
 */
export const uiTreeText = (
  xml: string,
  natural: { width: number; height: number },
  turns: number,
  space: { width: number; height: number },
): string => {
  const display = Number(/<hierarchy\b[^>]*\brotation="(\d)"/.exec(xml)?.[1] ?? "0");
  const displayW = display % 2 === 1 ? natural.height : natural.width;
  const displayH = display % 2 === 1 ? natural.width : natural.height;
  const shotW = turns % 2 === 1 ? natural.height : natural.width;
  const f = space.width / shotW;
  const toShot = (x: number, y: number): { x: number; y: number } => {
    const n = toNatural(display, Math.min(x, displayW), Math.min(y, displayH), natural.width, natural.height);
    const p = fromNatural(turns, n.x, n.y, natural.width, natural.height);
    return { x: Math.round(p.x * f), y: Math.round(p.y * f) };
  };
  const lines: string[] = [];
  let depth = 0;
  let count = 0;
  for (const m of xml.matchAll(/<(\/?)node\b([^>]*?)(\/?)>/g)) {
    if (m[1] === "/") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of (m[2] ?? "").matchAll(ATTR)) attrs[a[1]!] = unescapeXml(a[2]!);
    const selfClosing = m[3] === "/";
    const text = attrs.text ?? "";
    const desc = attrs["content-desc"] ?? "";
    const id = (attrs["resource-id"] ?? "").replace(/^[^:]+:id\//, "");
    const clickable = attrs.clickable === "true";
    const b = BOUNDS.exec(attrs.bounds ?? "");
    if ((text !== "" || desc !== "" || id !== "" || clickable) && b !== null) {
      count += 1;
      if (lines.length < UI_TREE_MAX_LINES) {
        const a1 = toShot(Number(b[1]), Number(b[2]));
        const a2 = toShot(Number(b[3]), Number(b[4]));
        const [x1, x2] = [Math.min(a1.x, a2.x), Math.max(a1.x, a2.x)];
        const [y1, y2] = [Math.min(a1.y, a2.y), Math.max(a1.y, a2.y)];
        const cls = (attrs.class ?? "").replace(/^.*\./, "");
        const parts = [cls];
        if (text !== "") parts.push(`"${text}"`);
        if (desc !== "") parts.push(`desc="${desc}"`);
        if (id !== "") parts.push(`id=${id}`);
        if (clickable) parts.push("clickable");
        if (attrs.checked === "true") parts.push("checked");
        if (attrs.focused === "true") parts.push("focused");
        if (attrs.enabled === "false") parts.push("disabled");
        parts.push(`[${x1},${y1}][${x2},${y2}] center=(${Math.round((x1 + x2) / 2)},${Math.round((y1 + y2) / 2)})`);
        lines.push(`${"  ".repeat(Math.min(depth, 20))}${parts.join(" ")}`);
      }
    }
    if (!selfClosing) depth += 1;
  }
  const apps = [...new Set([...xml.matchAll(/\bpackage="([^"]+)"/g)].map((x) => x[1]!))];
  const head = `UI elements on screen (${count}), coordinates in device_screenshot's pixels (${space.width}×${space.height}):`;
  const tail = count > UI_TREE_MAX_LINES ? [`… ${count - UI_TREE_MAX_LINES} more not shown.`] : [];
  return [head, `Apps: ${apps.join(", ")}`, ...lines, ...tail].join("\n");
};

/** The focused editable field of a dump: its text (a shown hint counts as empty) and whether it is a password. */
export interface FocusedField {
  readonly text: string;
  readonly password: boolean;
  /** Which field it is: package, class, resource id and top-left corner (its size may grow with the text). */
  readonly identity: string;
}
export const focusedField = (xml: string): FocusedField | null => {
  for (const m of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attrs: Record<string, string> = {};
    for (const a of (m[1] ?? "").matchAll(ATTR)) attrs[a[1]!] = unescapeXml(a[2]!);
    if (attrs.focused !== "true" || !/EditText|AutoComplete|TextField/.test(attrs.class ?? "")) continue;
    const text = attrs.text ?? "";
    const corner = /^\[(-?\d+),(-?\d+)\]/.exec(attrs.bounds ?? "");
    const identity = [attrs.package ?? "", attrs.class ?? "", attrs["resource-id"] ?? "", corner === null ? "" : `${corner[1]},${corner[2]}`].join("|");
    return { text: attrs.hint !== undefined && attrs.hint !== "" && text === attrs.hint ? "" : text, password: attrs.password === "true", identity };
  }
  return null;
};
