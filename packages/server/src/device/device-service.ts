import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRaw } from "node:zlib";
import {
  type Actor,
  DEVICE_CAP_PARAM,
  DEVICE_IMAGE_RGB888_DEFLATE,
  DEVICE_MSG_AVC,
  DEVICE_MSG_IMAGE,
  DEVICE_MSG_JSON,
  DEVICE_PATH,
  DEVICE_STREAM_ENDED_CODE,
  DEVICE_STREAM_REPLACED_CODE,
  DeviceInUse,
  type DeviceInputEvent,
  type DeviceList,
  type DeviceOpened,
  DeviceRpcs,
  type DeviceScreen,
  type IosDevice,
  SimulatorActionFailed,
  type SimulatorOptions,
  SimulatorRpcs,
  DeviceInputFailed,
  DeviceSessionNotFound,
  type DeviceStreamControl,
  DeviceUnavailable,
  type DeviceButton,
  type DevicePlatform,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as Threads from "../db/threads.js";
import { addAfter, threadSubject } from "../db/remote-activity.js";
import { attributed } from "../remote/attribution.js";
import { CapAccess } from "../remote/cap-access.js";
import { currentActor, currentRemote } from "../remote/caller.js";
import { setDeviceAudit } from "./audit.js";
import type { SuiteProc } from "../kanban/suite-pids.js";
import { ADB_COPY, AdbBridge, AdbUnavailable } from "./adb.js";
import { BootCancelled, bootAndroid, DeviceActionUnsupported, emulatorBinaryOf, sweepFrameDirs, type AndroidDeviceHandle, type AndroidStream } from "./android-session.js";
import { devicePaths, iosState, listAvds, listIos, run, runningEmulators, setXcrun, simctlArgs, xcrun, type DevicePaths } from "./discovery.js";
import { guardShutdown, identify, identifyChecked, openDevicePids, setPsFailFile, type DevicePidRecord, type EmulatorGuard, type Guard, within } from "./guard.js";
import { helperPath, probeHelper, spawnHelper, type AvcConfig, type IosHelper, type ProbeResult } from "./ios-session.js";
import { createSimulator, deleteSimulator, SIM_SET_DIR, simulatorOptions } from "./simulators.js";
import { SIM_IDLE_MS, SIM_REAP_EVERY_MS, sessionIdle, type SimView, simsToShutDown } from "./sim-reaper.js";
import {
  findSimslim,
  LightweightPrefs,
  parseMeasure,
  SIMSLIM_MEASURE_MS,
  SIMSLIM_NONE,
  SIMSLIM_NO_REBOOT_MS,
  SIMSLIM_PRE_BOOT_MS,
  simslimMeasureArgs,
  simslimOffArgs,
  simslimOnArgs,
  slimPersistsBeforeBoot,
} from "./simslim.js";

/*
 * The device service (plan 2026-11-30-device-panel, Task 2): discovery, lifecycle, per-chat
 * ownership and the stream capabilities.
 *
 * - One session per device, owned by one chat (`chatKey`: a thread id or a draft key). Another
 *   chat's `OpenDevice` fails `DeviceInUse` (with the owner's stored title and the session id);
 *   `TakeOverDevice` moves it, which ends the old owner's stream (`taken-over`) and revokes its
 *   capability.
 * - The stream (`DEVICE_PATH?cap=…`): 256 random bits per capability, stored hashed, valid while its
 *   session lives and its chat owns it; one socket per session (a newer one replaces the older).
 *   With no socket the device's stream is paused (the helper unregisters its callbacks; the
 *   emulator's screenshot stream is cancelled). A socket that does not read is not queued for: past
 *   `STREAM_BACKLOG_BYTES` unsent (the socket's own buffer included) frames are skipped (H.264 until
 *   the next keyframe), and the client is told how many with a `dropped` message.
 * - Devices Aftermath started (a simulator it booted, an emulator it launched) are tracked and end
 *   with the server (`guard.ts`), or sooner when their process dies. Aftermath boots a simulator
 *   only from `shutdown` (waiting out a `shutting-down`), always under a guard; it waits for one
 *   that is `booting` without adopting it; any other state is `busy`. A device that was running
 *   before is never booted, shut down or restarted by Aftermath. An emulator Aftermath did not start
 *   is `foreign-emulator`, never driven.
 * - A boot can take minutes: `ListDevices` shows it (`booting`) and `CancelDeviceOpen` abandons it.
 * - `CloseDevice` ends the session's stream; a device Aftermath started stays up while it is used,
 *   so reopening it is instant, but (hotfix 2026-12-09, `sim-reaper.ts`) a simulator of Aftermath's
 *   set that no live session owns for 10 min is shut down, and a session no tab watches and no
 *   tool uses for 10 min ends.
 */

const IOS_BOOT_MS = 240_000;
/** One `simctl boot` call: it returns once the boot has started (≈ 1 s), never after the boot. */
const SIMCTL_BOOT_CALL_MS = 60_000;
/** How long the server's stop waits for `simctl boot` calls in flight to answer. */
const STOP_BOOT_CALL_WAIT_MS = 5_000;
const BOOT_MARKER_DIR = "device-boots";
/** Card 2026-12-11: the per-simulator Lightweight choices, below the data dir. */
const SIMSLIM_PREFS_FILE = "simslim.json";
/** A cold boot takes ≈ 25 s on an idle M4, and 163 s was measured under a load average of 50. */
const ANDROID_BOOT_MS = 600_000;
/**
 * Task 5: the owner's input asks about the USB-debugging prompt at most this often (a `dumpsys
 * window` in the guest: rare enough not to weigh on input; the prompt never goes away by itself).
 */
const PROMPT_CHECK_EVERY_MS = 10_000;
const HELLO_MS = 30_000;
/** How long a simulator may take to finish shutting down before Aftermath boots it. */
const SETTLE_MS = 60_000;
const SETTLE_POLL_MS = 500;
const CAP_BYTES = 32;
const DRAFT_TITLE = "New thread";
/** Unsent stream bytes past which a slow socket drops frames (H.264: until the next keyframe). */
const STREAM_BACKLOG_BYTES = 8 * 1024 * 1024;
/**
 * Task 5 (Android pacing): a new picture is sent only while fewer than this many pictures' bytes
 * are still unsent; otherwise it is skipped. Pictures stand alone, so the renderer is never handed
 * a queue of stale ones behind the newest (measured: a queue of PNGs added ~80 ms to a tap).
 */
const IMAGE_PICTURES_UNSENT = 1;
/**
 * The newest skipped picture is held, never lost: the emulator sends a picture only when the
 * screen changes, so one skipped as the screen came to rest would leave the tab on an older
 * screen until the next change (full run 6: a wallpaper drawn after boot never reached the tab).
 * While one is held, the backlog is looked at this often and the picture sent once it fits.
 */
const HELD_PICTURE_RECHECK_MS = 50;
/**
 * Task 5: zlib level 1 for the raw pictures (on the threadpool, one at a time). Measured: a 4.2 MB
 * solid picture -> 18 KB in 1.4 ms, a 1.1 MB settings screen -> 72 KB in 1.1 ms; raw, the
 * socket's ~190 MB/s held the drawn rate under 30/s.
 */
const IMAGE_DEFLATE_LEVEL = 1;
/** The Android stream's width when the socket names none (device pixels). */
const DEFAULT_PANEL_WIDTH = 432;
const LIVENESS_MS = 2_000;
/** How often a run's end deferred by a live turn is retried (`retryPendingReleases`). */
const RELEASE_RETRY_MS = 2_000;
const IDENTIFY_ATTEMPTS = 10;
const IDENTIFY_RETRY_MS = 500;
/** A screenshot stream that ended waits this long for its emulator's exit to show. */
const STREAM_END_SETTLE_MS = 1_000;
/** How long the server's stop waits for helpers to end on their stdin EOF; the rest are SIGKILLed. */
const STOP_WAIT_MS = 1_000;
const IOS_BUTTON_LIST: ReadonlyArray<DeviceButton> = ["home", "lock", "siri"];
const IOS_BUTTONS = new Set<string>(IOS_BUTTON_LIST);
const ADB_SUBPATH = "platform-tools/adb";
const ADB_SOURCE_PROPERTIES = "platform-tools/source.properties";
/** Aftermath's private Android key home, under the data dir (see `adb.ts`). */
const ANDROID_KEY_HOME = "android";

const log = (line: string): void => console.error(`[server] ${line}`);
const keyOf = (cap: string): string => createHash("sha256").update(cap).digest("hex");
const deviceKey = (platform: DevicePlatform, id: string): string => `${platform}:${id}`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** A tool's first stderr line, for the log (bounded). */
const firstLine = (text: string): string => (text.trim().split("\n")[0] ?? "").slice(0, 200) || "no output";

/** What the stream endpoint hands the service for one socket. */
export interface StreamSink {
  /** The panel's width in device pixels (an image stream), or null. */
  readonly width: number | null;
  /** Queues one binary message. */
  readonly push: (message: Uint8Array) => void;
  /** The bytes queued and not yet sent to the peer (the socket's own buffer included). */
  readonly backlog: () => number;
  /** Sends `control` and closes with `code` (no-op once ended). */
  readonly end: (control: DeviceStreamControl | null, code: number) => void;
}

interface Subscriber {
  readonly sink: StreamSink;
  /** H.264: drop units until a keyframe (a new socket, or frames dropped for backpressure). */
  awaitKeyframe: boolean;
  /** Frames skipped since the last one sent (reported before the next). */
  dropped: number;
  /** H.264: a keyframe was asked for after drops and has not come yet. */
  keyframeAsked: boolean;
  androidStream: AndroidStream | null;
}

interface Session {
  readonly id: string;
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  chatKey: string;
  screen: DeviceScreen;
  orientation: string;
  capKey: string | null;
  subscriber: Subscriber | null;
  ended: boolean;
  helper: IosHelper | null;
  config: AvcConfig | null;
  paused: boolean;
  android: AndroidDeviceHandle | null;
  /** Task 4: when it was last granted to its chat (the newest one is the chat's tool device). */
  grantedSeq: number;
  /** Task 5 (Android): the USB-debugging prompt for another adb was in front at the last check. */
  promptShown: boolean;
  /** Task 5: the prompt check in flight, and when the last one started. */
  promptCheck: Promise<void> | null;
  promptCheckedAt: number;
  /** Hotfix 2026-12-09: when it was last granted, attached to, used by a tool or sent input (`sim-reaper.ts`). */
  lastActive: number;
  /** Remote access, Task 12: the paired account whose take-over gave the device to its chat now. */
  takenBy?: Actor | undefined;
  /**
   * Task 12 fix round 1 (I2): the paired account the session's current capability was granted to
   * (its `OpenDevice` or `TakeOverDevice`); undefined for this Mac's own window. A person's input
   * and close need it to be theirs.
   */
  grantedTo?: string | undefined;
}

/** Task 4: the device a chat's tools act on (see `DeviceManager.toolTarget`). */
export interface ToolTarget {
  readonly sessionId: string;
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  readonly screen: DeviceScreen;
  readonly orientation: string;
  readonly buttons: ReadonlyArray<DeviceButton>;
  /** Aftermath's simctl device set (iOS). */
  readonly simSet: string;
  readonly android: AndroidDeviceHandle | null;
  readonly helper: IosHelper | null;
}

/** Why a chat's tools have no device: none was ever open here, another chat took it, or it ended. */
export type NoToolTarget =
  | { readonly kind: "none" }
  | { readonly kind: "taken"; readonly title: string }
  | { readonly kind: "ended" };

/** A device Aftermath started: ended with the server. */
type Started =
  | { readonly kind: "ios"; readonly udid: string; readonly guard: Guard }
  | {
      readonly kind: "android";
      readonly avd: string;
      readonly guard: EmulatorGuard;
      readonly handle: AndroidDeviceHandle;
      /** The emulator's identity (pid, group, start time), or null when `ps` could not tell. */
      readonly proc: SuiteProc | null;
      readonly pid: number;
    };

/** An open that is booting its device right now. */
interface Booting {
  readonly chatKey: string;
  readonly abort: AbortController;
  /** Task 12 fix round 2: the paired account whose open this boot is (undefined: this Mac's window). */
  readonly by: string | undefined;
}

/** A `DEVICE_MSG_JSON` message. */
export const jsonMessage = (control: DeviceStreamControl): Uint8Array => {
  const body = Buffer.from(JSON.stringify(control), "utf8");
  const out = Buffer.allocUnsafe(1 + body.length);
  out[0] = DEVICE_MSG_JSON;
  body.copy(out, 1);
  return out;
};

const IMAGE_HEADER_BYTES = 14;
const imageMessage = (image: Buffer, width: number, height: number, timestampUs: number): Uint8Array => {
  const out = Buffer.allocUnsafe(IMAGE_HEADER_BYTES + image.length);
  out[0] = DEVICE_MSG_IMAGE;
  out[1] = DEVICE_IMAGE_RGB888_DEFLATE;
  out.writeUInt16BE(width, 2);
  out.writeUInt16BE(height, 4);
  out.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(timestampUs))), 6);
  image.copy(out, IMAGE_HEADER_BYTES);
  return out;
};

