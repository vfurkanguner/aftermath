import { execFile, execFileSync } from "node:child_process";
import { loadavg } from "node:os";
import { expect, type Page } from "@playwright/test";
import { launchApp, type LaunchHooks, type Launched } from "./launch";
// Phase 4b's probes and helpers, imported, never copied.
import { clockOffset, medianOf, perfConditions, perfEnv, POLL_INTERVAL_MS, type PerfConditions } from "./perf";
import { assertPerfTagged, mergePerf, perfOk } from "./report";
import { probeHidingProof } from "./target";
import { pidAlive } from "./terminal";

/*
 * Phase 8's packaged-app helpers: the binding budgets (the plan's Global Constraints table), the
 * probe launch, the process-tree helpers (`ps`, with identity by pid AND start time, so a reused
 * pid never counts as the old process), the on-screen window check and the perf writer.
 * Task 7's live spec consumes `launchProbe`, `psAll`, `psRow`, `descendantsOf`, `waitGone`,
 * `envKeysOf` and `onScreenWindowsOf`; keep their signatures.
 */

// ---------------------------------------------------------------- budgets (binding)

/** Probe launch → `server-status` reads "Connected", warm, median of 5 after 1 discarded (phase 4b's `launchToConnectedMs`). */
export const PACKAGED_CONNECTED_MAX_MS = 1500;
/** Launch → first contentful paint, warm (phase 4b's `launchToFcpMs`). */
export const PACKAGED_FCP_MAX_MS = 900;
/** First launch on an empty `HOME` (dir creation, marker, every migration), median of 3. */
export const PACKAGED_COLD_CONNECTED_MAX_MS = 3000;
/** Warm packaged median ÷ this run's phase-4b `perf-startup.launchToConnectedMs`. */
export const PACKAGED_VS_PAYLOAD_CONNECTED_RATIO = 1.5;
/** SIGKILL of the main → the server and every PTY child gone. H: never relaxed. */
export const HARD_KILL_REAP_MS = 5000;
/** `APP_SIZE_BYTES` is informational: recorded, never judged. */
export const APP_SIZE_BYTES_INFORMATIONAL = true;

/** The warm and cold launch counts of `packaged-startup`. */
export const WARM_DISCARDED = 1;
export const WARM_COUNTED = 5;
export const COLD_LAUNCHES = 3;
/** `hard-kill-no-orphans` polls every 100 ms. */
export const REAP_POLL_MS = 100;

// ---------------------------------------------------------------- the probe

/**
 * Whether the probe's window hiding is proven for the current probe (`global-setup` runs the proof
 * after building it; `launchApp` refuses the packaged target otherwise). Read from the proof file,
 * never a constant.
 */
export const PROBE_HIDING_AVAILABLE = (): boolean => probeHidingProof() !== undefined;

/** `launchApp` on the probe (`target: "packaged"`), whatever the run's own target is. */
export const launchProbe = (
  env: Record<string, string> = {},
  opts: { dataDir?: string } = {},
  hooks: LaunchHooks = {},
): Promise<Launched> => {
  return launchApp(env, { ...opts, target: "packaged" }, hooks);
};

const CONNECT_TIMEOUT_MS = 20_000;
const FCP_WAIT_MS = 5_000;

/**
 * Phase 4b's `launchToConnectedMs` and `launchToFcpMs` definitions, on the test clock: the
 * page's own timestamp of the first poll that reads "Connected", and the `first-contentful-paint`
 * entry, each moved onto the test's `Date.now()` with phase 4b's `clockOffset`, minus `launchedAt`.
 */
