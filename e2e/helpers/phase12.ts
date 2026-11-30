import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { destroySet, DEVICE_SET_PREFIX, OWNER_FILE, sweepStaleDeviceSets } from "./device-sets.mjs";
import { onScreenWindowsOf } from "./packaged";
import { createReporter } from "./report";

/*
 * Phase 12 helpers (device panel). Task 1 drives the iOS helper binary
 * (`apps/device-helper`, built by `vp run build`) straight from Node, with no app: a fixture
 * simulator the spec creates (`aftermath-e2e-<random>`) and deletes, booted headless with
 * `xcrun simctl bootstatus -b` (never Simulator.app), the helper's stdio protocol parsed here, and
 * its H.264 decoded by ffmpeg for pixel evidence.
 *
 * The fixture lives in its own device set (`simctl --set <scratch dir>`, the helper's `--set`):
 * the owner's devices are in the default set, which this phase never lists, boots or deletes, and
 * Simulator.app watches only the default set, so even a running Simulator.app opens no window
 * for the fixture (a device booted in the default set gets one at once).
 *
 * The helper's wire format (mirrored from `apps/device-helper/Sources/DeviceHelper/Protocol.swift`):
 * every frame is `u32 BE length` + `u8 kind` + body, the length counting kind and body.
 * Kind 1 is a UTF-8 JSON message (both directions). Kind 2 (helper → server only) is one H.264
 * access unit: `u8 flags` (bit 0: keyframe), `u64 BE` timestamp in microseconds since the helper
 * started, then the AVCC bytes (4-byte big-endian NAL lengths) that the `config` message's
 * base64 `avcC` describes.
 */

export const PHASE = "phase-12";
export const p12 = createReporter(PHASE);

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, "../..");
export const HELPER_BINARY = join(repoRoot, "apps/device-helper/.build/release/aftermath-device-helper");

export const KIND_JSON = 1;
export const KIND_UNIT = 2;
const HEADER_BYTES = 4;
const UNIT_HEADER_BYTES = 1 + 8;
const KEYFRAME_FLAG = 1;
/** After the exit, how long the rest of stdout may take to arrive. */
const DRAIN_MS = 2_000;

