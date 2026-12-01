// Phase 12, Task 4: the spec's OWN adb, for facts about a fixture emulator the app does not give
// (its navigation mode, the UI tree for a mapping check), and a client for asking the APP's adb
// server what it is connected to. Never the owner's server, never the `adb` client binary (review
// I1: a client that finds no server forks a daemon nothing ends):
// - the server is `adb -P <port> nodaemon server` under a guard `sh` that holds it on its stdin: when
//   the spec process ends (or `stop()`), the pipe closes and the guard ends the server;
// - its env keeps it to what it is told about: `ADB_EMU=0` (no emulator scan), `ADB_USB=0` (no USB),
//   `ADB_MDNS=0` (no mDNS), and the key home of the APP whose emulators it talks to (fix round 2:
//   the app starts its emulators with its own private key, `<dataDir>/android`);
// - it is ready only when `host:version` answers on its port AND the port's listener is its pid;
// - every call goes over the server's socket protocol and names a serial this spec connected.
// The rotation math below is the test's own oracle, written apart from the server's on purpose.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect as tcpConnect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { ANDROID_SDK } from "./avd-fixtures.mjs";
import { sleep } from "./phase12";

const ADB = join(ANDROID_SDK, "platform-tools/adb");
const LOOPBACK = "127.0.0.1";
const START_MS = 10_000;
const CALL_MS = 30_000;
const SERIAL = /^127\.0\.0\.1:\d+$/;
const GUARD = `"$@" </dev/null >/dev/null 2>&1 &
c=$!
echo "$c"
cat >/dev/null
kill -TERM "$c" 2>/dev/null
sleep 1
kill -KILL "$c" 2>/dev/null`;

const freePort = (): Promise<number> =>
  new Promise((r) => {
    const s = createServer();
    s.listen(0, LOOPBACK, () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => r(port));
    });
  });

/** One request; resolves with the socket after `OKAY`, rejects with the server's `FAIL` text. */
const request = (port: number, payload: string, socket?: Socket): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const s = socket ?? tcpConnect({ host: LOOPBACK, port });
    let buf = Buffer.alloc(0);
    const done = (error: Error | null, rest?: Buffer): void => {
      s.off("data", onData);
      s.off("error", onError);
      s.off("close", onClose);
      if (error === null) {
        // Paused until the next reader attaches (a flowing socket with no listener drops data),
        // and the reply's tail goes back only once this listener is gone (unshifting into a live
        // `data` listener re-emits into it, endlessly: a worker crash, V8 "change_in_bytes").
        s.pause();
        if (rest !== undefined && rest.length > 0) s.unshift(rest);
        resolve(s);
      } else {
        s.destroy();
        reject(error);
      }
    };
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const status = buf.subarray(0, 4).toString("latin1");
      if (status === "OKAY") {
        done(null, buf.subarray(4));
        return;
      }
      if (status !== "FAIL") return done(new Error(`adb: unexpected ${JSON.stringify(status)}`));
      if (buf.length < 8) return;
      const n = Number.parseInt(buf.subarray(4, 8).toString("latin1"), 16);
      if (buf.length >= 8 + n) done(new Error(buf.subarray(8, 8 + n).toString("utf8")));
    };
    const onError = (e: Error): void => done(e);
    const onClose = (): void => done(new Error("adb: closed"));
    s.on("data", onData);
    s.on("error", onError);
    s.on("close", onClose);
    // A socket handed on from an earlier request was paused there: this reader takes it up.
    s.resume();
    const body = Buffer.from(payload, "utf8");
    s.write(Buffer.concat([Buffer.from(body.length.toString(16).padStart(4, "0"), "latin1"), body]));
  });

const readAll = (s: Socket): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    s.once("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error("adb: timed out"));
    }, CALL_MS);
    s.on("data", (c: Buffer) => chunks.push(c));
    s.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    s.once("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    s.resume();
  });