export async function launchTimes(launched: Launched): Promise<{ connectedMs: number; fcpMs: number | null }> {
  const { page, launchedAt } = launched;
  const connectedAt = (await (
    await page.waitForFunction(
      () => {
        const text = document.querySelector('[data-testid="server-status"]')?.textContent ?? "";
        return text.startsWith("Connected") ? performance.timeOrigin + performance.now() : false;
      },
      undefined,
      { polling: POLL_INTERVAL_MS, timeout: CONNECT_TIMEOUT_MS },
    )
  ).jsonValue()) as number;
  const fcpAt = await page
    .waitForFunction(
      () => {
        const e = performance.getEntriesByName("first-contentful-paint")[0];
        return e === undefined ? false : e.startTime + performance.timeOrigin;
      },
      undefined,
      { polling: POLL_INTERVAL_MS, timeout: FCP_WAIT_MS },
    )
    .then((h) => h.jsonValue() as Promise<number>)
    .catch(() => null);
  const offset = await clockOffset(page);
  return {
    connectedMs: connectedAt - offset - launchedAt,
    fcpMs: fcpAt === null ? null : fcpAt - offset - launchedAt,
  };
}

export { medianOf, perfConditions, perfEnv, type PerfConditions };

// ---------------------------------------------------------------- process tree

export type PsRow = { pid: number; ppid: number; startedAt: number; command: string };

const PS = "/bin/ps";
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.*)$/;
const PS_MAX_BUFFER = 64 * 1024 * 1024;
/** A fixed locale, so `lstart` parses. */
const PS_ENV = { ...process.env, LC_ALL: "C" };

const parsePs = (out: string): PsRow[] =>
  out
    .split("\n")
    .map((line) => PS_ROW.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), startedAt: Date.parse(m[3]!), command: m[4]!.trim() }));

/** Every process: `ps -axo pid,ppid,lstart,command`. */
export function psAll(): PsRow[] {
  const out = execFileSync(PS, ["-axww", "-o", "pid=,ppid=,lstart=,command="], {
    encoding: "utf8",
    env: PS_ENV,
    maxBuffer: PS_MAX_BUFFER,
  });
  return parsePs(out);
}

/** One process, or undefined when it is gone. */
export function psRow(pid: number): PsRow | undefined {
  try {
    const out = execFileSync(PS, ["-ww", "-o", "pid=,ppid=,lstart=,command=", "-p", String(pid)], {
      encoding: "utf8",
      env: PS_ENV,
    });
    return parsePs(out)[0];
  } catch {
    return undefined;
  }
}

/** Every descendant of `pid` (children, grandchildren, …) in one `ps` snapshot. */
export function descendantsOf(pid: number, rows: readonly PsRow[] = psAll()): PsRow[] {
  const out: PsRow[] = [];
  const queue = [pid];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const row of rows) {
      if (row.ppid === parent && !out.some((o) => o.pid === row.pid)) {
        out.push(row);
        queue.push(row.pid);
      }
    }
  }
  return out;
}

/** The same process is still alive: same pid AND same start time (a reused pid is another process). */
export function stillAlive(row: PsRow): boolean {
  if (!pidAlive(row.pid)) return false;
  const now = psRow(row.pid);
  return now !== undefined && now.startedAt === row.startedAt;
}

/**
 * Polls every `pollMs` until every recorded process is gone (identity-checked); resolves with
 * the time that took and the survivors when `ms` ran out (never throws, so the caller records).
 */
