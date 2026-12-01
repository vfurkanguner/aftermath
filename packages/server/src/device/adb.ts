import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { connect as tcpConnect, createServer, type Socket } from "node:net";
import { audit } from "./audit.js";
import { guardProcess, type EmulatorGuard } from "./guard.js";

/*
 * adb for the emulators Aftermath started (plan 2026-11-30-device-panel, Task 4): buttons and text
 * on an AVD without a keyboard, launching apps, opening URLs and `device_ui_tree`.
 *
 * Aftermath runs its OWN adb server, never the owner's: `adb -P <free loopback port> nodaemon
 * server` under a guard (`guard.ts`, the emulator's guard script), so it ends with the server even
 * after a SIGKILL. It knows only the emulators it is told to `connect` to (`127.0.0.1:<the
 * emulator's adb port>`), never the owner's devices (review I3). Its env is minimal (`HOME` for its
 * key, `PATH`, `TMPDIR`, the `ANDROID_*` homes) plus three switches, each measured on adb 36.0.0
 * with `ADB_TRACE=all` (the trace's "initializing libusb" and "mdns discovery enabled" lines go away):
 * - `ADB_EMU=0`: no scan of the local emulator ports;
 * - `ADB_USB=0`: no USB at all (libusb is never initialised), so a phone on the Mac stays the
 *   owner's server's;
 * - `ADB_MDNS=0`: no mDNS discovery, so no wireless-debugging auto-connect (`ADB_MDNS_AUTO_CONNECT`
 *   is emptied as well).
 * The E2E observes the result, not the switches: the server's `host:devices-l` lists only fixture
 * serials, and its live environment (`ps -E`) carries them. Measured on emulator 36.2.11: the
 * owner's server on 5037 keeps its own connections, and an emulator launched with the server's
 * `HOME` authorizes its key.
 *
 * The server is spoken to over its socket protocol (`<hex4 length><request>`, then `OKAY` /
 * `FAIL<hex4><message>`), never through the `adb` client: a client finding no server would start
 * a daemon of its own, which nothing would end.
 */

const LOOPBACK = "127.0.0.1";
/** The switches that keep the server to the emulators it is told about (see the header). */
const SCOPE_ENV: Readonly<Record<string, string>> = { ADB_EMU: "0", ADB_USB: "0", ADB_MDNS: "0", ADB_MDNS_AUTO_CONNECT: "" };
/** What the server takes from the server's own env: its key's home and what a process needs. */
const PASSED_ENV = ["HOME", "PATH", "TMPDIR", "USER", "LOGNAME", "ANDROID_USER_HOME", "ANDROID_SDK_HOME", "ANDROID_EMULATOR_HOME", "ADB_VENDOR_KEYS"] as const;
const LSOF = "/usr/sbin/lsof";
const LSOF_MS = 5_000;

/** The adb server's env: the passed names only, plus `SCOPE_ENV`. */
export const adbServerEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = {};
  for (const name of PASSED_ENV) if (env[name] !== undefined) out[name] = env[name];
  return { ...out, ...SCOPE_ENV };
};

/** The pid listening on loopback `port`, or null (review M6: whose server answered). */
const listenerPid = (port: number): Promise<number | null> =>
  new Promise((resolve) => {
    execFile(LSOF, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { timeout: LSOF_MS }, (_error, stdout) => {
      const pid = Number(String(stdout).trim().split("\n")[0]);
      resolve(Number.isInteger(pid) && pid > 0 ? pid : null);
    });
  });
const SERVER_READY_MS = 10_000;
const READY_POLL_MS = 100;
/** A fresh connection's device may be offline or unauthorized for a moment. */
const TRANSPORT_WAIT_MS = 15_000;
const TRANSPORT_POLL_MS = 300;
const STATUS_BYTES = 4;
const LENGTH_HEX = 4;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A free loopback port, as the OS hands one out (released at once; the adb server binds it next). */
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

