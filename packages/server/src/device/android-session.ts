import { randomBytes } from "node:crypto";
import { closeSync, existsSync, ftruncateSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import type { DeviceInputEvent, DeviceScreen } from "@aftermath/contracts";
import protobuf from "protobufjs";
import { runningEmulators, type AvdInfo, type RunningEmulator } from "./discovery.js";
import { audit } from "./audit.js";
import { type AdbBridge, AdbUnavailable, androidKeyEnv, ensureAdbKey, ownerAdbPublicKey, shellQuote } from "./adb.js";
import { guardEmulator, identifyChecked, type EmulatorGuard, within } from "./guard.js";
import protoText from "./proto/emulator_controller.proto?raw";

const log = (line: string): void => console.error(`[server] ${line}`);

/*
 * Android emulators over the emulator's own gRPC service (`emulator_controller.proto`, vendored
 * unchanged with its Apache-2.0 notice).
 *
 * Aftermath starts an AVD only as `emulator -avd <name> -no-window -grpc <port> -grpc-use-token
 * -no-snapshot-save -no-audio -no-boot-anim` under a guard (`guard.ts`): no window ever; gRPC on a
 * loopback port with the emulator's token auth (verified on emulator 36.2.11: `-grpc-use-token`
 * exists, the port binds 127.0.0.1, and a call without the token fails UNAUTHENTICATED); the
 * default allow-list, never an allow-all access file. The token is read from the emulator's own
 * discovery file and kept in memory only. `-no-snapshot-save`: the guard may SIGKILL an emulator
 * that is slow to stop, which must never be in the middle of writing a snapshot.
 *
 * Frames: `streamScreenshot` as raw RGB888 at the panel's pixel width (the server relays the bytes;
 * the emulator offers no JPEG, and encoding in Node would cost a core). Measured (Task 5, fixture
 * AVD, 804 × 1744, the screen changing every frame): PNG 22 pictures/s (the emulator's PNG encode
 * skipped the rest), RGB888 36/s, RGBA8888 27/s; gRPC carried at most ~155 MB/s in every format.
 * So the pictures travel by the emulator's MMAP transport: it writes each one into a file this
 * server owns (a 0700 temp dir per server process, one 0600 file per stream, removed when the stream ends)
 * and gRPC carries only the notice; the server reads the picture back (~0.5 ms). Measured: RGB888
 * over gRPC 38 pictures/s at 40-56 % of the server's CPU, over MMAP 46-47/s at 3 %. The emulator
 * may be writing the next picture during a read (the proto warns of tearing): one picture can show
 * a seam, the next one replaces it. Should the emulator send the bytes anyway, they are used.
 *
 * Keys: an AVD with `hw.keyboard=yes` (Android Studio's default) takes buttons and text as gRPC
 * `sendKey`. One without a keyboard drops every key event (measured on emulator 36.2.11: gRPC
 * keypress, keydown/keyup and evdev codes, and the console's `event send`, all ignored), so its
 * buttons and text go through Aftermath's own adb (`adb.ts`) as `input keyevent` / `input text`,
 * which reach the system in every navigation mode (gestures, two or three buttons). Without adb
 * such an AVD has no buttons and no typing: the handle says so (`buttons`, `typing`) and a tool
 * call is refused with the reason.
 */

const BOOT_POLL_MS = 500;
const DISCOVERY_POLL_MS = 200;
/** How long a fresh emulator may take to write its discovery file. */
const DISCOVERY_MS = 60_000;
const RPC_DEADLINE_MS = 5_000;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const LOOPBACK = "127.0.0.1";
/** The touch's pressure while down; 0 lifts it. */
const TOUCH_PRESSURE = 1;
/** Android's baseline density: `scale` = dpi / 160. */
const BASE_DPI = 160;
const MIN_PANEL_WIDTH = 64;
/** Bytes a pixel in the stream's raw RGB888 pictures. */
const RGB888_BYTES = 3;
/**
 * The MMAP transport's picture files: one private (0700) temp dir per server process, named by the
 * process's pid and start time (`aftermath-frames-<pid>-<start s>-XXXXXX`), so a reused pid never
 * passes for the process that made the dir.
 */
const FRAMES_DIR_PREFIX = "aftermath-frames-";
const FRAMES_DIR_OF = /^aftermath-frames-(\d+)-(\d+)-[A-Za-z0-9]+$/;
/** `ps lstart` has one-second resolution; a process's own start is computed from its uptime. */
const START_TOLERANCE_S = 2;
const MS_PER_S = 1000;
const FRAME_FILE_MODE = 0o600;
/** Fix round 2: how long an emulator stays on gRPC after a failed picture-file stream, and how many failures end the retries. */
const MMAP_RETRY_MS = 30_000;
const MMAP_MAX_FAILURES = 3;
const FRAME_FILE_ID_BYTES = 6;
/**
 * The emulator takes the handle as a `file://` path verbatim. Measured (emulator 36.2.11): a path
 * with a space, percent-encoded, crashed the emulator. Only these characters are ever handed over;
 * any other path keeps the pictures on gRPC.
 */
const SAFE_HANDLE_PATH = /^[A-Za-z0-9/._-]+$/;
const FILE_SCHEME = "file://";

const ownStartS = (): number => Math.floor((Date.now() - process.uptime() * MS_PER_S) / MS_PER_S);

/**
 * Review M2: removes the frames dirs of server processes that are gone: dirs this user owns (real
 * dirs, not links), whose pid is positively gone, or now runs a process that started after the dir
 * was made (a reused pid). A pid `ps` cannot answer for is kept; each entry is handled on its own.
 * Runs when the device service starts and when this process makes its own dir.
 */
export const sweepFrameDirs = async (): Promise<void> => {
  const root = tmpdir();
  const uid = process.getuid?.();
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const m = FRAMES_DIR_OF.exec(name);
    if (m === null) continue;
    const pid = Number(m[1]);
    const started = Number(m[2]);
    if (pid === process.pid && Math.abs(started - ownStartS()) <= START_TOLERANCE_S) continue;
    try {
      const st = lstatSync(join(root, name));
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      const now = await identifyChecked(pid);
      if (now.kind === "unknown") continue;
      if (now.kind === "proc" && Math.abs(Math.floor(now.proc.startedAt / MS_PER_S) - started) <= START_TOLERANCE_S) continue;
      // Final wave (review M5): a live process that started before the dir was made is the one that
      // made it (a server whose own start reading drifted, whatever its checkout or app is called):
      // kept. A pid whose process started after the dir was born was reused: removed. The command
      // line is never read.
      if (now.kind === "proc" && now.proc.startedAt <= st.birthtimeMs + START_TOLERANCE_S * MS_PER_S) continue;
      rmSync(join(root, name), { recursive: true, force: true });
    } catch {
      // Not ours to remove, or already gone: the next entry.
    }
  }
};

