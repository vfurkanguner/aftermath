import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { PositiveInt } from "./domain.js";
import { Actor } from "./events.js";

/*
 * The device panel (plan 2026-11-30-device-panel, Task 2): iOS simulators and Android emulators,
 * one owning chat per device. Browser-safe: Schema and RPC definitions and wire constants only.
 *
 * Stream: `DEVICE_PATH?cap=…` is a WebSocket the server writes binary messages to, each
 * `u8 kind` + body:
 * - `DEVICE_MSG_JSON` (1): UTF-8 JSON, a `DeviceStreamControl`;
 * - `DEVICE_MSG_AVC` (2): an H.264 access unit (iOS), `u8 flags` (bit 0 = keyframe), `u64 BE`
 *   timestamp in µs, then the AVCC bytes that the last `config`'s avcC describes;
 * - `DEVICE_MSG_IMAGE` (3): a picture (Android), `u8 format` (`DEVICE_IMAGE_RGB888_DEFLATE`: raw
 *   pixels, 3 bytes each, rows top to bottom, raw-deflated), `u16 BE` width, `u16 BE` height
 *   (pixels), `u64 BE` timestamp in µs, then the deflated bytes.
 * The client sends nothing. A capability is valid while its session lives and its chat owns the
 * device; one socket per session at a time (a newer one replaces the older). With no socket the
 * device's stream is paused.
 */

export const DEVICE_PATH = "/device";
export const DEVICE_CAP_PARAM = "cap";
/** Optional: the panel's width in device pixels for an image stream (Android); clamped. */
export const DEVICE_WIDTH_PARAM = "w";
export const DEVICE_MSG_JSON = 1;
export const DEVICE_MSG_AVC = 2;
export const DEVICE_MSG_IMAGE = 3;
export const DEVICE_AVC_KEYFRAME_FLAG = 1;
/**
 * Task 5: raw RGB888 at the panel's size, deflated (zlib level 1, no header). Measured on the
 * fixture AVD at 804 × 1744 while the screen animates: the emulator's PNG encode delivered 22
 * pictures/s; raw RGB888 46/s over the emulator's MMAP transport, and raw on the socket (~190
 * MB/s) held the drawn rate under 30/s, so the server deflates (1-5 ms a picture, 15-200x smaller).
 */
export const DEVICE_IMAGE_RGB888_DEFLATE = 3;
/** Close code of a stream whose session ended or moved to another chat. */
export const DEVICE_STREAM_ENDED_CODE = 4000;
/** Close code of a stream a newer socket of the same session replaced. */
export const DEVICE_STREAM_REPLACED_CODE = 4001;

/** Task 4: Claude's device tools, an in-process MCP server attached while the setting is on. */
export const DEVICE_SERVER_NAME = "aftermath-device";
export const DEVICE_TOOL_NAMES = [
  "device_screenshot",
  "device_tap",
  "device_swipe",
  "device_type",
  "device_press",
  "device_launch_app",
  "device_open_url",
  "device_ui_tree",
  /** Task 5b fix round 1: installs a build on the chat's own device (never a raw `simctl install`). */
  "device_install_app",
  /**
   * Owner chats only (card 2026-12-08): the devices the Device panel lists, and opening (booting
   * when needed) one of them in the chat's Device tab. Card turns never get these three.
   */
  "device_list",
  "device_boot",
  "device_open",
] as const;
/** The owner-chat tools whose success gives the chat's Device tab the device (the web follows them). */
export const DEVICE_SHOW_TOOLS = [`mcp__${DEVICE_SERVER_NAME}__device_open`, `mcp__${DEVICE_SERVER_NAME}__device_boot`] as const;
/** `device_open` / `device_boot`'s one argument: a device's id from `device_list` (or its exact name). */
export const DEVICE_REF_PARAM = "device";
/** Task 5b fix round 2: the install tool's full name; a sandboxed chat's call always asks the owner. */
export const DEVICE_INSTALL_TOOL = `mcp__${DEVICE_SERVER_NAME}__device_install_app`;
/**
 * `device_install_app` with an Xcode project in a sandboxed chat: Aftermath's server would run the
 * project's build (its scripts) outside the chat's sandbox, so it is refused without asking.
 */
export const DEVICE_SANDBOXED_BUILD_COPY =
  "This thread is sandboxed: Aftermath does not build Xcode projects for it. Build it yourself (xcodebuild -sdk iphonesimulator -derivedDataPath ./build), then pass the .app's path.";
/** `device_screenshot`'s longest side, in pixels (also the tools' coordinate space). */
export const DEVICE_TOOL_SCREEN_MAX = 1600;

export const DevicePlatform = Schema.Literals(["ios", "android"]);
export type DevicePlatform = typeof DevicePlatform.Type;

