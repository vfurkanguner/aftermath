import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { rpcSession } from "./observe";
import { SERVER_LOOP_MAX_MS, rendererDiagnostics, serverDiagnostics, type RendererDiagnostics, type ServerDiagnostics } from "./perf";
import { machineLoad, type MachineLoad } from "./usage-perf";
import { writeArtifactJson } from "./report";

/*
 * Phase 6 perf and leak budgets (the plan's Global Constraints, the owner's own numbers).
 * `e2e/perf/budgets.json` carries the same numbers under its `"phase-6"` section and
 * `recordBoardPerf` fails when the two disagree, so neither can drift alone. H = hard line,
 * never relaxed. Values land in `e2e/artifacts/phase-6/perf.json`. The probes themselves are
 * phase 4b's (`perf.ts`), imported, never copied.
 */

const here = dirname(fileURLToPath(import.meta.url));
const PHASE = "phase-6";
const BUDGETS_FILE = resolve(here, "../perf/budgets.json");
const PERF_FILE = resolve(here, "../artifacts", PHASE, "perf.json");

/** Seed size of every perf test: 200 cards, 40 per column. */
export const BOARD_CARDS = 200;
export const BOARD_CARDS_PER_COLUMN = 40;
/** H: `⌘B` keydown until `board-panel[data-state=ready]` with 200 `board-card`s painted, median of 5. */
export const BOARD_OPEN_MAX_MS = 400;
/** The longest renderer long task during an open. */
export const BOARD_OPEN_LONG_TASK_MAX_MS = 100;
/** H: drag frame p95 ≤ this × the idle calibration's frame p50. */
export const BOARD_DRAG_FRAME_FACTOR = 1.25;
/** H: tasks over 50 ms during a drag. */
export const BOARD_DRAG_LONG_TASKS_50 = 0;
export const BOARD_DRAG_DROPPED_FRAME_PCT = 5;
/** H: `BoardCard` renders outside the source and target columns during one drag-and-drop. */
export const BOARD_DRAG_FOREIGN_RENDERS = 0;
export const BOARD_DROP_CONFIRM_P95_MS = 150;
export const BOARD_SNAPSHOT_SERVER_MAX_MS = 20;
/** H: board RPC frames over 5 s with the board open and nothing changing. */
export const BOARD_IDLE_FRAMES = 0;
export const BOARD_IDLE_RAF_PER_SEC = 1;
export const BOARD_CYCLES = 50;
export const DRAWER_CYCLES = 50;
/** H: growth after the cycles and a forced GC (phase 6's numbers, tighter than phase 5's). */
export const LEAK_LISTENERS_SLACK = 10;
export const LEAK_NODES_SLACK = 500;
export const LEAK_HEAP_SLACK_BYTES = 4_194_304;
export const SERVER_HEAP_SLACK_BYTES = 8_388_608;
/** H: server `board.watchers`/`board.timers`, renderer `board.subscriptions`/`toastTimers`/`drawerMounted` after the cycles. */
export const BOARD_COUNTERS_AFTER = 0;
/** H: the drawer's grants return to their baseline. */
export const GRANTS_GROWTH_MAX = 0;
/** Server event-loop delay max while 4 cards start (4 `git worktree add`s on a 2 000-file repo). */
export { SERVER_LOOP_MAX_MS };
/** The repo size of `perf-board-starts`. */
export const STARTS_REPO_FILES = 2_000;

/** A `WatchBoard` chunk in the page's frame payloads: the field only a board snapshot carries. */
export const BOARD_FRAME_MARK = '"runningAll"';

// ---------------------------------------------------------------- perf.json

type BudgetEntry = { max?: number; relativeTo?: string; factor?: number; unit?: string; hard?: boolean };
export type BoardPerfRow = {
  test: string;
  metric: string;
  value: number;
  budget: number | null;
  H?: true;
  informational?: true;
  unit?: string;
  ok: boolean;
  relativeTo?: string;
  factor?: number;
  reason?: string;
};

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

function writeRow(row: BoardPerfRow): void {
  mkdirSync(dirname(PERF_FILE), { recursive: true });
  const before = existsSync(PERF_FILE) ? (readJson(PERF_FILE) as BoardPerfRow[]) : [];
  const kept = before.filter((r) => !(r.test === row.test && r.metric === row.metric));
  writeArtifactJson(PERF_FILE, [...kept, row]);
}

/**
 * Records `{ test, metric, value, budget, H? }` in `artifacts/phase-6/perf.json` and expects
 * `value <= budget`. The budget must equal `budgets.json`'s `"phase-6"` entry for
 * `<test>.<metric>`; a `relativeTo` entry must name the same factor and reference, and the caller
 * passes the budget it resolved in this run. Soft: one miss still records every row.
 */