let framesDirMade: string | null = null;
let framesDirExitHook = false;
/**
 * This process's frames dir (removed when the process exits). Review M5: made again when it is
 * gone (a sweep or a temp cleaner removed it), so its streams keep the picture file, never gRPC.
 */
const framesDir = (): string => {
  if (framesDirMade !== null && existsSync(framesDirMade)) return framesDirMade;
  const first = framesDirMade === null;
  const dir = mkdtempSync(join(tmpdir(), `${FRAMES_DIR_PREFIX}${process.pid}-${ownStartS()}-`));
  framesDirMade = dir;
  if (!framesDirExitHook) {
    framesDirExitHook = true;
    process.once("exit", () => {
      if (framesDirMade !== null) rmSync(framesDirMade, { recursive: true, force: true });
    });
  }
  if (first) void sweepFrameDirs();
  else log("android: the picture-file dir was gone; made again");
  return dir;
};

/** The emulator's `Rotation.SkinRotation` each orientation shows once it has turned. */
const SKIN_ROTATION: Record<string, string> = {
  portrait: "PORTRAIT",
  "landscape-left": "LANDSCAPE",
  "portrait-upside-down": "REVERSE_PORTRAIT",
  "landscape-right": "REVERSE_LANDSCAPE",
};
/** How long a rotation may take to show in the emulator's own screenshot rotation. */
const ROTATION_CONFIRM_MS = 5_000;
const ROTATION_POLL_MS = 200;
/** A small picture is enough to read the rotation back. */
const ROTATION_PROBE_WIDTH = 64;