/** Quotes one argument for the device's `sh -c`. */
export const shellQuote = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

export class AdbError extends Error {}

/** One request on a fresh socket; resolves with the socket after `OKAY`. */
const request = (port: number, payload: string, socket?: Socket): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const s = socket ?? tcpConnect({ host: LOOPBACK, port });
    let buffered = Buffer.alloc(0);
    const fail = (error: Error): void => {
      cleanup();
      s.destroy();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < STATUS_BYTES) return;
      const status = buffered.subarray(0, STATUS_BYTES).toString("latin1");
      if (status === "OKAY") {
        cleanup();
        // Paused until the next reader attaches: a flowing socket with no listener drops what
        // arrives (and an unshifted tail would be emitted to nobody).
        s.pause();
        const rest = buffered.subarray(STATUS_BYTES);
        if (rest.length > 0) s.unshift(rest);
        resolve(s);
        return;
      }
      if (status !== "FAIL") return fail(new AdbError(`adb: unexpected reply ${JSON.stringify(status)}`));
      if (buffered.length < STATUS_BYTES + LENGTH_HEX) return;
      const length = Number.parseInt(buffered.subarray(STATUS_BYTES, STATUS_BYTES + LENGTH_HEX).toString("latin1"), 16);
      if (buffered.length < STATUS_BYTES + LENGTH_HEX + length) return;
      fail(new AdbError(buffered.subarray(STATUS_BYTES + LENGTH_HEX, STATUS_BYTES + LENGTH_HEX + length).toString("utf8")));
    };
    const onError = (error: Error): void => fail(error);
    const onClose = (): void => fail(new AdbError("adb: the server closed the connection"));
    const cleanup = (): void => {
      s.off("data", onData);
      s.off("error", onError);
      s.off("close", onClose);
    };
    s.on("data", onData);
    s.on("error", onError);
    s.on("close", onClose);
    // A socket handed on from an earlier request was paused there: this reader takes it up.
    s.resume();
    const body = Buffer.from(payload, "utf8");
    s.write(Buffer.concat([Buffer.from(body.length.toString(16).padStart(LENGTH_HEX, "0"), "latin1"), body]));
  });

/** Everything the socket sends until it closes (bounded), or a timeout. */
const readAll = (s: Socket, timeoutMs: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      s.destroy();
      reject(new AdbError("adb: the command timed out"));
    }, timeoutMs);
    s.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        clearTimeout(timer);
        s.destroy();
        reject(new AdbError("adb: the output is too large"));
        return;
      }
      chunks.push(chunk);
    });
    s.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    s.once("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    s.once("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    s.resume();
  });

/** A length-prefixed reply after `OKAY` (`host:` requests that answer with text). */
const readReply = async (s: Socket, timeoutMs: number): Promise<string> => {
  const all = await readAll(s, timeoutMs);
  if (all.length < LENGTH_HEX) return all.toString("utf8");
  const length = Number.parseInt(all.subarray(0, LENGTH_HEX).toString("latin1"), 16);
  return all.subarray(LENGTH_HEX, LENGTH_HEX + length).toString("utf8");
};

export interface AdbOptions {
  /** `<sdk>/platform-tools/adb`, or null when the SDK has none. */
  readonly binary: string | null;
  readonly env: NodeJS.ProcessEnv;
  /** Each process started (the guard, the adb server), for the pid record. */
  readonly onProcess: (pid: number) => void;
  readonly onExit: (pid: number) => void;
  /** E2E only (`AFTERMATH_TEST_NO_ADB_FILE`): while this file exists, adb counts as not installed. */
  readonly testNoAdbFile?: string | undefined;
}

interface Running {
  /** Null while the server is being started. */
  guard: EmulatorGuard | null;
  port: Promise<number>;
}

const exited = (guard: EmulatorGuard): boolean => guard.child.exitCode !== null || guard.child.signalCode !== null;

export class AdbBridge {
  private server: Running | null = null;
  private stopped = false;

