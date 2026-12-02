// Phase 12, Task 2: the app's device service driven through its RPCs and its `/device` stream,
// against fixtures only: simulators in a private device set (ruling D-R1), handed to the app's
// server with the dev-profile test switch `AFTERMATH_TEST_DEVICE_SET`, and AVDs in a private
// `ANDROID_AVD_HOME` whose `home/` is also the app's (and every emulator's) `HOME`. The owner's
// devices are read (states, file stamps) and never booted, shut down or written.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync, inflateRawSync } from "node:zlib";
import type { Page } from "@playwright/test";
import WebSocket from "ws";
import { ANDROID_SDK, avdEnv, createAvd, createAvdHome, destroyAvdHome, sweepStaleAvdHomes } from "./avd-fixtures.mjs";
import { DEVICE_SET_PREFIX, OWNER_FILE, destroySet } from "./device-sets.mjs";
import { launchApp, type Launched } from "./launch";
import { BOOT_MS, FIXTURE_PREFIX, fixtureChoice } from "./phase12";

export { sweepStaleAvdHomes };

const xcrun = (args: string[], timeout = 60_000): string =>
  execFileSync("/usr/bin/xcrun", args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });

// ---------------------------------------------------------------- fixtures

export type SimSet = { set: string; devices: { udid: string; name: string }[] };
export type AvdHome = { dir: string; avd: string; home: string; avds: { name: string; api: number }[] };

const simSets = new Set<string>();
const avdHomes = new Set<string>();

/** A device set of its own holding `count` fresh, shut-down fixture iPhones. */
export function createSimSet(count: number): SimSet {
  const { runtime, deviceType } = fixtureChoice();
  const set = mkdtempSync(join(tmpdir(), DEVICE_SET_PREFIX));
  writeFileSync(join(set, OWNER_FILE), `${process.pid}\n`);
  simSets.add(set);
  const devices: SimSet["devices"] = [];
  for (let i = 0; i < count; i += 1) {
    const name = `${FIXTURE_PREFIX}${randomBytes(4).toString("hex")}`;
    const udid = xcrun(["simctl", "--set", set, "create", name, deviceType, runtime]).trim();
    if (!/^[0-9A-F-]{36}$/i.test(udid)) throw new Error(`simctl create printed no UDID: ${udid}`);
    devices.push({ udid, name });
  }
  return { set, devices };
}

export function destroySimSet(s: SimSet): void {
  if (!simSets.has(s.set)) return;
  if (existsSync(s.set)) destroySet(s.set);
  simSets.delete(s.set);
}

export function bootSim(set: string, udid: string): void {
  xcrun(["simctl", "--set", set, "bootstatus", udid, "-b"], BOOT_MS);
}

/** simctl's state of a device in a set, lowercased (`booted`, `shutdown`, …). */
export function simState(set: string, udid: string): string {
  const out = JSON.parse(xcrun(["simctl", "--set", set, "list", "-j", "devices"])) as {
    devices: Record<string, { udid: string; state: string }[]>;
  };
  for (const list of Object.values(out.devices)) for (const d of list) if (d.udid === udid) return d.state.toLowerCase();
  return "missing";
}

/** The owner's default-set devices and their states (read only). */
export function ownerSimStates(): Record<string, string> {
  const out = JSON.parse(xcrun(["simctl", "list", "-j", "devices"])) as { devices: Record<string, { udid: string; state: string }[]> };
  const states: Record<string, string> = {};
  for (const list of Object.values(out.devices)) for (const d of list) states[d.udid] = d.state;
  return states;
}

/**
 * The owner's AVD definitions (`<name>.ini` and `<name>.avd/config.ini`) and their modification
 * times (read only). The `.avd` dirs themselves are left out: an emulator the owner (or another
 * session) runs writes its runtime state into them, so their times change without anything of
 * ours touching them.
 */