const ROTATION_DEGREES: Record<string, number> = {
  portrait: 0,
  "landscape-left": 90,
  "portrait-upside-down": 180,
  "landscape-right": -90,
};
/** The W3C key values the emulator maps to Android's buttons (see `KeyboardEvent.key`). */
const BUTTON_KEYS: Record<string, string> = {
  back: "GoBack",
  home: "GoHome",
  overview: "AppSwitch",
  power: "Power",
};
/** The same buttons as Android key codes, for `input keyevent` (an AVD without a keyboard). */
const BUTTON_KEYCODES: Record<string, string> = {
  back: "KEYCODE_BACK",
  home: "KEYCODE_HOME",
  overview: "KEYCODE_APP_SWITCH",
  power: "KEYCODE_POWER",
};
export const ANDROID_BUTTONS = ["back", "home", "overview", "power"] as const;
const KEYCODE_ENTER = "KEYCODE_ENTER";
const ADB_INPUT_MS = 10_000;
const SCREENSHOT_DEADLINE_MS = 15_000;
/** How long a fresh boot may take to reach `sys.boot_completed` after gRPC says booted. */
const ANDROID_READY_MS = 180_000;
const ANDROID_READY_POLL_MS = 1_000;
/** What a shell command prints instead of running while Android has not finished starting. */
const NOT_READY = "__AFTERMATH_ANDROID_NOT_READY__";
/** Task 5: the focused window's line of `dumpsys window`, and SystemUI's USB-debugging prompt in it. */
const FOCUS_LINE = "mCurrentFocus=";
const USB_DEBUGGING_PROMPT = /UsbDebuggingActivity/;
const PROMPT_CHECK_MS = 5_000;

/** `input text` takes `%s` for a space; the rest is quoted for the device's shell. */
const inputTextArg = (text: string): string => shellQuote(text.replace(/ /g, "%s"));
/** What `input text` types as given: printable ASCII (it has no path for other characters). */
const INPUT_TEXT_OK = /^[\x20-\x7e]*$/;
/**
 * `input text` reads `%s` as a space, so a literal `%s` is cut between its two characters into
 * separate calls; each piece is then typed as given (review M1).
 */
export const inputTextPieces = (line: string): string[] => {
  const pieces: string[] = [];
  let start = 0;
  for (let i = 0; i < line.length - 1; i += 1) {
    if (line[i] === "%" && line[i + 1] === "s") {
      pieces.push(line.slice(start, i + 1));
      start = i + 1;
    }
  }
  pieces.push(line.slice(start));
  return pieces.filter((p) => p !== "");
};

/** A device action that cannot run on this device; the message says why. */
export class DeviceActionUnsupported extends Error {}
/** The emulator did not report the asked-for orientation in time. */
export class RotationUnconfirmed extends Error {}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Callback<T> = (error: grpc.ServiceError | null, value?: T) => void;
interface ControllerClient extends grpc.Client {
  getStatus(req: object, md: grpc.Metadata, opts: grpc.CallOptions, cb: Callback<EmulatorStatus>): void;
  sendTouch(req: object, md: grpc.Metadata, opts: grpc.CallOptions, cb: Callback<object>): void;
  sendKey(req: object, md: grpc.Metadata, opts: grpc.CallOptions, cb: Callback<object>): void;
  setPhysicalModel(req: object, md: grpc.Metadata, opts: grpc.CallOptions, cb: Callback<object>): void;
  streamScreenshot(req: object, md: grpc.Metadata): grpc.ClientReadableStream<ScreenshotImage>;
  getScreenshot(req: object, md: grpc.Metadata, opts: grpc.CallOptions, cb: Callback<ScreenshotImage>): void;
}
interface EmulatorStatus {
  readonly booted?: boolean;
  readonly hardwareConfig?: { readonly entry?: ReadonlyArray<{ readonly key: string; readonly value: string }> };
}
interface ScreenshotImage {
  readonly format?: { readonly width?: number; readonly height?: number; readonly rotation?: { readonly rotation?: string } };
  readonly image?: Buffer;
  readonly timestampUs?: number;
}
type ControllerCtor = new (address: string, credentials: grpc.ChannelCredentials, options?: grpc.ClientOptions) => ControllerClient;

