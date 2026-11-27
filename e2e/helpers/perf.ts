import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { arch, cpus, release, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  _electron,
  type CDPSession,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { E2E_HIDDEN_ENV, MAIN_JS, electronBinary, launchApp, type Launched } from "./launch";
import { rawRpc } from "./observe";
import { FIXTURES_DIR } from "./project";
import { createReporter } from "./report";

const here = dirname(fileURLToPath(import.meta.url));

export const PERF_PHASE = "phase-4b";
/** The one reporter of the phase-4b spec: `perfEvidence` and the spec's hooks share it. */
export const perfReporter = createReporter(PERF_PHASE);

/**
 * Perf windows are always hidden (`AFTERMATH_E2E_HIDDEN=1`, set by `launchApp`): the owner
 * forbids visible test windows. A hidden window reports `visibilityState: "hidden"` and may
 * pace frames differently, so every perf JSON records the window's conditions.
 */
export const PERF_WINDOW_MODE = "hidden" as const;
/** Task 1's server and renderer probes are on only with this env set to `"1"`. */
export const DIAGNOSTICS_ENV = "AFTERMATH_TEST_DIAGNOSTICS";
/** The 12-section markdown reply (`fixtures/agent/stream-perf.json`, about 15 s). */
export const LONG_FIXTURE = "stream-perf";
/** Absolute counts of one `LONG_FIXTURE` reply. */
export const LONG_H2 = 12;
export const LONG_PRE = 12;
export const LONG_TABLES = 6;
export const LONG_LI = 48;
/** Eight fenced languages (`fixtures/agent/code-langs.json`). */
export const CODE_FIXTURE = "code-langs";
export const CODE_LANGS = ["ts", "js", "python", "rust", "go", "bash", "json", "css"] as const;

/** Used for dropped frames when no idle calibration is at hand (60 Hz). */
export const DEFAULT_IDLE_FRAME_MS = 1000 / 60;
const GC_GAP_MS = 300;
const BYTES_PER_MB = 1024 * 1024;
const KB_PER_MB = 1024;
const RAF_ALIVE_WAIT_MS = 500;
/** `waitForFunction` interval: `"raf"` polling can stall in a hidden window, a timer cannot. */
export const POLL_INTERVAL_MS = 4;
/** A long task over this counts in `longTasks100`. */
const LONG_TASK_100_MS = 100;
const SERVER_READY_LINE = "[desktop] server ready";
const PERCENT = 100;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const PROFILE_DIR = resolve(here, "../test-results", PERF_PHASE);
const DB_FILE = "aftermath.db";

// ---------------------------------------------------------------- launch and CDP

const PERF_ENV = {
  AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
  [DIAGNOSTICS_ENV]: "1",
} as const;

/** `launchApp` with the scripted agent and the diagnostics probes, in `PERF_WINDOW_MODE`. */
export const launchPerf = (opts: { dataDir?: string } = {}): Promise<Launched> => launchApp(PERF_ENV, opts);

export type TimedLaunch = Launched & {
  /** `Date.now()` just before `_electron.launch`. */
  t0: number;
  /**
   * `Date.now()` when `[desktop] server ready` reached stdout/stderr, or `null` when the line
   * was written before the listener could attach (Playwright owns the streams until launch returns).
   */
  serverReadyAt: () => number | null;
};

/** Like `launchPerf`, but with `t0` taken just before `_electron.launch` and a timestamped log listener. */
export async function launchTimed(opts: { dataDir?: string } = {}): Promise<TimedLaunch> {
  const root = opts.dataDir === undefined ? mkdtempSync(join(tmpdir(), "aftermath-e2e-")) : undefined;
  const dataDir = opts.dataDir ?? join(root!, "data");
  const removeTemp = () => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  };
  let app: ElectronApplication;
  const t0 = Date.now();
  try {
    app = await _electron.launch({
      executablePath: electronBinary(),
      args: [MAIN_JS],
      env: {
        ...(process.env as Record<string, string>),
        ...E2E_HIDDEN_ENV,
        AFTERMATH_DATA_DIR: dataDir,
        ...PERF_ENV,
      },
    });
  } catch (error) {
    removeTemp();
    throw error;
  }
  let output = "";
  let readyAt: number | null = null;
  const collect = (chunk: Buffer) => {
    output += chunk.toString("utf8");
    if (readyAt === null && output.includes(SERVER_READY_LINE)) readyAt = Date.now();
  };
  app.process().stdout?.on("data", collect);
  app.process().stderr?.on("data", collect);
  const cleanup = async () => {
    await app.close().catch(() => undefined);
    removeTemp();
  };
  let page: Page;
  try {
    page = await app.firstWindow();
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { app, page, dataDir, output: () => output, cleanup, t0, serverReadyAt: () => readyAt };
}

/** A CDP session on the page with `Performance` and `Network` enabled. */
export async function openCdp(page: Page): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("Network.enable");
  return cdp;
}