export async function waitGone(
  rows: readonly PsRow[],
  ms: number,
  pollMs: number = REAP_POLL_MS,
): Promise<{ ms: number; survivors: PsRow[] }> {
  const t0 = Date.now();
  for (;;) {
    const survivors = rows.filter(stillAlive);
    const elapsed = Date.now() - t0;
    if (survivors.length === 0 || elapsed > ms) return { ms: elapsed, survivors };
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** SIGKILLs every recorded process that is still the same process (cleanup after a failed test). */
export function killSurvivors(rows: readonly PsRow[]): number {
  let killed = 0;
  for (const row of rows) {
    if (!stillAlive(row)) continue;
    try {
      process.kill(row.pid, "SIGKILL");
      killed += 1;
    } catch {
      // gone between the check and the kill
    }
  }
  return killed;
}

const ENV_KEY = /(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=/g;

/**
 * The environment variable NAMES of a process (values never leave this function):
 * `ps -E -o command= -p <pid>` prints the command line followed by the environment.
 */
export function envKeysOf(pid: number): string[] {
  const out = execFileSync(PS, ["-Eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", env: PS_ENV });
  return [...new Set([...out.matchAll(ENV_KEY)].map((m) => m[1]!))].sort();
}

const OSASCRIPT = "/usr/bin/osascript";
/** JXA: windows owned by a pid, and how many of them are on screen (`kCGWindowIsOnscreen`). */
const WINDOW_LIST_JXA = `
ObjC.import("CoreGraphics");
function run(argv) {
  const pid = Number(argv[0]);
  const ref = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll, $.kCGNullWindowID);
  const all = ObjC.deepUnwrap(ObjC.castRefToObject(ref)) || [];
  const mine = all.filter((w) => w.kCGWindowOwnerPID === pid);
  const onscreen = mine.filter((w) => w.kCGWindowIsOnscreen === true || w.kCGWindowIsOnscreen === 1);
  return JSON.stringify({ windows: mine.length, onscreen: onscreen.length });
}`;

/** `{ windows, onscreen }` of the windows the WindowServer lists for `pid`. */
export function onScreenWindowsOf(pid: number): { windows: number; onscreen: number } {
  const out = execFileSync(OSASCRIPT, ["-l", "JavaScript", "-e", WINDOW_LIST_JXA, String(pid)], { encoding: "utf8" });
  return JSON.parse(out.trim()) as { windows: number; onscreen: number };
}

// ---------------------------------------------------------------- probe checks

/** The harness hid the window: not visible from the main process, and nothing of the pid on screen. */
export async function expectProbeHidden(
  launched: Launched,
): Promise<{ visible: boolean; windows: number; onscreen: number; dockVisible: boolean; applicationType: string }> {
  const { visible, dockVisible } = await launched.app.evaluate(({ app, BrowserWindow }) => ({
    visible: BrowserWindow.getAllWindows()[0]?.isVisible() ?? true,
    dockVisible: app.dock?.isVisible() ?? false,
  }));
  const pid = launched.app.process().pid!;
  const listed = onScreenWindowsOf(pid);
  const applicationType = await registeredApplicationType(pid);
  expect(visible, "the probe's window is visible").toBe(false);
  expect(listed.onscreen, "the probe has an on-screen window").toBe(0);
  expect(dockVisible, "the probe shows a Dock icon").toBe(false);
  expect(HIDDEN_APP_TYPES, `the probe's LaunchServices type is ${applicationType}`).toContain(applicationType);
  return { visible, ...listed, dockVisible, applicationType };
}

const LSAPPINFO = "/usr/bin/lsappinfo";
/** LaunchServices' type of an app with a Dock tile and a menu bar. */
export const FOREGROUND_APP = "Foreground";
/** The ASN (`ASN:0x0-0x…:`) LaunchServices knows `pid` by, or undefined when it has none. */
const asnOf = (pid: number): string | undefined => {
  const out = execFileSync(LSAPPINFO, ["find", `pid=${pid}`], { encoding: "utf8" }).trim();
  return /^ASN:\S+/.test(out) ? out.split(/\s+/)[0] : undefined;
};

/**
 * LaunchServices' `ApplicationType` of a pid: `Foreground` (a Dock tile), `UIElement` (the accessory
 * policy: no Dock tile), `BackgroundOnly`, or `none` when the pid never registered as an app.
 */
export function applicationTypeOf(pid: number): string {
  const asn = asnOf(pid);
  if (asn === undefined) return "none";
  const out = execFileSync(LSAPPINFO, ["info", "-only", "ApplicationType", asn], { encoding: "utf8" });
  return /"ApplicationType"="([^"]*)"/.exec(out)?.[1] ?? "none";
}

/** LaunchServices types without a Dock tile: the accessory policy (UIElement) or background-only. */
export const HIDDEN_APP_TYPES = ["UIElement", "BackgroundOnly"];
const REGISTER_TIMEOUT_MS = 5_000;
const REGISTER_POLL_MS = 50;

/** `applicationTypeOf`, retried until LaunchServices has registered the pid (`none` until then). */
export async function registeredApplicationType(pid: number, ms = REGISTER_TIMEOUT_MS): Promise<string> {
  const t0 = Date.now();
  for (;;) {
    const type = applicationTypeOf(pid);
    if (type !== "none" || Date.now() - t0 > ms) return type;
    await new Promise((r) => setTimeout(r, REGISTER_POLL_MS));
  }
}

const execFileAsync = (file: string, args: string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile(file, args, { encoding: "utf8" }, (_error, stdout) => resolve(String(stdout ?? "")));
  });