let controllerCtor: ControllerCtor | null = null;
/** Parsed once: the vendored proto (+ protobufjs's bundled `google/protobuf/empty.proto`). */
const controller = (): ControllerCtor => {
  if (controllerCtor !== null) return controllerCtor;
  const root = protobuf.parse(protoText, { keepCase: true }).root;
  const empty = protobuf.common.get("google/protobuf/empty.proto");
  if (empty !== null) root.addJSON(empty.nested ?? {});
  root.resolveAll();
  const definition = protoLoader.fromJSON(root.toJSON(), { keepCase: true, longs: Number, enums: String, defaults: true });
  const pkg = grpc.loadPackageDefinition(definition) as unknown as {
    android: { emulation: { control: { EmulatorController: ControllerCtor } } };
  };
  controllerCtor = pkg.android.emulation.control.EmulatorController;
  return controllerCtor;
};

/** A free loopback port, as the OS hands one out (released at once; the emulator binds it next). */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

export interface AndroidStream {
  readonly cancel: () => void;
}

export interface AndroidDeviceHandle {
  readonly screen: DeviceScreen;
  /** The emulator process (for the pid record). */
  readonly emulatorPid: number;
  /** `hw.keyboard=yes`: buttons and text are key events. */
  readonly keyboard: boolean;
  /** Aftermath's adb reaches this emulator (`shell` works). */
  readonly hasAdb: () => boolean;
  /** Why it does not (fixed copy), or null. */
  readonly adbProblem: () => string | null;
  /** The buttons that work now (all four with a keyboard or adb; none without either). */
  readonly buttons: () => ReadonlyArray<(typeof ANDROID_BUTTONS)[number]>;
  readonly stream: (width: number, onImage: (image: Buffer, width: number, height: number, timestampUs: number) => void, onEnd: () => void) => AndroidStream;
  /** Fire and forget (the panel): an event that cannot run is logged once per kind and dropped. */
  readonly input: (event: DeviceInputEvent) => void;
  /** The same, in order with `input`, resolved once sent; rejects `DeviceActionUnsupported` or with the failure. */
  readonly apply: (event: DeviceInputEvent) => Promise<void>;
  /**
   * Claude's typing: plain ASCII through adb `input text` when adb is there (one call per line,
   * so the device has it before the read-back), else the gRPC text key event (needs a keyboard).
   */
  readonly typeText: (text: string) => Promise<void>;
  /** One PNG of the screen at exactly `width × height` pixels (the emulator scales). */
  readonly screenshot: (width: number, height: number) => Promise<Buffer>;
  /** A device shell line through Aftermath's adb; its stdout. Rejects `DeviceActionUnsupported` without adb. */
  readonly shell: (command: string, timeoutMs: number) => Promise<Buffer>;
  /**
   * Task 5: Android's "Allow USB debugging?" prompt is in front (asked for ANOTHER adb's key:
   * Aftermath's own adb answers this, so it is trusted). False without adb, or when it cannot tell.
   */
  readonly otherAdbPrompt: () => Promise<boolean>;
  /** Closes the gRPC channel (the emulator itself is the guard's to end). */
  readonly close: () => void;
}

export interface AndroidBootOptions {
  readonly emulatorBinary: string;
  readonly avd: AvdInfo;
  readonly discoveryDir: string;
  readonly bootMs: number;
  readonly env: NodeJS.ProcessEnv;
  /** Called with each process the guard started, for the pid record. */
  readonly onProcess: (pid: number) => void;
  /** Aborted by `CancelDeviceOpen` (or the server's stop): the boot fails `cancelled`. */
  readonly signal: AbortSignal;
  /** Aftermath's own adb (buttons and text without a keyboard, apps, URLs, the UI tree). */
  readonly adb: AdbBridge;
  /** The adb server's private key home: the emulator takes its key from there (see `adb.ts`). */
  readonly keyHome: string;
  /** Where the AVDs are (named explicitly: the emulator's own home moves to `keyHome`). */
  readonly avdHome: string;
}

/** The boot was abandoned through its signal. */
export class BootCancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

const hardware = (status: EmulatorStatus): Map<string, string> =>
  new Map((status.hardwareConfig?.entry ?? []).map((e) => [e.key, e.value]));