/** The page's own wall clock (`timeOrigin + now`), comparable with in-page timestamps. */
export const pageNow = (page: Page): Promise<number> =>
  page.evaluate(() => performance.timeOrigin + performance.now());

// ---------------------------------------------------------------- heap and DOM

export type HeapSample = {
  usedBytes: number;
  totalBytes: number;
  nodes: number;
  documents: number;
  jsEventListeners: number;
};

/** Two forced GCs 300 ms apart, then the JS heap and the DOM counters. */
export async function settleHeap(cdp: CDPSession): Promise<HeapSample> {
  await cdp.send("HeapProfiler.collectGarbage");
  await new Promise((r) => setTimeout(r, GC_GAP_MS));
  await cdp.send("HeapProfiler.collectGarbage");
  const heap = await cdp.send("Runtime.getHeapUsage");
  const dom = await cdp.send("Memory.getDOMCounters");
  return {
    usedBytes: heap.usedSize,
    totalBytes: heap.totalSize,
    nodes: dom.nodes,
    documents: dom.documents,
    jsEventListeners: dom.jsEventListeners,
  };
}

export const toMb = (bytes: number): number => bytes / BYTES_PER_MB;

// ---------------------------------------------------------------- frame probe

export type FrameReport = {
  durationMs: number;
  frames: number;
  /** `null` when the window painted fewer than two frames (rAF throttled while hidden). */
  frameP50Ms: number | null;
  frameP95Ms: number | null;
  droppedFramePct: number | null;
  longTasks50: number;
  longTasks100: number;
  longTaskMaxMs: number;
  longTaskTotalMs: number;
  loafMaxBlockingMs: number;
  typingLatencyP95Ms: number | null;
  typingLatencyMaxMs: number | null;
  /** `null` when no frame followed a keystroke (rAF throttled while hidden). */
  keyToFrameP95Ms: number | null;
  keystrokes: number;
  /** Whether rAF ran during the window: when it did not, frame pacing is not measurable. */
  rafAlive: boolean;
  /**
   * Main-thread busy time from CDP `Performance.getMetrics` (`TaskDuration` delta): the
   * measure that holds when a hidden window throttles rAF. `null` without a CDP session.
   */
  mainBusyMs: number | null;
  mainBusyPct: number | null;
};

type RawProbe = {
  startedAt: number;
  stoppedAt: number;
  frames: number[];
  longTasks: number[];
  loafBlocking: number[];
  inputs: { down: number; handled: number; frame: number | null }[];
};

const probeCdp = new WeakMap<Page, { cdp: CDPSession; taskSeconds: number }>();

const taskSecondsOf = async (cdp: CDPSession): Promise<number> => {
  const { metrics } = await cdp.send("Performance.getMetrics");
  return metrics.find((m) => m.name === "TaskDuration")?.value ?? 0;
};

/**
 * Injects `window.__perfProbe` through `page.evaluate` (CDP evaluate is not subject to the CSP):
 * a rAF loop, `longtask` and `long-animation-frame` observers, a capture `keydown` listener and,
 * registered last, a bubble `input` listener on `window` (it runs after React's root listener).
 */
