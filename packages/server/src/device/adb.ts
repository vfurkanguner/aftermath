import { connect as tcpConnect, createServer, type Socket } from "node:net";
import { audit } from "./audit.js";
import { guardProcess, type EmulatorGuard } from "./guard.js";

/*
 * adb for the emulators Aftermath started (plan 2026-11-30-device-panel, Task 4): buttons and text
 * on an AVD without a keyboard, launching apps, opening URLs and `device_ui_tree`.
 *
 * Aftermath runs its OWN adb server, never the owner's: `adb -P <free loopback port> nodaemon
 * server` under a guard (`guard.ts`, the emulator's guard script), so it ends with the server even
 * after a SIGKILL. It runs with `ADB_EMU=0`, so it does not scan for emulators: it knows only the
 * ones it is told to `connect` to (`127.0.0.1:<the emulator's adb port>`), never the owner's.
 * Measured on adb 36.0.0 with emulator 36.2.11: the owner's server on 5037 keeps its own
 * connections, and an emulator launched with the server's `HOME` authorizes its key.
 *
 * The server is spoken to over its socket protocol (`<hex4 length><request>`, then `OKAY` /
 * `FAIL<hex4><message>`), never through the `adb` client: a client finding no server would start
 * a daemon of its own, which nothing would end.
 */

const LOOPBACK = "127.0.0.1";
/** `ADB_EMU=0`: the adb server does not scan for local emulators. */
const ADB_EMU_OFF = "0";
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
      // `ADB_EMU=0`: no emulator scan; only the devices this bridge connects to.
      audit("adb-env", [`ADB_EMU=${ADB_EMU_OFF}`, String(port)]);
      const guard = guardProcess([binary, "-P", String(port), "nodaemon", "server"], { ...this.opts.env, ADB_EMU: ADB_EMU_OFF }, "adb-spawn");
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
      for (;;) {
        try {
          const s = await request(port, "host:version");
          await readReply(s, SERVER_READY_MS);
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