export const IosDeviceState = Schema.Literals(["booted", "booting", "shutdown", "shutting-down", "unknown"]);
/** `booting`: Aftermath is starting this AVD right now (an `OpenDevice` in progress). */
export const AndroidDeviceState = Schema.Literals(["running", "booting", "stopped"]);

export const IosDevice = Schema.Struct({
  udid: Schema.String,
  name: Schema.String,
  /** Display name, e.g. `iOS 26.5`. */
  runtime: Schema.String,
  state: IosDeviceState,
  /**
   * Card 2026-12-11: Lightweight mode (simslim), set only while simslim is installed. The switch's
   * value for this simulator (applied at Aftermath's next boot of it).
   */
  lightweight: Schema.optionalKey(Schema.Boolean),
  /** simslim's measured memory footprint (e.g. `912 MB`), while booted slim and measured. */
  memory: Schema.optionalKey(Schema.String),
  /** simslim failed on Aftermath's last boot of it: it booted stock. */
  lightweightFailed: Schema.optionalKey(Schema.Boolean),
  /** `simslim off` failed on Aftermath's last boot of it: Lightweight is off, but it booted slim still. */
  lightweightOffFailed: Schema.optionalKey(Schema.Boolean),
});
export type IosDevice = typeof IosDevice.Type;

export const AndroidDevice = Schema.Struct({
  avd: Schema.String,
  name: Schema.String,
  /** The system image's API level; 0 when unreadable. */
  api: Schema.Int,
  state: AndroidDeviceState,
  /** The running instance's console (adb serial) port. */
  port: Schema.optionalKey(PositiveInt),
  /**
   * `hw.keyboard=yes` (Android Studio's default): buttons and text are key events. Without one
   * Aftermath sends them through its own adb, when the SDK has adb (`DeviceOpened.buttons`).
   */
  keyboard: Schema.Boolean,
});
export type AndroidDevice = typeof AndroidDevice.Type;

export const DeviceList = Schema.Struct({
  ios: Schema.Array(IosDevice),
  android: Schema.Array(AndroidDevice),
  /** Card 2026-12-11: whether simslim is installed (Lightweight mode shows only then). */
  simslim: Schema.optionalKey(Schema.Boolean),
});
export type DeviceList = typeof DeviceList.Type;

/** Card 2026-12-11: the install hint the Device settings show while simslim is not installed. */
export const SIMSLIM_INSTALL_COMMAND = "brew install mobai-app/tap/simslim";

/** A device of a `DeviceList`, as the Device panel lists it. */
export type ListedDevice =
  | { readonly platform: "ios"; readonly id: string; readonly name: string; readonly device: IosDevice }
  | { readonly platform: "android"; readonly id: string; readonly name: string; readonly device: AndroidDevice };

/** Every device of a list, iOS first (the panel's order). */
export const listedDevices = (list: DeviceList): ListedDevice[] => [
  ...list.ios.map((d) => ({ platform: "ios" as const, id: d.udid, name: d.name, device: d })),
  ...list.android.map((d) => ({ platform: "android" as const, id: d.avd, name: d.name, device: d })),
];

/**
 * The listed device `ref` names: its id (a simulator's UDID, an AVD's name), case-insensitively,
 * else the one device whose name is exactly `ref`. Null when none or several match: a device the
 * panel does not list is never used (card 2026-12-08: the panel's list is the source of truth).
 */
export const resolveListedDevice = (list: DeviceList, ref: string): ListedDevice | null => {
  const want = ref.trim();
  if (want === "") return null;
  const all = listedDevices(list);
  const byId = all.find((d) => d.id.toLowerCase() === want.toLowerCase());
  if (byId !== undefined) return byId;
  const byName = all.filter((d) => d.name === want);
  return byName.length === 1 ? byName[0]! : null;
};

/**
 * The input surface: `width × height` input units (iOS points, Android pixels, portrait), `scale`
 * pixels per unit.
 */
export const DeviceScreen = Schema.Struct({
  width: PositiveInt,
  height: PositiveInt,
  scale: Schema.Number,
});
export type DeviceScreen = typeof DeviceScreen.Type;

/** iOS: home, lock, siri. Android: back, home, overview, power. */
export const DeviceButton = Schema.Literals(["home", "lock", "siri", "back", "overview", "power"]);
export type DeviceButton = typeof DeviceButton.Type;

export const DeviceOpened = Schema.Struct({
  deviceSessionId: Schema.String,
  screen: DeviceScreen,
  /** `DEVICE_PATH?cap=…`, relative to the server origin. */
  stream: Schema.String,
  /**
   * Task 4: the buttons that work on this device now. iOS: home, lock, siri. Android: all four
   * with a keyboard or with adb; none on an AVD without a keyboard when the SDK has no adb.
   */
  buttons: Schema.Array(DeviceButton),
});
export type DeviceOpened = typeof DeviceOpened.Type;

