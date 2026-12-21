// iPhone M6: the iOS simulator rig.
// The app and its XCUITest bundle are built once for the simulator (Debug: the soft device key and
// the stand-in push token are its launch switches); one run-owned simulator is created, booted,
// and deleted afterwards (`ios-devices.mjs`); each flow is one `xcodebuild test-without-building
// -only-testing:AftermathUITests/PhoneFlows/<test>` run against it, while the spec drives the host.
// The two sides take turns through `Rig`, a loopback HTTP server the simulator reaches directly.
//
// Needs CoreSimulatorService: it can't run inside a sandbox that denies it (card worktrees, seen
// 2026-12-07), and says so instead of hanging.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { destroyIosDevice, iosDerivedDataDir, iosDeviceName, newestXctestrun, sweepStaleIosDevices, sweepStaleIosLogs } from "./ios-devices.mjs";
import { packagesArgs, prepareSwiftPackages } from "../../scripts/board-e2e/swiftpm-cache.mjs";
import { expectedDefault } from "./phase12-sim-set";
import { repoRoot } from "./target";

export const IOS_DIR = join(repoRoot, "apps/ios");
export const IOS_PROJECT = join(IOS_DIR, "Aftermath.xcodeproj");
export const IOS_SCHEME = "Aftermath";
/** The app's bundle id (Debug and Release alike; spec §6.1). */
export const IOS_BUNDLE_ID = "co.getaftermath.ios";
export const UI_TEST_CLASS = "AftermathUITests/PhoneFlows";
/** Kept between runs so a rerun builds incrementally; one per checkout (worktrees never share it). */
export const DERIVED_DATA = iosDerivedDataDir(repoRoot);

const XCRUN = "/usr/bin/xcrun";
const SIMCTL_MS = 120_000;
const BOOT_MS = 300_000;
/** `xcodebuild` passes `TEST_RUNNER_<NAME>` to the test runner as `<NAME>`. */
const TEST_RUNNER_PREFIX = "TEST_RUNNER_";
const LOG_TAIL_LINES = 60;

const simctl = (args: string[], timeout = SIMCTL_MS): string =>
  execFileSync(XCRUN, ["simctl", ...args], { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });

/** Throws, in words, when CoreSimulatorService is out of reach (a sandbox that denies it). */
export function assertSimulatorReachable(): void {
  if (process.platform !== "darwin") throw new Error("e2e/ios needs macOS with Xcode");
  try {
    simctl(["list", "-j", "runtimes"]);
  } catch (error) {
    const text = String((error as { stderr?: unknown }).stderr ?? error);
    throw new Error(
      `simctl can't reach CoreSimulatorService${/CoreSimulatorService|Connection refused/.test(text) ? " (a sandbox denying it? card worktrees do)" : ""}: run e2e/ios outside the sandbox.\n${text.slice(0, 600)}`,
    );
  }
}

// ---------------------------------------------------------------- processes

export type Ran = { code: number | null; tail: string };

/** A child process whose output goes to `log`; `exited` resolves with its code and the log's tail. */
export type Running = { exited: Promise<Ran>; kill: () => void };

function run(cmd: string, args: string[], log: string, env: NodeJS.ProcessEnv = process.env): Running {
  mkdirSync(join(log, ".."), { recursive: true });
  const out = createWriteStream(log);
  const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(out, { end: false });
  child.stderr.pipe(out, { end: false });
  const exited = new Promise<Ran>((resolve) => {
    child.on("close", (code) => {
      out.end(() => {
        const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
        resolve({ code, tail: lines.slice(-LOG_TAIL_LINES).join("\n") });
      });
    });
  });
  return { exited, kill: () => child.kill("SIGTERM") };
}

// ---------------------------------------------------------------- build

/**
 * Builds the app, its Notification Service Extension and the UI test bundle for the simulator
 * (Debug), and returns the `.xctestrun` file `test-without-building` runs. `log` keeps the output.
 */
export async function buildForTesting(log: string): Promise<string> {
  const products = join(DERIVED_DATA, "Build", "Products");
  // An earlier Xcode's .xctestrun must never be the one picked: only this build's remain.
  if (existsSync(products)) for (const f of readdirSync(products)) if (f.endsWith(".xctestrun")) rmSync(join(products, f), { force: true });
  // AFT-623: the Swift packages from the shared cache, never fetched (the Test stage has no DNS).
  const packages = prepareSwiftPackages({ root: repoRoot, dest: join(DERIVED_DATA, "SourcePackages") });
  if (packages.error !== undefined) throw new Error(`the Swift packages for the build: ${packages.error}`);
  const build = run(
    XCRUN,
    ["xcodebuild", "build-for-testing", "-project", IOS_PROJECT, "-scheme", IOS_SCHEME, "-configuration", "Debug", "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", DERIVED_DATA,
      ...packagesArgs(packages.dir),
      // No account sign-in: unset, the app would use the live auth Worker (a command-line setting
      // outranks a developer's Local.xcconfig too).
      "AFTERMATH_AUTH_URL=none"],
    log,
  );
  const { code, tail } = await build.exited;
  if (code !== 0) throw new Error(`xcodebuild build-for-testing failed (${code}); log: ${log}\n${tail}`);
  const xctestrun = newestXctestrun(
    readdirSync(products).map((name) => ({ name, mtimeMs: statSync(join(products, name)).mtimeMs })),
    IOS_SCHEME,
  );
  if (xctestrun === undefined) throw new Error(`no .xctestrun in ${products}`);
  return join(products, xctestrun);
}

