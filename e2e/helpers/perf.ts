import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { arch, cpus, release, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CDPSession, ElectronApplication, Page } from "@playwright/test";
import { launchApp, type Launched } from "./launch";
import { rawRpc } from "./observe";
import { FIXTURES_DIR } from "./project";
import { assertPerfTagged, createReporter, readBudgetsFile, writeArtifactJson } from "./report";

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
/**
 * `waitForFunction` interval: `"raf"` polling can stall in a hidden window, a timer cannot. One
 * frame at 60 Hz: a 4 ms poll forced a layout every 4 ms while the app was measuring (final
 * review M3); an open is now stamped by the frame it is first seen in, not by this poll.
 */
export const POLL_INTERVAL_MS = 16;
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
  /** `Date.now()` when `[desktop] server ready` reached our listener, or `null` if Playwright read it first. */
  serverReadyLineAt: () => number | null;
};

/** `launchPerf` with `launchApp`'s timing hooks: `launchedAt` and a timestamped log listener. */
export async function launchTimed(opts: { dataDir?: string } = {}): Promise<TimedLaunch> {
  assertPerfTagged("launchTimed");
  let lineAt: number | null = null;
  let seen = "";
  const launched = await launchApp(PERF_ENV, opts, {
    onChunk: (chunk, at) => {
      if (lineAt !== null) return;
      seen += chunk;
      if (seen.includes(SERVER_READY_LINE)) lineAt = at;
    },
  });
  return { ...launched, serverReadyLineAt: () => lineAt };
}

/**
 * When the server opened its listener, on the OS wall clock (`Date.now()` in the server, the
 * same clock as the test's): `GetAppInfo.serverStartedAt` is stamped after migrations and
 * boot recovery, just before the listener opens.
 */
export async function serverStartedAt(page: Page): Promise<number> {
  const exit = await rawRpc(page, "GetAppInfo", {});
  if (!exit.ok) throw new Error(`GetAppInfo failed: ${exit.tag}`);
  const at = Date.parse((exit.value as { serverStartedAt: string }).serverStartedAt);
  if (!Number.isFinite(at)) throw new Error("GetAppInfo returned no serverStartedAt");
  return at;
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

/**
 * `page clock − test clock` in ms, sampled at the midpoint of one round trip. Subtract it from a
 * page timestamp to put it on the test's `Date.now()` clock (`timeOrigin + now` can drift).
 */
export async function clockOffset(page: Page): Promise<number> {
  const before = Date.now();
  const inPage = await pageNow(page);
  const after = Date.now();
  return inPage - (before + after) / 2;
}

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
  assertPerfTagged("settleHeap");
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
  /** `null` when no frame ran: a long animation frame needs a frame. */
  loafMaxBlockingMs: number | null;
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
   * Both cover the probe's whole window, even when `since` narrows the other fields.
   */
  mainBusyMs: number | null;
  mainBusyPct: number | null;
  /** The observer entry types that attached (an unsupported one throws at start instead). */
  observed: string[];
};