/** Starts the AVD headless under a guard and connects once it has booted. */
export const bootAndroid = async (opts: AndroidBootOptions): Promise<{ handle: AndroidDeviceHandle; guard: EmulatorGuard }> => {
  const grpcPort = await freePort();
  const args = [
    opts.emulatorBinary,
    "-avd",
    opts.avd.avd,
    "-no-window",
    "-grpc",
    String(grpcPort),
    "-grpc-use-token",
    "-no-snapshot-save",
    "-no-audio",
    "-no-boot-anim",
  ];
  // The emulator authorizes the key in its user dir: Aftermath's private one, never the owner's
  // `~/.android/adbkey` (fix round 2), plus the owner's own PUBLIC key (Task 5: an AVD Aftermath
  // boots first must not lock Android Studio's adb out). The AVD home stays where the AVDs are.
  const ownerKey = ownerAdbPublicKey(opts.env, homedir());
  ensureAdbKey(opts.keyHome, ownerKey);
  audit("emulator-keys", [opts.avd.avd, ownerKey === null ? "aftermath" : "aftermath+owner"]);
  const env: NodeJS.ProcessEnv = { ...opts.env, ...androidKeyEnv(opts.keyHome), ANDROID_AVD_HOME: opts.avdHome };
  delete env.ANDROID_SDK_HOME;
  audit("emulator-env", [opts.avd.avd, String(env.ANDROID_AVD_HOME ?? ""), opts.avd.dir, String(env.ANDROID_EMULATOR_HOME ?? "")]);
  const guard = guardEmulator(args, env);
  if (guard.child.pid !== undefined) opts.onProcess(guard.child.pid);
  const fail = async (why: string): Promise<never> => {
    guard.release();
    await within(guard.exited, 10_000);
    throw opts.signal.aborted ? new BootCancelled() : new Error(why);
  };
  const pid = await guard.emulatorPid;
  if (pid === null) return fail("the emulator did not start");
  opts.onProcess(pid);
  const deadline = Date.now() + DISCOVERY_MS;
  let found: RunningEmulator | undefined;
  while (found === undefined) {
    if (opts.signal.aborted) return fail("cancelled");
    if (Date.now() > deadline) return fail("no discovery file");
    found = (await runningEmulators(opts.discoveryDir)).find((e) => e.pid === pid);
    if (found === undefined) await sleep(DISCOVERY_POLL_MS);
  }
  if (found.grpcPort !== grpcPort || found.grpcToken === undefined) return fail("the emulator's gRPC is not the one asked for");
  const handle = await connect(found, opts.avd, opts.bootMs, guard, opts.signal, opts.adb).catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
  return { handle, guard };
};

