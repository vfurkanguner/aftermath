import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { DeviceInputEvent, DeviceScreen } from "@aftermath/contracts";
import { audit } from "./audit.js";

/*
 * One `aftermath-device-helper --udid <UDID> --set <dir>` (Task 1) per open iOS device: its
 * stdio protocol (`u32 BE length` counting the kind byte, `u8 kind`, body; kind 1 JSON both ways,
 * kind 2 an H.264 access unit out). The helper ends on its stdin EOF, so it never outlives the
 * server. A frame still incomplete when stdout ends (the helper's hard exit can cut the last one
 * under backpressure) is dropped, never parsed.
 */

const KIND_JSON = 1;
const KIND_UNIT = 2;
const HEADER_BYTES = 4;
/** `u8 flags` + `u64 BE` timestamp before the AVCC bytes. */
const UNIT_HEADER_BYTES = 9;
const KEYFRAME_FLAG = 1;
/** A frame longer than this is a broken stream (an access unit is a few hundred KiB at most). */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
export const HELPER_NAME = "aftermath-device-helper";
const PROBE_TIMEOUT_MS = 15_000;
/** A helper that has not exited this long after its stdin closed is killed. */
const CLOSE_KILL_MS = 2_000;

const log = (line: string): void => console.error(`[server] ${line}`);

/** The asar this bundle runs from, as it appears in the bundle's own path. */
const ASAR_SEGMENT = "/app.asar/";

/**
 * The helper binary, first found of:
 * 1. `Contents/Resources/aftermath-device-helper` of the app whose `app.asar` this bundle runs
 *    from (Task 5: electron-builder's `extraResources`, signed with the app). Taken from this
 *    bundle's own path, so it holds for the packaged app and for the stock Electron running the
 *    shipped asar (the E2E payload target), whose `process.resourcesPath` is Electron's own;
 * 2. `process.resourcesPath` (the packaged app's, the same place as 1);
 * 3. the workspace build (`apps/device-helper/.build/release`) relative to this bundle (dev only:
 *    a bundle inside an asar has no workspace to fall back on).
 */
export const helperPath = (override?: string): string | null => {
  // E2E only (`AFTERMATH_TEST_DEVICE_HELPER`, dev profile): a stand-in helper, e.g. one that
  // ignores its stdin EOF, so the server's own kill path can be proven.
  if (override !== undefined) return existsSync(override) ? override : null;
  const candidates: string[] = [];
  const here = dirname(fileURLToPath(import.meta.url));
  const asarAt = `${here}/`.indexOf(ASAR_SEGMENT);
  if (asarAt >= 0) candidates.push(join(here.slice(0, asarAt), HELPER_NAME));
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resources === "string" && resources !== "") candidates.push(join(resources, HELPER_NAME));
  if (asarAt < 0) candidates.push(resolve(here, "../../../apps/device-helper/.build/release", HELPER_NAME));
  return candidates.find((p) => existsSync(p)) ?? null;
};

export interface ProbeResult {
  readonly ok: boolean;
  readonly reason?: string;
  /**
   * The helper answered with its JSON: the result holds for this server's life. A timeout, a
   * crash or unreadable output is not an answer and is asked again next time.
   */
  readonly definitive: boolean;
}

/** `--probe`: whether this Xcode's private frameworks are the ones the helper knows. */
export const probeHelper = (binary: string): Promise<ProbeResult> =>
  new Promise((resolve) => {
    execFile(binary, ["--probe"], { timeout: PROBE_TIMEOUT_MS, encoding: "utf8" }, (error, stdout) => {
      // The probe exits 0 whatever it finds; a kill (the timeout) or another exit is no answer.
      const answered = error === null;
      try {
        const json = JSON.parse(String(stdout).trim().split("\n").at(-1) ?? "") as { ok?: unknown; reason?: unknown };
        if (typeof json.ok !== "boolean") throw new Error("no ok");
        resolve(
          json.ok
            ? { ok: true, definitive: answered }
            : { ok: false, reason: typeof json.reason === "string" ? json.reason : "unsupported-xcode", definitive: answered },
        );
      } catch {
        resolve({ ok: false, reason: "unsupported-xcode", definitive: false });
      }
    });
  });

export interface HelperHello {
  readonly screen: DeviceScreen;
  readonly orientation: string;
}

export interface AvcConfig {
  readonly avcC: string;
  readonly width: number;
  readonly height: number;
}

export interface HelperEvents {
  readonly onConfig: (config: AvcConfig) => void;
  /** `frame` is the helper's kind-2 body: flags, timestamp, AVCC bytes. */
  readonly onUnit: (frame: Buffer, keyframe: boolean) => void;
  readonly onState: (orientation: string) => void;
  /** The helper is gone (`reason` from its `error`, when it sent one). */
  readonly onExit: (reason: string | null) => void;
}

export interface IosHelper {
  readonly pid: number;
  /** Resolves with `hello`, or rejects with the helper's `error` reason (or `exited`). */
  readonly hello: Promise<HelperHello>;
  readonly send: (message: Record<string, unknown>) => void;
  readonly input: (event: DeviceInputEvent) => void;
  /** Closes stdin (the helper's end), waits for its exit, SIGKILLs it past `CLOSE_KILL_MS`. */
  readonly close: () => Promise<void>;
  /** SIGKILL now, unless it has exited (the server's stop, when the EOF exit is late). */
  readonly kill: () => void;
  readonly hasExited: () => boolean;
  readonly exited: Promise<void>;
}

