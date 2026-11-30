// Phase 12, Task 2: the app's device service driven through its RPCs and its `/device` stream,
// against fixtures only: simulators in a private device set (ruling D-R1), handed to the app's
// server with the dev-profile test switch `AFTERMATH_TEST_DEVICE_SET`, and AVDs in a private
// `ANDROID_AVD_HOME` whose `home/` is also the app's (and every emulator's) `HOME`. The owner's
// devices are read (states, file stamps) and never booted, shut down or written.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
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
export function createAvdFixtures(names: string[]): AvdHome {
  const home = createAvdHome();
  avdHomes.add(home.dir);
  return { ...home, avds: names.map((name) => createAvd(home.dir, name)) };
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
export function launchDeviceApp(sims: SimSet, avds: AvdHome, extraEnv: Record<string, string> = {}): Promise<Launched> {
  const android = avdEnv(avds.dir);
  return launchApp(
    {
      AFTERMATH_TEST_DEVICE_SET: sims.set,
      ANDROID_AVD_HOME: android.ANDROID_AVD_HOME!,
      ANDROID_USER_HOME: android.ANDROID_USER_HOME!,
      ANDROID_EMULATOR_HOME: android.ANDROID_EMULATOR_HOME!,
      ANDROID_HOME: ANDROID_SDK,
      ANDROID_SDK_ROOT: ANDROID_SDK,
      ...extraEnv,
    },
    { home: avds.home },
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

export type Opened = { deviceSessionId: string; screen: { width: number; height: number; scale: number }; stream: string };
export type Control = { type: string; [key: string]: unknown };
export type Unit = { at: number; keyframe: boolean; ptsUs: bigint; bytes: number };
export type Picture = { at: number; format: number; width: number; height: number; data: Buffer };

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
        this.pictures.push({ at, format: data[1]!, width: data.readUInt16BE(2), height: data.readUInt16BE(4), data: Buffer.from(data.subarray(14)) });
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
export function writeStateHoldingXcrun(dir: string): { path: string; hold: (states: Record<string, string>) => void } {
  const path = join(dir, "state-holding-xcrun");
  const control = join(dir, "held-states.json");
  writeFileSync(control, "{}");
  const source = `#!${process.execPath}
// Phase 12 stand-in: the real xcrun, with held simulator states in simctl's JSON listing.
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const args = process.argv.slice(2);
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
  return { path, hold: (states) => writeFileSync(control, JSON.stringify(states)) };
}