export function recordBoardPerf(
  test: string,
  metric: string,
  value: number,
  budget: number,
  opts: { relativeTo?: string; factor?: number } = {},
): void {
  const section = ((readJson(BUDGETS_FILE) as Record<string, unknown>)[PHASE] ?? {}) as Record<string, BudgetEntry>;
  const entry = section[`${test}.${metric}`];
  expect(entry, `budgets.json "${PHASE}" has no ${test}.${metric}`).toBeDefined();
  if (entry!.relativeTo !== undefined) {
    expect(opts.relativeTo, `${test}.${metric}: relative budget reference`).toBe(entry!.relativeTo);
    expect(opts.factor, `${test}.${metric}: budgets.json and board-perf.ts disagree on the factor`).toBe(entry!.factor);
  } else {
    expect(entry!.max, `${test}.${metric}: budgets.json and board-perf.ts disagree`).toBe(budget);
  }
  expect(Number.isFinite(value), `${test}.${metric} was not measured`).toBe(true);
  expect(Number.isFinite(budget), `${test}.${metric}: the budget did not resolve`).toBe(true);
  const hard = entry!.hard === true;
  const row: BoardPerfRow = {
    test,
    metric,
    value,
    budget,
    ok: value <= budget,
    ...(hard ? { H: true as const } : {}),
    ...(entry!.unit === undefined ? {} : { unit: entry!.unit }),
    ...(entry!.relativeTo === undefined ? {} : { relativeTo: entry!.relativeTo, factor: entry!.factor! }),
  };
  writeRow(row);
  expect.soft(value, `${test}.${metric} = ${value} over budget ≤ ${budget}${hard ? " [H]" : ""}`).toBeLessThanOrEqual(budget);
}

/** A measured number with no budget (a perf note, such as the rebalance cost), kept beside the budgets. */
export function recordBoardInfo(test: string, metric: string, value: number, unit: string, reason?: string): void {
  expect(Number.isFinite(value), `${test}.${metric} was not measured`).toBe(true);
  writeRow({ test, metric, value, budget: null, informational: true, unit, ok: true, ...(reason === undefined ? {} : { reason }) });
}

// ---------------------------------------------------------------- host

export type PowerState = { source: string; batteryPct: number | null; charging: string | null };
export type HostConditions = MachineLoad & { power: PowerState };

/** `pmset -g batt`: the power source and the battery level only (no ids). */
export function powerState(): PowerState {
  try {
    const out = execFileSync("/usr/bin/pmset", ["-g", "batt"], { encoding: "utf8" });
    const source = /Now drawing from '([^']+)'/.exec(out)?.[1] ?? "unknown";
    const pct = /(\d+)%;\s*([a-zA-Z ]+);/.exec(out);
    return { source, batteryPct: pct ? Number(pct[1]) : null, charging: pct ? pct[2]!.trim() : null };
  } catch {
    return { source: "unknown", batteryPct: null, charging: null };
  }
}

/** `uptime` load, the busiest processes (names only) and the power state, for every measurement. */
export const hostConditions = (): HostConditions => ({ ...machineLoad(), power: powerState() });

// ---------------------------------------------------------------- seed

export type SeededBoard = Record<"backlog" | "todo" | "in_progress" | "review" | "done", string[]>;

const pad = (i: number): string => String(i).padStart(2, "0");

/**
 * Seeds 200 cards (40 per column) through one raw RPC socket, in board order within each column.
 * Backlog and To Do are created in place; Review and Done are created in To Do and moved. The 40
 * In Progress cards are `hang` cards moved last: the caller quits the app at once, inside their
 * server-side undo window, so the next boot turns every one into `interrupted` and nothing was
 * ever started (no worktree, no agent). Returns the titles per column, top first.
 */
export async function seedBoard(page: Page, projectId: string): Promise<SeededBoard> {
  const s = await rpcSession(page);
  const titles: SeededBoard = { backlog: [], todo: [], in_progress: [], review: [], done: [] };
  const create = async (column: "backlog" | "todo", title: string): Promise<string> => {
    const exit = await s.call("CreateCard", { projectId, column, title });
    if (!exit.ok) throw new Error(`CreateCard failed: ${exit.tag}`);
    return (exit.value as { id: string }).id;
  };
  const move = async (cardId: string, toColumn: string, toIndex: number): Promise<void> => {
    const exit = await s.call("MoveCard", { cardId, toColumn, toIndex });
    if (!exit.ok) throw new Error(`MoveCard failed: ${exit.tag}`);
  };
  try {
    // CreateCard puts a card on top: create bottom-up so titles read top-down.
    for (const col of ["backlog", "todo"] as const) {
      for (let i = BOARD_CARDS_PER_COLUMN - 1; i >= 0; i--) await create(col, `${col === "todo" ? "Todo" : "Backlog"} ${pad(i)}`);
      titles[col] = Array.from({ length: BOARD_CARDS_PER_COLUMN }, (_, i) => `${col === "todo" ? "Todo" : "Backlog"} ${pad(i)}`);
    }
    for (const col of ["review", "done"] as const) {
      const label = col === "review" ? "Review" : "Done";
      for (let i = 0; i < BOARD_CARDS_PER_COLUMN; i++) {
        const id = await create("todo", `${label} ${pad(i)}`);
        await move(id, col, i);
        titles[col].push(`${label} ${pad(i)}`);
      }
    }
    const progress: string[] = [];
    for (let i = 0; i < BOARD_CARDS_PER_COLUMN; i++) progress.push(await create("todo", `hang ${pad(i)}`));
    for (let i = 0; i < progress.length; i++) {
      await move(progress[i]!, "in_progress", i);
      titles.in_progress.push(`hang ${pad(i)}`);
    }
  } finally {
    s.close();
  }
  return titles;
}

