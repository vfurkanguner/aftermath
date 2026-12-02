import { monitorEventLoopDelay } from "node:perf_hooks";
import type { ServerStats } from "@aftermath/contracts";
import { Context, Effect, Layer } from "effect";
import { TerminalService } from "./terminal/terminal-service.js";

const LOOP_RESOLUTION_MS = 10;
/** An armed histogram nobody reads again is disarmed after this long. */
const LOOP_ARMED_MAX_MS = 10 * 60_000;
type LoopHistogram = ReturnType<typeof monitorEventLoopDelay>;
const NS_PER_MS = 1e6;
const P99 = 99;

/**
 * The server's event-loop delay histogram, armed only while someone measures. An enabled
 * `monitorEventLoopDelay` runs a timer every `LOOP_RESOLUTION_MS`: 100 loop wake-ups a second,
 * which in an Electron utility process (each wake-up crosses its uv polling thread and the
 * Chromium message pump) cost an idle server about 0.6 % CPU, six times everything else it does
 * at rest. So it is never on by default: `arm` starts a fresh window, `disarm` stops it.
 */
export interface LoopWatch {
  readonly histogram: LoopHistogram;
  readonly arm: () => void;
  readonly disarm: () => void;
}

export class PerfMonitor extends Context.Service<PerfMonitor, LoopWatch>()("aftermath/PerfMonitor") {}

const makeLoopWatch = (): LoopWatch => {
  const histogram = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
  let cap: ReturnType<typeof setTimeout> | undefined;
  const disarm = (): void => {
    histogram.disable();
    if (cap !== undefined) clearTimeout(cap);
    cap = undefined;
  };
  const arm = (): void => {
    disarm();
    histogram.reset();
    histogram.enable();
    cap = setTimeout(disarm, LOOP_ARMED_MAX_MS);
    cap.unref();
  };
  return { histogram, arm, disarm };
};

export const perfMonitorLayer = Layer.effect(
  PerfMonitor,
  Effect.acquireRelease(Effect.sync(makeLoopWatch), (watch) => Effect.sync(watch.disarm)),
);

/** ns to finite ms; an empty histogram (NaN, 0 or a sentinel) reads as 0. */
const toMs = (ns: number): number => (Number.isFinite(ns) && ns > 0 ? ns / NS_PER_MS : 0);

/**
 * Numbers only. The loop delay covers the window since the last `reset: true` call (0 when none
 * ran): `reset` starts a new window after reading, a read without it ends the window.
 */
export const serverStats = (reset: boolean) =>
  Effect.gen(function* () {
    const watch = yield* PerfMonitor;
    const terminals = yield* TerminalService;
    const memory = process.memoryUsage();
    const stats: ServerStats = {
      loopDelayMaxMs: toMs(watch.histogram.max),
      loopDelayP99Ms: toMs(watch.histogram.percentile(P99)),
      heapUsedBytes: memory.heapUsed,
      rssBytes: memory.rss,
      terminals: terminals.count(),
    };
    if (reset) watch.arm();
    else watch.disarm();
    return stats;
  });