const avcMessage = (frame: Buffer): Uint8Array => {
  const out = Buffer.allocUnsafe(1 + frame.length);
  out[0] = DEVICE_MSG_AVC;
  frame.copy(out, 1);
  return out;
};

export interface DeviceManagerOptions {
  readonly paths: DevicePaths;
  readonly record: DevicePidRecord;
  readonly titleOf: (chatKey: string) => Promise<string>;
  /** E2E only: a stand-in helper binary (`AFTERMATH_TEST_DEVICE_HELPER`). */
  readonly helperOverride?: string | undefined;
  /** Where boot markers are written (`<dataDir>/device-boots`, created by the layer). */
  readonly markerDir: string;
  /** E2E only: while this file exists, adb counts as not installed. */
  readonly testNoAdbFile?: string | undefined;
  /** Aftermath's private Android key home (`<dataDir>/android`): its adb server's and its emulators'. */
  readonly androidKeyHome: string;
  /** E2E only: a stand-in `platform-tools/source.properties` (the adb version gate). */
  readonly testAdbSourceProperties?: string | undefined;
  /** E2E only: the adb server scans for emulators (no `ADB_EMU=0`), to prove the scope gate. */
  readonly testAdbEmuScan?: boolean | undefined;
  /** How often idle simulators are reaped (`sim-reaper.ts`); null: never on a timer (tests). */
  readonly simReapEveryMs?: number | null | undefined;
  /** How long a simulator (or session) may sit unused (`SIM_IDLE_MS` unless set: E2E only). */
  readonly simIdleMs?: number | undefined;
  /**
   * Card 2026-12-11 (Lightweight mode): the `simslim` binary, asked at each use (the owner may
   * install it while Aftermath runs); null: not installed. Unset: never (the feature is off).
   */
  readonly simslim?: (() => string | null) | undefined;
  /** Where the per-simulator Lightweight choices are kept (`<dataDir>/simslim.json`); unset: memory only. */
  readonly simslimPrefsFile?: string | undefined;
  /** Whether a chat is a card's (its runs' simulators default to Lightweight); unset: none is. */
  readonly isCardChat?: ((chatKey: string) => Promise<boolean>) | undefined;
}

/** Who opens a device: the Device panel (by hand, or a card chat's tab) or Claude's device tools. */
export type DeviceOpener = "panel" | "agent";

/** E2E-only switches of the device service (all `undefined` when packaged). */
export interface DeviceTestSwitches {
  readonly testDeviceSet: string | undefined;
  readonly testDeviceHelper: string | undefined;
  readonly testXcrun: string | undefined;
  readonly testPsFailFile: string | undefined;
  readonly testNoAdbFile: string | undefined;
  readonly testAdbSourceProperties: string | undefined;
  readonly testAdbEmuScan: boolean | undefined;
  /** E2E only: the idle simulator reaper's idle time and interval (`AFTERMATH_TEST_SIM_REAP_MS`). */
  readonly testSimReapMs?: number | undefined;
  /** E2E only: the simslim binary (a fake), or `none` (`AFTERMATH_TEST_SIMSLIM`). */
  readonly testSimslim?: string | undefined;
}

/**
 * Which `simslim` Lightweight mode runs: the e2e switch when given (`none`: not installed), else
 * none under the e2e test set (a host's simslim must not reconfigure fixture simulators), else the
 * one installed on PATH or in Homebrew's dirs.
 */
export const simslimSource = (sw: { readonly testSimslim?: string | undefined; readonly testDeviceSet?: string | undefined }): (() => string | null) => {
  if (sw.testSimslim === SIMSLIM_NONE) return () => null;
  if (sw.testSimslim !== undefined) {
    const fake = sw.testSimslim;
    return () => fake;
  }
  if (sw.testDeviceSet !== undefined) return () => null;
  return () => findSimslim(process.env);
};

export class DeviceManager {
  private readonly sessions = new Map<string, Session>();
  private readonly byDevice = new Map<string, string>();
  private readonly caps = new Map<string, string>();
  private readonly started = new Map<string, Started>();
  /** One open at a time per device (a boot may take minutes). */
  private readonly opening = new Map<string, Promise<unknown>>();
  private readonly booting = new Map<string, Booting>();
  /** `simctl boot` calls in flight (never aborted; the stop waits for them, bounded). */
  private readonly bootCalls = new Set<Promise<unknown>>();
  /** Task 5b fix round 1: simulators being deleted now (a second Delete is `busy`). */
  private readonly deleting = new Set<string>();
  /** Every helper still running, sessions ended or not (the stop kills what outlives its EOF). */
  private readonly helpers = new Set<IosHelper>();
  /** A definitive probe answer, kept for the server's life; anything else is asked again. */
  private probeAnswer: ProbeResult | null = null;
  private stopping = false;
  /** A liveness tick is running (ticks never overlap). */
  private checking = false;
  /**
   * The liveness poll, running only while an emulator Aftermath started exists (remote final wave:
   * no 2 s wake-ups while no device was booted); null otherwise.
   */
  private liveness: NodeJS.Timeout | null = null;
  /** Aftermath's own adb server (started on first use, ended with the server). */
  private readonly adb: AdbBridge;
  private grantSeq = 0;
  /** Task 4: each chat's newest device (its key), kept after the session ends or moves, to say why. */
  private readonly lastDeviceOf = new Map<string, string>();
  /** Hotfix 2026-12-09 (`sim-reaper.ts`): since when each booted simulator has been unowned. */
  private readonly unownedSince = new Map<string, number>();
  private readonly reaper: NodeJS.Timeout | null;
  private reaping = false;
  /** Whether a chat has a live turn (set by the chat wiring); none known: never live. */
  private chatLive: (chatKey: string) => boolean = () => false;
  /** Releases a run's end deferred because its chat's turn was live: chat → give up after (ms). */
  private readonly pendingRelease = new Map<string, number>();
  private releaseRetry: NodeJS.Timeout | null = null;
  /** Card 2026-12-11: each simulator's Lightweight choice (persisted). */
  private readonly lightweight: LightweightPrefs;
  /**
   * Simulators whose last boot by Aftermath failed to change their Lightweight state: `on` failed
   * (it booted stock), or `off` failed (it booted slim still).
   */
  private readonly lightweightFailed = new Map<string, "on" | "off">();
  /** simslim's measured footprint of a simulator booted slim (dropped once it is down). */
  private readonly measured = new Map<string, string>();
  /**
   * The shutdown guard of each simulator a simslim run may hold booted now (review finding 2). The
   * server's stop releases them (the guard shuts the simulator down and removes its marker), as it
   * releases its own boots' guards: the open in flight may not get to its own cleanup.
   */
  private readonly simslimGuards = new Map<string, Guard>();