/** The prefix every simulator this phase creates carries (plan Global Constraints). */
export const FIXTURE_PREFIX = "aftermath-e2e-";
// The fixture device sets (`aftermath-p12-devices-*` under the temp dir, other phases' scratch dirs
// use `aftermath-e2e-…`), their owner file and the stale-set sweep live in `device-sets.mjs`,
// which `run.mjs`'s preflight runs too.
/** The fixture's device type: a current iPhone the newest runtime supports, this one first. */
const PREFERRED_DEVICE_TYPE = "com.apple.CoreSimulator.SimDeviceType.iPhone-17";
const IPHONE_TYPE = /SimDeviceType\.iPhone-/;
/** First boot of a fresh simulator (data migration, SpringBoard) on this Mac. */
export const BOOT_MS = 240_000;
export const SETTINGS_BUNDLE = "com.apple.Preferences";
/** A second app to switch to, so the screen animates (the app switch zoom). */
export const OTHER_BUNDLE = "com.apple.MobileAddressBook";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const xcrun = (args: string[], timeout = 60_000): string =>
  execFileSync("/usr/bin/xcrun", args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
/** `simctl` inside a fixture device set. */
const simctl = (set: string, args: string[], timeout = 60_000): string => xcrun(["simctl", "--set", set, ...args], timeout);

type RuntimeJson = { runtimes: { identifier: string; platform?: string; isAvailable: boolean; version: string; supportedDeviceTypes?: { identifier: string }[] }[] };

/** The newest available iOS runtime and an iPhone type it supports (the preferred one when it can). */
export function fixtureChoice(): { runtime: string; deviceType: string } {
  const { runtimes } = JSON.parse(xcrun(["simctl", "list", "-j", "runtimes"])) as RuntimeJson;
  const ios = runtimes
    .filter((r) => r.isAvailable && r.identifier.includes("SimRuntime.iOS-"))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  const runtime = ios[0];
  if (runtime === undefined) throw new Error("phase 12 needs an installed iOS simulator runtime (Xcode → Settings → Components)");
  const types = (runtime.supportedDeviceTypes ?? []).map((t) => t.identifier);
  const deviceType = types.includes(PREFERRED_DEVICE_TYPE) ? PREFERRED_DEVICE_TYPE : types.find((t) => IPHONE_TYPE.test(t));
  if (deviceType === undefined) throw new Error(`${runtime.identifier} supports no iPhone device type`);
  return { runtime: runtime.identifier, deviceType };
}

export type Fixture = { udid: string; name: string; runtime: string; deviceType: string; set: string };

/** Fixtures this process created: the only devices (and device sets) it may shut down or delete. */
const created = new Map<string, Fixture>();

/** Creates a fresh, shut-down fixture simulator in a new device set of its own. */
export function createFixture(): Fixture {
  const { runtime, deviceType } = fixtureChoice();
  const name = `${FIXTURE_PREFIX}${randomBytes(4).toString("hex")}`;
  const set = mkdtempSync(join(tmpdir(), DEVICE_SET_PREFIX));
  writeFileSync(join(set, OWNER_FILE), `${process.pid}\n`);
  const udid = simctl(set, ["create", name, deviceType, runtime]).trim();
  if (!/^[0-9A-F-]{36}$/i.test(udid)) throw new Error(`simctl create printed no UDID: ${udid}`);
  const fixture = { udid, name, runtime, deviceType, set };
  created.set(udid, fixture);
  return fixture;
}

/** Shuts down and deletes a fixture this process created, then its device set (no-op otherwise). */
export function deleteFixture(fixture: Fixture): void {
  if (created.get(fixture.udid) !== fixture) return;
  for (const step of ["shutdown", "delete"]) {
    spawnSync("/usr/bin/xcrun", ["simctl", "--set", fixture.set, step, fixture.udid], { stdio: "ignore", timeout: 60_000 });
  }
  if (existsSync(fixture.set)) destroySet(fixture.set);
  created.delete(fixture.udid);
}

/** The fixture's devices left in its set (0 once deleted). */
export const devicesInSet = (fixture: Fixture): number => {
  if (!existsSync(fixture.set)) return 0;
  const out = JSON.parse(simctl(fixture.set, ["list", "-j", "devices"])) as { devices: Record<string, unknown[]> };
  return Object.values(out.devices).reduce((n, list) => n + list.length, 0);
};

/** Sweeps the stale fixture sets earlier runs left behind (see `device-sets.mjs`). */
export const sweepStaleSets = (): { swept: number; kept: number; refused: number } => sweepStaleDeviceSets();

/**
 * A symlink named like a set (`aftermath-p12-devices-lnk…`) pointing at `target`: the sweep must
 * refuse it, never follow it. Returns the link path (the caller removes it).
 */
export function makeSymlinkedSet(target: string): string {
  const link = join(tmpdir(), `${DEVICE_SET_PREFIX}${randomBytes(3).toString("hex")}`);
  writeFileSync(join(target, OWNER_FILE), `${spawnSync("/usr/bin/true").pid ?? 0}\n`);
  symlinkSync(target, link);
  return link;
}

/** Makes a set that looks like a killed run's leftover: one shut-down device, a dead owner pid. */
export function makeStaleSet(): string {
  const set = mkdtempSync(join(tmpdir(), DEVICE_SET_PREFIX));
  const dead = spawnSync("/usr/bin/true").pid ?? 0;
  writeFileSync(join(set, OWNER_FILE), `${dead}\n`);
  const { runtime, deviceType } = fixtureChoice();
  simctl(set, ["create", `${FIXTURE_PREFIX}stale`, deviceType, runtime]);
  return set;
}

const cleanUpCreated = (): void => {
  for (const fixture of [...created.values()]) deleteFixture(fixture);
};
// A worker that dies mid-test still deletes what it created: on a normal exit, and on the
// signals a killed run sends (then the signal is raised again, so the worker still dies of it).
// SIGKILL cannot be caught; `sweepStaleSets` at the next run's start removes what it leaves.
process.on("exit", cleanUpCreated);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    cleanUpCreated();
    process.kill(process.pid, signal);
  });
}