// ---------------------------------------------------------------- the simulator

export type Sim = { udid: string; name: string; runtime: string; deviceType: string };

/**
 * A run-owned iPhone on the newest iOS runtime, booted. Stale ones from killed runs, and the logs of
 * workers that are gone, are swept first.
 */
export function createSimulator(): Sim {
  sweepStaleIosDevices();
  sweepStaleIosLogs();
  const { runtime, deviceType } = expectedDefault();
  const name = iosDeviceName(process.pid, randomBytes(4).toString("hex"));
  const udid = simctl(["create", name, deviceType, runtime]).trim();
  owned.add(JSON.stringify({ udid, name }));
  simctl(["boot", udid]);
  simctl(["bootstatus", udid, "-b"], BOOT_MS);
  return { udid, name, runtime, deviceType };
}

const owned = new Set<string>();

export function destroySimulator(sim: Sim | undefined): void {
  if (sim === undefined) return;
  const key = JSON.stringify({ udid: sim.udid, name: sim.name });
  if (!owned.has(key)) return;
  destroyIosDevice(sim);
  owned.delete(key);
}

// No signal handlers: Playwright's worker keeps its own SIGINT listener for a graceful stop, so a
// re-raised signal would not end it, and the device would vanish under the running flow and
// `afterAll`. `afterAll`, this exit hook, and the stale-pid sweeps (run.mjs, `createSimulator`)
// cover every way out.
process.on("exit", () => {
  for (const key of [...owned]) {
    try {
      destroyIosDevice(JSON.parse(key) as { udid: string; name: string });
    } catch {}
    owned.delete(key);
  }
});

/** `simctl openurl`: what the system Camera does with the pair QR. */
export const openUrl = (sim: Sim, url: string): void => void simctl(["openurl", sim.udid, url]);

/**
 * `simctl push`: delivers an APNs payload as Apple would (with `mutable-content`, through the
 * Notification Service Extension). `payload` is the body the host sent to APNs, verbatim.
 */
export function push(sim: Sim, payload: unknown, dir: string): string {
  const file = join(dir, `push-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify({ ...(payload as object), "Simulator Target Bundle": IOS_BUNDLE_ID }));
  simctl(["push", sim.udid, IOS_BUNDLE_ID, file]);
  return file;
}

/**
 * The simulator's whole log from `since` (just before a push) until now: the notification daemon
 * hands a push to `usernotificationservice`, which launches the app's Notification Service
 * Extension, so no process filter is applied (one kept 15 000 lines and missed the reason). Written
 * to `file`; the lines naming the app or a service extension are returned (for a failure message).
 * Best effort: an error is returned as text.
 */
export function notificationLog(sim: Sim, file: string, since: Date): string {
  try {
    const pad = (n: number) => String(n).padStart(2, "0");
    const start = `${since.getFullYear()}-${pad(since.getMonth() + 1)}-${pad(since.getDate())} ${pad(since.getHours())}:${pad(since.getMinutes())}:${pad(since.getSeconds())}`;
    const out = execFileSync(XCRUN, ["simctl", "spawn", sim.udid, "log", "show", "--start", start, "--style", "compact", "--info", "--debug"], {
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    writeFileSync(file, out);
    return out
      .split("\n")
      .filter((l) => /co\.getaftermath|NotificationService|usernotificationservice|service extension|serviceextension/i.test(l))
      .slice(-40)
      .join("\n");
  } catch (error) {
    return `the simulator's log could not be read: ${String(error)}`;
  }
}

/** A PNG of the simulator's screen. */
export const simScreenshot = (sim: Sim, file: string): void => void simctl(["io", sim.udid, "screenshot", "--type=png", file]);

/**
 * One XCUITest of `PhoneFlows` against the simulator; `env` reaches the test as its environment.
 * The run is killed if it outlives `ms`.
 */