  /**
   * Review round 3 (owner rule: a finished test closes everything it started): `chatKey`'s test
   * run ended. Its simulator sessions end, and the simulators this server booted for them are shut
   * down now (through their guards), not after the idle time. A chat with a live turn (the owner
   * typing in the card's chat) keeps its device; one Aftermath did not boot is left to the reaper.
   * Resolves how many were shut down.
   */
  releaseChat(chatKey: string): number {
    if (this.stopping) return 0;
    if (this.chatLive(chatKey)) {
      // Follow-ups batch 4: the run ended while a turn of its chat was still settling (a stop or
      // cancel with the interrupt in flight). The run's end fires once, so the release is retried
      // once that turn is over (`retryPendingReleases`), not left to the idle reaper.
      if (this.holdsIos(chatKey)) this.pendRelease(chatKey);
      return 0;
    }
    this.pendingRelease.delete(chatKey);
    let released = 0;
    for (const session of [...this.sessions.values()]) {
      if (session.platform !== "ios" || session.ended || session.chatKey !== chatKey) continue;
      const key = deviceKey("ios", session.deviceId);
      this.endSession(session, "closed");
      const entry = this.started.get(key);
      if (entry === undefined || entry.kind !== "ios" || this.opening.has(key) || this.booting.has(key)) continue;
      this.started.delete(key);
      this.unownedSince.delete(key);
      entry.guard.release();
      released += 1;
    }
    if (released > 0) log(`device: a test run ended; shut down ${released} simulator(s) it booted`);
    return released;
  }

  /** The chat service says which chats have a live turn: their sessions are never reaped. */
  setChatLive(live: (chatKey: string) => boolean): void {
    this.chatLive = live;
  }