/** Simulator.app's pids (it may be running for the owner; it is never started or touched here). */
const simulatorAppPids = (): number[] => {
  const r = spawnSync("/usr/bin/pgrep", ["-x", "Simulator"], { encoding: "utf8" });
  return r.stdout.split("\n").map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 0);
};

export type WindowCensus = { simulatorApp: { pid: number; windows: number; onscreen: number }[]; helper: { windows: number; onscreen: number } | null };

/** On-screen windows of Simulator.app and of a helper pid (CGWindowList, phase 8's JXA probe). */
export function windowCensus(helperPid?: number): WindowCensus {
  return {
    simulatorApp: simulatorAppPids().map((pid) => ({ pid, ...onScreenWindowsOf(pid) })),
    helper: helperPid === undefined ? null : onScreenWindowsOf(helperPid),
  };
}

const OSASCRIPT = "/usr/bin/osascript";
/** JXA: every window's title, for windows naming one of the needles; and whether titles are readable. */
const NAMED_WINDOWS_JXA = `
ObjC.import("CoreGraphics");
function run(argv) {
  const ref = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID);
  const all = ObjC.deepUnwrap(ObjC.castRefToObject(ref)) || [];
  const named = all.filter((w) => typeof w.kCGWindowName === "string" && w.kCGWindowName.length > 0);
  const hits = named.filter((w) => argv.some((n) => w.kCGWindowName.toLowerCase().includes(n.toLowerCase())));
  return JSON.stringify({
    windows: all.length,
    titled: named.length,
    matching: hits.length,
    onscreenMatching: hits.filter((w) => w.kCGWindowIsOnscreen === true || w.kCGWindowIsOnscreen === 1).length,
  });
}`;

export type FixtureWindows = { windows: number; titled: number; matching: number; onscreenMatching: number };

/**
 * Windows of ANY process whose title names the fixture (its name or UDID). Titles are only
 * readable with Screen Recording permission; without it `titled` is 0 and the count proves
 * nothing, which the evidence records.
 */
export function windowsNamingFixture(fixture: Fixture): FixtureWindows {
  const out = execFileSync(OSASCRIPT, ["-l", "JavaScript", "-e", NAMED_WINDOWS_JXA, fixture.name, fixture.udid], { encoding: "utf8" });
  return JSON.parse(out.trim()) as FixtureWindows;
}

/** Simulator.app's on-screen windows, summed (the owner's own windows are the baseline). */
export const simulatorOnscreen = (c: WindowCensus): number => c.simulatorApp.reduce((n, w) => n + w.onscreen, 0);

const REFERENCE_DIR = join(repoRoot, "e2e/fixtures/phase-12");
/** The reference screenshot of a page for the fixture's device type and runtime, if one is recorded. */
export function referenceShot(fixture: Fixture, page: string): string {
  const device = fixture.deviceType.replace(/^.*SimDeviceType\./, "");
  const runtime = fixture.runtime.replace(/^.*SimRuntime\./, "");
  const file = join(REFERENCE_DIR, `${page}--${device}--${runtime}.png`);
  if (!existsSync(file)) throw new Error(`no reference ${page} screenshot for ${device} on ${runtime}: record e2e/fixtures/phase-12/${page}--${device}--${runtime}.png`);
  return file;
}

/** Boots headless (no Simulator.app) and waits until the device has finished booting. */
export function bootHeadless(fixture: Fixture): void {
  if (created.get(fixture.udid) !== fixture) throw new Error("refusing to boot a device this run did not create");
  simctl(fixture.set, ["bootstatus", fixture.udid, "-b"], BOOT_MS);
}

export const deviceState = (fixture: Fixture): string => {
  const out = JSON.parse(simctl(fixture.set, ["list", "-j", "devices"])) as { devices: Record<string, { udid: string; state: string }[]> };
  for (const list of Object.values(out.devices)) for (const d of list) if (d.udid === fixture.udid) return d.state;
  return "missing";
};