const frameOf = (kind: number, body: Buffer): Buffer => {
  const header = Buffer.alloc(HEADER_BYTES + 1);
  header.writeUInt32BE(body.length + 1, 0);
  header[HEADER_BYTES] = kind;
  return Buffer.concat([header, body]);
};

export const spawnHelper = (
  binary: string,
  udid: string,
  /** Aftermath's device set: required (the helper refuses to run without one, never the default set). */
  set: string,
  events: HelperEvents,
): IosHelper => {
  const args = ["--udid", udid, "--set", set];
  audit("helper-spawn", args);
  const child: ChildProcessByStdio<Writable, Readable, null> = spawn(binary, args, { stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => undefined);
  let pending: Buffer = Buffer.alloc(0);
  let lastError: string | null = null;
  let broken = false;
  let helloSettled = false;
  let resolveHello!: (h: HelperHello) => void;
  let rejectHello!: (e: Error) => void;
  const hello = new Promise<HelperHello>((res, rej) => {
    resolveHello = res;
    rejectHello = rej;
  });
  // Never an unhandled rejection: the caller awaits `hello` only while it opens the device.
  hello.catch(() => undefined);

  const onJson = (message: Record<string, unknown>): void => {
    switch (message.type) {
      case "hello": {
        const screen = message.screen as { w?: unknown; h?: unknown; scale?: unknown } | undefined;
        const w = Number(screen?.w);
        const h = Number(screen?.h);
        const scale = Number(screen?.scale);
        if (!(w > 0 && h > 0 && scale > 0)) {
          rejectHello(new Error("no-display"));
          helloSettled = true;
          return;
        }
        helloSettled = true;
        resolveHello({ screen: { width: Math.round(w), height: Math.round(h), scale }, orientation: String(message.orientation ?? "portrait") });
        return;
      }
      case "config": {
        if (typeof message.avcC !== "string") return;
        events.onConfig({ avcC: message.avcC, width: Number(message.width) || 0, height: Number(message.height) || 0 });
        return;
      }
      case "state":
      case "rotated":
        if (typeof message.orientation === "string") events.onState(message.orientation);
        else if (message.type === "rotated" && message.ok === true && typeof message.to === "string") events.onState(message.to);
        return;
      case "error":
        lastError = typeof message.reason === "string" ? message.reason : "error";
        if (!helloSettled) {
          helloSettled = true;
          rejectHello(new Error(lastError));
        }
        return;
      default:
        return;
    }
  };

  child.stdout.on("data", (chunk: Buffer) => {
    if (broken) return;
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    let offset = 0;
    while (pending.length - offset >= HEADER_BYTES) {
      const length = pending.readUInt32BE(offset);
      if (length === 0 || length > MAX_FRAME_BYTES) {
        broken = true;
        log("device helper: broken frame; ending the session");
        child.kill("SIGKILL");
        return;
      }
      if (pending.length - offset < HEADER_BYTES + length) break;
      const frame = pending.subarray(offset + HEADER_BYTES, offset + HEADER_BYTES + length);
      offset += HEADER_BYTES + length;
      const kind = frame[0];
      if (kind === KIND_JSON) {
        try {
          onJson(JSON.parse(frame.subarray(1).toString("utf8")) as Record<string, unknown>);
        } catch {
          // A garbled message is skipped; the stream itself is still framed.
        }
      } else if (kind === KIND_UNIT && frame.length > UNIT_HEADER_BYTES) {
        // A copy: `pending` is reused by the next chunk.
        events.onUnit(Buffer.from(frame.subarray(1)), ((frame[1] ?? 0) & KEYFRAME_FLAG) !== 0);
      }
    }
    pending = offset === pending.length ? Buffer.alloc(0) : Buffer.from(pending.subarray(offset));
  });

  let done = false;
  const exited = new Promise<void>((resolveExit) => {
    const finish = (): void => {
      if (done) return;
      done = true;
      // A frame cut by the helper's hard exit: dropped, never parsed.
      if (pending.length > 0) pending = Buffer.alloc(0);
      if (!helloSettled) {
        helloSettled = true;
        rejectHello(new Error(lastError ?? "exited"));
      }
      events.onExit(lastError);
      resolveExit();
    };
    // `close`: stdout has ended too, so every whole frame was parsed before this runs.
    child.once("close", finish);
    child.once("error", finish);
  });

  const send = (message: Record<string, unknown>): void => {
    if (child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(frameOf(KIND_JSON, Buffer.from(JSON.stringify(message), "utf8")));
  };

  return {
    pid: child.pid ?? 0,
    hello,
    send,
    input: (event) => send(event as unknown as Record<string, unknown>),
    close: async () => {
      if (!child.stdin.destroyed) child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), CLOSE_KILL_MS);
      await exited;
      clearTimeout(timer);
    },
    kill: () => {
      if (done) return;
      audit("helper-kill", [String(child.pid ?? 0), ...args]);
      child.kill("SIGKILL");
    },
    hasExited: () => done,
    exited,
  };
};