  /** Whether `chatKey` holds an open iOS session. */
  private holdsIos(chatKey: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.platform === "ios" && !session.ended && session.chatKey === chatKey) return true;
    }
    return false;
  }

  /** Remembers a release a live turn deferred; a short timer retries it while any is pending. */
  private pendRelease(chatKey: string): void {
    this.pendingRelease.set(chatKey, Date.now() + (this.opts.simIdleMs ?? SIM_IDLE_MS));
    if (this.releaseRetry !== null) return;
    this.releaseRetry = setInterval(() => this.retryPendingReleases(), RELEASE_RETRY_MS);
    this.releaseRetry.unref();
  }

  /**
   * Releases each deferred chat whose turn has settled (see `releaseChat`). One still live past the
   * idle time is dropped: the reaper owns it then. Resolves how many simulators were shut down.
   */
  retryPendingReleases(now: number = Date.now()): number {
    let released = 0;
    for (const [chatKey, until] of [...this.pendingRelease]) {
      if (this.stopping || now >= until) this.pendingRelease.delete(chatKey);
      else if (!this.chatLive(chatKey)) released += this.releaseChat(chatKey);
    }
    if (this.pendingRelease.size === 0 && this.releaseRetry !== null) {
      clearInterval(this.releaseRetry);
      this.releaseRetry = null;
    }
    return released;
  }

  /** Whether a run's end left `chatKey`'s release for its turn to settle (tests). */
  releasePending(chatKey: string): boolean {
    return this.pendingRelease.has(chatKey);
  }

  constructor(private readonly opts: DeviceManagerOptions) {
    // Review M2: picture-file dirs a server that died left behind go at start, not at its next stream.
    void sweepFrameDirs();
    this.lightweight = new LightweightPrefs(opts.simslimPrefsFile ?? null);
    const every = opts.simReapEveryMs === undefined ? SIM_REAP_EVERY_MS : opts.simReapEveryMs;
    this.reaper = every === null ? null : setInterval(() => void this.reapIdle().catch(() => undefined), every);
    this.reaper?.unref();
    const sdk = opts.paths.sdk;
    const adbBinary = sdk === null ? null : join(sdk, ADB_SUBPATH);
    this.adb = new AdbBridge({
      binary: adbBinary !== null && existsSync(adbBinary) ? adbBinary : null,
      sourceProperties: sdk === null ? null : join(sdk, ADB_SOURCE_PROPERTIES),
      env: process.env,
      keyHome: opts.androidKeyHome,
      onProcess: (pid) => void this.recordProcess(pid),
      onExit: (pid) => this.opts.record.remove(pid),
      testNoAdbFile: opts.testNoAdbFile,
      testSourceProperties: opts.testAdbSourceProperties,
      testEmulatorScan: opts.testAdbEmuScan,
    });
  }

  /**
   * An emulator Aftermath started that died on its own: its guard is released, its session ends.
   * Started with the first such emulator; `checkEmulators` ends it once none is left.
   */
  private watchLiveness(): void {
    if (this.liveness !== null || this.stopping) return;
    this.liveness = setInterval(() => void this.checkEmulators(), LIVENESS_MS);
    this.liveness.unref();
  }

  private hasStartedEmulator(): boolean {
    for (const entry of this.started.values()) if (entry.kind === "android" && entry.pid !== 0) return true;
    return false;
  }

  // ------------------------------------------------------------ listing

  async list(): Promise<DeviceList> {
    const { paths } = this.opts;
    const [ios, avds, running] = await Promise.all([
      listIos(paths.simSet),
      listAvds(paths.avdHome),
      runningEmulators(paths.discoveryDir),
    ]);
    const android = avds.map((a) => {
      const instance = running.find((r) => r.avd === a.avd);
      const booting = this.booting.has(deviceKey("android", a.avd));
      return {
        avd: a.avd,
        name: a.name,
        api: a.api,
        state: booting ? ("booting" as const) : instance === undefined ? ("stopped" as const) : ("running" as const),
        ...(instance?.serialPort === undefined ? {} : { port: instance.serialPort }),
        keyboard: a.keyboard,
      };
    });
    const slim = this.simslimBinary() !== null;
    if (!slim) return { ios, android, simslim: false };
    return { ios: ios.map((d) => this.withLightweight(d)), android, simslim: true };
  }

  /** The `simslim` binary now; null when not installed (or the feature is off). */
  private simslimBinary(): string | null {
    return this.opts.simslim?.() ?? null;
  }

  /** A listed simulator with its Lightweight switch, failure notice and measured memory. */
  private withLightweight(d: IosDevice): IosDevice {
    const up = d.state === "booted";
    if (!up) this.measured.delete(d.udid);
    const memory = up ? this.measured.get(d.udid) : undefined;
    return {
      ...d,
      lightweight: this.lightweight.get(d.udid)?.on ?? false,
      ...(memory === undefined ? {} : { memory }),
      ...(this.lightweightFailed.get(d.udid) === "on" ? { lightweightFailed: true } : {}),
      ...(this.lightweightFailed.get(d.udid) === "off" ? { lightweightOffFailed: true } : {}),
    };
  }

  /**
   * Card 2026-12-11: a simulator's Lightweight switch, remembered and applied at Aftermath's next
   * boot of it (never to a running simulator: a reboot would end its stream).
   */
  async setLightweight(udid: string, on: boolean): Promise<void> {
    if (this.stopping) throw new SimulatorActionFailed({ reason: "server-stopping" });
    if (this.simslimBinary() === null) throw new SimulatorActionFailed({ reason: "invalid" });
    if ((await iosState(this.opts.paths.simSet, udid)) === "missing") throw new SimulatorActionFailed({ reason: "not-found" });
    this.lightweight.set(udid, { on, applied: this.lightweight.get(udid)?.applied ?? false });
    this.lightweightFailed.delete(udid);
  }

  // ------------------------------------------------------------ Aftermath's own simulators (Task 5b)

  simulatorOptions(): Promise<SimulatorOptions> {
    return simulatorOptions(this.opts.paths.simSet);
  }

  async createSimulator(req: { readonly runtime: string; readonly deviceType: string; readonly name: string }): Promise<IosDevice> {
    if (this.stopping) throw new SimulatorActionFailed({ reason: "server-stopping" });
    return createSimulator(this.opts.paths.simSet, req);
  }

  /**
   * Deletes a simulator of Aftermath's set. Never one a chat has open or is opening; a running
   * one is shut down first, and its shutdown guard goes without its job. Serialised with opens of
   * the same device (an open that comes after finds it gone: `not-found`).
   */
  async deleteSimulator(udid: string): Promise<void> {
    if (this.stopping) throw new SimulatorActionFailed({ reason: "server-stopping" });
    const key = deviceKey("ios", udid);
    // Fix round 1: a second Delete while one runs is `busy` (the UI must not say "open in a chat").
    if (this.deleting.has(key)) throw new SimulatorActionFailed({ reason: "busy" });
    const sessionId = this.byDevice.get(key);
    const session = sessionId === undefined ? undefined : this.sessions.get(sessionId);
    if (this.opening.has(key) || this.booting.has(key) || (session !== undefined && !session.ended)) {
      throw new SimulatorActionFailed({ reason: "in-use" });
    }
    this.deleting.add(key);
    const attempt = (async () => {
      await deleteSimulator(this.opts.paths.simSet, udid);
      const entry = this.started.get(key);
      if (entry !== undefined && entry.kind === "ios") {
        this.started.delete(key);
        entry.guard.cancel();
      }
      rmSync(this.bootMarker(udid), { force: true });
      this.lightweight.delete(udid);
      this.lightweightFailed.delete(udid);
      this.measured.delete(udid);
    })();
    this.opening.set(key, attempt);
    try {
      await attempt;
    } finally {
      this.deleting.delete(key);
      if (this.opening.get(key) === attempt) this.opening.delete(key);
    }
  }

  /**
   * Fix round 1 (`device_install_app` on Android): installs an .apk on a running AVD this server
   * started, through Aftermath's own scoped adb. The caller (the tool) has checked the chat owns it.
   */
  async installApk(avd: string, apk: string, timeoutMs: number): Promise<void> {
    if (this.started.get(deviceKey("android", avd))?.kind !== "android") throw new AdbUnavailable("This emulator was not started by Aftermath, so Aftermath does not install on it.");
    const emulator = (await runningEmulators(this.opts.paths.discoveryDir)).find((r) => r.avd === avd);
    if (emulator?.adbPort === undefined) throw new AdbUnavailable("adb is not available: the emulator reported no adb port.");
    await this.adb.install(avd, emulator.adbPort, apk, timeoutMs);
  }

  // ------------------------------------------------------------ opening

  /**
   * `by`: the paired account opening it (Task 12), undefined for this Mac's own window. `person`: a
   * paired non-owner (fix round 2, N1): from the holding chat it is re-granted only a session that
   * is already theirs; another's answers `DeviceInUse`, and Take over (attributed) is the way in.
   */
  async open(platform: DevicePlatform, id: string, chatKey: string, by?: string, person = false, opener: DeviceOpener = "panel"): Promise<DeviceOpened> {
    if (this.stopping) throw new DeviceUnavailable({ reason: "server-stopping" });
    // A chat that opens a device again claims it anew: a release its ended run deferred is off.
    this.pendingRelease.delete(chatKey);
    const key = deviceKey(platform, id);
    // Serialised per device: a second chat waits for a boot in progress, then sees its owner.
    const previous = this.opening.get(key) ?? Promise.resolve();
    const attempt = previous.catch(() => undefined).then(() => this.openNow(platform, id, chatKey, by, person, opener));
    this.opening.set(key, attempt);
    try {
      return await attempt;
    } finally {
      if (this.opening.get(key) === attempt) this.opening.delete(key);
    }
  }

  /** Abandons `chatKey`'s boot of this device, if one is running. */
  /** `by`, `person`: as `open`; a person cancels only a boot of their own open (fix round 2). */
  cancelOpen(platform: DevicePlatform, id: string, chatKey: string, by?: string, person = false): void {
    const booting = this.booting.get(deviceKey(platform, id));
    if (booting !== undefined && booting.chatKey === chatKey && (!person || booting.by === by)) booting.abort.abort();
  }

  private async openNow(platform: DevicePlatform, id: string, chatKey: string, by?: string, person = false, opener: DeviceOpener = "panel"): Promise<DeviceOpened> {
    if (this.stopping) throw new DeviceUnavailable({ reason: "server-stopping" });
    const key = deviceKey(platform, id);
    const existingId = this.byDevice.get(key);
    const existing = existingId === undefined ? undefined : this.sessions.get(existingId);
    if (existing !== undefined && !existing.ended) {
      if (existing.chatKey === chatKey && (!person || existing.grantedTo === by)) return this.grant(existing, by);
      throw new DeviceInUse({
        reason: "in-use",
        chatKey: existing.chatKey,
        title: await this.opts.titleOf(existing.chatKey),
        deviceSessionId: existing.id,
        ...(existing.takenBy === undefined ? {} : { actor: existing.takenBy }),
      });
    }
    // Final wave I6 (owner ruling 2026-12-02): a person never boots a device (an owner's AVD, a
    // simulator of the private set). Only a session already running opens for them: their own
    // (above), or another chat's through the attributed take-over (`DeviceInUse` above).
    // Remote final wave (device #3, closing patch N1): one answer for every device not running for
    // them, whether it exists unbooted or not at all: `owner-only` ("Only the owner can start this
    // device"), the answer a device a hidden chat holds gets too, so no answer tells the three apart.
    if (person) throw new DeviceUnavailable({ reason: "owner-only" });
    const booting: Booting = { chatKey, abort: new AbortController(), by };
    this.booting.set(key, booting);
    let session: Session;
    try {
      session =
        platform === "ios" ? await this.openIos(id, chatKey, booting.abort.signal, opener) : await this.openAndroid(id, chatKey, booting.abort.signal);
    } finally {
      if (this.booting.get(key) === booting) this.booting.delete(key);
    }
    if (this.stopping) {
      session.helper?.kill();
      throw new DeviceUnavailable({ reason: "server-stopping" });
    }
    this.sessions.set(session.id, session);
    this.byDevice.set(key, session.id);
    return this.grant(session, by);
  }

  /** Where the boot marker of a simulator this server booted lives (see `guard.ts` SHUTDOWN_GUARD). */
  private bootMarker(udid: string): string {
    return join(this.opts.markerDir, `${udid.replace(/[^A-Za-z0-9-]/g, "_")}.booted`);
  }

  private async probe(binary: string): Promise<boolean> {
    if (this.probeAnswer !== null) return this.probeAnswer.ok;
    const answer = await probeHelper(binary);
    if (answer.definitive) this.probeAnswer = answer;
    else log(`device helper probe gave no answer (${answer.reason ?? "unknown"}); asked again next time`);
    return answer.ok;
  }

  private async openIos(udid: string, chatKey: string, signal: AbortSignal, opener: DeviceOpener = "panel"): Promise<Session> {
    const { simSet } = this.opts.paths;
    const listed = (await listIos(simSet)).find((d) => d.udid === udid);
    if (listed === undefined) throw new DeviceUnavailable({ reason: "not-found" });
    let state: IosDevice["state"] | "missing" = listed.state;
    const binary = helperPath(this.opts.helperOverride);
    if (binary === null) throw new DeviceUnavailable({ reason: "helper-missing" });
    if (!(await this.probe(binary))) throw new DeviceUnavailable({ reason: "unsupported-xcode" });
    // Card 2026-12-11: Lightweight mode only for a simulator Aftermath boots now (never one running).
    const slimAfterBoot = state === "shutdown" ? await this.slimBeforeBoot(udid, listed.runtime, chatKey, opener, signal) : false;
    if (slimAfterBoot !== false) state = slimAfterBoot.state;
    if (state !== "booted") await this.bootIos(udid, state, signal);
    if (slimAfterBoot !== false) await this.slimAfterBoot(udid, slimAfterBoot, signal);

    const session: Session = {
      id: randomUUID(),
      platform: "ios",
      deviceId: udid,
      chatKey,
      screen: { width: 1, height: 1, scale: 1 },
      orientation: "portrait",
      capKey: null,
      subscriber: null,
      ended: false,
      helper: null,
      config: null,
      paused: false,
      android: null,
      grantedSeq: 0,
      promptShown: false,
      promptCheck: null,
      promptCheckedAt: 0,
      lastActive: Date.now(),
    };
    // The stop snapshots the live helpers: one spawned after it would escape its kill.
    if (this.stopping) throw new DeviceUnavailable({ reason: "server-stopping" });
    if (signal.aborted) throw new DeviceUnavailable({ reason: "cancelled" });
    const helper = spawnHelper(binary, udid, simSet, {
      onConfig: (config) => {
        session.config = config;
        const sub = session.subscriber;
        if (sub !== null) sub.sink.push(jsonMessage({ type: "config", codec: "avc", ...config }));
      },
      onUnit: (frame, keyframe) => this.forwardUnit(session, frame, keyframe),
      onState: (orientation) => {
        session.orientation = orientation;
        session.subscriber?.sink.push(jsonMessage({ type: "screen", screen: session.screen, orientation }));
      },
      onExit: () => {
        this.helpers.delete(helper);
        this.opts.record.remove(helper.pid);
        if (!session.ended) this.endSession(session, "device-gone");
        void this.forgetIfShutDown(udid);
      },
    });
    this.helpers.add(helper);
    session.helper = helper;
    void this.recordProcess(helper.pid);
    const hello = await Promise.race([
      helper.hello,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("hello timed out")), HELLO_MS).unref()),
    ]).catch(async (error: unknown) => {
      session.ended = true;
      await helper.close();
      const reason = error instanceof Error ? error.message : "";
      throw new DeviceUnavailable({ reason: reason === "unsupported-xcode" ? "unsupported-xcode" : "boot-failed" });
    });
    session.screen = hello.screen;
    session.orientation = hello.orientation;
    // Nobody watches yet: no frames until a socket attaches.
    helper.send({ type: "pause" });
    session.paused = true;
    return session;
  }

  /**
   * Card 2026-12-11 (Lightweight mode, `simslim.ts`), before Aftermath boots a shut-down simulator:
   * its choice (a first boot records the default: on for Claude's device tools and card chats, off
   * for the owner's own opens), written into it before boot where the runtime keeps it, or undone
   * (`off`) when it was turned off. A simslim failure never blocks the boot: it is logged, the row
   * shows a notice, and the simulator boots stock. False when simslim is not installed. `state`:
   * the simulator's state after (simslim may leave one it booted up: it is shut down again first).
   */
  private async slimBeforeBoot(
    udid: string,
    runtime: string,
    chatKey: string,
    opener: DeviceOpener,
    signal: AbortSignal,
  ): Promise<false | { readonly state: IosDevice["state"] | "missing"; readonly noReboot: boolean; readonly slim: boolean }> {
    const simslim = this.simslimBinary();
    if (simslim === null) return false;
    const { simSet } = this.opts.paths;
    let pref = this.lightweight.get(udid);
    if (pref === undefined) {
      const card = opener === "agent" ? true : await (this.opts.isCardChat?.(chatKey) ?? Promise.resolve(false)).catch(() => false);
      pref = { on: card, applied: false };
      this.lightweight.set(udid, pref);
    }
    const persistent = slimPersistsBeforeBoot(runtime);
    let args: string[] | null = null;
    if (pref.on && persistent && !pref.applied) args = simslimOnArgs(simSet, udid, "pre-boot");
    else if (!pref.on && pref.applied) args = simslimOffArgs(simSet, udid);
    let state: IosDevice["state"] | "missing" = "shutdown";
    if (args !== null) {
      // Review finding 2: `--preserve-boot-state` boots the simulator itself for up to minutes. A
      // server that dies meanwhile must not leave it up, so it runs under a shutdown guard whose
      // marker is written first (the simulator was shut down and it is simslim's boot, on our
      // behalf); both go once it is down again, before Aftermath's own boot makes its own.
      const marker = this.bootMarker(udid);
      writeFileSync(marker, `${udid}\n`, { mode: 0o600 });
      const guard = guardShutdown([xcrun(), ...simctlArgs(simSet, ["shutdown", udid])], process.env, marker);
      this.simslimGuards.set(udid, guard);
      const guardPid = guard.child.pid;
      if (guardPid !== undefined) void this.recordProcess(guardPid);
      void guard.exited.then(() => {
        if (guardPid !== undefined) this.opts.record.remove(guardPid);
      });
      try {
        const out = await run(simslim, args, SIMSLIM_PRE_BOOT_MS, signal);
        if (out.ok) {
          // Follow-up finding: the run may take minutes, and the owner may flip the switch meanwhile
          // (`setLightweight`): keep their choice now, record only what simslim did.
          this.lightweight.set(udid, { on: this.lightweight.get(udid)?.on ?? pref.on, applied: pref.on });
          this.lightweightFailed.delete(udid);
        } else if (pref.on) {
          log(`device: simslim on failed; booting the simulator stock (${firstLine(out.stderr)})`);
          this.lightweightFailed.set(udid, "on");
        } else {
          // Its profile stays written into the simulator (`applied` stays true): it boots slim.
          log(`device: simslim off failed; the simulator boots lightweight still (${firstLine(out.stderr)})`);
          this.lightweightFailed.set(udid, "off");
        }
        state = await this.downAfterSimslim(udid);
      } finally {
        // Released by the server's stop meanwhile: the guard is doing its job (and owns the marker).
        if (this.simslimGuards.get(udid) === guard) {
          this.simslimGuards.delete(udid);
          guard.cancel();
          rmSync(marker, { force: true });
        }
      }
      if (signal.aborted) throw new DeviceUnavailable({ reason: this.stopping ? "server-stopping" : "cancelled" });
    } else if (!pref.on) {
      this.lightweightFailed.delete(udid);
    }
    const applied = this.lightweight.get(udid)?.applied ?? false;
    return { state, noReboot: pref.on && !persistent, slim: pref.on && persistent && applied };
  }

  /**
   * A simulator simslim booted (`--preserve-boot-state` returns it shut down, but a failure or a
   * cancel may not): shut down again, so Aftermath's boot below is its own, under its guard.
   */
  private async downAfterSimslim(udid: string): Promise<IosDevice["state"] | "missing"> {
    const { simSet } = this.opts.paths;
    const state = await iosState(simSet, udid);
    if (state !== "booted" && state !== "booting") return state;
    await run(xcrun(), simctlArgs(simSet, ["shutdown", udid]), SIMCTL_BOOT_CALL_MS);
    return iosState(simSet, udid);
  }

  /**
   * After Aftermath's boot: an older runtime is slimmed for this boot only (`--no-reboot`); a slim
   * simulator's footprint is measured in the background (the row shows it).
   */
  private async slimAfterBoot(udid: string, plan: { readonly noReboot: boolean; readonly slim: boolean }, signal: AbortSignal): Promise<void> {
    const simslim = this.simslimBinary();
    if (simslim === null) return;
    const { simSet } = this.opts.paths;
    let slim = plan.slim;
    if (plan.noReboot) {
      const out = await run(simslim, simslimOnArgs(simSet, udid, "no-reboot"), SIMSLIM_NO_REBOOT_MS, signal);
      if (out.ok) this.lightweightFailed.delete(udid);
      else {
        log(`device: simslim on --no-reboot failed; the simulator runs stock (${firstLine(out.stderr)})`);
        this.lightweightFailed.set(udid, "on");
      }
      slim = out.ok;
    }
    if (!slim || signal.aborted) return;
    void run(simslim, simslimMeasureArgs(simSet, udid), SIMSLIM_MEASURE_MS).then((out) => {
      const memory = out.ok ? parseMeasure(out.stdout) : null;
      if (memory !== null) this.measured.set(udid, memory);
    });
  }

  /**
   * Gets a simulator that is not booted to `booted`. Only a `shutdown` one is booted by
   * Aftermath, always under its shutdown guard (made before `simctl boot`, so a server that dies
   * mid-boot still shuts it down); a `shutting-down` one is waited out first. A `booting` one was
   * booted by someone else: it is waited for, never adopted. Anything else is `busy`.
   */
  private async bootIos(udid: string, state: string, signal: AbortSignal): Promise<void> {
    const { simSet } = this.opts.paths;
    let now = state;
    const settleBy = Date.now() + SETTLE_MS;
    if (now === "shutting-down") log("device: waiting out a simulator that is shutting down before booting it");
    while (now === "shutting-down") {
      if (signal.aborted) throw new DeviceUnavailable({ reason: "cancelled" });
      if (Date.now() > settleBy) throw new DeviceUnavailable({ reason: "busy" });
      await sleep(SETTLE_POLL_MS);
      now = await iosState(simSet, udid);
    }
    if (now === "booted") return;
    if (now === "shutdown") {
      const key = deviceKey("ios", udid);
      const marker = this.bootMarker(udid);
      let entry = this.started.get(key);
      if (entry === undefined) {
        // A marker left by an earlier boot of this device is not this boot's.
        rmSync(marker, { force: true });
        const guard = guardShutdown([xcrun(), ...simctlArgs(simSet, ["shutdown", udid])], process.env, marker);
        entry = { kind: "ios", udid, guard };
        this.started.set(key, entry);
        if (guard.child.pid !== undefined) void this.recordProcess(guard.child.pid);
        void guard.exited.then(() => {
          if (guard.child.pid !== undefined) this.opts.record.remove(guard.child.pid);
        });
      }
      // Never aborted half-way (a cancel or the server's stop waits for its answer, bounded): a
      // killed `simctl boot` could not say whether the device was already booted by someone else.
      const call = run(xcrun(), simctlArgs(simSet, ["boot", udid]), SIMCTL_BOOT_CALL_MS);
      this.bootCalls.add(call);
      const booted = await call.finally(() => this.bootCalls.delete(call));
      // Our boot succeeded: from now on, and only now, the guard's shutdown is ours to run.
      if (booted.ok) writeFileSync(marker, `${udid}\n`, { mode: 0o600 });
      if (booted.ok && signal.aborted) {
        // Abandoned (cancel or the server's stop): the device goes back to shut down.
        this.started.delete(key);
        entry.guard.release();
        throw new DeviceUnavailable({ reason: this.stopping ? "server-stopping" : "cancelled" });
      }
      if (!booted.ok && /current state: Booted/i.test(booted.stderr)) {
        // Someone else booted it between our state read and our boot (the owner, say): it is
        // not ours. Its guard goes without its job, so the device is never shut down at quit.
        this.started.delete(key);
        entry.guard.cancel();
        log("device: a simulator was booted by someone else first; not adopting it");
      } else if (!booted.ok) {
        // No marker: the guard would do nothing; it goes without its job.
        this.started.delete(key);
        entry.guard.cancel();
        if (signal.aborted) throw new DeviceUnavailable({ reason: this.stopping ? "server-stopping" : "cancelled" });
        throw new DeviceUnavailable({ reason: "boot-failed" });
      }
    } else if (now === "booting") {
      log("device: waiting for a simulator boot Aftermath did not start (not adopting it)");
    } else {
      throw new DeviceUnavailable({ reason: now === "missing" ? "not-found" : "busy" });
    }
    // Waits for the boot (ours or someone else's) to finish; never `-b`, which would boot it.
    const ready = await run(xcrun(), simctlArgs(simSet, ["bootstatus", udid]), IOS_BOOT_MS, signal);
    if (ready.ok) return;
    if (signal.aborted) {
      const entry = this.started.get(deviceKey("ios", udid));
      if (entry !== undefined) {
        this.started.delete(deviceKey("ios", udid));
        entry.guard.release();
      }
      throw new DeviceUnavailable({ reason: "cancelled" });
    }
    throw new DeviceUnavailable({ reason: "boot-failed" });
  }

  /**
   * Hotfix 2026-12-09 (`sim-reaper.ts`): ends sessions nothing watches or uses, then shuts down the
   * simulators of Aftermath's set that have been up and unowned for `SIM_IDLE_MS`: through their
   * guard when this server booted them, else with `simctl --set <set> shutdown`. Resolves how many
   * were shut down. Never overlaps itself; nothing while the server stops.
   */
  async reapIdle(now: number = Date.now()): Promise<number> {
    if (this.reaping || this.stopping) return 0;
    this.reaping = true;
    try {
      for (const session of [...this.sessions.values()]) {
        if (session.platform !== "ios" || session.ended) continue;
        // Review round 2, finding 1: a chat with a live turn owns its device however long it goes
        // without a device tool (a 12-minute build); its idle time counts from the turn's end.
        const live = this.chatLive(session.chatKey);
        if (live) session.lastActive = now;
        if (!sessionIdle({ live, watched: session.subscriber !== null, lastActive: session.lastActive }, now, this.opts.simIdleMs)) continue;
        log("device reaper: ended a simulator session no tab or tool used");
        const key = deviceKey("ios", session.deviceId);
        this.endSession(session, "closed");
        // Its idle time counts from its last use, not from now.
        this.unownedSince.set(key, Math.min(this.unownedSince.get(key) ?? session.lastActive, session.lastActive));
      }
      const listed = await listIos(this.opts.paths.simSet);
      if (this.stopping) return 0;
      const views: SimView[] = listed.map((d) => {
        const key = deviceKey("ios", d.udid);
        const sessionId = this.byDevice.get(key);
        const session = sessionId === undefined ? undefined : this.sessions.get(sessionId);
        return {
          key,
          udid: d.udid,
          up: d.state === "booted" || d.state === "booting",
          tracked: this.started.get(key)?.kind === "ios",
          owned:
            (session !== undefined && !session.ended) || this.opening.has(key) || this.booting.has(key) || this.deleting.has(key),
        };
      });
      const idle = simsToShutDown(views, this.unownedSince, now, this.opts.simIdleMs);
      for (const sim of idle) {
        const entry = this.started.get(sim.key);
        if (entry !== undefined && entry.kind === "ios") {
          this.started.delete(sim.key);
          entry.guard.release();
        } else {
          await run(xcrun(), simctlArgs(this.opts.paths.simSet, ["shutdown", sim.udid]), SIMCTL_BOOT_CALL_MS);
        }
      }
      if (idle.length > 0) log(`device reaper: shut down ${idle.length} idle simulator(s)`);
      return idle.length;
    } finally {
      this.reaping = false;
    }
  }

  /** A simulator Aftermath booted that is no longer booted (shut down elsewhere): its guard is cancelled. */
  private async forgetIfShutDown(udid: string): Promise<void> {
    const entry = this.started.get(deviceKey("ios", udid));
    if (entry === undefined || entry.kind !== "ios" || this.stopping) return;
    const state = await iosState(this.opts.paths.simSet, udid);
    if (state === "booted" || state === "booting") return;
    this.started.delete(deviceKey("ios", udid));
    entry.guard.cancel();
  }

  private async openAndroid(avdName: string, chatKey: string, signal: AbortSignal): Promise<Session> {
    const { paths } = this.opts;
    if (paths.sdk === null) throw new DeviceUnavailable({ reason: "sdk-missing" });
    const avd = (await listAvds(paths.avdHome)).find((a) => a.avd === avdName);
    if (avd === undefined) throw new DeviceUnavailable({ reason: "not-found" });
    const key = deviceKey("android", avdName);
    let started = this.started.get(key);
    if (started === undefined) {
      // Running, and not started by this server: the owner's (or another tool's). Never touched.
      if ((await runningEmulators(paths.discoveryDir)).some((r) => r.avd === avdName)) {
        throw new DeviceUnavailable({ reason: "foreign-emulator" });
      }
      const booted = await bootAndroid({
        emulatorBinary: emulatorBinaryOf(paths.sdk),
        avd,
        discoveryDir: paths.discoveryDir,
        bootMs: ANDROID_BOOT_MS,
        env: process.env,
        onProcess: (pid) => void this.recordProcess(pid),
        adb: this.adb,
        keyHome: this.opts.androidKeyHome,
        avdHome: paths.avdHome,
        // A boot in progress ends through its signal (the server's stop aborts it too), and a
        // server that dies mid-boot closes the guard's stdin like any other.
        signal,
      }).catch((error: unknown) => {
        if (error instanceof BootCancelled) throw new DeviceUnavailable({ reason: "cancelled" });
        log(`android boot failed: ${error instanceof Error ? error.message : "unknown"}`);
        throw new DeviceUnavailable({ reason: "boot-failed" });
      });
      const emulatorPid = booted.handle.emulatorPid;
      started = { kind: "android", avd: avdName, guard: booted.guard, handle: booted.handle, proc: await this.identifyFirmly(emulatorPid), pid: emulatorPid };
      this.started.set(key, started);
      this.watchLiveness();
      const entry = started;
      const guardPid = booted.guard.child.pid;
      void booted.guard.exited.then(() => {
        if (guardPid !== undefined) this.opts.record.remove(guardPid);
        this.opts.record.remove(emulatorPid);
        if (this.started.get(key) === entry) this.started.delete(key);
        const id = this.byDevice.get(key);
        const session = id === undefined ? undefined : this.sessions.get(id);
        if (session !== undefined && !session.ended) this.endSession(session, "device-gone");
      });
    }
    if (started.kind !== "android") throw new DeviceUnavailable({ reason: "boot-failed" });
    return {
      id: randomUUID(),
      platform: "android",
      deviceId: avdName,
      chatKey,
      screen: started.handle.screen,
      orientation: "portrait",
      capKey: null,
      subscriber: null,
      ended: false,
      helper: null,
      config: null,
      paused: true,
      android: started.handle,
      grantedSeq: 0,
      promptShown: false,
      promptCheck: null,
      promptCheckedAt: 0,
      lastActive: Date.now(),
    };
  }

  /**
   * An emulator Aftermath started that is positively no longer the recorded process (gone, or
   * its pid now another process): its guard is released. A `ps` that gives no answer (timed out
   * under load, could not spawn) proves nothing: `kill(pid, 0)` decides, and when even that cannot
   * tell, the emulator counts as alive until the next tick. One tick at a time.
   */
  private async checkEmulators(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      for (const entry of [...this.started.values()]) {
        if (entry.kind !== "android" || entry.pid === 0) continue;
        if (this.emulatorGone(entry, await identifyChecked(entry.pid))) entry.guard.release();
      }
    } finally {
      this.checking = false;
      // Nothing left to watch: no more wake-ups until the next emulator starts.
      if (!this.hasStartedEmulator() && this.liveness !== null) {
        clearInterval(this.liveness);
        this.liveness = null;
      }
    }
  }

  private emulatorGone(entry: Extract<Started, { kind: "android" }>, now: Awaited<ReturnType<typeof identifyChecked>>): boolean {
    if (now.kind === "proc") {
      return entry.proc !== null && (now.proc.startedAt !== entry.proc.startedAt || now.proc.pgid !== entry.proc.pgid);
    }
    if (now.kind === "gone") return true;
    try {
      process.kill(entry.pid, 0);
      return false;
    } catch (error) {
      return (error as { code?: unknown }).code === "ESRCH";
    }
  }

  /** The emulator's identity, asked again while `ps` gives no answer (bounded), so pid reuse stays detectable. */
  private async identifyFirmly(pid: number): Promise<SuiteProc | null> {
    for (let attempt = 0; attempt < IDENTIFY_ATTEMPTS; attempt += 1) {
      const now = await identifyChecked(pid);
      if (now.kind === "proc") return now.proc;
      if (now.kind === "gone") return null;
      await sleep(IDENTIFY_RETRY_MS);
    }
    return null;
  }

  private async recordProcess(pid: number): Promise<void> {
    // A `ps` that cannot even spawn (a sandbox denying it) is no answer, as its failure is.
    const proc = await identify(pid).catch(() => null);
    if (proc !== null) this.opts.record.add(proc);
  }

  /** A fresh capability for the session (any older one is revoked). */
  private grant(session: Session, by?: string): DeviceOpened {
    session.lastActive = Date.now();
    session.grantedTo = by;
    if (session.capKey !== null) this.caps.delete(session.capKey);
    const cap = randomBytes(CAP_BYTES).toString("base64url");
    session.capKey = keyOf(cap);
    this.caps.set(session.capKey, session.id);
    this.grantSeq += 1;
    session.grantedSeq = this.grantSeq;
    this.lastDeviceOf.set(session.chatKey, deviceKey(session.platform, session.deviceId));
    return { deviceSessionId: session.id, screen: session.screen, stream: `${DEVICE_PATH}?${DEVICE_CAP_PARAM}=${cap}`, buttons: this.buttonsOf(session) };
  }

  private buttonsOf(session: Session): ReadonlyArray<DeviceButton> {
    return session.platform === "ios" ? IOS_BUTTON_LIST : (session.android?.buttons() ?? []);
  }

  // ------------------------------------------------------------ Claude's tools (Task 4)

  /**
   * The device `chatKey`'s tools act on: the one last opened (or taken over) in this chat, while
   * the chat still owns it. Never another device: one taken by another chat is `taken` (with that
   * chat's title), one closed or gone is `ended`, even while the chat has another device open.
   */
  async toolTarget(chatKey: string): Promise<ToolTarget | NoToolTarget> {
    const last = this.lastDeviceOf.get(chatKey);
    if (last === undefined) return { kind: "none" };
    const id = this.byDevice.get(last);
    const session = id === undefined ? undefined : this.sessions.get(id);
    if (session === undefined || session.ended) return { kind: "ended" };
    if (session.chatKey !== chatKey) return { kind: "taken", title: await this.opts.titleOf(session.chatKey) };
    session.lastActive = Date.now();
    return {
      sessionId: session.id,
      platform: session.platform,
      deviceId: session.deviceId,
      screen: session.screen,
      orientation: session.orientation,
      buttons: this.buttonsOf(session),
      simSet: this.opts.paths.simSet,
      android: session.android,
      helper: session.helper,
    };
  }

  /**
   * The chat owns an open device now: its newest device's session is live and still its own. The
   * device tools are attached to a turn only then (plan Task 4: "the chat has a device").
   */
  hasDevice(chatKey: string): boolean {
    const last = this.lastDeviceOf.get(chatKey);
    const id = last === undefined ? undefined : this.byDevice.get(last);
    const session = id === undefined ? undefined : this.sessions.get(id);
    return session !== undefined && !session.ended && session.chatKey === chatKey;
  }

  /** True while `sessionId` is live and owned by `chatKey` (checked again right before each action). */
  ownedBy(sessionId: string, chatKey: string): boolean {
    const session = this.sessions.get(sessionId);
    return session !== undefined && !session.ended && session.chatKey === chatKey;
  }

  // ------------------------------------------------------------ ownership

  /** `actor`: a paired account took it (Task 12); the old owner's stream and its next `DeviceInUse` say who. */
  async takeOver(sessionId: string, chatKey: string, actor?: Actor): Promise<DeviceOpened> {
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.ended) throw new DeviceSessionNotFound({ deviceSessionId: sessionId });
    if (session.chatKey !== chatKey) {
      session.chatKey = chatKey;
      session.takenBy = actor;
      if (session.capKey !== null) this.caps.delete(session.capKey);
      session.capKey = null;
      this.detachCurrent(session, { type: "ended", reason: "taken-over", ...(actor === undefined ? {} : { actor }) }, DEVICE_STREAM_ENDED_CODE);
    }
    return this.grant(session, actor?.accountId);
  }

  /** Task 12: the chat a live session belongs to now; undefined for an unknown or ended one. */
  chatOfSession(sessionId: string): string | undefined {
    const session = this.sessions.get(sessionId);
    return session === undefined || session.ended ? undefined : session.chatKey;
  }

  /** Task 12 fix round 1: the paired account a live session's current capability was granted to. */
  grantedToOf(sessionId: string): string | undefined {
    const session = this.sessions.get(sessionId);
    return session === undefined || session.ended ? undefined : session.grantedTo;
  }

  /** Task 12: the chat holding a device (its live session's, or the one booting it); undefined when free. */
  holderOf(platform: DevicePlatform, id: string): string | undefined {
    const key = deviceKey(platform, id);
    const sessionId = this.byDevice.get(key);
    const session = sessionId === undefined ? undefined : this.sessions.get(sessionId);
    if (session !== undefined && !session.ended) return session.chatKey;
    return this.booting.get(key)?.chatKey;
  }

  /** Task 12: the chat a capability's session belongs to now, while the capability is valid. */
  chatOfCap(cap: string): string | undefined {
    const id = this.lookup(cap);
    return id === null ? undefined : this.chatOfSession(id);
  }

  close(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.ended) return;
    this.endSession(session, "closed");
  }

  /**
   * Sends one input event. An Android rotation resolves once the emulator reports it (then the
   * stream gets `screen` with the new orientation, as the iOS helper's acknowledgement does), and
   * fails `DeviceInputFailed` when it does not; every other event is sent in order, not awaited.
   */
  async input(sessionId: string, event: DeviceInputEvent): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.ended) throw new DeviceSessionNotFound({ deviceSessionId: sessionId });
    session.lastActive = Date.now();
    if (session.helper !== null) {
      if (event.type === "button" && !IOS_BUTTONS.has(event.name)) return;
      session.helper.input(event);
      return;
    }
    const android = session.android;
    if (android === null) return;
    if ((event.type === "touch" && event.phase === "down") || event.type === "button" || event.type === "key") this.checkPrompt(session, android);
    if ((event.type === "button" || event.type === "key") && !android.keyboard) {
      // Through adb (no keyboard): an adb that is off says why, in the tab (fix round 2).
      try {
        await android.apply(event);
      } catch (error) {
        if (error instanceof DeviceActionUnsupported) throw new DeviceInputFailed({ reason: "adb-off", detail: error.message });
        log(`android: a ${event.type} through adb failed`);
      }
      return;
    }
    if (event.type !== "rotate") {
      android.input(event);
      return;
    }
    try {
      await android.apply(event);
    } catch {
      log(`android: a rotation to ${event.to} was not confirmed`);
      throw new DeviceInputFailed({ reason: "rotation-unconfirmed" });
    }
    if (session.ended) return;
    session.orientation = event.to;
    session.subscriber?.sink.push(jsonMessage({ type: "screen", screen: session.screen, orientation: event.to }));
  }

  /**
   * Task 5: after the owner's input on an Android device, whether Android shows its "Allow USB
   * debugging?" prompt for another adb (Android Studio's, whose key the AVD does not trust); the
   * tab is told when that changes (`adb-prompt`, with fixed copy). One check at a time, at most one
   * per `PROMPT_CHECK_EVERY_MS`; never on a timer (nothing runs while the owner does nothing).
   */
  private checkPrompt(session: Session, android: AndroidDeviceHandle): void {
    const now = Date.now();
    if (session.promptCheck !== null || now - session.promptCheckedAt < PROMPT_CHECK_EVERY_MS) return;
    session.promptCheckedAt = now;
    session.promptCheck = android.otherAdbPrompt().then(
      (shown) => {
        session.promptCheck = null;
        if (session.ended || shown === session.promptShown) return;
        session.promptShown = shown;
        log(`android: the USB debugging prompt for another adb is ${shown ? "shown" : "gone"}`);
        session.subscriber?.sink.push(jsonMessage({ type: "adb-prompt", shown, text: ADB_COPY.otherPrompt }));
      },
      () => {
        session.promptCheck = null;
      },
    );
  }

  private endSession(session: Session, reason: "closed" | "device-gone" | "server-stopping"): void {
    session.ended = true;
    // Review I5: a closed tab is never handed over to the chat's other open device; its tools say
    // it is closed until the chat opens (or takes over) a device again.
    const key = deviceKey(session.platform, session.deviceId);
    if (session.capKey !== null) this.caps.delete(session.capKey);
    session.capKey = null;
    this.detachCurrent(session, { type: "ended", reason }, DEVICE_STREAM_ENDED_CODE);
    this.sessions.delete(session.id);
    if (this.byDevice.get(key) === session.id) this.byDevice.delete(key);
    if (session.helper !== null) void session.helper.close();
  }

  // ------------------------------------------------------------ streaming

  /** The session a capability opens, while it is valid. */
  lookup(cap: string): string | null {
    const id = this.caps.get(keyOf(cap));
    if (id === undefined) return null;
    const session = this.sessions.get(id);
    return session === undefined || session.ended ? null : id;
  }

  /** Attaches a socket (replacing an older one); returns its detach, or null when the cap died meanwhile. */
  attach(cap: string, sink: StreamSink): (() => void) | null {
    const id = this.lookup(cap);
    const session = id === null ? undefined : this.sessions.get(id);
    if (session === undefined) return null;
    session.lastActive = Date.now();
    this.detachCurrent(session, null, DEVICE_STREAM_REPLACED_CODE);
    const sub: Subscriber = { sink, awaitKeyframe: true, dropped: 0, keyframeAsked: true, androidStream: null };
    session.subscriber = sub;
    sink.push(jsonMessage({ type: "screen", screen: session.screen, orientation: session.orientation }));
    if (session.promptShown) sink.push(jsonMessage({ type: "adb-prompt", shown: true, text: ADB_COPY.otherPrompt }));
    if (session.helper !== null) {
      if (session.config !== null) sink.push(jsonMessage({ type: "config", codec: "avc", ...session.config }));
      this.requestKeyframe(session);
    } else if (session.android !== null) {
      let pending: { image: Buffer; width: number; height: number; ts: number } | null = null;
      let deflating = false;
      /** The newest picture skipped for the backlog, sent once the socket has room (or replaced). */
      let held: Uint8Array | null = null;
      let recheck: ReturnType<typeof setTimeout> | null = null;
      const fits = (message: Uint8Array): boolean => sub.sink.backlog() < IMAGE_PICTURES_UNSENT * message.byteLength;
      const send = (message: Uint8Array): void => {
        this.reportDropped(sub);
        sub.sink.push(message);
      };
      const sendHeld = (): void => {
        recheck = null;
        if (held === null || session.subscriber !== sub) {
          held = null;
          return;
        }
        if (fits(held)) {
          const message = held;
          held = null;
          send(message);
        } else recheck = setTimeout(sendHeld, HELD_PICTURE_RECHECK_MS).unref();
      };
      const deflateNext = (): void => {
        const next = pending;
        pending = null;
        if (next === null || session.subscriber !== sub) return;
        deflating = true;
        deflateRaw(next.image, { level: IMAGE_DEFLATE_LEVEL }, (error, packed) => {
          deflating = false;
          if (session.subscriber === sub && error === null) {
            const message = imageMessage(packed, next.width, next.height, next.ts);
            // A socket that is behind skips pictures (each one stands alone): at most one unsent.
            // The newest skipped one is held, replacing (and so skipping) any held before it.
            if (held !== null) {
              held = null;
              sub.dropped += 1;
            }
            if (fits(message)) send(message);
            else {
              held = message;
              if (recheck === null) recheck = setTimeout(sendHeld, HELD_PICTURE_RECHECK_MS).unref();
            }
          }
          deflateNext();
        });
      };
      sub.androidStream = session.android.stream(
        sink.width ?? DEFAULT_PANEL_WIDTH,
        (image, width, height, ts) => {
          if (session.subscriber !== sub) return;
          // One deflate at a time; a newer picture replaces one still waiting for it.
          if (pending !== null) sub.dropped += 1;
          pending = { image, width, height, ts };
          if (!deflating) deflateNext();
        },
        () => {
          // The frame source broke. When the emulator itself died (its gRPC usually fails first),
          // the session ends `device-gone`; otherwise (its gRPC restarted, say) only this socket
          // ends `stream-failed` and the capability stays, so the client can reconnect.
          setTimeout(() => {
            if (session.subscriber !== sub || session.ended) return;
            const entry = this.started.get(deviceKey("android", session.deviceId));
            void (entry === undefined || entry.kind !== "android"
              ? Promise.resolve(true)
              : identifyChecked(entry.pid).then((now) => this.emulatorGone(entry, now))
            ).then((gone) => {
              if (session.subscriber !== sub || session.ended) return;
              if (gone) {
                if (entry !== undefined) entry.guard.release();
                this.endSession(session, "device-gone");
                return;
              }
              log("android screenshot stream ended; closing the socket");
              this.detachCurrent(session, { type: "ended", reason: "stream-failed" }, DEVICE_STREAM_ENDED_CODE);
            });
          }, STREAM_END_SETTLE_MS).unref();
        },
      );
    }
    return () => {
      if (session.subscriber !== sub) return;
      session.subscriber = null;
      session.lastActive = Date.now();
      sub.androidStream?.cancel();
      if (session.helper !== null && !session.ended) {
        session.helper.send({ type: "pause" });
        session.paused = true;
      }
    };
  }

  private reportDropped(sub: Subscriber): void {
    if (sub.dropped === 0) return;
    sub.sink.push(jsonMessage({ type: "dropped", count: sub.dropped }));
    sub.dropped = 0;
  }

  /** Ends the current socket of a session, if any (`control` first when given). */
  private detachCurrent(session: Session, control: DeviceStreamControl | null, code: number): void {
    const sub = session.subscriber;
    if (sub === null) return;
    session.subscriber = null;
    session.lastActive = Date.now();
    sub.androidStream?.cancel();
    sub.sink.end(control, code);
    if (session.helper !== null && !session.ended) {
      session.helper.send({ type: "pause" });
      session.paused = true;
    }
  }

  /** The helper sends a keyframe on `resume`; a running helper is paused first to get one now. */
  private requestKeyframe(session: Session): void {
    if (session.helper === null) return;
    if (!session.paused) session.helper.send({ type: "pause" });
    session.helper.send({ type: "resume" });
    session.paused = false;
  }

  private forwardUnit(session: Session, frame: Buffer, keyframe: boolean): void {
    const sub = session.subscriber;
    if (sub === null) return;
    if (sub.sink.backlog() > STREAM_BACKLOG_BYTES) {
      // Behind: drop until the next keyframe (asked for once the socket has caught up).
      sub.dropped += 1;
      if (!sub.awaitKeyframe) sub.keyframeAsked = false;
      sub.awaitKeyframe = true;
      return;
    }
    if (sub.awaitKeyframe && !keyframe) {
      if (sub.dropped > 0) sub.dropped += 1;
      if (!sub.keyframeAsked) {
        // Caught up after drops: ask once for the keyframe that resumes the picture.
        sub.keyframeAsked = true;
        this.requestKeyframe(session);
      }
      return;
    }
    sub.awaitKeyframe = false;
    sub.keyframeAsked = false;
    this.reportDropped(sub);
    sub.sink.push(avcMessage(frame));
  }

  // ------------------------------------------------------------ the server's end

  /** Ends every session and every device Aftermath started (helpers, emulators, booted simulators). */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reaper !== null) clearInterval(this.reaper);
    if (this.releaseRetry !== null) clearInterval(this.releaseRetry);
    this.releaseRetry = null;
    this.pendingRelease.clear();
    if (this.liveness !== null) clearInterval(this.liveness);
    this.liveness = null;
    for (const booting of this.booting.values()) booting.abort.abort();
    for (const session of [...this.sessions.values()]) this.endSession(session, "server-stopping");
    this.adb.stop();
    // Helpers first (the quickest, and the only processes that need this server to end them): every
    // helper got its stdin EOF above; one that has not exited soon is SIGKILLed before the stop
    // returns (the server's exit would otherwise lose the kill).
    const helpers = [...this.helpers];
    for (const helper of helpers) if (!helper.hasExited()) void helper.close();
    await within(Promise.all(helpers.map((h) => h.exited)), STOP_WAIT_MS);
    let killed = 0;
    for (const helper of helpers) {
      if (helper.hasExited()) continue;
      helper.kill();
      killed += 1;
    }
    if (killed > 0) {
      log(`device stop: SIGKILLed ${killed} helper(s) still running after their stdin closed`);
      await within(Promise.all(helpers.map((h) => h.exited)), STOP_WAIT_MS);
    }
    // A `simctl boot` in flight answers next (bounded): only then does its guard know, from its
    // marker, whether the boot was ours. A server killed before that leaves the marker unwritten,
    // and the guard then shuts nothing down (re-review N7).
    if (this.bootCalls.size > 0) log(`device stop: waiting for ${this.bootCalls.size} simctl boot call(s)`);
    await within(Promise.all([...this.bootCalls]), STOP_BOOT_CALL_WAIT_MS);
    for (const entry of this.started.values()) {
      if (entry.kind === "android") entry.handle.close();
      // The guards finish on their own (a simulator's shutdown takes seconds), server or not.
      entry.guard.release();
    }
    this.started.clear();
    // A simslim run that may hold a simulator up: the open in flight was aborted above, but this
    // process may end before its cleanup runs. Released, the guard shuts it down itself.
    for (const guard of this.simslimGuards.values()) guard.release();
    this.simslimGuards.clear();
    await this.opts.record.flush();
  }
}

