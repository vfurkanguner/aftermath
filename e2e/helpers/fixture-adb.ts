// Phase 12, Task 4: the spec's OWN adb, for facts about a fixture emulator the app does not give
// (its navigation mode, the UI tree for a mapping check). Never the owner's server: a private
// `adb -P <port> nodaemon server` with `ADB_EMU=0` (no emulator scan), so it reaches only the
// serials it is told to connect to, and every call names one of those serials.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { ANDROID_SDK, avdEnv } from "./avd-fixtures.mjs";
import { sleep } from "./phase12";

const ADB = join(ANDROID_SDK, "platform-tools/adb");
const START_MS = 10_000;
const CALL_MS = 30_000;
const SERIAL = /^127\.0\.0\.1:\d+$/;

const freePort = (): Promise<number> =>
  new Promise((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => r(port));
    });
  });

export class FixtureAdb {
  private readonly serials = new Set<string>();
  private constructor(
    private readonly port: number,
    private readonly env: NodeJS.ProcessEnv,
    private readonly server: ChildProcess,
  ) {}

  /** Starts the private server for the fixture AVD dir `avdDir` (its `HOME`, so its key). */
  static async start(avdDir: string): Promise<FixtureAdb> {
    const port = await freePort();
    const env = { ...avdEnv(avdDir), ADB_EMU: "0" };
    const server = spawn(ADB, ["-P", String(port), "nodaemon", "server"], { env, stdio: "ignore" });
    const adb = new FixtureAdb(port, env, server);
    const by = Date.now() + START_MS;
    while (!adb.run(["version"]).ok) {
      if (Date.now() > by) {
        adb.stop();
        throw new Error("the spec's adb server did not start");
      }
      await sleep(200);
    }
    return adb;
  }

  private run(args: string[]): { ok: boolean; stdout: string } {
    const r = spawnSync(ADB, ["-P", String(this.port), ...args], { env: this.env, encoding: "utf8", timeout: CALL_MS });
    return { ok: r.status === 0, stdout: r.stdout ?? "" };
  }

  /** Connects to one fixture emulator by its adb serial (`127.0.0.1:<console port + 1>`). */
  async connect(serial: string): Promise<void> {
    if (!SERIAL.test(serial)) throw new Error(`not a loopback emulator serial: ${serial}`);
    this.serials.add(serial);
    const by = Date.now() + CALL_MS;
    for (;;) {
      this.run(["connect", serial]);
      if (this.run(["-s", serial, "shell", "getprop", "sys.boot_completed"]).stdout.trim() === "1") return;
      if (Date.now() > by) throw new Error(`${serial} is not ready`);
      await sleep(1_000);
    }
  }

  /** A shell command on a connected fixture serial; its stdout. */
  shell(serial: string, ...args: string[]): string {
    if (!this.serials.has(serial)) throw new Error(`refusing ${serial}: not a fixture serial this spec connected`);
    return this.run(["-s", serial, "shell", ...args]).stdout;
  }

  /**
   * `exec-out` (no pty): a command whose output must arrive whole, like `uiautomator dump
   * /dev/tty` (under `shell` its XML never reaches stdout, only "UI hierchary dumped to").
   */
  execOut(serial: string, ...args: string[]): string {
    if (!this.serials.has(serial)) throw new Error(`refusing ${serial}: not a fixture serial this spec connected`);
    return this.run(["-s", serial, "exec-out", ...args]).stdout;
  }

  stop(): void {
    this.server.kill("SIGTERM");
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