export function runUiTest(opts: { xctestrun: string; sim: Sim; test: string; env: Record<string, string>; log: string; results: string; ms: number }): Running {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(opts.env)) env[`${TEST_RUNNER_PREFIX}${k}`] = v;
  const running = run(
    XCRUN,
    [
      "xcodebuild",
      "test-without-building",
      "-xctestrun",
      opts.xctestrun,
      "-destination",
      `id=${opts.sim.udid}`,
      `-only-testing:${UI_TEST_CLASS}/${opts.test}`,
      "-resultBundlePath",
      opts.results,
    ],
    opts.log,
    env,
  );
  const timer = setTimeout(running.kill, opts.ms);
  void running.exited.then(() => clearTimeout(timer));
  return running;
}

// ---------------------------------------------------------------- the rendezvous

/**
 * The phone (`apps/ios/UITests/Rig.swift`) says what it reached (`POST /phone/<key>`) and hears
 * the host's go-ahead (`GET /host/<key>?ms=`, held until said here). Keys are plain words.
 */
export type Rig = {
  /** `host:port`, for the test environment's `AFTERMATH_RIG`. */
  address: string;
  /** What the phone said for `key`, once it says it. When `stop` settles first the wait is dropped (its timer cleared). */
  fromPhone: (key: string, ms: number, stop?: Promise<unknown>) => Promise<string>;
  /** The host's go-ahead for `key`. */
  toPhone: (key: string, value?: string) => void;
  /** Forgets every key (each flow starts clean). */
  reset: () => void;
  close: () => Promise<void>;
};

const KEY = /^[a-z][a-z-]{0,40}$/;
const MAX_BODY = 64 * 1024;

export async function startRig(): Promise<Rig> {
  let phone = new Map<string, string>();
  let host = new Map<string, string>();
  let phoneWaiters = new Map<string, ((v: string) => void)[]>();
  let hostWaiters = new Map<string, ((v: string) => void)[]>();
  const wake = (waiters: Map<string, ((v: string) => void)[]>, key: string, value: string) => {
    for (const w of waiters.get(key) ?? []) w(value);
    waiters.delete(key);
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://rig");
    const [, side, key] = url.pathname.split("/");
    const answer = (status: number, body = "") => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end(body);
    };
    if (key === undefined || !KEY.test(key)) return answer(404);
    if (req.method === "POST" && side === "phone") {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size <= MAX_BODY) chunks.push(c);
      });
      req.on("end", () => {
        if (size > MAX_BODY) return answer(413);
        const value = Buffer.concat(chunks).toString("utf8");
        phone.set(key, value);
        wake(phoneWaiters, key, value);
        answer(200);
      });
      return;
    }
    if (req.method === "GET" && side === "host") {
      const said = host.get(key);
      if (said !== undefined) return answer(200, said);
      const ms = Math.min(Number(url.searchParams.get("ms") ?? "60000") || 60_000, 600_000);
      const timer = setTimeout(() => {
        const list = hostWaiters.get(key) ?? [];
        hostWaiters.set(key, list.filter((w) => w !== send));
        answer(408);
      }, ms);
      const send = (v: string) => {
        clearTimeout(timer);
        answer(200, v);
      };
      hostWaiters.set(key, [...(hostWaiters.get(key) ?? []), send]);
      return;
    }
    answer(405);
  });
  // A held GET may last minutes.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    address: `127.0.0.1:${port}`,
    fromPhone: (key, ms, stop) =>
      new Promise((resolve, reject) => {
        const said = phone.get(key);
        if (said !== undefined) return resolve(said);
        const waiters = phoneWaiters;
        const drop = () => {
          clearTimeout(timer);
          waiters.set(key, (waiters.get(key) ?? []).filter((w) => w !== waiter));
        };
        const timer = setTimeout(() => {
          drop();
          reject(new Error(`the phone never said "${key}" (${ms} ms)`));
        }, ms);
        const waiter = (v: string) => {
          clearTimeout(timer);
          resolve(v);
        };
        waiters.set(key, [...(waiters.get(key) ?? []), waiter]);
        // The race was lost (the XCUITest ended first): nothing waits on this any more.
        void stop?.then(drop, drop);
      }),
    toPhone: (key, value = "") => {
      host.set(key, value);
      wake(hostWaiters, key, value);
    },
    reset: () => {
      phone = new Map();
      host = new Map();
      phoneWaiters = new Map();
      hostWaiters = new Map();
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * A flow's conversation: `says(key)` is what the phone said, or the XCUITest's own failure (its log
 * tail) when it ended first; `passed()` waits for the run and requires success.
 */
export function conversation(rig: Rig, test: Running, what: string, ms: number) {
  const ended = test.exited.then((r) => {
    throw new Error(`${what}: the XCUITest ended (${r.code}) first:\n${r.tail}`);
  });
  ended.catch(() => undefined);
  return {
    says: (key: string): Promise<string> => Promise.race([rig.fromPhone(key, ms, test.exited), ended]),
    passed: async (): Promise<void> => {
      const r = await test.exited;
      if (r.code !== 0) throw new Error(`${what}: the XCUITest failed (${r.code}):\n${r.tail}`);
    },
  };
}