// ---------------------------------------------------------------- the Effect service

export class DeviceService extends Context.Service<DeviceService, DeviceManager>()("aftermath/DeviceService") {}

const titleLookup = (db: Context.Context<SqlClient.SqlClient>) => (chatKey: string): Promise<string> =>
  Effect.runPromise(
    Threads.get(chatKey).pipe(
      Effect.map((row) => (Option.isSome(row) ? row.value.title : DRAFT_TITLE)),
      Effect.catchCause(() => Effect.succeed(DRAFT_TITLE)),
      Effect.provideContext(db),
    ),
  );

export const deviceServiceLayer = (opts: { readonly dataDir: string; readonly testDeviceAudit: string | undefined } & DeviceTestSwitches) =>
  Layer.effect(
    DeviceService,
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      // The audit first: the boot sweep below writes to it too (fix round 3: it was set after, so a
      // sweep's own lines were never written).
      setDeviceAudit(opts.testDeviceAudit);
      setXcrun(opts.testXcrun);
      setPsFailFile(opts.testPsFailFile);
      const record = yield* Effect.promise(() => openDevicePids(opts.dataDir));
      // Markers a previous server left: its guards have run (or died); none of them is ours now.
      const markerDir = join(opts.dataDir, BOOT_MARKER_DIR);
      rmSync(markerDir, { recursive: true, force: true });
      mkdirSync(markerDir, { recursive: true, mode: 0o700 });
      // Task 5b: Aftermath's own simctl set (the dev-only test set replaces it; inert when packaged).
      const simSet = opts.testDeviceSet ?? join(opts.dataDir, SIM_SET_DIR);
      mkdirSync(simSet, { recursive: true, mode: 0o700 });
      const manager = new DeviceManager({
        paths: devicePaths(process.env, simSet),
        record,
        titleOf: titleLookup(db),
        helperOverride: opts.testDeviceHelper,
        markerDir,
        testNoAdbFile: opts.testNoAdbFile,
        androidKeyHome: join(opts.dataDir, ANDROID_KEY_HOME),
        testAdbSourceProperties: opts.testAdbSourceProperties,
        testAdbEmuScan: opts.testAdbEmuScan,
        // Card 2026-12-11: Lightweight mode through simslim when installed (never bundled).
        simslim: simslimSource(opts),
        simslimPrefsFile: join(opts.dataDir, SIMSLIM_PREFS_FILE),
        isCardChat: (chatKey) =>
          Effect.runPromise(Threads.isCardThread(chatKey).pipe(Effect.catchCause(() => Effect.succeed(false)), Effect.provideContext(db))),
        // E2E only: the reaper's idle time, and a tick at a quarter of it.
        ...(opts.testSimReapMs === undefined
          ? {}
          : { simIdleMs: opts.testSimReapMs, simReapEveryMs: Math.max(250, Math.floor(opts.testSimReapMs / 4)) }),
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => manager.stop()));
      return manager;
    }),
  );

