import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { addDaysTo, localDayOf, localTimeIso, seedUsageTurns, type SeedTurn } from "./usage";
import { writeArtifactJson } from "./report";

/*
 * Phase 5b perf and leak budgets (the plan's Global Constraints, the owner's own numbers).
 * `e2e/perf/budgets.json` carries the same numbers under its `"phase-5b"` section and
 * `perfRecord` fails when the two disagree, so neither can drift alone. H = hard line, never
 * relaxed. Values land in `e2e/artifacts/phase-5b/perf.json` as `{ test, metric, value, budget }`.
 */

const here = dirname(fileURLToPath(import.meta.url));
const PHASE = "phase-5b";
const BUDGETS_FILE = resolve(here, "../perf/budgets.json");
const PERF_FILE = resolve(here, "../artifacts", PHASE, "perf.json");

/** H: the server-measured `UsageSummary.queryMs`, max of 10 calls (the cold one included) on a 10k-turn DB. */
export const USAGE_SERVER_QUERY_MAX_MS = 50;
/** H: `open-usage` click until `usage-panel[data-state=ready]` with 30 bars painted, median of 5. */
export const USAGE_PANEL_OPEN_MAX_MS = 500;
/** The longest renderer long task during an open. */
export const USAGE_PANEL_LONG_TASK_MAX_MS = 100;
/** H: usage RPC frames over 5 s with the panel open and nothing changing (proves no polling). */
export const USAGE_IDLE_FRAMES_MAX = 0;
/** Panel open/close cycles of the leak test. */
export const USAGE_CYCLES = 20;
/** H: growth after the cycles and a forced GC. */
export const LEAK_LISTENERS_SLACK = 10;
export const LEAK_NODES_SLACK = 500;
export const LEAK_HEAP_SLACK_BYTES = 4_194_304;
/** H: what must be left once the panel is closed. */
export const USAGE_WATCHERS_AFTER = 0;
export const USAGE_SUBSCRIPTIONS_AFTER = 0;
export const USAGE_TIMERS_AFTER = 0;
/** Phase 4b's `perf-four-streams.appendP95Ms` budget, asserted with the usage panel open. */
export const APPEND_P95_MAX_MS = 5;

/** The 10k-turn history of `perf-usage-10k`. */
export const USAGE_HISTORY = { turns: 10_000, days: 90, projects: 8, threads: 200, models: 3, seed: 5 } as const;
/** The 30-day tile window (`USAGE_DAYS`). */
const TILE_DAYS = 30;
const TOKENS_MIN = 100;
const TOKENS_MAX = 20_000;
/** Every 17th turn has an unknown cost. */
const NULL_COST_EVERY = 17;
const COST_MAX_USD = 2;
const COST_DECIMALS = 1e4;
const MODEL_IDS = ["claude-opus-4-7", "claude-sonnet-4-6", "claude-haiku-4-5"] as const;
const MULBERRY_STEP = 0x6d2b79f5;

export type UsageHistoryOptions = { turns: number; days: number; projects: number; threads: number; models: number; seed: number };

export type ExpectedTotals = {
  tokens: number;
  /** Sum of the known costs. */
  costUsd: number;
  turns: number;
  unknownCostTurns: number;
};

/** The standard mulberry32 generator: deterministic, [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + MULBERRY_STEP) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Writes `turns` usage turns (v2 bodies, through `seedUsageTurns`, so the triggers build the
 * projection) spread over the `days` local days ending at `endDay`, in `tz`, and never after
 * now. The app must be closed. Returns the 30-day totals computed here in JS, bucketing every
 * turn's instant with `Intl` (agreement only: the exact proof is `panel-totals-match-seed`).
 */
export function seedUsageHistory(
  dataDir: string,
  tz: string,
  endDay: string,
  opts: UsageHistoryOptions,
): ExpectedTotals {
  const rand = mulberry32(opts.seed);
  const start = Date.parse(localTimeIso(tz, addDaysTo(endDay, -(opts.days - 1)), 0));
  const span = Date.now() - start;
  const windowStartDay = addDaysTo(endDay, -(TILE_DAYS - 1));
  const draw = (): number => TOKENS_MIN + Math.floor(rand() * (TOKENS_MAX - TOKENS_MIN + 1));
  const rows: SeedTurn[] = [];
  const expected: ExpectedTotals = { tokens: 0, costUsd: 0, turns: 0, unknownCostTurns: 0 };
  for (let i = 0; i < opts.turns; i++) {
    const thread = Math.floor(rand() * opts.threads);
    const atMs = start + Math.floor(rand() * span);
    const uncached = draw();
    const cacheRead = draw();
    const cacheWrite = draw();
    const output = draw();
    const costUsd =
      (i + 1) % NULL_COST_EVERY === 0 ? null : Math.round(rand() * COST_MAX_USD * COST_DECIMALS) / COST_DECIMALS;
    const model = MODEL_IDS[Math.floor(rand() * opts.models) % MODEL_IDS.length]!;
    rows.push({
      project: `proj-${thread % opts.projects}`,
      thread: `thread-${thread}`,
      title: `Thread ${thread}`,
      model,
      at: new Date(atMs).toISOString(),
      uncached,
      cacheRead,
      cacheWrite,
      output,
      costUsd,
    });
    if (localDayOf(tz, atMs) >= windowStartDay) {
      expected.turns++;
      expected.tokens += uncached + cacheRead + cacheWrite + output;
      if (costUsd === null) expected.unknownCostTurns++;
      else expected.costUsd += costUsd;
    }
  }
  seedUsageTurns(dataDir, rows);
  return expected;
}