const Coordinate = Schema.Number.check(Schema.isFinite());

export const DeviceInputEvent = Schema.Union([
  /** Input units (`DeviceScreen`), portrait. */
  Schema.Struct({
    type: Schema.Literal("touch"),
    phase: Schema.Literals(["down", "move", "up"]),
    x: Coordinate,
    y: Coordinate,
  }),
  Schema.Struct({ type: Schema.Literal("key"), text: Schema.String.check(Schema.isMaxLength(1024)) }),
  Schema.Struct({ type: Schema.Literal("button"), name: DeviceButton }),
  Schema.Struct({
    type: Schema.Literal("rotate"),
    to: Schema.Literals(["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]),
  }),
]);
export type DeviceInputEvent = typeof DeviceInputEvent.Type;

/** JSON messages on the stream (`DEVICE_MSG_JSON`). */
export type DeviceStreamControl =
  | { readonly type: "config"; readonly codec: "avc"; readonly avcC: string; readonly width: number; readonly height: number }
  | { readonly type: "screen"; readonly screen: DeviceScreen; readonly orientation: string }
  /** Frames the server skipped for this socket because it was not reading (sent before the next frame). */
  | { readonly type: "dropped"; readonly count: number }
  /**
   * Task 5 (Android): Android's "Allow USB debugging?" prompt for another adb is (`shown`) or is no
   * longer in front, checked after the owner's input; `text` is the fixed copy the tab shows.
   */
  | { readonly type: "adb-prompt"; readonly shown: boolean; readonly text: string }
  | {
      readonly type: "ended";
      /** `stream-failed`: the device's frame source broke; the capability stays valid, reconnect. */
      readonly reason: "closed" | "taken-over" | "device-gone" | "server-stopping" | "stream-failed";
      /** `taken-over` by a paired account (remote access, Task 12): who, as the host stored them. */
      readonly actor?: Actor;
    };

/** Another chat owns the device: `TakeOverDevice` with this `deviceSessionId` moves it. */
export class DeviceInUse extends Schema.TaggedError<DeviceInUse>()("DeviceInUse", {
  reason: Schema.Literal("in-use"),
  chatKey: Schema.String,
  title: Schema.String,
  deviceSessionId: Schema.String,
  /**
   * Remote access, Task 12: set while the holding chat got the device by a paired account's
   * take-over (shown as `by {name} (remote)`; the name as the host stored it).
   */
  actor: Schema.optionalKey(Actor),
}) {}

export class DeviceUnavailable extends Schema.TaggedError<DeviceUnavailable>()("DeviceUnavailable", {
  reason: Schema.Literals([
    /** The installed Xcode's private frameworks are not the ones the helper knows. */
    "unsupported-xcode",
    /** An emulator Aftermath did not start runs this AVD (`Restart with Aftermath to view`). */
    "foreign-emulator",
    "not-found",
    "boot-failed",
    "helper-missing",
    "sdk-missing",
    /** The simulator is in a state Aftermath does not boot from (neither booted nor shut down). */
    "busy",
    /** `CancelDeviceOpen` stopped the boot. */
    "cancelled",
    /** The server is shutting down. */
    "server-stopping",
    /**
     * Device final wave I6 (owner ruling 2026-12-02): a remote non-owner never boots a device. Only
     * one already running in a session granted to them opens (or the attributed take-over).
     */
    "owner-only",
  ]),
}) {}

/**
 * `DeviceInput` could not be confirmed. `rotation-unconfirmed`: the Android emulator did not
 * report the new orientation in time (the stream's `screen` message is not sent; nothing is guessed).
 */
export class DeviceInputFailed extends Schema.TaggedError<DeviceInputFailed>()("DeviceInputFailed", {
  /** `adb-off`: a button or key that goes through Aftermath's adb, which is off; `detail` says why. */
  reason: Schema.Literals(["rotation-unconfirmed", "adb-off"]),
  detail: Schema.optionalKey(Schema.String),
}) {}

export class DeviceSessionNotFound extends Schema.TaggedError<DeviceSessionNotFound>()("DeviceSessionNotFound", {
  deviceSessionId: Schema.String,
}) {}

/*
 * Task 5b (owner ruling 2026-12-01): Aftermath keeps its iOS simulators in its own simctl device
 * set (`<dataDir>/simulators`), never the default one, so nothing it boots shows in Simulator.app.
 * The owner's Xcode simulators are not listed; Aftermath makes its own from the installed iOS
 * runtimes and the device types each supports.
 */

/** A simulator's longest name (characters); control characters are refused (`invalid`). */
export const SIMULATOR_NAME_MAX = 64;

export const SimDeviceTypeOption = Schema.Struct({
  /** e.g. `com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro`. */
  identifier: Schema.String,
  name: Schema.String,
  /** simctl's product family: `iPhone`, `iPad`, … */
  family: Schema.String,
});
export type SimDeviceTypeOption = typeof SimDeviceTypeOption.Type;

export const SimRuntimeOption = Schema.Struct({
  /** e.g. `com.apple.CoreSimulator.SimRuntime.iOS-26-5`. */
  identifier: Schema.String,
  /** e.g. `iOS 26.5`. */
  name: Schema.String,
  version: Schema.String,
  /** The device types this runtime supports, newest first (simctl's order). */
  deviceTypes: Schema.Array(SimDeviceTypeOption),
});
export type SimRuntimeOption = typeof SimRuntimeOption.Type;

export const SimulatorOptions = Schema.Struct({
  /** Installed, available iOS runtimes, newest first. */
  runtimes: Schema.Array(SimRuntimeOption),
  /** The newest iPhone on the newest runtime; null when no runtime supports an iPhone. */
  defaultChoice: Schema.NullOr(Schema.Struct({ runtime: Schema.String, deviceType: Schema.String })),
});
export type SimulatorOptions = typeof SimulatorOptions.Type;

export class SimulatorActionFailed extends Schema.TaggedError<SimulatorActionFailed>()("SimulatorActionFailed", {
  reason: Schema.Literals([
    /** Not an installed runtime, a device type it does not support, or a bad name. */
    "invalid",
    /** Not a simulator of Aftermath's set. */
    "not-found",
    /** Open (or opening) in a chat: close it first. */
    "in-use",
    /** A delete of this simulator is already running. */
    "busy",
    /** simctl refused. */
    "failed",
    "server-stopping",
  ]),
}) {}

export const SimulatorRpcs = RpcGroup.make(
  /** Read only: the installed iOS runtimes and the device types each supports. */
  Rpc.make("ListSimulatorOptions", { payload: {}, success: SimulatorOptions }),
  /** Creates a shut-down simulator in Aftermath's set. The name is checked by the server (`invalid`). */
  Rpc.make("CreateSimulator", {
    payload: { runtime: Schema.String, deviceType: Schema.String, name: Schema.String },
    success: IosDevice,
    error: SimulatorActionFailed,
  }),
  /** Deletes a simulator of Aftermath's set, shutting it down first when it runs; never one open in a chat. */
  Rpc.make("DeleteSimulator", {
    payload: { udid: Schema.String },
    error: SimulatorActionFailed,
  }),
  /**
   * Card 2026-12-11: a simulator's Lightweight mode switch (simslim), remembered per simulator and
   * applied at Aftermath's next boot of it. `invalid` while simslim is not installed.
   */
  Rpc.make("SetSimulatorLightweight", {
    payload: { udid: Schema.String, on: Schema.Boolean },
    error: SimulatorActionFailed,
  }),
);

export const DeviceRpcs = RpcGroup.make(
  Rpc.make("ListDevices", { payload: {}, success: DeviceList }),
  /**
   * Boots the device when it is not running (headless), then starts its stream; resolves once the
   * screen is known (a boot can take a minute). The same chat opening its own device again gets
   * a fresh capability for the same session.
   */
  Rpc.make("OpenDevice", {
    payload: { platform: DevicePlatform, id: Schema.String, chatKey: Schema.String },
    success: DeviceOpened,
    error: Schema.Union([DeviceInUse, DeviceUnavailable]),
  }),
  /**
   * Stops an `OpenDevice` of `chatKey` still booting this device: the boot is abandoned (a
   * device Aftermath started for it is shut down again) and that `OpenDevice` fails `cancelled`.
   * Idempotent; a no-op when nothing is booting. Boot progress: `ListDevices` shows the device
   * `booting` meanwhile.
   */
  Rpc.make("CancelDeviceOpen", {
    payload: { platform: DevicePlatform, id: Schema.String, chatKey: Schema.String },
  }),
  /** Moves the session to `chatKey`: the previous owner's stream ends (`taken-over`). */
  Rpc.make("TakeOverDevice", {
    payload: { deviceSessionId: Schema.String, chatKey: Schema.String },
    success: DeviceOpened,
    error: DeviceSessionNotFound,
  }),
  /** Idempotent. Ends the stream; a device Aftermath booted keeps running until the server stops. */
  Rpc.make("CloseDevice", { payload: { deviceSessionId: Schema.String } }),
  /**
   * A rotation resolves once the device reports the new orientation; the stream then gets a
   * `screen` message with it (iOS: the helper's acknowledgement; Android: the emulator's own
   * screenshot rotation, else `DeviceInputFailed`).
   */
  Rpc.make("DeviceInput", {
    payload: { deviceSessionId: Schema.String, event: DeviceInputEvent },
    error: Schema.Union([DeviceSessionNotFound, DeviceInputFailed]),
  }),
);