const typed = (error: unknown): DeviceInUse | DeviceUnavailable =>
  error instanceof DeviceInUse || error instanceof DeviceUnavailable ? error : new DeviceUnavailable({ reason: "boot-failed" });

/** Task 12: the activity line a paired account's take-over leaves (`{line} by {name} (remote)`). */
export const DEVICE_TAKEN_OVER_LINE = "Took over the device";
/**
 * Closing patch N1: what a person's open of a device a hidden chat holds answers: the same as one
 * that is missing or unbooted (`owner-only`), never the holder's title or session.
 */
const PERSON_CANNOT_OPEN = new DeviceUnavailable({ reason: "owner-only" });

/**
 * The list a caller sees: only the devices `visible` keeps. Everything else on the list carries over
 * as it is: card 2026-12-11 review, the `simslim` flag was dropped here, so the Lightweight switch
 * never showed and the install hint showed with simslim installed.
 */
export const visibleDeviceList = <E, R>(
  all: DeviceList,
  visible: (platform: DevicePlatform, id: string) => Effect.Effect<boolean, E, R>,
): Effect.Effect<DeviceList, E, R> =>
  Effect.gen(function* () {
    const ios = yield* Effect.filter(all.ios, (d) => visible("ios", d.udid));
    const android = yield* Effect.filter(all.android, (d) => visible("android", d.avd));
    return { ...all, ios, android };
  });

