import { randomUUID } from "node:crypto";
import { availableParallelism, loadavg } from "node:os";
import type {
  CiStepComparison,
  CiStepStatus,
  CiStepTelemetry,
  WakeNoticeKind,
  WorkflowWakeNotice,
} from "@aftermath/contracts";
import { Effect } from "effect";
import * as TelemetryDb from "../db/ci-step-telemetry.js";

/*
 * Board Workflow v2.1 — Phase 5: Per-Step Wall/CPU Telemetry vs. Rolling Median + Live Wake Notices.
 *
 * Hardened against M4:
 *   - `hostLoad` is normalized by `availableParallelism()` (`loadavg()[0] / cpus` → dimensionless
 *     load ratio, `null` on Windows where `os.loadavg()` always returns `[0, 0, 0]`).
 *   - Classifies `host-throttled` using normalized ratio `>= 0.85` (works identically on 2-core VMs
 *     and 16-core Macs!) whenever CPU time is flat or unavailable.
 */

export const medianOf = (values: ReadonlyArray<number>): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

const pctDelta = (current: number, baseline: number | null): number | null => {
  if (baseline === null || baseline <= 0) return null;
  return Math.round(((current - baseline) / baseline) * 100);
};

/** Returns normalized host load ratio (`load1m / cpus`), or `null` on Windows where loadavg is unsupported (M4). */
export const normalizedHostLoad = (
  platform: NodeJS.Platform = process.platform,
  load1m: number = loadavg()[0] ?? 0,
  cpus: number = availableParallelism(),
): number | null => {
  if (platform === "win32") return null;
  const denom = Math.max(1, cpus);
  return Math.round((load1m / denom) * 100) / 100;
};

/**
 * Compares a step's wall-clock and CPU usage against the rolling median of recent passing runs.
 *   - `code-regression`: wall time >= +25% AND CPU time >= +20% (commit actually did more work).
 *   - `host-throttled`: wall time >= +25% while CPU time < +15% (or CPU unavailable & normalized hostLoad >= 0.85).
 */
export const compareStepAgainstHistory = (
  current: Pick<CiStepTelemetry, "stepName" | "wallMs" | "cpuUserMs" | "cpuSysMs" | "hostLoad">,
  recentPasses: ReadonlyArray<Pick<CiStepTelemetry, "wallMs" | "cpuUserMs" | "cpuSysMs">>,
): CiStepComparison => {
  const wallMedian = medianOf(recentPasses.map((r) => r.wallMs));
  const cpuCurrent =
    current.cpuUserMs !== null && current.cpuSysMs !== null ? current.cpuUserMs + current.cpuSysMs : null;
  const historicalCpus = recentPasses
    .map((r) => (r.cpuUserMs !== null && r.cpuSysMs !== null ? r.cpuUserMs + r.cpuSysMs : null))
    .filter((v): v is number => v !== null);
  const cpuMedian = medianOf(historicalCpus);

  const wallDeltaPct = pctDelta(current.wallMs, wallMedian);
  const cpuDeltaPct = cpuCurrent === null ? null : pctDelta(cpuCurrent, cpuMedian);

  let diagnosis: CiStepComparison["diagnosis"] = "normal";
  if (recentPasses.length < 3) {
    diagnosis = "insufficient-data";
  } else if (wallDeltaPct !== null && wallDeltaPct >= 25) {
    if (cpuDeltaPct !== null && cpuDeltaPct >= 20) {
      diagnosis = "code-regression";
    } else if (cpuDeltaPct !== null && cpuDeltaPct < 15) {
      diagnosis = "host-throttled";
    } else if (current.hostLoad !== null && current.hostLoad >= 0.85) {
      diagnosis = "host-throttled";
    } else {
      diagnosis = "code-regression";
    }
  }

  return {
    stepName: current.stepName,
    wallMs: current.wallMs,
    medianWallMs: wallMedian,
    wallDeltaPct,
    cpuTotalMs: cpuCurrent,
    medianCpuTotalMs: cpuMedian,
    cpuDeltaPct,
    sampleCount: recentPasses.length,
    diagnosis,
  };
};