const connect = async (
  emulator: RunningEmulator,
  avd: AvdInfo,
  bootMs: number,
  guard: EmulatorGuard,
  signal: AbortSignal,
  adb: AdbBridge,
): Promise<AndroidDeviceHandle> => {
  const Ctor = controller();
  const client = new Ctor(`${LOOPBACK}:${emulator.grpcPort}`, grpc.credentials.createInsecure(), {
    "grpc.max_receive_message_length": MAX_MESSAGE_BYTES,
  });
  const md = new grpc.Metadata();
  md.set("authorization", `Bearer ${emulator.grpcToken}`);
  const unary = <T>(method: "getStatus" | "sendTouch" | "sendKey" | "setPhysicalModel" | "getScreenshot", req: object, deadlineMs = RPC_DEADLINE_MS): Promise<T> =>
    new Promise((resolve, reject) => {
      audit("grpc", [method, avd.avd]);
      const call = client[method] as (r: object, m: grpc.Metadata, o: grpc.CallOptions, cb: Callback<T>) => void;
      call.call(client, req, md, { deadline: Date.now() + deadlineMs }, (error, value) => (error === null ? resolve(value as T) : reject(error)));
    });

  const deadline = Date.now() + bootMs;
  let status: EmulatorStatus | null = null;
  for (;;) {
    if (signal.aborted) {
      client.close();
      throw new Error("cancelled");
    }
    if (guard.child.exitCode !== null || guard.child.signalCode !== null) throw new Error("the emulator exited while booting");
    status = await unary<EmulatorStatus>("getStatus", {}).catch(() => null);
    if (status?.booted === true) break;
    if (Date.now() > deadline) {
      client.close();
      throw new Error("boot timed out");
    }
    await sleep(BOOT_POLL_MS);
  }
  const hw = hardware(status);
  const width = Number(hw.get("hw.lcd.width")) || avd.lcd?.width || 0;
  const height = Number(hw.get("hw.lcd.height")) || avd.lcd?.height || 0;
  const density = Number(hw.get("hw.lcd.density")) || avd.lcd?.density || BASE_DPI;
  if (!(width > 0 && height > 0)) {
    client.close();
    throw new Error("no screen size");
  }
  const screen: DeviceScreen = { width, height, scale: density / BASE_DPI };

  const adbPort = emulator.adbPort;
  /** Why adb cannot reach this emulator now (fixed copy), or null. */
  const adbProblem = (): string | null => adb.problem() ?? (adbPort === undefined ? "adb is not available: the emulator reported no adb port." : null);
  const rawShell = (command: string, timeoutMs: number): Promise<Buffer> => {
    const why = adbProblem();
    if (why !== null || adbPort === undefined) return Promise.reject(new DeviceActionUnsupported(why ?? ""));
    // adb turned off mid-call (the scope gate): refused with its copy, like adb that is off.
    return adb.exec(avd.avd, adbPort, command, timeoutMs).catch((error: unknown) => {
      throw error instanceof AdbUnavailable ? new DeviceActionUnsupported(error.message) : error;
    });
  };
  const otherAdbPrompt = async (): Promise<boolean> => {
    if (adbProblem() !== null) return false;
    const out = await rawShell(`dumpsys window | grep -m1 ${FOCUS_LINE} || true`, PROMPT_CHECK_MS).catch(() => Buffer.alloc(0));
    return USB_DEBUGGING_PROMPT.test(out.toString("utf8"));
  };
  /**
   * The emulator's gRPC says `booted` before Android has finished starting its services (seen: a
   * launch through the package manager refused right after a cold boot). Every shell command asks
   * `sys.boot_completed` in the same call, so a reboot or a runtime restart mid-session is seen too
   * (review M7); while it is not set the command waits, bounded, and is run once it is.
   */
  const shell = async (command: string, timeoutMs: number): Promise<Buffer> => {
    const until = Date.now() + ANDROID_READY_MS;
    for (;;) {
      const out = await rawShell(`if [ "$(getprop sys.boot_completed)" = 1 ]; then ${command}; else echo ${NOT_READY}; fi`, timeoutMs);
      if (out.toString("latin1").trim() !== NOT_READY) return out;
      if (Date.now() > until) throw new Error("Android did not finish starting");
      await sleep(ANDROID_READY_POLL_MS);
    }
  };
  const viaAdb = (): boolean => adbProblem() === null;

  // Inputs are sent in order, one at a time: a move must never overtake its down.
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = (step: () => Promise<unknown>): Promise<void> => {
    const done = chain.then(step).then(() => undefined);
    chain = done.catch(() => undefined);
    return done;
  };
  const clamp = (v: number, max: number): number => Math.max(0, Math.min(max - 1, Math.round(v)));
  /** Review NB6: each unavailable action is logged once, per action. */
  const warned = new Set<string>();
  const unsupported = (what: string): Promise<void> => {
    if (!warned.has(what)) log(`android: ${avd.avd} has no keyboard (hw.keyboard=no) and no adb: "${what}" does not work`);
    warned.add(what);
    // The copy names why adb is off (not installed, too old, unreadable, or the scope gate).
    return Promise.reject(new DeviceActionUnsupported(adbProblem() ?? `${avd.avd} has no keyboard and adb is not available: "${what}" does not work.`));
  };

  /** Text as `input text`, a line break as Enter, in order with the other inputs. */
  const adbText = (text: string): Promise<void> => {
    // Refused before anything is typed, so nothing is ever typed twice.
    if (!INPUT_TEXT_OK.test(text.replace(/\n/g, ""))) {
      return Promise.reject(new DeviceActionUnsupported("Only plain ASCII text can be typed on this emulator through adb (no keyboard input for other characters)."));
    }
    return enqueue(async () => {
      for (const [i, line] of text.split("\n").entries()) {
        if (i > 0) await shell(`input keyevent ${KEYCODE_ENTER}`, ADB_INPUT_MS);
        for (const piece of inputTextPieces(line)) await shell(`input text ${inputTextArg(piece)}`, ADB_INPUT_MS);
      }
    });
  };
  /**
   * Claude's typing: plain ASCII through adb `input text` when adb is there; anything else (and
   * every text without adb) as the emulator's gRPC text key event, which needs a keyboard.
   */
  const typeText = (text: string): Promise<void> =>
    viaAdb() && (INPUT_TEXT_OK.test(text.replace(/\n/g, "")) || !avd.keyboard) ? adbText(text) : apply({ type: "key", text });

  const apply = (event: DeviceInputEvent): Promise<void> => {
    switch (event.type) {
      case "touch":
        return enqueue(() =>
          unary("sendTouch", {
            touches: [{ x: clamp(event.x, width), y: clamp(event.y, height), identifier: 0, pressure: event.phase === "up" ? 0 : TOUCH_PRESSURE }],
          }),
        );
      case "key": {
        if (avd.keyboard) return enqueue(() => unary("sendKey", { text: event.text }));
        if (!viaAdb()) return unsupported("typing");
        return adbText(event.text);
      }
      case "button": {
        const key = BUTTON_KEYS[event.name];
        const code = BUTTON_KEYCODES[event.name];
        if (key === undefined || code === undefined) return Promise.reject(new DeviceActionUnsupported(`Android has no "${event.name}" button`));
        if (avd.keyboard) return enqueue(() => unary("sendKey", { eventType: "keypress", key }));
        // Review NB4: no gesture guesses (they did nothing under three-button navigation). A key
        // event injected through adb works in every navigation mode.
        if (!viaAdb()) return unsupported(event.name);
        return enqueue(() => shell(`input keyevent ${code}`, ADB_INPUT_MS));
      }
      case "rotate": {
        // Confirmed, never assumed: the emulator's own screenshot says how it is turned (measured
        // on 36.2.11: within 200 ms; touches stay in portrait pixels whatever the rotation).
        const expected = SKIN_ROTATION[event.to];
        return enqueue(async () => {
          await unary("setPhysicalModel", { target: "ROTATION", value: { data: [0, 0, ROTATION_DEGREES[event.to] ?? 0] } });
          const until = Date.now() + ROTATION_CONFIRM_MS;
          for (;;) {
            const shot = await unary<ScreenshotImage>("getScreenshot", { format: "PNG", width: ROTATION_PROBE_WIDTH }, SCREENSHOT_DEADLINE_MS).catch(() => null);
            if (shot?.format?.rotation?.rotation === expected) return;
            if (Date.now() > until) throw new RotationUnconfirmed(`the emulator did not turn to ${event.to}`);
            await sleep(ROTATION_POLL_MS);
          }
        });
      }
    }
  };
  const input = (event: DeviceInputEvent): void => {
    apply(event).catch(() => undefined);
  };
  const buttons = (): ReadonlyArray<(typeof ANDROID_BUTTONS)[number]> => (avd.keyboard || viaAdb() ? ANDROID_BUTTONS : []);

  const screenshot = async (w: number, h: number): Promise<Buffer> => {
    const image = await unary<ScreenshotImage>("getScreenshot", { format: "PNG", width: w, height: h }, SCREENSHOT_DEADLINE_MS);
    if (image.image === undefined || image.image.length === 0) throw new Error("the emulator sent no picture");
    return image.image;
  };

  /** A picture file for one stream, or null (then the bytes come over gRPC). */
  const frameFile = (bytes: number): { path: string; fd: number } | null => {
    let path: string | null = null;
    try {
      const candidate = join(framesDir(), `${randomBytes(FRAME_FILE_ID_BYTES).toString("hex")}.rgb`);
      if (!SAFE_HANDLE_PATH.test(candidate)) {
        log("android: the temp dir's path is not safe to hand to the emulator; pictures come over gRPC");
        return null;
      }
      path = candidate;
      const fd = openSync(path, "w+", FRAME_FILE_MODE);
      ftruncateSync(fd, bytes);
      return { path, fd };
    } catch {
      if (path !== null) rmSync(path, { force: true });
      log("android: no picture file; pictures come over gRPC");
      return null;
    }
  };

  /**
   * Review M3: an MMAP stream that ended on its own before its first picture (the emulator refused
   * or mishandled the handle) sends this emulator's next streams over gRPC. Fix round 2: for
   * `MMAP_RETRY_MS` only, so one transient end does not pin it there (gRPC measured ~10 fps under
   * the 30 fps floor); after `MMAP_MAX_FAILURES` such ends it stays on gRPC, so it cannot flap.
   */
  let mmapFailures = 0;
  let mmapFailedAt = 0;
  const mmapAllowed = (): boolean => mmapFailures === 0 || (mmapFailures < MMAP_MAX_FAILURES && Date.now() - mmapFailedAt >= MMAP_RETRY_MS);
  const stream: AndroidDeviceHandle["stream"] = (panelWidth, onImage, onEnd) => {
    // `onEnd` runs once when the screenshot stream ends or fails on its own (not after `cancel`).
    const w = Math.max(MIN_PANEL_WIDTH, Math.min(width, Math.round(panelWidth)));
    const h = Math.round((w * height) / width);
    // A turned device gives h × w: the same bytes.
    const bytes = w * h * RGB888_BYTES;
    const file = mmapAllowed() ? frameFile(bytes) : null;
    let pictures = 0;
    let released = false;
    const release = (): void => {
      if (released || file === null) return;
      released = true;
      closeSync(file.fd);
      rmSync(file.path, { force: true });
    };
    audit("grpc", ["streamScreenshot", avd.avd]);
    const transport = file === null ? {} : { transport: { channel: "MMAP", handle: `${FILE_SCHEME}${file.path}` } };
    let call: grpc.ClientReadableStream<ScreenshotImage>;
    try {
      call = client.streamScreenshot({ format: "RGB888", width: w, height: h, ...transport }, md);
    } catch (error) {
      // Review M7: the picture file never outlives a call that did not start.
      release();
      throw error;
    }
    let ended = false;
    const end = (): void => {
      release();
      if (ended) return;
      ended = true;
      if (file !== null && pictures === 0) {
        mmapFailures += 1;
        mmapFailedAt = Date.now();
        log(
          mmapFailures >= MMAP_MAX_FAILURES
            ? `android: ${avd.avd}'s picture-file stream ended before its first picture ${mmapFailures} times; its streams stay on gRPC`
            : `android: ${avd.avd}'s picture-file stream ended before its first picture; gRPC for ${MMAP_RETRY_MS / MS_PER_S} s`,
        );
      } else if (file !== null) mmapFailures = 0;
      onEnd();
    };
    call.on("data", (image: ScreenshotImage) => {
      const iw = image.format?.width ?? w;
      const ih = image.format?.height ?? h;
      const size = iw * ih * RGB888_BYTES;
      // Whole raw pictures only (3 bytes a pixel); anything else is not drawable.
      if (image.image !== undefined && image.image.length > 0) {
        if (image.image.length === size) {
          pictures += 1;
          onImage(image.image, iw, ih, Number(image.timestampUs ?? 0));
        }
        return;
      }
      if (file === null || released || size === 0 || size > bytes) return;
      const picture = Buffer.allocUnsafe(size);
      if (readSync(file.fd, picture, 0, size, 0) !== size) return;
      pictures += 1;
      onImage(picture, iw, ih, Number(image.timestampUs ?? 0));
    });
    call.on("error", end);
    call.on("end", end);
    return {
      cancel: () => {
        // Final wave I5: most working streams end here (a hidden tab, a new width, a close), so a
        // stream that delivered pictures by the file clears the failures, as one ending on its own does.
        if (!ended && file !== null && pictures > 0) mmapFailures = 0;
        ended = true;
        call.cancel();
        release();
      },
    };
  };

  return {
    screen,
    emulatorPid: emulator.pid,
    keyboard: avd.keyboard,
    hasAdb: viaAdb,
    adbProblem,
    buttons,
    stream,
    input,
    apply,
    typeText,
    screenshot,
    shell,
    otherAdbPrompt,
    close: () => client.close(),
  };
};

/** The emulator binary of an SDK root. */
export const emulatorBinaryOf = (sdk: string): string => join(sdk, "emulator/emulator");
