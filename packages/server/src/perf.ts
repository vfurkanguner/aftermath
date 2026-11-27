import { monitorEventLoopDelay } from "node:perf_hooks";
import type { ServerStats } from "@aftermath/contracts";
import { Context, Effect, Layer } from "effect";
import { TerminalService } from "./terminal/terminal-service.js";

const LOOP_RESOLUTION_MS = 10;
type LoopHistogram = ReturnType<typeof monitorEventLoopDelay>;
const NS_PER_MS = 1e6;
const P99 = 99;

/** The server's event-loop delay histogram, live for the server's whole scope. */
export class PerfMonitor extends Context.Service<
  PerfMonitor,
  { readonly histogram: LoopHistogram }
>()("aftermath/PerfMonitor") {}

export const perfMonitorLayer = Layer.effect(
  PerfMonitor,
  Effect.acquireRelease(
    Effect.sync(() => {
      const histogram = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
      histogram.enable();
      return { histogram };
    }),
    ({ histogram }) => Effect.sync(() => histogram.disable()),
  ),
);

/** ns to finite ms; an empty histogram (NaN, 0 or a sentinel) reads as 0. */
const toMs = (ns: number): number => (Number.isFinite(ns) && ns > 0 ? ns / NS_PER_MS : 0);

/** Numbers only. `reset` clears the loop-delay histogram after reading it. */
export const serverStats = (reset: boolean) =>
  Effect.gen(function* () {
    const { histogram } = yield* PerfMonitor;
    const terminals = yield* TerminalService;
    const memory = process.memoryUsage();
    const stats: ServerStats = {
      loopDelayMaxMs: toMs(histogram.max),
      loopDelayP99Ms: toMs(histogram.percentile(P99)),
      heapUsedBytes: memory.heapUsed,
      rssBytes: memory.rss,
      terminals: terminals.count(),
    };
    if (reset) histogram.reset();
    return stats;
  });