export type LaunchServicesSample = { at: number; front: number | null; probeTypes: string[] };

/**
 * Samples LaunchServices about every `everyMs` from before a launch until `stop()`: the frontmost
 * app's pid, and the type of every running process of `binary` (so a Dock tile or activation that
 * happened before any app JavaScript ran is caught, not only the state after settling). Async,
 * so Playwright's launch in the same process keeps running.
 */
export function sampleLaunchServices(binary: string, everyMs = REGISTER_POLL_MS): { stop: () => Promise<LaunchServicesSample[]> } {
  const samples: LaunchServicesSample[] = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const t = Date.now();
      const front = await execFileAsync(LSAPPINFO, ["front"]);
      const frontInfo = front.trim() === "" ? "" : await execFileAsync(LSAPPINFO, ["info", "-only", "pid", front.trim()]);
      const frontPid = Number(/"pid"=(\d+)/.exec(frontInfo)?.[1]);
      const ps = await execFileAsync(PS, ["-axww", "-o", "pid=,command="]);
      const pids = ps
        .split("\n")
        .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
        .filter((m): m is RegExpExecArray => m !== null && m[2]!.startsWith(binary) && !m[2]!.includes("--type="))
        .map((m) => Number(m[1]));
      const probeTypes: string[] = [];
      for (const pid of pids) {
        const asn = (await execFileAsync(LSAPPINFO, ["find", `pid=${pid}`])).trim().split(/\s+/)[0] ?? "";
        if (!asn.startsWith("ASN:")) continue;
        const info = await execFileAsync(LSAPPINFO, ["info", "-only", "ApplicationType", asn]);
        probeTypes.push(/"ApplicationType"="([^"]*)"/.exec(info)?.[1] ?? "none");
      }
      samples.push({ at: t, front: Number.isInteger(frontPid) && frontPid > 0 ? frontPid : null, probeTypes });
      const wait = everyMs - (Date.now() - t);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
  })();
  // Idempotent: a second stop() returns the same samples.
  return {
    stop: async () => {
      running = false;
      await loop;
      return samples;
    },
  };
}