export const launchApp = (fixture: Fixture, bundle: string): void => {
  simctl(fixture.set, ["launch", fixture.udid, bundle]);
};
export const terminateApp = (fixture: Fixture, bundle: string): void => {
  spawnSync("/usr/bin/xcrun", ["simctl", "--set", fixture.set, "terminate", fixture.udid, bundle], { stdio: "ignore", timeout: 30_000 });
};

/** `simctl io screenshot` into `file` (PNG). */
export function deviceScreenshot(fixture: Fixture, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  simctl(fixture.set, ["io", fixture.udid, "screenshot", "--type=png", file]);
}

/** The helper's stream arguments for a fixture. */
export const streamArgs = (fixture: Fixture): string[] => ["--udid", fixture.udid, "--set", fixture.set];

export type HelperMessage = { type: string; [key: string]: unknown };
export type AccessUnit = { at: number; keyframe: boolean; ptsUs: bigint; data: Buffer };

/** One running helper: its JSON messages and access units, in arrival order. */
export class Helper {
  readonly child: ChildProcessWithoutNullStreams;
  readonly messages: HelperMessage[] = [];
  readonly units: AccessUnit[] = [];
  stderr = "";
  exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private pending = Buffer.alloc(0);
  /** A frame the parser could not read (the stream is broken from there on). */
  parseError: string | null = null;
  /** Bytes of an unfinished frame: non-zero after the exit means a frame was cut mid-write. */
  get trailingBytes(): number {
    return this.pending.length;
  }
  private readonly exited: Promise<void>;
  /** stdout reached its end: every byte the helper wrote has been parsed. */
  private readonly drained: Promise<void>;

  constructor(args: string[], env: NodeJS.ProcessEnv = process.env) {
    this.child = spawn(HELPER_BINARY, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    this.exited = new Promise((r) =>
      this.child.on("exit", (code, signal) => {
        this.exit = { code, signal };
        r();
      }),
    );
    // An `error` written just before the exit can still be in the pipe when `exit` fires.
    this.drained = new Promise((r) => this.child.stdout.on("close", () => r()));
  }

  private onData(chunk: Buffer): void {
    this.pending = Buffer.concat([this.pending, chunk]);
    for (;;) {
      if (this.pending.length < HEADER_BYTES) return;
      const length = this.pending.readUInt32BE(0);
      if (this.pending.length < HEADER_BYTES + length) return;
      const frame = this.pending.subarray(HEADER_BYTES, HEADER_BYTES + length);
      this.pending = this.pending.subarray(HEADER_BYTES + length);
      const kind = frame[0];
      if (kind === KIND_JSON) {
        this.messages.push(JSON.parse(frame.subarray(1).toString("utf8")) as HelperMessage);
      } else if (kind === KIND_UNIT) {
        const flags = frame[1] ?? 0;
        this.units.push({
          at: performance.now(),
          keyframe: (flags & KEYFRAME_FLAG) !== 0,
          ptsUs: frame.readBigUInt64BE(2),
          data: Buffer.from(frame.subarray(1 + UNIT_HEADER_BYTES)),
        });
      } else {
        this.parseError = `unknown frame kind ${kind}`;
        this.pending = Buffer.alloc(0);
        this.child.stdout.removeAllListeners("data");
        return;
      }
    }
  }

  send(message: Record<string, unknown>): void {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.alloc(HEADER_BYTES + 1);
    header.writeUInt32BE(body.length + 1, 0);
    header[HEADER_BYTES] = KIND_JSON;
    this.child.stdin.write(Buffer.concat([header, body]));
  }

  message(type: string): HelperMessage | undefined {
    return this.messages.find((m) => m.type === type);
  }

  /** Writes raw bytes to the helper's stdin (framing tests). */
  writeRaw(bytes: Buffer): void {
    this.child.stdin.write(bytes);
  }

  /** The first message of `type` at or after index `from` that `matches`, within `timeoutMs`. */
  async waitMessageAfter(from: number, type: string, timeoutMs: number, matches: (m: HelperMessage) => boolean = () => true): Promise<HelperMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = this.messages.slice(from).find((x) => x.type === type && matches(x));
      if (m !== undefined) return m;
      if (this.exit !== null || Date.now() > deadline) {
        throw new Error(`no matching "${type}" after message ${from} (exit ${JSON.stringify(this.exit)}); messages ${JSON.stringify(this.messages.slice(from))}`);
      }
      await sleep(25);
    }
  }

  async waitMessage(type: string, timeoutMs: number): Promise<HelperMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = this.message(type);
      if (m !== undefined) return m;
      if (this.exit !== null) throw new Error(`helper exited (${JSON.stringify(this.exit)}) before "${type}"; messages ${JSON.stringify(this.messages)}; stderr ${this.stderr.slice(-2000)}`);
      if (Date.now() > deadline) throw new Error(`no "${type}" from the helper in ${timeoutMs} ms; messages ${JSON.stringify(this.messages)}; stderr ${this.stderr.slice(-2000)}`);
      await sleep(25);
    }
  }

  unitsSince(t: number): AccessUnit[] {
    return this.units.filter((u) => u.at >= t);
  }

  /** Closes stdin (the helper's end-of-session signal), then waits for the exit; SIGKILL after `ms`. */
  async close(ms = 5_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.exit === null) this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), ms);
    await this.exited;
    clearTimeout(timer);
    return this.exit ?? { code: null, signal: null };
  }

  /** Waits for the helper to exit by itself within `ms`; past that it is killed and this throws. */
  async waitExit(ms: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((r) => {
      timer = setTimeout(() => r("late"), ms);
    });
    const outcome = await Promise.race([this.exited.then(() => "exited" as const), late]);
    clearTimeout(timer);
    if (outcome === "late") {
      this.child.kill("SIGKILL");
      await this.exited;
      throw new Error(`the helper did not exit within ${ms} ms (killed); messages ${JSON.stringify(this.messages)}`);
    }
    // Read what is left in the pipe, unless the test deliberately stopped reading.
    if (!this.child.stdout.isPaused()) await Promise.race([this.drained, sleep(DRAIN_MS)]);
    return this.exit ?? { code: null, signal: null };
  }
}