export async function startFrameProbe(page: Page, cdp?: CDPSession): Promise<void> {
  if (cdp !== undefined) probeCdp.set(page, { cdp, taskSeconds: await taskSecondsOf(cdp) });
  else probeCdp.delete(page);
  await page.evaluate(() => {
    type Probe = RawProbeInPage & { stop: () => void };
    type RawProbeInPage = {
      startedAt: number;
      stoppedAt: number;
      frames: number[];
      longTasks: number[];
      loafBlocking: number[];
      inputs: { down: number; handled: number; frame: number | null }[];
    };
    const w = window as unknown as { __perfProbe?: Probe };
    w.__perfProbe?.stop();
    const probe: Probe = {
      startedAt: performance.now(),
      stoppedAt: 0,
      frames: [],
      longTasks: [],
      loafBlocking: [],
      inputs: [],
      stop: () => undefined,
    };
    let stopped = false;
    let rafId = 0;
    const loop = (t: number): void => {
      if (stopped) return;
      probe.frames.push(t);
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
    const observers: PerformanceObserver[] = [];
    const observe = (type: string, onEntry: (e: PerformanceEntry) => void): void => {
      try {
        const o = new PerformanceObserver((list) => list.getEntries().forEach(onEntry));
        o.observe({ type, buffered: false });
        observers.push(o);
      } catch {
        // An entry type this Chromium does not support: its counts stay empty.
      }
    };
    observe("longtask", (e) => probe.longTasks.push(e.duration));
    observe("long-animation-frame", (e) =>
      probe.loafBlocking.push((e as PerformanceEntry & { blockingDuration?: number }).blockingDuration ?? 0),
    );
    let pendingDown: number | null = null;
    const onKeyDown = (e: KeyboardEvent): void => {
      pendingDown = e.timeStamp;
    };
    const onInput = (): void => {
      if (pendingDown === null) return;
      const entry = { down: pendingDown, handled: performance.now(), frame: null as number | null };
      pendingDown = null;
      probe.inputs.push(entry);
      requestAnimationFrame((t) => {
        entry.frame = t;
      });
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("input", onInput);
    probe.stop = () => {
      if (stopped) return;
      stopped = true;
      probe.stoppedAt = performance.now();
      cancelAnimationFrame(rafId);
      for (const o of observers) o.disconnect();
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("input", onInput);
    };
    w.__perfProbe = probe;
  });
}

/** Stops the probe and turns its raw samples into a `FrameReport`. */
export async function stopFrameProbe(page: Page, opts: { idleFrameMs?: number } = {}): Promise<FrameReport> {
  const raw = await page.evaluate((): RawProbe => {
    const w = window as unknown as { __perfProbe?: RawProbe & { stop: () => void } };
    const p = w.__perfProbe;
    if (p === undefined) throw new Error("frame probe not started");
    p.stop();
    delete w.__perfProbe;
    return {
      startedAt: p.startedAt,
      stoppedAt: p.stoppedAt,
      frames: p.frames,
      longTasks: p.longTasks,
      loafBlocking: p.loafBlocking,
      inputs: p.inputs,
    };
  });
  const busy = probeCdp.get(page);
  probeCdp.delete(page);
  const durationMs = raw.stoppedAt - raw.startedAt;
  let mainBusyMs: number | null = null;
  if (busy !== undefined) mainBusyMs = ((await taskSecondsOf(busy.cdp)) - busy.taskSeconds) * 1000;
  return frameReportOf(raw, durationMs, opts.idleFrameMs ?? DEFAULT_IDLE_FRAME_MS, mainBusyMs);
}

function frameReportOf(raw: RawProbe, durationMs: number, idleFrameMs: number, mainBusyMs: number | null): FrameReport {
  const intervals: number[] = [];
  for (let i = 1; i < raw.frames.length; i++) intervals.push(raw.frames[i]! - raw.frames[i - 1]!);
  const rafAlive = intervals.length > 0;
  const expected = durationMs / idleFrameMs;
  const dropped = intervals.reduce((sum, iv) => sum + Math.max(0, Math.round(iv / idleFrameMs) - 1), 0);
  const typing = raw.inputs.map((i) => i.handled - i.down);
  const keyToFrame = raw.inputs.filter((i) => i.frame !== null).map((i) => i.frame! - i.down);
  return {
    durationMs,
    frames: raw.frames.length,
    frameP50Ms: rafAlive ? percentile(intervals, 50) : null,
    frameP95Ms: rafAlive ? percentile(intervals, 95) : null,
    droppedFramePct: rafAlive && expected > 0 ? (dropped / expected) * PERCENT : null,
    longTasks50: raw.longTasks.length,
    longTasks100: raw.longTasks.filter((d) => d > LONG_TASK_100_MS).length,
    longTaskMaxMs: raw.longTasks.length === 0 ? 0 : Math.max(...raw.longTasks),
    longTaskTotalMs: raw.longTasks.reduce((a, b) => a + b, 0),
    loafMaxBlockingMs: raw.loafBlocking.length === 0 ? 0 : Math.max(...raw.loafBlocking),
    typingLatencyP95Ms: typing.length === 0 ? null : percentile(typing, 95),
    typingLatencyMaxMs: typing.length === 0 ? null : Math.max(...typing),
    keyToFrameP95Ms: keyToFrame.length === 0 ? null : percentile(keyToFrame, 95),
    keystrokes: raw.inputs.length,
    rafAlive,
    mainBusyMs,
    mainBusyPct: mainBusyMs === null || durationMs <= 0 ? null : (mainBusyMs / durationMs) * PERCENT,
  };
}

/** Counts `requestAnimationFrame` calls for `ms` (the frame probe must not be running), then restores it. */
export function countRaf(page: Page, ms: number): Promise<number> {
  return page.evaluate(async (windowMs) => {
    const original = window.requestAnimationFrame;
    let calls = 0;
    window.requestAnimationFrame = function counted(cb: FrameRequestCallback): number {
      calls++;
      return original.call(window, cb);
    };
    try {
      await new Promise((r) => setTimeout(r, windowMs));
    } finally {
      window.requestAnimationFrame = original;
    }
    return calls;
  }, ms);
}

/** Long tasks (> 50 ms) observed for `ms`; runs alongside `countRaf`. */
export function countLongTasks(page: Page, ms: number): Promise<number> {
  return page.evaluate(async (windowMs) => {
    let n = 0;
    const o = new PerformanceObserver((list) => {
      n += list.getEntries().length;
    });
    o.observe({ type: "longtask", buffered: false });
    await new Promise((r) => setTimeout(r, windowMs));
    o.disconnect();
    return n;
  }, ms);
}

// ---------------------------------------------------------------- processes

export type ProcessStat = {
  cpuPctMedian: number;
  cpuPctMax: number;
  memMbMedian: number;
  memMbMax: number;
};
export type ProcessSeries = {
  samples: number;
  browser: ProcessStat;
  renderer: ProcessStat;
  gpu: ProcessStat;
  /** CPU from `ps` cumulative CPU time deltas (`%cpu` on macOS is a decaying average); memory is RSS. */
  server: ProcessStat;
};

type MetricType = "Browser" | "Tab" | "GPU";
const METRIC_TYPES: readonly MetricType[] = ["Browser", "Tab", "GPU"];

/** `h:mm:ss.cc` / `m:ss.cc` → seconds. */
const cpuSecondsOf = (time: string): number => {
  const parts = time.trim().split(":").map(Number);
  if (parts.length === 3) return parts[0]! * SECONDS_PER_HOUR + parts[1]! * SECONDS_PER_MINUTE + parts[2]!;
  if (parts.length === 2) return parts[0]! * SECONDS_PER_MINUTE + parts[1]!;
  return parts[0] ?? 0;
};

const psSample = (pid: number): { cpuSeconds: number; rssMb: number } | null => {
  try {
    const out = execFileSync("ps", ["-o", "time=,rss=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const [time, rss] = out.split(/\s+/);
    return { cpuSeconds: cpuSecondsOf(time ?? "0"), rssMb: Number(rss) / KB_PER_MB };
  } catch {
    return null;
  }
};

/** The server's RSS in MB from `ps`, or `null` if it is gone. */
export const serverRssMb = (pid: number): number | null => psSample(pid)?.rssMb ?? null;

const statOf = (cpu: number[], mem: number[]): ProcessStat => ({
  cpuPctMedian: median(cpu),
  cpuPctMax: cpu.length === 0 ? 0 : Math.max(...cpu),
  memMbMedian: median(mem),
  memMbMax: mem.length === 0 ? 0 : Math.max(...mem),
});

/**
 * Samples `app.getAppMetrics()` (Browser, Tab, GPU) and the server's `ps` line every `everyMs`.
 * The first `getAppMetrics` call only primes `percentCPUUsage` (it is "since the last call").
 */
export function sampleProcesses(
  app: ElectronApplication,
  serverPid: number,
  everyMs: number,
): { stop(): Promise<ProcessSeries> } {
  const cpu: Record<MetricType | "Server", number[]> = { Browser: [], Tab: [], GPU: [], Server: [] };
  const mem: Record<MetricType | "Server", number[]> = { Browser: [], Tab: [], GPU: [], Server: [] };
  const readApp = () =>
    app.evaluate(({ app: electronApp }) =>
      electronApp.getAppMetrics().map((m) => ({
        type: m.type,
        cpu: m.cpu.percentCPUUsage,
        memKb: m.memory.workingSetSize,
      })),
    );
  let running = true;
  let lastPs = psSample(serverPid);
  let lastPsAt = Date.now();
  const loop = (async () => {
    await readApp();
    while (running) {
      await new Promise((r) => setTimeout(r, everyMs));
      if (!running) break;
      const metrics = await readApp();
      for (const type of METRIC_TYPES) {
        const of = metrics.filter((m) => m.type === type);
        if (of.length === 0) continue;
        cpu[type].push(of.reduce((s, m) => s + m.cpu, 0));
        mem[type].push(of.reduce((s, m) => s + m.memKb, 0) / KB_PER_MB);
      }
      const now = Date.now();
      const ps = psSample(serverPid);
      if (ps !== null && lastPs !== null && now > lastPsAt) {
        cpu.Server.push(((ps.cpuSeconds - lastPs.cpuSeconds) * 1000 * PERCENT) / (now - lastPsAt));
        mem.Server.push(ps.rssMb);
      }
      lastPs = ps;
      lastPsAt = now;
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
      return {
        samples: cpu.Tab.length,
        browser: statOf(cpu.Browser, mem.Browser),
        renderer: statOf(cpu.Tab, mem.Tab),
        gpu: statOf(cpu.GPU, mem.GPU),
        server: statOf(cpu.Server, mem.Server),
      };
    },
  };
}

// ---------------------------------------------------------------- diagnostics and server

/** Task 1's `Timing` (contracts `diagnostics.ts`). */
export type Timing = { count: number; p50Ms: number; p95Ms: number; maxMs: number };
/** Task 1's `ServerDiagnostics` (contracts `diagnostics.ts`): counts, sizes, timings and states only. */
export type ServerDiagnostics = {
  hub: { entries: number; subscribers: number; writers: number; statuses: number };
  turns: number;
  approvals: { pending: number; openTurns: number };
  grants: number;
  uploads: number;
  appends: Timing;
  replays: { timing: Timing; lastRows: number; lastEvents: number };
  sqlite: { journalMode: string; synchronous: number };
  memory: { rss: number; heapUsed: number; heapTotal: number; external: number; arrayBuffers: number };
  gcRan: boolean;
};
/** Task 1's `RendererDiagnostics` (`apps/web/src/diagnostics.ts`). */
export type RendererDiagnostics = {
  threads: { entries: number; live: number };
  connection: { registrations: number; running: number };
  projectHeads: number;
  grants: { cached: number; mounted: number; inFlight: number; listeners: number };
  composer: { keptText: number; traySlots: number; objectUrls: number };
  dock: { claimedThreads: number; pendingFocus: number; listeners: number };
  store: { listeners: number };
};

export async function serverDiagnostics(page: Page, gc: boolean): Promise<ServerDiagnostics> {
  const exit = await rawRpc(page, "GetDiagnostics", { gc });
  if (!exit.ok) throw new Error(`GetDiagnostics failed: ${exit.tag}`);
  return exit.value as ServerDiagnostics;
}

export function rendererDiagnostics(page: Page): Promise<RendererDiagnostics> {
  return page.evaluate(() => {
    const probe = (window as unknown as { __aftermathDiag?: () => unknown }).__aftermathDiag;
    if (typeof probe !== "function") throw new Error("window.__aftermathDiag is missing");
    return probe() as RendererDiagnostics;
  });
}

/** The server's pid from `GetAppInfo` (no tooltip hover, so nothing on screen moves). */
export async function appServerPid(page: Page): Promise<number> {
  const exit = await rawRpc(page, "GetAppInfo", {});
  if (!exit.ok) throw new Error(`GetAppInfo failed: ${exit.tag}`);
  const pid = (exit.value as { pid: number }).pid;
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("GetAppInfo returned no pid");
  return pid;
}

// ---------------------------------------------------------------- wire, storage and profiles

/** Counts `Network.webSocketFrameReceived` on the page's CDP session. */
export function wsFrames(cdp: CDPSession): { count(): number; reset(): void } {
  let n = 0;
  cdp.on("Network.webSocketFrameReceived", () => {
    n++;
  });
  return {
    count: () => n,
    reset: () => {
      n = 0;
    },
  };
}

/** Runs `run` under the CPU profiler; writes `e2e/test-results/phase-4b/<name>.cpuprofile` (never committed). */
export async function cpuProfile(cdp: CDPSession, name: string, run: () => Promise<void>): Promise<string> {
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.start");
  let profile: unknown;
  try {
    await run();
  } finally {
    profile = (await cdp.send("Profiler.stop")).profile;
    await cdp.send("Profiler.disable");
    mkdirSync(PROFILE_DIR, { recursive: true });
    writeFileSync(join(PROFILE_DIR, `${name}.cpuprofile`), JSON.stringify(profile));
  }
  return `test-results/${PERF_PHASE}/${name}.cpuprofile`;
}

/** `text-delta` rows the newest turn of `threadId` persisted (read-only; WAL lets the app keep writing). */
export function deltaRowsOfLastTurn(dataDir: string, threadId: string): number {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const turn = db
      .prepare("SELECT turn_id AS t FROM messages WHERE thread_id = ? AND type = 'turn-started' ORDER BY seq DESC LIMIT 1")
      .get(threadId) as { t: string } | undefined;
    if (turn === undefined) return 0;
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND turn_id = ? AND type = 'text-delta'")
      .get(threadId, turn.t) as { n: number };
    return Number(row.n);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------- math

export function median(xs: readonly number[]): number {
  return percentile(xs, 50);
}

/** Linear interpolation between closest ranks; 0 for an empty list. */
export function percentile(xs: readonly number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const rank = (p / PERCENT) * (s.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return s[lo]! + (s[hi]! - s[lo]!) * (rank - lo);
}

/** The median of one numeric field over rounds, ignoring `null`s; `null` when every round had none. */
export function medianOf<T>(rounds: readonly T[], pick: (r: T) => number | null): number | null {
  const xs = rounds.map(pick).filter((x): x is number => x !== null && Number.isFinite(x));
  return xs.length === 0 ? null : median(xs);
}

// ---------------------------------------------------------------- output

/** What the window looked like to the page while it was measured. */
export type PerfConditions = {
  windowMode: typeof PERF_WINDOW_MODE;
  visibilityState: string;
  documentHidden: boolean;
  hasFocus: boolean;
  /** Whether a rAF callback ran within 500 ms: frame pacing metrics are `null` when it did not. */
  rafAlive: boolean;
};

export async function perfConditions(page: Page): Promise<PerfConditions> {
  const seen = await page.evaluate(async (waitMs) => {
    const rafAlive = await new Promise<boolean>((resolveRaf) => {
      const timer = setTimeout(() => resolveRaf(false), waitMs);
      requestAnimationFrame(() => {
        clearTimeout(timer);
        resolveRaf(true);
      });
    });
    return {
      visibilityState: document.visibilityState,
      documentHidden: document.hidden,
      hasFocus: document.hasFocus(),
      rafAlive,
    };
  }, RAF_ALIVE_WAIT_MS);
  return { windowMode: PERF_WINDOW_MODE, ...seen };
}

const macosVersion = (): string => {
  try {
    return execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim();
  } catch {
    return `darwin ${release()}`;
  }
};

/** The machine: never a path. */
export function perfEnv(): Record<string, string | number> {
  const cpu = cpus();
  return {
    cpuModel: cpu[0]?.model ?? "unknown",
    cores: cpu.length,
    arch: arch(),
    memoryGb: Math.round(totalmem() / (BYTES_PER_MB * KB_PER_MB)),
    macos: macosVersion(),
  };
}

/** Writes `<test>.json` (`{ test, env, rounds, metrics }`) through the phase-4b reporter. */
export function perfEvidence(
  test: string,
  rounds: readonly unknown[],
  metrics: Record<string, unknown>,
  conditions: PerfConditions,
): void {
  perfReporter.evidence(test, { test, env: { ...perfEnv(), ...conditions }, rounds, metrics });
}