/** A `host:` query that answers with a length-prefixed text (`host:version`, `host:devices-l`). */
export async function hostQuery(port: number, query: string): Promise<string> {
  const all = await readAll(await request(port, query));
  const n = Number.parseInt(all.subarray(0, 4).toString("latin1"), 16);
  return all.subarray(4, 4 + n).toString("utf8");
}

/** The app's private Android key home (server `ANDROID_KEY_HOME`): its adb server's `HOME`, its emulators' key. */
export const appKeyHome = (dataDir: string): string => join(dataDir, "android");

/** The pid listening on `port`, or null. */
export function listenerPid(port: number): number | null {
  try {
    const out = execFileSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8", timeout: 5_000 });
    const pid = Number(out.trim().split("\n")[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Shell-quotes one argument for the device's `sh -c`. */
const q = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

export class FixtureAdb {
  private readonly serials = new Set<string>();
  private constructor(
    readonly port: number,
    readonly pid: number,
    private readonly guard: ChildProcess,
  ) {}

  /**
   * Starts the private, guarded server with the key of `keyHome`: the app's own key home
   * (`appKeyHome(dataDir)`), since the emulators the app starts authorize only that key.
   */
  static async start(keyHome: string): Promise<FixtureAdb> {
    const port = await freePort();
    const env: NodeJS.ProcessEnv = {
      HOME: keyHome,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      ANDROID_USER_HOME: join(keyHome, ".android"),
      ADB_EMU: "0",
      ADB_USB: "0",
      ADB_MDNS: "0",
      ADB_MDNS_AUTO_CONNECT: "",
    };
    const guard = spawn("/bin/sh", ["-c", GUARD, "fixture-adb-guard", ADB, "-P", String(port), "nodaemon", "server"], { env, stdio: ["pipe", "pipe", "ignore"] });
    guard.stdin?.on("error", () => undefined);
    const pid = await new Promise<number>((resolve, reject) => {
      let text = "";
      guard.stdout?.on("data", (c: Buffer) => {
        text += c.toString("utf8");
        const m = /^(\d+)\n/.exec(text);
        if (m !== null) resolve(Number(m[1]));
      });
      guard.once("exit", () => reject(new Error("the spec's adb guard ended before its server started")));
    });
    const adb = new FixtureAdb(port, pid, guard);
    const by = Date.now() + START_MS;
    for (;;) {
      const answered = await hostQuery(port, "host:version").then(() => true, () => false);
      if (answered && listenerPid(port) === pid) return adb;
      if (Date.now() > by) {
        adb.stop();
        throw new Error("the spec's adb server did not start");
      }
      await sleep(200);
    }
  }

  /** `exec:` on a connected fixture serial: the command's stdout, whole (no pty). */
  private async exec(serial: string, command: string): Promise<string> {
    if (!this.serials.has(serial)) throw new Error(`refusing ${serial}: not a fixture serial this spec connected`);
    const s = await request(this.port, `host:transport:${serial}`);
    await request(this.port, `exec:${command}`, s);
    return (await readAll(s)).toString("utf8");
  }

  /** Connects to one fixture emulator by its adb serial (`127.0.0.1:<console port + 1>`) and waits until it has booted. */
  async connect(serial: string): Promise<void> {
    if (!SERIAL.test(serial)) throw new Error(`not a loopback emulator serial: ${serial}`);
    this.serials.add(serial);
    const by = Date.now() + CALL_MS;
    for (;;) {
      await hostQuery(this.port, `host:connect:${serial}`).catch(() => "");
      const booted = await this.exec(serial, "getprop sys.boot_completed").catch(() => "");
      if (booted.trim() === "1") return;
      if (Date.now() > by) throw new Error(`${serial} is not ready`);
      await sleep(1_000);
    }
  }

  /** A command on a connected fixture serial (arguments quoted); its stdout, whole. */
  shell(serial: string, ...args: string[]): Promise<string> {
    return this.exec(serial, args.map(q).join(" "));
  }

  /**
   * Installs an APK on a connected fixture serial: `cmd package install -S <size>` with the bytes on
   * its stdin (the exec service's socket), never the `adb` client. Throws unless it says Success.
   */
  async install(serial: string, apk: string): Promise<void> {
    if (!this.serials.has(serial)) throw new Error(`refusing ${serial}: not a fixture serial this spec connected`);
    const bytes = readFileSync(apk);
    const s = await request(this.port, `host:transport:${serial}`);
    await request(this.port, `exec:cmd package install -S ${bytes.length}`, s);
    s.write(bytes);
    const out = (await readAll(s)).toString("utf8");
    if (!/Success/.test(out)) throw new Error(`install on ${serial} failed: ${out.trim().slice(0, 300)}`);
  }

  /**
   * Only `host:connect` (no shell, no boot wait): for a probe whose key the device may not trust.
   * `fixtures` are the serials of this run's fixture emulators (from the app's listing of the
   * fixture AVD home); any other serial is refused, so a probe can never reach another emulator.
   * The serial then counts as this spec's. Returns the device's state in this server's listing.
   */
  async attach(serial: string, fixtures: ReadonlySet<string>): Promise<string> {
    if (!SERIAL.test(serial)) throw new Error(`not a loopback emulator serial: ${serial}`);
    if (!fixtures.has(serial)) throw new Error(`refusing ${serial}: not one of this run's fixture emulators`);
    this.serials.add(serial);
    await hostQuery(this.port, `host:connect:${serial}`).catch(() => "");
    const line = (await this.devices()).split("\n").find((l) => l.split(/\s+/)[0] === serial) ?? "";
    return line.trim().split(/\s+/)[1] ?? "absent";
  }

  /** The serials this server is connected to (`host:devices-l`). */
  devices(): Promise<string> {
    return hostQuery(this.port, "host:devices-l");
  }

  /** Ends the server: the guard's stdin closes, it SIGTERMs the server. */
  stop(): void {
    if (this.guard.stdin !== null && !this.guard.stdin.destroyed) this.guard.stdin.end();
  }
}

/** Quarter turns counter-clockwise from the natural frame, as Android's `Surface.ROTATION_*`. */
const toNatural = (k: number, x: number, y: number, w: number, h: number): { x: number; y: number } =>
  k === 1 ? { x: w - y, y: x } : k === 2 ? { x: w - x, y: h - y } : k === 3 ? { x: y, y: h - x } : { x, y };
const fromNatural = (k: number, x: number, y: number, w: number, h: number): { x: number; y: number } =>
  k === 1 ? { x: y, y: w - x } : k === 2 ? { x: w - x, y: h - y } : k === 3 ? { x: h - y, y: x } : { x, y };

/**
 * The centre of the first node matching `pattern` in a uiautomator dump, as shares of the
 * emulator's picture: bounds are in the display's frame (`<hierarchy rotation>`), the picture is
 * the natural screen turned by the device's `turns` (counter-clockwise quarters).
 */
export function nodeShare(xml: string, pattern: RegExp, natural: { width: number; height: number }, turns: number): { u: number; v: number } | null {
  const display = Number(/<hierarchy\b[^>]*\brotation="(\d)"/.exec(xml)?.[1] ?? "0");
  for (const m of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attrs = m[1] ?? "";
    if (!pattern.test(attrs)) continue;
    const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(attrs);
    if (b === null) continue;
    const cx = (Number(b[1]) + Number(b[3])) / 2;
    const cy = (Number(b[2]) + Number(b[4])) / 2;
    const n = toNatural(display, cx, cy, natural.width, natural.height);
    const p = fromNatural(turns, n.x, n.y, natural.width, natural.height);
    const pw = turns % 2 === 1 ? natural.height : natural.width;
    const ph = turns % 2 === 1 ? natural.width : natural.height;
    return { u: p.x / pw, v: p.y / ph };
  }
  return null;
}