/** Agent-readable timing summary (matches `board_ci_timing` MCP output). */
export const formatTimingComparison = (c: CiStepComparison): string => {
  const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const wallPart =
    c.medianWallMs === null
      ? `${sec(c.wallMs)} (no baseline yet)`
      : `${sec(c.wallMs)} (${c.wallDeltaPct !== null && c.wallDeltaPct >= 0 ? "+" : ""}${c.wallDeltaPct}% vs median ${sec(c.medianWallMs)} over ${c.sampleCount} runs)`;
  const cpuPart =
    c.cpuTotalMs === null
      ? ""
      : c.medianCpuTotalMs === null
        ? `, CPU ${sec(c.cpuTotalMs)}`
        : `, CPU ${sec(c.cpuTotalMs)} (${c.cpuDeltaPct !== null && c.cpuDeltaPct >= 0 ? "+" : ""}${c.cpuDeltaPct}% vs median ${sec(c.medianCpuTotalMs)})`;
  return `step ${c.stepName}: ${wallPart}${cpuPart} [${c.diagnosis}]`;
};

/** Records a completed workflow step in SQLite and returns its comparison against the last 10 passes. */
export const recordAndCompareStep = (p: {
  readonly projectId: string;
  readonly cardId: string | null;
  readonly runKind: string;
  readonly stepName: string;
  readonly wallMs: number;
  readonly cpuUserMs?: number | null;
  readonly cpuSysMs?: number | null;
  readonly hostLoad?: number | null;
  readonly status: CiStepStatus;
  readonly now?: Date;
}) =>
  Effect.gen(function* () {
    const history = yield* TelemetryDb.recentPassingSteps(p.projectId, p.stepName, 10);
    const row: CiStepTelemetry = {
      id: randomUUID(),
      projectId: p.projectId,
      cardId: p.cardId,
      runKind: p.runKind,
      stepName: p.stepName,
      wallMs: Math.max(0, Math.round(p.wallMs)),
      cpuUserMs: p.cpuUserMs ?? null,
      cpuSysMs: p.cpuSysMs ?? null,
      hostLoad: p.hostLoad !== undefined ? p.hostLoad : normalizedHostLoad(),
      status: p.status,
      createdAt: (p.now ?? new Date()).toISOString(),
    };
    yield* TelemetryDb.recordStepTelemetry(row);
    const comparison = compareStepAgainstHistory(row, history);
    return { row, comparison };
  });

// ------------------------------------------------------------------------------------- Live Wake Notices

export type WakeNoticeListener = (notice: WorkflowWakeNotice) => void;

/** Lightweight in-process event hub for live workflow wake notifications (eliminates `/loop` polling). */
export class WorkflowWakeBus {
  private readonly listeners = new Set<WakeNoticeListener>();
  private readonly recent: WorkflowWakeNotice[] = [];
  private readonly maxRecent: number;

  constructor(maxRecent = 100) {
    this.maxRecent = maxRecent;
  }

  subscribe(listener: WakeNoticeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(p: {
    readonly kind: WakeNoticeKind;
    readonly projectId: string;
    readonly cardId?: string | null;
    readonly goalId?: string | null;
    readonly title: string;
    readonly summary: string;
    readonly now?: Date;
  }): WorkflowWakeNotice {
    const notice: WorkflowWakeNotice = {
      kind: p.kind,
      projectId: p.projectId,
      cardId: p.cardId ?? null,
      goalId: p.goalId ?? null,
      title: p.title,
      summary: p.summary,
      at: (p.now ?? new Date()).toISOString(),
    };
    this.recent.push(notice);
    if (this.recent.length > this.maxRecent) this.recent.shift();
    for (const fn of this.listeners) {
      try {
        fn(notice);
      } catch {
        // Never let a misbehaving subscriber break workflow progress.
      }
    }
    return notice;
  }

  recentForProject(projectId: string, limit = 20): ReadonlyArray<WorkflowWakeNotice> {
    return this.recent.filter((n) => n.projectId === projectId).slice(-limit);
  }
}

export const formatWakeNoticeLine = (n: WorkflowWakeNotice): string =>
  `[${n.kind}] ${n.title}: ${n.summary}`;