/** Runs `--probe` and parses its one JSON line. */
export function probe(env: NodeJS.ProcessEnv = process.env): { status: number | null; signal: string | null; json: Record<string, unknown> } {
  const r = spawnSync(HELPER_BINARY, ["--probe"], { env, encoding: "utf8", timeout: 30_000 });
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(r.stdout.trim()) as Record<string, unknown>;
  } catch {
    json = { unparsable: r.stdout.slice(0, 500), stderr: r.stderr.slice(-500) };
  }
  return { status: r.status, signal: r.signal, json };
}

/** The most access units that arrived inside any 1 s window. */
export function maxUnitsPerSecond(units: AccessUnit[]): number {
  let best = 0;
  let start = 0;
  for (let end = 0; end < units.length; end += 1) {
    while ((units[end]?.at ?? 0) - (units[start]?.at ?? 0) > 1_000) start += 1;
    best = Math.max(best, end - start + 1);
  }
  return best;
}

const START_CODE = Buffer.from([0, 0, 0, 1]);

/** SPS and PPS out of an `avcC` box (ISO 14496-15 AVCDecoderConfigurationRecord). */
export function parameterSets(avcC: Buffer): Buffer[] {
  const sets: Buffer[] = [];
  let at = 5;
  const spsCount = (avcC[at] ?? 0) & 0x1f;
  at += 1;
  for (let i = 0; i < spsCount; i += 1) {
    const len = avcC.readUInt16BE(at);
    sets.push(avcC.subarray(at + 2, at + 2 + len));
    at += 2 + len;
  }
  const ppsCount = avcC[at] ?? 0;
  at += 1;
  for (let i = 0; i < ppsCount; i += 1) {
    const len = avcC.readUInt16BE(at);
    sets.push(avcC.subarray(at + 2, at + 2 + len));
    at += 2 + len;
  }
  return sets;
}