  constructor(private readonly opts: AdbOptions) {}

  get available(): boolean {
    if (this.opts.testNoAdbFile !== undefined && existsSync(this.opts.testNoAdbFile)) return false;
    return this.opts.binary !== null;
  }

  /** Runs `command` (a device shell line) on the emulator of `avd` whose adb port is `adbPort`; its stdout. */
  async exec(avd: string, adbPort: number, command: string, timeoutMs: number): Promise<Buffer> {
    const port = await this.ensureServer();
    const serial = `${LOOPBACK}:${adbPort}`;
    audit("adb", [avd, serial, command]);
    const deadline = Date.now() + TRANSPORT_WAIT_MS;
    for (;;) {
      let socket: Socket | null = null;
      try {
        socket = await request(port, `host:transport:${serial}`);
        await request(port, `exec:${command}`, socket);
        return await readAll(socket, timeoutMs);
      } catch (error) {
        socket?.destroy();
        const message = error instanceof Error ? error.message : String(error);
        // Not connected yet, or the device is still offline/unauthorized: (re)connect and retry.
        if (!/not found|offline|unauthorized|authorizing|connecting/i.test(message) || Date.now() > deadline) throw error;
        await this.connectDevice(port, serial).catch(() => undefined);
        await sleep(TRANSPORT_POLL_MS);
      }
    }
  }

  private async connectDevice(port: number, serial: string): Promise<string> {
    const s = await request(port, `host:connect:${serial}`);
    return readReply(s, TRANSPORT_WAIT_MS);
  }

  private ensureServer(): Promise<number> {
    if (this.stopped) return Promise.reject(new AdbError("adb: the device service is stopping"));
    const binary = this.opts.binary;
    if (binary === null) return Promise.reject(new AdbError("adb is not installed (Android SDK platform-tools)"));
    const current = this.server;
    if (current !== null && (current.guard === null || !exited(current.guard))) return current.port;
    const holder: Running = { guard: null, port: Promise.resolve(0) };
    const start = async (): Promise<number> => {
      const port = await freePort();
      if (this.stopped) throw new AdbError("adb: the device service is stopping");
      const guard = guardProcess([binary, "-P", String(port), "nodaemon", "server"], adbServerEnv(this.opts.env), "adb-spawn");
      holder.guard = guard;
      const guardPid = guard.child.pid;
      if (guardPid !== undefined) this.opts.onProcess(guardPid);
      void guard.emulatorPid.then((pid) => {
        if (pid !== null) this.opts.onProcess(pid);
        void guard.exited.then(() => {
          if (pid !== null) this.opts.onExit(pid);
          if (guardPid !== undefined) this.opts.onExit(guardPid);
        });
      });
      const until = Date.now() + SERVER_READY_MS;
      const adbPid = await guard.emulatorPid;
      for (;;) {
        try {
          const s = await request(port, "host:version");
          await readReply(s, SERVER_READY_MS);
          // Review M6: the port was free a moment ago, not reserved; the answer must come from ours.
          if (adbPid === null || (await listenerPid(port)) !== adbPid) throw new AdbError("adb: the port is not our server's");
          return port;
        } catch {
          if (exited(guard) || this.stopped || Date.now() > until) {
            guard.release();
            throw new AdbError("adb: the server did not start");
          }
          await sleep(READY_POLL_MS);
        }
      }
    };
    const port = start().catch((error: unknown) => {
      if (this.server === holder) this.server = null;
      throw error;
    });
    holder.port = port;
    this.server = holder;
    return port;
  }

  /** Ends the adb server (its guard's stdin closes). */
  stop(): void {
    this.stopped = true;
    const current = this.server;
    this.server = null;
    if (current === null) return;
    if (current.guard !== null) current.guard.release();
    // Still starting: released once it has a guard (the start sees `stopped` and gives up).
    else void current.port.catch(() => undefined).then(() => current.guard?.release());
  }
}