/**
 * The device panel's RPCs. Task 12: the access guard has already admitted the call by its chat or
 * session (`chat-key`, `device-session`, `device-take-over`); here a person (a paired non-owner)
 * also never learns of a device a chat outside its projects holds: the list leaves it out, and
 * opening it answers like a device that does not exist or is not running (`owner-only`).
 */
export const deviceHandlersLayer = DeviceRpcs.toLayer(
  Effect.gen(function* () {
    const devices = yield* DeviceService;
    const access = yield* CapAccess;
    const db = yield* Effect.context<SqlClient.SqlClient>();
    /** Free, or held by a chat the caller may see. */
    const visible = (platform: DevicePlatform, id: string) => {
      const holder = devices.holderOf(platform, id);
      return holder === undefined ? Effect.succeed(true) : access.seesChat(holder);
    };
    return {
      ListDevices: () => Effect.flatMap(Effect.promise(() => devices.list()), (all) => visibleDeviceList(all, visible)),
      OpenDevice: ({ platform, id, chatKey }) =>
        Effect.flatMap(currentRemote, (remote) =>
          Effect.tryPromise({ try: () => devices.open(platform, id, chatKey, remote?.accountId, remote !== undefined && !remote.isOwner), catch: typed }),
        ).pipe(
          Effect.catchTag("DeviceInUse", (inUse) =>
            Effect.flatMap(access.seesChat(inUse.chatKey), (sees) => Effect.fail(sees ? inUse : PERSON_CANNOT_OPEN)),
          ),
        ),
      CancelDeviceOpen: ({ platform, id, chatKey }) =>
        Effect.flatMap(currentRemote, (remote) =>
          Effect.sync(() => devices.cancelOpen(platform, id, chatKey, remote?.accountId, remote !== undefined && !remote.isOwner)),
        ),
      TakeOverDevice: ({ deviceSessionId, chatKey }) =>
        attributed(db)(
          Effect.flatMap(currentActor, (actor) =>
            Effect.tryPromise({
              try: () => devices.takeOver(deviceSessionId, chatKey, actor),
              catch: (error) => (error instanceof DeviceSessionNotFound ? error : new DeviceSessionNotFound({ deviceSessionId })),
            }),
          ),
          (actor) =>
            Effect.flatMap(threadSubject(chatKey), (thread) =>
              thread === undefined
                ? Effect.void
                : addAfter({ projectId: thread.projectId, threadId: chatKey, subject: thread.title, line: DEVICE_TAKEN_OVER_LINE, actor }),
            ).pipe(Effect.catchCause(() => Effect.void)),
        ),
      // A person's input and close act only on a session granted to them (the guard checks it after
      // registering the call); checked again here in the same tick as the action (fix round 2), so a
      // take-over landing in between lets nothing through.
      CloseDevice: ({ deviceSessionId }) =>
        Effect.flatMap(currentRemote, (remote) =>
          Effect.sync(() => {
            if (remote !== undefined && !remote.isOwner && devices.grantedToOf(deviceSessionId) !== remote.accountId) return;
            devices.close(deviceSessionId);
          }),
        ),
      DeviceInput: ({ deviceSessionId, event }) =>
        Effect.flatMap(currentRemote, (remote) =>
          remote !== undefined && !remote.isOwner && devices.grantedToOf(deviceSessionId) !== remote.accountId
            ? Effect.fail(new DeviceSessionNotFound({ deviceSessionId }))
            : Effect.tryPromise({
                try: () => devices.input(deviceSessionId, event),
                catch: (error) => (error instanceof DeviceInputFailed ? error : new DeviceSessionNotFound({ deviceSessionId })),
              }),
        ),
    };
  }),
);

const simulatorFailure = (error: unknown): SimulatorActionFailed =>
  error instanceof SimulatorActionFailed ? error : new SimulatorActionFailed({ reason: "failed" });

/** Task 5b: Aftermath's own simulators (options read only; create and delete in its set only). */
export const simulatorHandlersLayer = SimulatorRpcs.toLayer(
  Effect.gen(function* () {
    const devices = yield* DeviceService;
    return {
      ListSimulatorOptions: () => Effect.promise(() => devices.simulatorOptions()),
      CreateSimulator: ({ runtime, deviceType, name }) =>
        Effect.tryPromise({ try: () => devices.createSimulator({ runtime, deviceType, name }), catch: simulatorFailure }),
      DeleteSimulator: ({ udid }) => Effect.tryPromise({ try: () => devices.deleteSimulator(udid), catch: simulatorFailure }),
      SetSimulatorLightweight: ({ udid, on }) => Effect.tryPromise({ try: () => devices.setLightweight(udid, on), catch: simulatorFailure }),
    };
  }),
);