/** AVCC access units (4-byte lengths) as one Annex B stream, the parameter sets first. */
export function annexB(avcC: Buffer, units: Buffer[]): Buffer {
  const parts: Buffer[] = [];
  for (const set of parameterSets(avcC)) parts.push(START_CODE, set);
  for (const unit of units) {
    let at = 0;
    while (at + 4 <= unit.length) {
      const len = unit.readUInt32BE(at);
      parts.push(START_CODE, unit.subarray(at + 4, at + 4 + len));
      at += 4 + len;
    }
  }
  return Buffer.concat(parts);
}

export const FFMPEG = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => existsSync(p)) ?? null;

/** A small grayscale copy of an image or H.264 stream: its pixels, for blank and diff checks. */
const GRAY_WIDTH = 96;
function grayPixels(input: string, format?: string): { width: number; pixels: Buffer } {
  if (FFMPEG === null) throw new Error("ffmpeg is required for phase 12's pixel evidence (brew install ffmpeg)");
  const out = execFileSync(
    FFMPEG,
    ["-loglevel", "error", ...(format ? ["-f", format] : []), "-i", input, "-frames:v", "1", "-vf", `scale=${GRAY_WIDTH}:-2,format=gray`, "-f", "rawvideo", "-"],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  return { width: GRAY_WIDTH, pixels: out };
}

/** Decodes an Annex B stream; its last picture goes to `png`. Returns the pictures decoded. */
export function decodeToPng(h264: string, png: string): number {
  if (FFMPEG === null) throw new Error("ffmpeg is required for phase 12's pixel evidence (brew install ffmpeg)");
  execFileSync(FFMPEG, ["-loglevel", "error", "-y", "-f", "h264", "-i", h264, "-update", "1", png]);
  const probe = execFileSync(FFMPEG.replace(/ffmpeg$/, "ffprobe"), ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", "-f", "h264", h264], { encoding: "utf8" });
  return Number(probe.trim());
}

/** Luma spread and distinct-level count: a blank (one colour) picture has both near zero. */
export function pictureStats(file: string): { mean: number; stddev: number; levels: number } {
  const { pixels } = grayPixels(file);
  let sum = 0;
  for (const p of pixels) sum += p;
  const mean = sum / pixels.length;
  let sq = 0;
  const levels = new Set<number>();
  for (const p of pixels) {
    sq += (p - mean) ** 2;
    levels.add(p >> 3);
  }
  return { mean: Math.round(mean), stddev: Math.round(Math.sqrt(sq / pixels.length) * 10) / 10, levels: levels.size };
}

/** A horizontal band of an image, as shares of its height. */
export type Band = { top: number; bottom: number };
const WHOLE: Band = { top: 0, bottom: 1 };
const LUMA_CHANGED = 24;

/** The share of pixels inside `band` whose luma differs by more than 24 between two images of one size. */
export function diffShare(a: string, b: string, band: Band = WHOLE): number {
  const { width, pixels: pa } = grayPixels(a);
  const pb = grayPixels(b).pixels;
  const rows = Math.floor(Math.min(pa.length, pb.length) / width);
  const first = Math.floor(rows * band.top);
  const last = Math.ceil(rows * band.bottom);
  let changed = 0;
  for (let i = first * width; i < last * width; i += 1) if (Math.abs((pa[i] ?? 0) - (pb[i] ?? 0)) > LUMA_CHANGED) changed += 1;
  return Math.round((changed / ((last - first) * width)) * 1000) / 1000;
}

/** A scratch dir under the OS temp dir, removed by the caller. */
/** A JSON command frame, for writing in pieces. */
export function frameOf(message: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(HEADER_BYTES + 1);
  header.writeUInt32BE(body.length + 1, 0);
  header[HEADER_BYTES] = KIND_JSON;
  return Buffer.concat([header, body]);
}

export const scratchDir = (label: string): string => mkdtempSync(join(tmpdir(), `aftermath-p12-${label}-`));
export const removeScratch = (dir: string): void => rmSync(dir, { recursive: true, force: true });
export const writeBytes = (file: string, data: Buffer): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
};