/** The pid of the frontmost (active) app, from LaunchServices. */
export function frontmostPid(): number | null {
  const front = execFileSync(LSAPPINFO, ["front"], { encoding: "utf8" }).trim();
  if (front === "") return null;
  const out = execFileSync(LSAPPINFO, ["info", "-only", "pid", front], { encoding: "utf8" });
  const pid = Number(/"pid"=(\d+)/.exec(out)?.[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** `server-status` reads "Connected". */
export async function expectConnected(page: Page, ms = CONNECT_TIMEOUT_MS): Promise<void> {
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: ms });
}

/** loadavg now: the run's conditions, never a path. */
export const loadNow = (): number[] => loadavg().map((v) => Math.round(v * 100) / 100);

export type MachineLoad = {
  loadavg1: number;
  otherE2eRuns: number;
  packageBuilds: number;
  otherElectronApps: number;
  /**
   * The busiest processes by %CPU, each only as `ours` (this project's tools: Aftermath, Electron,
   * node, claude, vp) or `other`: no foreign process name ever lands in a committed artifact.
   */
  topCpu: { owner: "ours" | "other"; cpuPct: number }[];
  /** Total %CPU of all processes (100 = one core), and the share of it that is `other`. */
  totalCpuPct: number;
  otherCpuPct: number;
};
const TOP_CPU_COUNT = 3;
const OUR_PROCESS = /^(Aftermath|Electron|node|claude|vp)\b/;

function cpuSample(): Pick<MachineLoad, "topCpu" | "totalCpuPct" | "otherCpuPct"> {
  const rows = execFileSync(PS, ["-Aceo", "pcpu=,comm="], { encoding: "utf8", env: PS_ENV, maxBuffer: PS_MAX_BUFFER })
    .split("\n")
    .map((line) => /^\s*([\d.]+)\s+(.+)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ owner: OUR_PROCESS.test(m[2]!.trim()) ? ("ours" as const) : ("other" as const), cpuPct: Number(m[1]) }));
  const round = (v: number) => Math.round(v * 10) / 10;
  return {
    topCpu: [...rows].sort((a, b) => b.cpuPct - a.cpuPct).slice(0, TOP_CPU_COUNT),
    totalCpuPct: round(rows.reduce((t, r) => t + r.cpuPct, 0)),
    otherCpuPct: round(rows.filter((r) => r.owner === "other").reduce((t, r) => t + r.cpuPct, 0)),
  };
}
const E2E_RUN = /node .*e2e\/run\.mjs/;
const PACKAGE_BUILD = /scripts\/package\.mjs|electron-builder|vp run (package|build)/;
const ELECTRON_MAIN = /\.app\/Contents\/MacOS\/[^/]+$|\.app\/Contents\/MacOS\/\S+ /;

/**
 * The machine around a measurement: 1-minute load, E2E runs other than this one (this worker's
 * own run.mjs is an ancestor and is not counted), package builds, and Electron app main
 * processes outside this run. Counts only: no command line leaves this function.
 */
export function machineLoad(): MachineLoad {
  assertPerfTagged("machineLoad");
  const rows = psAll();
  // This run: the nearest run.mjs above this worker, and everything below it.
  const ancestors = new Set<number>();
  let runRoot = process.pid;
  for (let pid = process.pid; pid > 1; ) {
    ancestors.add(pid);
    const row = rows.find((r) => r.pid === pid);
    if (row === undefined) break;
    if (E2E_RUN.test(row.command)) {
      runRoot = pid;
      break;
    }
    pid = row.ppid;
  }
  const mine = new Set(descendantsOf(runRoot, rows).map((r) => r.pid));
  const others = rows.filter((r) => !ancestors.has(r.pid) && !mine.has(r.pid));
  return {
    loadavg1: loadNow()[0] ?? 0,
    otherE2eRuns: others.filter((r) => E2E_RUN.test(r.command)).length,
    packageBuilds: others.filter((r) => PACKAGE_BUILD.test(r.command)).length,
    otherElectronApps: others.filter((r) => ELECTRON_MAIN.test(r.command) && !/--type=/.test(r.command) && /Electron|Aftermath/.test(r.command)).length,
    ...cpuSample(),
  };
}

// ---------------------------------------------------------------- perf.json

/** `ok` overrides the judgement (a hard-kill miss records its measured time with `ok: false`). */
export type PerfRow = { test: string; metric: string; value: number | null; budget: number | null; H?: true; informational?: true; ok?: boolean };

const PHASE = "phase-8";

/** Merges rows into `artifacts/phase-8/perf.json` through the shared `mergePerf` (one shape, keyed by test and metric). */
export function recordPackagedPerf(test: string, rows: readonly PerfRow[], measured: Record<string, unknown> = {}): void {
  mergePerf(
    PHASE,
    test,
    Object.fromEntries(
      rows.map((r) => [
        r.metric,
        {
          value: r.value,
          budget: r.budget,
          ok: perfOk(r.value, r.budget, r.informational === true, r.ok),
          hard: r.H === true,
          ...(r.informational === true ? { informational: true as const } : {}),
        },
      ]),
    ),
    measured,
  );
}