// ---------------------------------------------------------------- diagnostics

export const serverBoard = async (page: Page, gc = false): Promise<ServerDiagnostics> => serverDiagnostics(page, gc);
export const rendererBoard = async (page: Page): Promise<RendererDiagnostics["board"]> => (await rendererDiagnostics(page)).board;

const PRELOAD_TIMEOUT_MS = 30_000;

/**
 * Waits until the renderer's idle highlighter preload (phase 4b, `highlighter-preload.ts`) has
 * built every language. It runs in idle time after start-up whatever the board does: a leak
 * baseline taken before it finishes counts its grammars (megabytes) as board growth.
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

/** Renders per column between two renderer reads. */
export function rendersDelta(
  before: RendererDiagnostics["board"],
  after: RendererDiagnostics["board"],
): Record<string, number> {
  const out: Record<string, number> = {};
  const keys = new Set([...Object.keys(before.cardRendersByColumn), ...Object.keys(after.cardRendersByColumn)]);
  for (const k of keys) out[k] = (after.cardRendersByColumn[k] ?? 0) - (before.cardRendersByColumn[k] ?? 0);
  return out;
}

/** Renders outside `own` columns in a per-column delta. */
export const foreignRenders = (delta: Record<string, number>, own: readonly string[]): number =>
  Object.entries(delta)
    .filter(([k]) => !own.includes(k))
    .reduce((sum, [, n]) => sum + n, 0);

// ---------------------------------------------------------------- in-page WatchBoard

/**
 * The page's test hook: a `WatchBoard` session opened inside the page (its own socket, acking
 * every chunk) that stamps each frame with the page's `performance.now()` on arrival and keeps
 * each card's column in board order. The token never leaves the page.
 */
export async function startPageBoardWatch(page: Page, projectId: string): Promise<void> {
  await page.evaluate(async (pid) => {
    type Frame = { at: number; cards: [string, string][] };
    const w = window as unknown as {
      aftermath: { serverUrl: string; token: string };
      __boardWatch?: { frames: Frame[]; close: () => void };
    };
    w.__boardWatch?.close();
    const url = new URL("/rpc", w.aftermath.serverUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("token", w.aftermath.token);
    const ws = new WebSocket(url.toString());
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res();
      ws.onerror = () => rej(new Error("the page's WatchBoard socket failed"));
    });
    const frames: Frame[] = [];
    ws.onmessage = (ev) => {
      const at = performance.now();
      const parsed = JSON.parse(String(ev.data)) as unknown;
      for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
        const m = msg as { _tag?: string; requestId?: string; values?: { cards: { id: string; column: string }[] }[] };
        if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
        if (m._tag !== "Chunk") continue;
        for (const v of m.values ?? []) frames.push({ at, cards: v.cards.map((c) => [c.id, c.column]) });
        ws.send(JSON.stringify({ _tag: "Ack", requestId: m.requestId }));
      }
    };
    ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "WatchBoard", payload: { projectId: pid }, headers: [] }));
    w.__boardWatch = { frames, close: () => ws.close() };
  }, projectId);
}

/**
 * The first frame at or after `since` (page clock) that shows `cardId` in `column` at `index`,
 * as `frame.at - since`; `null` when none has yet.
 */
export function pageBoardConfirm(page: Page, since: number, cardId: string, column: string, index: number): Promise<number | null> {
  return page.evaluate(
    ({ since: from, cardId: id, column: col, index: at }) => {
      const w = window as unknown as { __boardWatch?: { frames: { at: number; cards: [string, string][] }[] } };
      for (const f of w.__boardWatch?.frames ?? []) {
        if (f.at < from) continue;
        const inCol = f.cards.filter((c) => c[1] === col).map((c) => c[0]);
        if (inCol.indexOf(id) === at) return f.at - from;
      }
      return null;
    },
    { since, cardId, column, index },
  );
}

export const stopPageBoardWatch = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const w = window as unknown as { __boardWatch?: { close: () => void } };
    w.__boardWatch?.close();
    delete w.__boardWatch;
  });

/** Where this file keeps its rows, for the spec's own evidence. */
export const BOARD_PERF_ARTIFACT = join(resolve(here, "../artifacts", PHASE), "perf.json");