type RawProbe = {
  startedAt: number;
  /** When the probe itself started (≤ `startedAt` when `since` narrowed the window). */
  probeStartedAt: number;
  stoppedAt: number;
  frames: number[];
  longTasks: { start: number; duration: number }[];
  loafBlocking: { start: number; blocking: number }[];
  observed: string[];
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
 * An observer type this Chromium lacks throws: a missing instrument must never read as 0.
 * `buffered: true` also delivers entries queued before the observer ran; `stopFrameProbe`
 * keeps only those that started at or after its `since` (default: the probe's start).
 */
export async function startFrameProbe(
  page: Page,
  cdp?: CDPSession,
  opts: { buffered?: boolean } = {},
): Promise<void> {
  assertPerfTagged("startFrameProbe");
  if (cdp !== undefined) probeCdp.set(page, { cdp, taskSeconds: await taskSecondsOf(cdp) });
  else probeCdp.delete(page);
  await page.evaluate((buffered) => {
    type Probe = RawProbeInPage & { stop: () => void };
    type RawProbeInPage = {
      startedAt: number;
      stoppedAt: number;
      frames: number[];
      longTasks: { start: number; duration: number }[];
      loafBlocking: { start: number; blocking: number }[];
      observed: string[];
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
      observed: [],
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
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) {
        cancelAnimationFrame(rafId);
        for (const o of observers) o.disconnect();
        throw new Error(`PerformanceObserver type ${type} is not supported`);
      }
      const o = new PerformanceObserver((list) => list.getEntries().forEach(onEntry));
      o.observe({ type, buffered });
      observers.push(o);
      probe.observed.push(type);
    };
    observe("longtask", (e) => probe.longTasks.push({ start: e.startTime, duration: e.duration }));
    observe("long-animation-frame", (e) => {
      const loaf = e as PerformanceEntry & { blockingDuration?: number };
      probe.loafBlocking.push({ start: loaf.startTime, blocking: loaf.blockingDuration ?? 0 });
    });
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
  }, opts.buffered ?? false);
}

/**
 * Stops the probe and turns its raw samples into a `FrameReport`. `since` is an in-page
 * `performance.now()` time: long tasks that started earlier are dropped, and the window's
 * duration is measured from it.
 */
export async function stopFrameProbe(
  page: Page,
  opts: { idleFrameMs?: number; since?: number } = {},
): Promise<FrameReport> {
  const raw = await page.evaluate((since): RawProbe => {
    const w = window as unknown as { __perfProbe?: RawProbe & { stop: () => void } };
    const p = w.__perfProbe;
    if (p === undefined) throw new Error("frame probe not started");
    p.stop();
    delete w.__perfProbe;
    const from = since ?? p.startedAt;
    return {
      startedAt: from,
      probeStartedAt: p.startedAt,
      stoppedAt: p.stoppedAt,
      frames: p.frames.filter((t) => t >= from),
      longTasks: p.longTasks.filter((t) => t.start >= from),
      loafBlocking: p.loafBlocking.filter((l) => l.start >= from),
      observed: p.observed,
      inputs: p.inputs,
    };
  }, opts.since ?? null);
  const busy = probeCdp.get(page);
  probeCdp.delete(page);
  const durationMs = raw.stoppedAt - raw.startedAt;
  let mainBusyMs: number | null = null;
  if (busy !== undefined) mainBusyMs = ((await taskSecondsOf(busy.cdp)) - busy.taskSeconds) * 1000;
  // CDP's `TaskDuration` is cumulative and was sampled when the probe started, not at `since`:
  // the busy percentage uses the probe's whole window for numerator and denominator alike.
  const busyWindowMs = raw.stoppedAt - raw.probeStartedAt;
  return frameReportOf(raw, durationMs, opts.idleFrameMs ?? DEFAULT_IDLE_FRAME_MS, mainBusyMs, busyWindowMs);
}

function frameReportOf(
  raw: RawProbe,
  durationMs: number,
  idleFrameMs: number,
  mainBusyMs: number | null,
  busyWindowMs: number,
): FrameReport {
  const intervals: number[] = [];
  for (let i = 1; i < raw.frames.length; i++) intervals.push(raw.frames[i]! - raw.frames[i - 1]!);
  const rafAlive = intervals.length > 0;
  const expected = durationMs / idleFrameMs;
  const dropped = intervals.reduce((sum, iv) => sum + Math.max(0, Math.round(iv / idleFrameMs) - 1), 0);
  const typing = raw.inputs.map((i) => i.handled - i.down);
  const tasks = raw.longTasks.map((t) => t.duration);
  const loafs = raw.loafBlocking.map((l) => l.blocking);
  const keyToFrame = raw.inputs.filter((i) => i.frame !== null).map((i) => i.frame! - i.down);
  return {
    durationMs,
    frames: raw.frames.length,
    frameP50Ms: rafAlive ? percentile(intervals, 50) : null,
    frameP95Ms: rafAlive ? percentile(intervals, 95) : null,
    droppedFramePct: rafAlive && expected > 0 ? (dropped / expected) * PERCENT : null,
    longTasks50: tasks.length,
    longTasks100: tasks.filter((d) => d > LONG_TASK_100_MS).length,
    longTaskMaxMs: tasks.length === 0 ? 0 : Math.max(...tasks),
    longTaskTotalMs: tasks.reduce((a, b) => a + b, 0),
    loafMaxBlockingMs: !rafAlive ? null : loafs.length === 0 ? 0 : Math.max(...loafs),
    typingLatencyP95Ms: typing.length === 0 ? null : percentile(typing, 95),
    typingLatencyMaxMs: typing.length === 0 ? null : Math.max(...typing),
    keyToFrameP95Ms: keyToFrame.length === 0 ? null : percentile(keyToFrame, 95),
    keystrokes: raw.inputs.length,
    rafAlive,
    mainBusyMs,
    mainBusyPct: mainBusyMs === null || busyWindowMs <= 0 ? null : (mainBusyMs / busyWindowMs) * PERCENT,
    observed: raw.observed,
  };
}

/**
 * Counts `requestAnimationFrame` calls for `ms` (the frame probe must not be running), then
 * restores it. `framesRan` counts frames that actually ran (one rAF of its own per frame): with
 * none, rAF is throttled and `calls` says nothing, since a self-rescheduling loop is counted once.
 */
export function countRaf(page: Page, ms: number): Promise<{ calls: number; framesRan: number }> {
  assertPerfTagged("countRaf");
  return page.evaluate(async (windowMs) => {
    const original = window.requestAnimationFrame;
    let calls = 0;
    let framesRan = 0;
    let stopped = false;
    const tick = (): void => {
      if (stopped) return;
      framesRan++;
      original.call(window, tick);
    };
    original.call(window, tick);
    window.requestAnimationFrame = function counted(cb: FrameRequestCallback): number {
      calls++;
      return original.call(window, cb);
    };
    try {
      await new Promise((r) => setTimeout(r, windowMs));
    } finally {
      window.requestAnimationFrame = original;
      stopped = true;
    }
    return { calls, framesRan };
  }, ms);
}

/** Long tasks (> 50 ms) observed for `ms`; runs alongside `countRaf`. */
export function countLongTasks(page: Page, ms: number): Promise<number> {
  assertPerfTagged("countLongTasks");
  return page.evaluate(async (windowMs) => {
    let n = 0;
    const o = new PerformanceObserver((list) => {
      n += list.getEntries().length;
    });
    if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) {
      throw new Error("PerformanceObserver type longtask is not supported");
    }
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
  /**
   * The server's CPU over the whole window (total CPU-seconds ÷ wall time). `ps -o time` has
   * centisecond resolution, so a 1 s sample is quantised to 1 %; this value is not.
   */
  serverCpuPctWindow: number | null;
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
  assertPerfTagged("sampleProcesses");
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
  const firstPs = psSample(serverPid);
  const firstPsAt = Date.now();
  let lastPs = firstPs;
  let lastPsAt = firstPsAt;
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
      const endPs = psSample(serverPid);
      const endAt = Date.now();
      const serverCpuPctWindow =
        firstPs === null || endPs === null || endAt <= firstPsAt
          ? null
          : ((endPs.cpuSeconds - firstPs.cpuSeconds) * 1000 * PERCENT) / (endAt - firstPsAt);
      return {
        serverCpuPctWindow,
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
  replays: { timing: Timing; pages: Timing; lastRows: number; lastEvents: number };
  sqlite: { journalMode: string; synchronous: number; journalSizeLimit: number; walCheckpoints: number };
  memory: { rss: number; heapUsed: number; heapTotal: number; external: number; arrayBuffers: number };
  gcRan: boolean;
  /** Phase 6's board engine: open `WatchBoard` streams, live undo/coalesce timers, run states, snapshot timing. */
  board: { watchers: number; timers: number; pending: number; queued: number; running: number; snapshot: Timing };
};
/** Task 1's `RendererDiagnostics` (`apps/web/src/diagnostics.ts`). */
export type RendererDiagnostics = {
  threads: {
    entries: number;
    live: number;
    retained: number;
    idle: number;
    /** Approximate bytes (UTF-16 text) of the idle views, and of the hidden tabs' views. */
    idleBytes: number;
    /** Idle views kept as a tail (trimmed under the idle byte budget). */
    idleTrimmed: number;
    hidden: number;
    /** The bytes the hidden-tab budget counts: every hidden tab but the most recently hidden one. */
    hiddenBytes: number;
    /** The most recently hidden tab's view, kept whole outside the budget. */
    hiddenNewestBytes: number;
    /** Hidden tabs trimmed to their tail under the hidden-tab byte budget. */
    hiddenTrimmed: number;
    /** Hidden tabs that let go of their view under the hidden-tab byte budget. */
    hiddenDropped: number;
  };
  connection: { registrations: number; running: number };
  projectHeads: number;
  grants: { cached: number; mounted: number; inFlight: number; listeners: number };
  composer: { keptText: number; traySlots: number; objectUrls: number };
  dock: { claimedThreads: number; pendingFocus: number; listeners: number };
  store: { listeners: number };
  /** The idle highlighter preload (`highlighter-preload.ts`): languages it builds, and how many are built. */
  highlighter: { languages: number; ready: number };
  /** The settled-text media-path cache (`agent-media.tsx`). */
  mediaPaths: { entries: number; bytes: number };
  /** Phase 6's board: `WatchBoard` subscriptions, store listeners, `BoardCard` renders (total and by column), toast timers, drawers. */
  board: {
    subscriptions: number;
    listeners: number;
    cardRenders: number;
    cardRendersByColumn: Record<string, number>;
    toastTimers: number;
    drawerMounted: number;
  };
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

/** Counts `Network.webSocketFrameReceived` on the page's CDP session; `off()` removes the listener. */
export function wsFrames(cdp: CDPSession): { count(): number; reset(): void; off(): void } {
  assertPerfTagged("wsFrames");
  let n = 0;
  const onFrame = (): void => {
    n++;
  };
  cdp.on("Network.webSocketFrameReceived", onFrame);
  return {
    count: () => n,
    reset: () => {
      n = 0;
    },
    off: () => {
      cdp.off("Network.webSocketFrameReceived", onFrame);
    },
  };
}

/** Runs `run` under the CPU profiler; writes `e2e/test-results/phase-4b/<name>.cpuprofile` (never committed). */
export async function cpuProfile(cdp: CDPSession, name: string, run: () => Promise<void>): Promise<string> {
  assertPerfTagged("cpuProfile");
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

/**
 * The median of one numeric field over rounds. A round that measured nothing (`null` or not
 * finite) makes the whole median `null`: a dead instrument in one round is never dropped
 * silently, so a hard budget reads it as `NULL` (a failure) rather than as the other rounds' value.
 */
export function medianOf<T>(rounds: readonly T[], pick: (r: T) => number | null): number | null {
  const xs = rounds.map(pick);
  if (xs.length === 0) return null;
  if (xs.some((x) => x === null || !Number.isFinite(x))) return null;
  return median(xs as number[]);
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

// ---------------------------------------------------------------- budgets

const BASELINE_FILE = resolve(here, "../perf/baseline.json");
const COMPARISON_FILE = "comparison.json";
const BASELINE_REF = "baseline";

/** One entry of `e2e/perf/budgets.json` (see its `$comment`). */
type Budget = {
  max?: number;
  /** A floor instead of a ceiling (phase 12 Task 5: frames per second): the value must be ≥ it. */
  min?: number;
  relativeTo?: string;
  factor?: number;
  floor?: number;
  alt?: { metric: string; max: number };
  hard?: boolean;
  informational?: boolean;
  relaxedFrom?: number;
  tightenedFrom?: number;
  reason?: string;
  unit?: string;
};

/** One row of `comparison.json`: a budget, what this run measured, and whether it held. */
export type ComparisonRow = {
  metric: string;
  baseline: number | null;
  value: number | null;
  budget: number | null;
  ok: boolean;
  hard: boolean;
  informational?: true;
  relaxedFrom?: number;
  tightenedFrom?: number;
  reason?: string;
};

const readJsonFile = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

/** `baseline.json`'s medians, keyed `<test>.<metric>`. */
function baselineMedians(): Record<string, number> {
  const json = readJsonFile(BASELINE_FILE) as { metrics?: Record<string, { median?: unknown }> };
  const out: Record<string, number> = {};
  for (const [key, v] of Object.entries(json.metrics ?? {})) if (typeof v.median === "number") out[key] = v.median;
  return out;
}

/** A metric of another test, from this run's `<test>.json` artifact; `null` when that test did not run. */
function thisRunMetric(key: string): number | null {
  const dot = key.indexOf(".");
  const file = join(perfReporter.artifactDir, `${key.slice(0, dot)}.json`);
  if (!existsSync(file)) return null;
  const v = (readJsonFile(file) as { metrics?: Record<string, unknown> }).metrics?.[key.slice(dot + 1)];
  return typeof v === "number" ? v : null;
}

const numberOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Enforces every `budgets.json` entry of `test` against `metrics` (the test's medians), and
 * appends one row per budget to `comparison.json`. A `relativeTo` reference resolves to this
 * test's own metric, else this run's artifact of the referenced test, else `baseline.json`.
 * A `null` or missing value fails (a dead instrument never passes), unless the entry is
 * informational. Each check is soft, so one failure still records every row.
 */
export function assertBudgets(
  test: string,
  metrics: Record<string, unknown>,
  /**
   * Phase 12 Task 5: only these metrics of `test` (several tests share one key, `perf-device`: each
   * judges its own rows). Every name must have a budget row.
   */
  only?: readonly string[],
): ComparisonRow[] {
  const budgets = readBudgetsFile() as Record<string, Budget>;
  const baseline = baselineMedians();
  const prefix = `${test}.`;
  const ownMetric = (key: string): number | null =>
    key.startsWith(prefix) ? numberOrNull(metrics[key.slice(prefix.length)]) : null;
  const rows: ComparisonRow[] = [];
  const keys = Object.keys(budgets).filter((k) => k.startsWith(prefix) && (only === undefined || only.includes(k.slice(prefix.length))));
  expect(keys.length, `budgets.json has no entry for ${test}`).toBeGreaterThan(0);
  if (only !== undefined) expect(keys.map((k) => k.slice(prefix.length)).sort(), `budgets.json rows of ${test}`).toEqual([...only].sort());
  for (const key of keys) {
    const b = budgets[key]!;
    // Task 5 review M5: a row is a ceiling (`max`) or a floor (`min`), never both.
    expect(typeof b.max === "number" && typeof b.min === "number", `${key} names both max and min`).toBe(false);
    const floor = typeof b.min === "number";
    let budget: number | null = typeof b.max === "number" ? b.max : floor ? b.min! : null;
    if (b.relativeTo !== undefined) {
      const ref =
        b.relativeTo === BASELINE_REF
          ? (baseline[key] ?? null)
          : (ownMetric(b.relativeTo) ?? thisRunMetric(b.relativeTo) ?? baseline[b.relativeTo] ?? null);
      budget = ref === null ? null : ref * (b.factor ?? 1);
      if (budget !== null && typeof b.floor === "number") budget = Math.max(budget, b.floor);
    }
    const value = ownMetric(key);
    let ok = value !== null && budget !== null && (floor ? value >= budget : value <= budget);
    if (!ok && value !== null && b.alt !== undefined) {
      const alt = ownMetric(b.alt.metric);
      ok = alt !== null && alt <= b.alt.max;
    }
    const row: ComparisonRow = {
      metric: key,
      baseline: baseline[key] ?? null,
      value,
      budget,
      ok,
      hard: b.hard === true,
    };
    if (b.informational === true) row.informational = true;
    if (b.relaxedFrom !== undefined) row.relaxedFrom = b.relaxedFrom;
    if (b.tightenedFrom !== undefined) row.tightenedFrom = b.tightenedFrom;
    if (b.reason !== undefined) row.reason = b.reason;
    rows.push(row);
    if (b.informational === true) continue;
    const unit = b.unit === undefined ? "" : ` ${b.unit}`;
    const alt = b.alt === undefined ? "" : ` (or ${b.alt.metric} ≤ ${b.alt.max})`;
    expect
      .soft(ok, `${key} = ${value}${unit} ${floor ? "under" : "over"} budget ${floor ? "≥" : "≤"} ${budget}${unit}${alt}${row.hard ? " [H]" : ""}`)
      .toBe(true);
  }
  mkdirSync(perfReporter.artifactDir, { recursive: true });
  const file = join(perfReporter.artifactDir, COMPARISON_FILE);
  const before = existsSync(file) ? (readJsonFile(file) as ComparisonRow[]) : [];
  writeArtifactJson(file, [...before, ...rows]);
  return rows;
}

/** Writes `<test>.json` (`{ test, env, rounds, metrics }`) through the phase-4b reporter. */
export function perfEvidence(
  test: string,
  rounds: readonly unknown[],
  metrics: Record<string, unknown>,
  conditions: PerfConditions,
): void {
  assertPerfTagged("perfEvidence");
  perfReporter.evidence(test, { test, env: { ...perfEnv(), ...conditions }, rounds, metrics });
}

// ---------------------------------------------------------------- phase 5 (terminal and review)

/*
 * Phase 5's budgets (the plan's Global Constraints, the owner's own numbers). `budgets.json`
 * carries the same numbers under its `"phase-5"` section; `recordPerf` checks that the two
 * agree, so neither can drift alone.
 */
export const SERVER_LOOP_MAX_MS = 50;
export const RENDERER_LONG_TASK_MAX_MS = 200;
export const RENDERER_FRAME_P95_MS = 50;
export const CYCLES = 50;
export const LEAK_LISTENERS_SLACK = 10;
export const LEAK_NODES_SLACK = 500;
export const LEAK_HEAP_SLACK_BYTES = 8_388_608;
export const SERVER_HEAP_SLACK_BYTES = 33_554_432;
export const REVIEW_FIRST_PAINT_MAX_MS = 1000;
export const REVIEW_DOM_NODES_MAX = 20_000;

const PHASE_5 = "phase-5";
const PHASE_5_PERF_FILE = resolve(here, "../artifacts", PHASE_5, "perf.json");

export type PerfWindow = {
  longTaskMaxMs: number;
  longTasks: number;
  frames: number;
  frameP95Ms: number;
  frameMaxMs: number;
};

/**
 * A `longtask` observer and a rAF interval sampler, readable and resettable through
 * `window.__perf`. Installed for every later document (`addInitScript`) and in the current one.
 */
export async function installPerfProbes(page: Page): Promise<void> {
  assertPerfTagged("installPerfProbes");
  const install = (): void => {
    const w = window as unknown as { __perf?: unknown };
    if (w.__perf !== undefined) return;
    const state = { longTasks: [] as number[], intervals: [] as number[], last: 0 };
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) state.longTasks.push(e.duration);
      }).observe({ type: "longtask", buffered: false });
    } catch {
      // No longtask support: the window reads zero long tasks, never a fake value.
    }
    const tick = (t: number): void => {
      if (state.last > 0) state.intervals.push(t - state.last);
      state.last = t;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    w.__perf = {
      reset: () => {
        state.longTasks = [];
        state.intervals = [];
        state.last = 0;
      },
      read: () => {
        const sorted = [...state.intervals].sort((a, b) => a - b);
        const p95 = sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
        return {
          longTaskMaxMs: state.longTasks.length === 0 ? 0 : Math.max(...state.longTasks),
          longTasks: state.longTasks.length,
          frames: sorted.length,
          frameP95Ms: p95,
          frameMaxMs: sorted.length === 0 ? 0 : sorted[sorted.length - 1]!,
        };
      },
    };
  };
  await page.addInitScript(install);
  await page.evaluate(install);
}

export const resetPerf = (page: Page): Promise<void> =>
  page.evaluate(() => (window as unknown as { __perf: { reset: () => void } }).__perf.reset());

export const readPerf = (page: Page): Promise<PerfWindow> =>
  page.evaluate(() => (window as unknown as { __perf: { read: () => PerfWindow } }).__perf.read());

export type RendererCounters = { jsEventListeners: number; nodes: number; heapUsed: number };

/** Two forced GCs, then the DOM counters and `JSHeapUsedSize`. */
export async function rendererCounters(page: Page): Promise<RendererCounters> {
  assertPerfTagged("rendererCounters");
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Performance.enable");
    await cdp.send("HeapProfiler.collectGarbage");
    await new Promise((r) => setTimeout(r, GC_GAP_MS));
    await cdp.send("HeapProfiler.collectGarbage");
    const dom = await cdp.send("Memory.getDOMCounters");
    const { metrics } = await cdp.send("Performance.getMetrics");
    const heapUsed = metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? Number.NaN;
    return { jsEventListeners: dom.jsEventListeners, nodes: dom.nodes, heapUsed };
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** How long the idle highlighter preload may take to build every language. */
const PRELOAD_TIMEOUT_MS = 30_000;

/**
 * Waits until the renderer's idle highlighter preload (phase 4b, `highlighter-preload.ts`) has
 * built every language. It runs in idle time after start-up whatever the test does: a leak
 * baseline taken before it finishes counts its grammars (megabytes) as growth.
 */
export async function waitIdlePreload(page: Page): Promise<void> {
  await expect
    .poll(
      async () => {
        const h = (await rendererDiagnostics(page)).highlighter;
        return h.ready === h.languages;
      },
      { timeout: PRELOAD_TIMEOUT_MS },
    )
    .toBe(true);
}

/** Gap between the two GC'd heap reads that must agree for the renderer to be at rest. */
const HEAP_REST_GAP_MS = 1_500;
/**
 * Two GC'd heap reads `HEAP_REST_GAP_MS` apart within this many MB: the renderer is at rest. The
 * post-launch climb (the highlighter preload: ~14 MB from 2 s to ~6.5 s after launch on the M4,
 * 2-6 MB per gap) sits far above it, the at-rest creep (< 0.05 MB per gap) far below.
 */
const HEAP_REST_DELTA_MB = 0.25;
/** How long the renderer may take to come to rest; past it the test fails. */
const HEAP_REST_MAX_MS = 60_000;

/**
 * The renderer's counters (`rendererCounters`) once its heap is at rest: the idle highlighter
 * preload has finished (`waitIdlePreload`), then two GC'd reads `HEAP_REST_GAP_MS` apart agree
 * within `HEAP_REST_DELTA_MB`; returns the second read. A leak base or end read before then
 * charges the launch's own working set to the cycles being measured (full run 3: perf-remote-soak;
 * full run 5: settings-open-close-20, base 10.0 MB read before a climb to 24.2 MB).
 */
export async function rendererAtRest(page: Page): Promise<RendererCounters> {
  const deadline = Date.now() + HEAP_REST_MAX_MS;
  await waitIdlePreload(page);
  let last = await rendererCounters(page);
  for (;;) {
    await new Promise((r) => setTimeout(r, HEAP_REST_GAP_MS));
    const now = await rendererCounters(page);
    if (Math.abs(toMb(now.heapUsed) - toMb(last.heapUsed)) < HEAP_REST_DELTA_MB) return now;
    if (Date.now() > deadline) {
      throw new Error(`the renderer heap never came to rest (last reads ${toMb(last.heapUsed).toFixed(2)} and ${toMb(now.heapUsed).toFixed(2)} MB)`);
    }
    last = now;
  }
}

export type ServerStats = {
  loopDelayMaxMs: number;
  loopDelayP99Ms: number;
  heapUsedBytes: number;
  rssBytes: number;
  terminals: number;
};

/** `GetServerStats`; `reset` restarts the loop-delay histogram after this read. */
export async function serverStats(page: Page, reset = false): Promise<ServerStats> {
  const exit = await rawRpc(page, "GetServerStats", reset ? { reset: true } : {});
  if (!exit.ok) throw new Error(`GetServerStats failed: ${exit.tag}`);
  return exit.value as ServerStats;
}

type Phase5Budget = { max: number; unit?: string; hard?: boolean };

/**
 * Merges `{ values, budgets }` for `test` into `artifacts/phase-5/perf.json` and expects each
 * value ≤ its budget. Each budget must equal `budgets.json`'s `"phase-5"` entry for
 * `<test>.<metric>`: the constants above and the file cannot disagree.
 */
export function recordPerf(test: string, values: Record<string, number>, budgets: Record<string, number>): void {
  const file = readBudgetsFile();
  const section = (file[PHASE_5] ?? {}) as Record<string, Phase5Budget>;
  const rows: Record<string, { value: number; budget: number; ok: boolean; unit?: string; hard: boolean }> = {};
  for (const [metric, budget] of Object.entries(budgets)) {
    const entry = section[`${test}.${metric}`];
    expect(entry, `budgets.json "phase-5" has no ${test}.${metric}`).toBeDefined();
    expect(entry!.max, `${test}.${metric}: budgets.json and perf.ts disagree`).toBe(budget);
    const value = values[metric];
    expect(typeof value === "number" && Number.isFinite(value), `${test}.${metric} was not measured`).toBe(true);
    rows[metric] = {
      value: value!,
      budget,
      ok: value! <= budget,
      hard: entry!.hard === true,
      ...(entry!.unit === undefined ? {} : { unit: entry!.unit }),
    };
  }
  mkdirSync(dirname(PHASE_5_PERF_FILE), { recursive: true });
  const before = existsSync(PHASE_5_PERF_FILE) ? (readJsonFile(PHASE_5_PERF_FILE) as Record<string, unknown>) : {};
  const extra = Object.fromEntries(Object.entries(values).filter(([k]) => !(k in budgets)));
  before[test] = { recordedAt: new Date().toISOString(), metrics: rows, measured: extra };
  writeArtifactJson(PHASE_5_PERF_FILE, before);
  for (const [metric, row] of Object.entries(rows)) {
    expect.soft(row.value, `${test}.${metric} = ${row.value} over budget ≤ ${row.budget}`).toBeLessThanOrEqual(row.budget);
  }
}