// ---------------------------------------------------------------- perf.json

type PerfSection = Record<string, { max: number; unit?: string; hard?: boolean }>;
type PerfRow = { test: string; metric: string; value: number; budget: number; unit?: string; hard: boolean; ok: boolean; reason?: string };

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

/**
 * Records `{ test, metric, value, budget }` in `artifacts/phase-5b/perf.json` and expects
 * `value <= budget`. The budget must equal `budgets.json`'s `"phase-5b"` entry for
 * `<test>.<metric>`. Soft: one miss still records every row.
 */
export function perfRecord(test: string, metric: string, value: number, budget: number, reason?: string): void {
  const section = ((readJson(BUDGETS_FILE) as Record<string, unknown>)[PHASE] ?? {}) as PerfSection;
  const entry = section[`${test}.${metric}`];
  expect(entry, `budgets.json "${PHASE}" has no ${test}.${metric}`).toBeDefined();
  expect(entry!.max, `${test}.${metric}: budgets.json and usage-perf.ts disagree`).toBe(budget);
  expect(Number.isFinite(value), `${test}.${metric} was not measured`).toBe(true);
  const row: PerfRow = {
    test,
    metric,
    value,
    budget,
    hard: entry!.hard === true,
    ok: value <= budget,
    ...(entry!.unit === undefined ? {} : { unit: entry!.unit }),
    ...(reason === undefined ? {} : { reason }),
  };
  mkdirSync(dirname(PERF_FILE), { recursive: true });
  const before = existsSync(PERF_FILE) ? (readJson(PERF_FILE) as PerfRow[]) : [];
  const kept = before.filter((r) => !(r.test === test && r.metric === metric));
  writeArtifactJson(PERF_FILE, [...kept, row]);
  expect.soft(value, `${test}.${metric} = ${value} over budget ≤ ${budget}${row.hard ? " [H]" : ""}`).toBeLessThanOrEqual(budget);
}

/** A phase-4b budget (`budgets.json` `<test>.<metric>.max`), for the chat-regression comparisons. */
export function chatBudgetMax(key: string): number {
  const entry = (readJson(BUDGETS_FILE) as Record<string, { max?: number }>)[key];
  expect(typeof entry?.max === "number", `budgets.json has no max for ${key}`).toBe(true);
  return entry!.max!;
}

/** The artifact path of this phase, for the spec's own evidence. */
export const PERF_ARTIFACT = join(resolve(here, "../artifacts", PHASE), "perf.json");

/**
 * Host load at one moment: `uptime`'s load averages and the busiest processes, each only as `ours`
 * (this project's tools) or `other`. No foreign process name ever lands in a committed artifact
 * (verify-index refuses one).
 */
export type MachineLoad = {
  at: string;
  loadAvg: [number, number, number];
  top: { cpuPct: number; owner: "ours" | "other" }[];
};

const TOP_PROCESSES = 5;
/** Same rule as `packaged.ts` `machineLoad`: Aftermath, Electron, node, claude, vp. */
const OUR_PROCESS = /^(Aftermath|Electron|node|claude|vp)\b/;

/** Recorded with every measurement: other phases' agents and a VM share this machine. */
export function machineLoad(): MachineLoad {
  const up = execFileSync("uptime", { encoding: "utf8" });
  const m = /load averages?: ([\d.]+),? ([\d.]+),? ([\d.]+)/.exec(up);
  const loadAvg: [number, number, number] = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [NaN, NaN, NaN];
  const ps = execFileSync("ps", ["-Ao", "pcpu=,comm=", "-r"], { encoding: "utf8" });
  const top = ps
    .split("\n")
    .filter(Boolean)
    .slice(0, TOP_PROCESSES)
    .map((line) => {
      const match = /^\s*([\d.]+)\s+(.*)$/.exec(line);
      const name = (match?.[2] ?? "").split("/").at(-1) ?? "";
      return { cpuPct: Number(match?.[1] ?? NaN), owner: OUR_PROCESS.test(name.trim()) ? ("ours" as const) : ("other" as const) };
    });
  return { at: new Date().toISOString(), loadAvg, top };
}