export function ownerAvdStamps(): Record<string, number> {
  const dir = join(homedir(), ".android/avd");
  const stamps: Record<string, number> = {};
  if (!existsSync(dir)) return stamps;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (entry.endsWith(".ini")) stamps[entry] = statSync(path).mtimeMs;
    const config = join(path, "config.ini");
    if (entry.endsWith(".avd") && existsSync(config)) stamps[`${entry}/config.ini`] = statSync(config).mtimeMs;
  }
  return stamps;
}

/** A private AVD home with the named fixture AVDs (`aftermath-e2e-…`). */
/**
 * Every fixture AVD gets a key input device (`hw.keyboard=yes`, as Android Studio makes them)
 * except those named in `keyboardless` (only for a test of the adb fallback).
 */
export function createAvdFixtures(names: string[], keyboardless: ReadonlyArray<string> = []): AvdHome {
  const home = createAvdHome();
  avdHomes.add(home.dir);
  return { ...home, avds: names.map((name) => createAvd(home.dir, name, { keyboard: !keyboardless.includes(name) })) };
}

export function destroyAvdFixtures(h: AvdHome): void {
  if (!avdHomes.has(h.dir)) return;
  if (existsSync(h.dir)) destroyAvdHome(h.dir);
  avdHomes.delete(h.dir);
}

export const avdName = (): string => `${FIXTURE_PREFIX}${randomBytes(4).toString("hex")}`;

const cleanUp = (): void => {
  for (const dir of [...avdHomes]) {
    try {
      if (existsSync(dir)) destroyAvdHome(dir);
    } catch {}
  }
  for (const set of [...simSets]) {
    try {
      if (existsSync(set)) destroySet(set);
    } catch {}
  }
};
process.on("exit", cleanUp);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    cleanUp();
    process.kill(process.pid, signal);
  });
}

// ---------------------------------------------------------------- the app

/** The app on the fixtures: the private device set and AVD home, `HOME` = the AVD dir's `home/`. */
/** The device-call audit of every app this spec launches on these fixtures (one file per run). */
export const auditFileOf = (avds: AvdHome): string => join(avds.dir, "device-audit.tsv");

/** Copies the device-call audit into the evidence with the real home replaced by `~` (the SDK paths name the user). */
export function copyAuditRedacted(avds: AvdHome, dest: string): void {
  writeFileSync(dest, readFileSync(auditFileOf(avds), "utf8").split(homedir()).join("~"));
}

export function launchDeviceApp(sims: SimSet, avds: AvdHome, extraEnv: Record<string, string> = {}, opts: { dataDir?: string } = {}): Promise<Launched> {
  const android = avdEnv(avds.dir);
  return launchApp(
    {
      AFTERMATH_TEST_DEVICE_SET: sims.set,
      AFTERMATH_TEST_DEVICE_AUDIT: auditFileOf(avds),
      ANDROID_AVD_HOME: android.ANDROID_AVD_HOME!,
      ANDROID_USER_HOME: android.ANDROID_USER_HOME!,
      ANDROID_EMULATOR_HOME: android.ANDROID_EMULATOR_HOME!,
      ANDROID_HOME: ANDROID_SDK,
      ANDROID_SDK_ROOT: ANDROID_SDK,
      ...extraEnv,
    },
    { home: avds.home, ...(opts.dataDir === undefined ? {} : { dataDir: opts.dataDir }) },
  );
}

export type RpcResult = { ok: true; value: unknown } | { ok: false; tag: string; error: Record<string, unknown> | undefined };

/** One RPC socket with a per-call timeout (a boot inside `OpenDevice` takes up to minutes). */
export class DeviceRpc {
  private nextId = 0;
  private readonly pending = new Map<string, (r: RpcResult) => void>();
  private constructor(private readonly ws: WebSocket, readonly serverUrl: string) {
    ws.on("message", (data) => {
      const parsed = JSON.parse(data.toString()) as unknown;
      for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
        const m = msg as { _tag?: string; requestId?: string; exit?: { _tag: string; value?: unknown; cause?: unknown } };
        if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
        if (m._tag !== "Exit" || m.exit === undefined) continue;
        const done = this.pending.get(String(m.requestId));
        if (done === undefined) continue;
        this.pending.delete(String(m.requestId));
        if (m.exit._tag === "Success") {
          done({ ok: true, value: m.exit.value });
          continue;
        }
        const causes = (Array.isArray(m.exit.cause) ? m.exit.cause : [m.exit.cause]) as { _tag?: string; error?: { _tag?: string } & Record<string, unknown> }[];
        const fail = causes.find((c) => c?._tag === "Fail");
        done({ ok: false, tag: fail?.error?._tag ?? `unrecognised: ${JSON.stringify(m.exit.cause).slice(0, 300)}`, error: fail?.error });
      }
    });
  }

  static async open(page: Page): Promise<DeviceRpc> {
    const { serverUrl, token } = await page.evaluate(() => {
      const a = (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath;
      return { serverUrl: a.serverUrl, token: a.token };
    });
    const url = new URL("/rpc", serverUrl);
    url.protocol = "ws:";
    url.searchParams.set("token", token);
    const ws = new WebSocket(url.toString());
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new DeviceRpc(ws, serverUrl);
  }

  call(tag: string, payload: unknown, timeoutMs = 10_000): Promise<RpcResult> {
    return new Promise((resolve, reject) => {
      const id = String(++this.nextId);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`rpc ${tag}: no Exit within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }

  /** `call` that must succeed. */
  async ok<T>(tag: string, payload: unknown, timeoutMs?: number): Promise<T> {
    const r = await this.call(tag, payload, timeoutMs);
    if (!r.ok) throw new Error(`${tag} failed: ${r.tag} ${JSON.stringify(r.error ?? {})}`);
    return r.value as T;
  }

  close(): void {
    this.ws.close();
  }
}

export type Opened = { deviceSessionId: string; screen: { width: number; height: number; scale: number }; stream: string; buttons: string[] };
export type Control = { type: string; [key: string]: unknown };
export type Unit = { at: number; keyframe: boolean; ptsUs: bigint; bytes: number };
/**
 * An Android picture. `wire`: the bytes as sent (Task 5: deflated raw RGB888, contracts
 * `DEVICE_IMAGE_RGB888_DEFLATE`). `data`: the same picture as a PNG, encoded here so evidence and
 * pixel checks read it; empty when the wire bytes do not inflate to a whole `width × height` picture.
 */
export type Picture = { at: number; format: number; width: number; height: number; wire: Buffer; data: Buffer };

/** The wire format of Task 5's Android pictures (contracts `DEVICE_IMAGE_RGB888_DEFLATE`). */
export const IMAGE_RGB888_DEFLATE = 3;
const RGB_BYTES = 3;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_RGB_COLOUR_TYPE = 2;
const PNG_BIT_DEPTH = 8;

const pngChunk = (type: string, body: Buffer): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0);
  return Buffer.concat([head, body, crc]);
};

/** A PNG of raw RGB888 rows (top to bottom), or an empty buffer when the bytes are not whole. */
export function rgbToPng(rgb: Buffer, width: number, height: number): Buffer {
  const row = width * RGB_BYTES;
  if (width === 0 || height === 0 || rgb.length !== row * height) return Buffer.alloc(0);
  const filtered = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y += 1) rgb.copy(filtered, y * (row + 1) + 1, y * row, (y + 1) * row);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = PNG_BIT_DEPTH;
  ihdr[9] = PNG_RGB_COLOUR_TYPE;
  return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(filtered)), pngChunk("IEND", Buffer.alloc(0))]);
}

const pictureOf = (at: number, data: Buffer): Picture => {
  const format = data[1]!;
  const width = data.readUInt16BE(2);
  const height = data.readUInt16BE(4);
  const wire = Buffer.from(data.subarray(14));
  let png = Buffer.alloc(0);
  if (format === IMAGE_RGB888_DEFLATE) {
    try {
      png = rgbToPng(inflateRawSync(wire), width, height);
    } catch {
      png = Buffer.alloc(0);
    }
  }
  return { at, format, width, height, wire, data: png };
};

/** The `/device` stream as a client sees it: every message, parsed by kind. */
export class DeviceStream {
  readonly controls: Control[] = [];
  /** For each control, how many pictures had arrived before it. */
  readonly picturesBefore: number[] = [];
  readonly units: Unit[] = [];
  readonly pictures: Picture[] = [];
  /** The newest avcC and every AVCC unit since the first keyframe (for decoding). */
  readonly avc: Buffer[] = [];
  closed: { code: number; reason: string } | null = null;
  status: number | null = null;
  /** Every byte received, and when the last message arrived. */
  bytes = 0;
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data: Buffer, isBinary: boolean) => {
      if (!isBinary || data.length < 1) return;
      this.bytes += data.length;
      const kind = data[0];
      const at = Date.now();
      if (kind === 1) {
        this.controls.push(JSON.parse(data.subarray(1).toString("utf8")) as Control);
        this.picturesBefore.push(this.pictures.length);
      }
      else if (kind === 2) {
        const keyframe = (data[1]! & 1) === 1;
        this.units.push({ at, keyframe, ptsUs: data.readBigUInt64BE(2), bytes: data.length - 10 });
        if (keyframe || this.avc.length > 0) this.avc.push(Buffer.from(data.subarray(10)));
      } else if (kind === 3) {
        this.pictures.push(pictureOf(at, data));
      }
    });
    ws.on("close", (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
  }

  /** Connects to `path` (`/device?cap=…`) on the server; `status` is set when the upgrade is refused. */
  static async open(serverUrl: string, path: string, query: Record<string, string> = {}): Promise<DeviceStream> {
    const url = new URL(path, serverUrl);
    url.protocol = "ws:";
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const ws = new WebSocket(url.toString());
    const stream = new DeviceStream(ws);
    await new Promise<void>((resolve) => {
      ws.once("open", () => resolve());
      ws.once("unexpected-response", (_req, res) => {
        stream.status = res.statusCode ?? null;
        resolve();
      });
      ws.once("error", () => resolve());
    });
    return stream;
  }

  /** Stops reading the socket (the peer's sends back up into the TCP buffers), or resumes. */
  setReading(on: boolean): void {
    const raw = (this.ws as unknown as { _socket?: { pause(): void; resume(): void } })._socket;
    if (raw === undefined) throw new Error("no underlying socket");
    if (on) raw.resume();
    else raw.pause();
  }

  get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.ws.close();
  }
}

/** Waits until `cond` holds, polling; throws with `what` after `ms`. */
export async function until(cond: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Rows of `ps` whose command line contains `needle` (read only: assertions, never kills). */
export function procsWith(needle: string): { pid: number; ppid: number; command: string }[] {
  const out = spawnSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
  return out
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && m[3]!.includes(needle) && !m[3]!.startsWith("/bin/ps"))
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }));
}

/** TCP listeners of a pid as `host:port` (lsof). */
export function listenersOf(pid: number): string[] {
  const r = spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  return r.stdout.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));
}

/**
 * A stand-in for the iOS helper that ignores its stdin EOF (and SIGTERM): `--probe` answers ok,
 * a stream sends `hello` and then nothing, and the process only ends by SIGKILL. Run under this
 * runner's own node. Returns its path; the caller removes `dir`.
 */
export function writeStubbornHelper(dir: string): string {
  const path = join(dir, "stubborn-device-helper");
  const source = `#!${process.execPath}
// Phase 12 stand-in: a device helper that never ends on its own.
if (process.argv.includes("--probe")) {
  process.stdout.write(JSON.stringify({ ok: true, xcodePath: "stub", simulatorKitPath: "stub" }) + "\\n");
  process.exit(0);
}
process.on("SIGTERM", () => {});
process.stdin.on("data", () => {});
process.stdin.on("end", () => {});
const body = Buffer.from(JSON.stringify({ type: "hello", xcode: "stub", screen: { w: 402, h: 874, scale: 3 }, input: false, orientation: "portrait" }));
const head = Buffer.alloc(5);
head.writeUInt32BE(body.length + 1, 0);
head[4] = 1;
process.stdout.write(Buffer.concat([head, body]));
setInterval(() => {}, 60_000);
`;
  writeFileSync(path, source, { mode: 0o755 });
  return path;
}

/**
 * A pass-through `xcrun` for `AFTERMATH_TEST_XCRUN`: every call runs the real one, except that a
 * `simctl … list -j …` reports the state named in `control` (JSON `{ udid: "Shutting Down" }`)
 * for those devices while the file says so. The spec holds a fixture in a transitional state this
 * way, so the server's branch for that state runs every time instead of being raced.
 */
export function writeStateHoldingXcrun(dir: string): {
  path: string;
  hold: (states: Record<string, string>) => void;
  /** Delays every `simctl … boot` by `ms` (0: none); the wrapper touches `bootWaiting` meanwhile. */
  delayBoot: (ms: number) => void;
  bootWaiting: string;
} {
  const path = join(dir, "state-holding-xcrun");
  const control = join(dir, "held-states.json");
  const bootDelay = join(dir, "boot-delay-ms");
  const bootWaiting = join(dir, "boot-waiting");
  writeFileSync(control, "{}");
  writeFileSync(bootDelay, "0");
  const source = `#!${process.execPath}
// Phase 12 stand-in: the real xcrun, with held simulator states in simctl's JSON listing.
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("simctl") && args.includes("boot")) {
  const ms = Number(readFileSync(${JSON.stringify(bootDelay)}, "utf8")) || 0;
  if (ms > 0) {
    writeFileSync(${JSON.stringify(bootWaiting)}, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }
}
const real = spawnSync("/usr/bin/xcrun", args, { stdio: ["inherit", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
let out = real.stdout ?? Buffer.alloc(0);
if (real.status === 0 && args.includes("list") && args.includes("-j")) {
  try {
    const held = JSON.parse(readFileSync(${JSON.stringify(control)}, "utf8"));
    const listing = JSON.parse(out.toString("utf8"));
    for (const devices of Object.values(listing.devices ?? {})) for (const d of devices) if (held[d.udid]) d.state = held[d.udid];
    out = Buffer.from(JSON.stringify(listing));
  } catch {}
}
process.stdout.write(out);
process.stderr.write(real.stderr ?? Buffer.alloc(0));
process.exitCode = real.status ?? 1;
`;
  writeFileSync(path, source, { mode: 0o755 });
  return {
    path,
    hold: (states) => writeFileSync(control, JSON.stringify(states)),
    delayBoot: (ms) => writeFileSync(bootDelay, String(ms)),
    bootWaiting,
  };
}

export type AuditLine = { who: string; fields: string[] };

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const AVD_PREFIX = "aftermath-e2e-";

/**
 * Re-review N6: what the app (and its guards, after it was gone) actually did, judged line by
 * line. Every simctl call, helper and guard must name the private set and only its devices; every
 * emulator spawn, its env and every gRPC call only this run's fixture AVDs under the private AVD
 * home; no signal may reach one of `foreignPids` (the owner's or another session's emulators).
 * Returns the lines that break a rule (empty: clean) and a count per kind.
 */
export function auditOfApp(
  file: string,
  sims: SimSet,
  avds: AvdHome,
  foreignPids: ReadonlySet<number>,
  /** Task 4: the adb serials (`127.0.0.1:<adb port>`) of this run's fixture emulators; every adb call must name one. */
  adbSerials?: ReadonlySet<string>,
): { violations: string[]; counts: Record<string, number>; lines: AuditLine[] } {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text.split("\n").filter((l) => l !== "").map((l) => {
    const [who, ...fields] = l.split("\t");
    return { who: who ?? "", fields };
  });
  const udids = new Set(sims.devices.map((d) => d.udid));
  const avdNames = new Set(avds.avds.map((a) => a.name));
  const counts: Record<string, number> = {};
  const violations: string[] = [];
  const bad = (l: AuditLine, why: string) => violations.push(`${why}: ${l.who} ${l.fields.join(" ")}`);
  const setOk = (f: string[]) => {
    const at = f.indexOf("--set");
    return at !== -1 && f[at + 1] === sims.set;
  };
  const udidsOk = (f: string[]) => f.filter((x) => UDID.test(x)).every((x) => udids.has(x));
  for (const l of lines) {
    counts[l.who] = (counts[l.who] ?? 0) + 1;
    const f = l.fields;
    switch (l.who) {
      case "exec":
      case "guard-shutdown":
      case "guard-shutdown-armed":
      case "helper-spawn":
        if (!setOk(f)) bad(l, "not the private device set");
        if (!udidsOk(f)) bad(l, "a device outside the fixture set");
        break;
      case "helper-kill":
        if (foreignPids.has(Number(f[0]))) bad(l, "a signal to a foreign process");
        if (!setOk(f.slice(1)) || !udidsOk(f.slice(1))) bad(l, "a helper outside the fixture set");
        break;
      case "emulator-spawn": {
        const avd = f[f.indexOf("-avd") + 1] ?? "";
        if (!avd.startsWith(AVD_PREFIX) || !avdNames.has(avd)) bad(l, "an emulator of a non-fixture AVD");
        break;
      }
      case "emulator-keys":
        // Task 5: which keys the emulator was given (Aftermath's, and the owner's public key).
        if (!avdNames.has(f[0] ?? "")) bad(l, "a non-fixture AVD");
        if (f[1] !== "aftermath" && f[1] !== "aftermath+owner") bad(l, "an unknown key set");
        break;
      case "emulator-env":
        if (!avdNames.has(f[0] ?? "")) bad(l, "a non-fixture AVD");
        if (f[1] !== avds.avd) bad(l, "not the private ANDROID_AVD_HOME");
        if (!(f[2] ?? "").startsWith(avds.avd)) bad(l, "an AVD dir outside the private AVD home");
        // Fix round 2: the emulator's key home is the app's private one, never the owner's `~/.android`.
        if (!/\/android\/\.android$/.test(f[3] ?? "") || (f[3] ?? "").startsWith(join(homedir(), ".android"))) bad(l, "an emulator key home that is not the app's private one");
        break;
      case "grpc":
        if (!avdNames.has(f[1] ?? "")) bad(l, "gRPC to a non-fixture AVD");
        break;
      case "adb-spawn":
        // Aftermath's own adb server (Task 4): the SDK's adb, on its own port, never the default 5037.
        if (!(f[0] ?? "").endsWith("/platform-tools/adb") || f[1] !== "-P" || f[2] === "5037" || f[3] !== "nodaemon") bad(l, "an adb server that is not Aftermath's own");
        break;
      case "adb":
        if (!avdNames.has(f[0] ?? "")) bad(l, "adb to a non-fixture AVD");
        if (!/^127\.0\.0\.1:\d+$/.test(f[1] ?? "")) bad(l, "adb to a device that is not a loopback emulator");
        if (adbSerials !== undefined && !adbSerials.has(f[1] ?? "")) bad(l, "adb to a serial outside the fixture emulators");
        break;
      case "guard-emulator-stop":
      case "guard-cancel":
      case "sweep-signal":
        if (foreignPids.has(Number(f[0]))) bad(l, "a signal to a foreign process");
        break;
      case "guard-shutdown-skipped":
      case "sweep-checked":
        break;
      case "adb-scope-broken":
        // The scope gate tripped (fix round 2): what the server listed on its own, as it named it.
        if (f.length === 0 || !f.every((s) => /^(emulator-\d+|127\.0\.0\.1:\d+)$/.test(s))) bad(l, "a scope break naming something other than a local emulator");
        break;
      default:
        bad(l, "an unknown audit entry");
    }
  }
  return { violations, counts, lines };
}

/** Running emulators this spec did not start (pids): the owner's, another session's. */
export function foreignEmulatorPids(): Set<number> {
  return new Set(procsWith("qemu-system").filter((p) => !p.command.includes(`-avd ${AVD_PREFIX}`)).map((p) => p.pid));
}
