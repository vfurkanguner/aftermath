// Phase 13 (kanban Test (e2e) column), Task 5: perf and leaks of the whole feature, on the real
// built app (hidden window, the scripted agent, scratch home and git config, the real `e2e` CLI on
// the fixture web project).
//
// How this can fail (written before the code):
// - the six-column board with a full card load (and a long activity history) opens or drags
//   slower than phase 6's five-column board budgets allow (frame p95, long tasks, renders in
//   columns the drag never touched);
// - a test run leaks on the server: open file handles (the suite's pipes, the report files it
//   reads, the worktree's output dir), child processes (the suite's group, its dev server, its
//   browser) or rows of the suite-pids record that outlive the run;
// - kept reports pile up beyond one folder per finished test run, or survive the card;
// - the renderer keeps what each run brought (toasts, the report section, grants): its heap, DOM
//   nodes or listeners grow run over run.
//
// Budgets: `budgets.json`'s `perf-kanban-board.*` and `perf-kanban-test-runs.*` rows (phase-4b's
// evidence shape through `assertBudgets`, as phase 11's `perf-side.*`, so `compare.mjs` lists
// them). Every number is copied from an existing row, named in each row's note. Evidence holds
// numbers, booleans and fixed titles only (never a path or a token).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type CDPSession, type Locator, type Page, test } from "@playwright/test";
import { boardPanel, card, cardDetail, cardsIn, column, handleOf, launchBoard, rpcCard, rpcMove } from "./helpers/board";
import { hostConditions, rendererBoard, rendersDelta, foreignRenders, waitIdlePreload } from "./helpers/board-perf";
import { rawRpc } from "./helpers/observe";
import {
  appServerPid,
  assertBudgets,
  cpuProfile,
  type FrameReport,
  median,
  medianOf,
  openCdp,
  perfConditions,
  perfEvidence,
  rendererCounters,
  serverDiagnostics,
  startFrameProbe,
  stopFrameProbe,
} from "./helpers/perf";
import {
  closeP13,
  COLUMNS,
  disposeP13,
  newP13Tracker,
  p13,
  setupP13,
  setupP13E2e,
  setWindowSize,
  SUITE_PIDS_FILE,
  TEST_REPORTS_DIR,
  TEST_RUN_MS,
  type P13Env,
  UI_MS,
} from "./helpers/phase13";
import { PERF_TAG } from "./helpers/report";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const DB_FILE = "aftermath.db";
const POLL = { intervals: [250] };

// ---------------------------------------------------------------- the board

const BOARD_TEST = "perf-kanban-board";
/**
 * The seed: the six columns hold `BOARD_CARDS_MAX` (1 000, `packages/contracts/src/board.ts`)
 * between them, the most a project's board can ever hold (six full columns of 200 would be 1 200,
 * which the board refuses to create). In progress and Test (e2e) cards are `interrupted` (no run,
 * no worktree). Every card carries `ACTIVITY_PER_CARD` activity lines (the history the drawer
 * reads; the board itself never loads it).
 */
const BOARD_CARDS = 1_000;
const ACTIVITY_PER_CARD = 20;
const OPENS = 5;
const ROUNDS = 3;
const BOARD_TEST_MS = 420_000;
const OPEN_TIMEOUT_MS = 30_000;
const LONG_TASK_SETTLE_MS = 150;
const IDLE_CALIBRATION_MS = 2_000;
/** Phase 6's pointer drag: 60 `mouse.move` steps over 1 s, the 12 px activation, the settle. */
const DRAG_STEPS = 60;
const DRAG_DURATION_MS = 1_000;
const ACTIVATE_PX = 12;
const ACTIVATE_STEPS = 4;
const DROP_SETTLE_MS = 400;
const KEY_MOVES = ["ArrowRight", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp", "ArrowUp", "ArrowLeft", "ArrowRight"] as const;
const KEY_GAP_MS = 100;
const CLICK_GUARD_MS = 300;
/** Phase 6's drag window: every column's centre on screen. */
const DRAG_WINDOW = { width: 1920, height: 1080 } as const;
const RANK_DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const perColumn = (i: number): number => Math.floor(BOARD_CARDS / COLUMNS.length) + (i < BOARD_CARDS % COLUMNS.length ? 1 : 0);
const label = (col: string): string => ({ backlog: "Backlog", todo: "Todo", in_progress: "Working", review: "Code Review", test: "Testing", done: "Done" })[col]!;
const pad = (i: number): string => String(i).padStart(3, "0");

/** Writes the seed straight into the app's SQLite file (the app closed), in the engine's row shapes. */
function seedBoardDb(dataDir: string, projectId: string): { cards: number; activity: number } {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  let cards = 0;
  let activity = 0;
  try {
    db.exec("BEGIN");
    const insertCard = db.prepare(
      `INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, attention, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'claude', 'default', 'auto', ?, ?, ?)`,
    );
    const insertActivity = db.prepare("INSERT INTO card_activity (id, card_id, at, text) VALUES (?, ?, ?, ?)");
    const now = Date.now();
    COLUMNS.forEach((col, c) => {
      for (let i = 0; i < perColumn(c); i++) {
        const id = `perf-${col}-${pad(i)}`;
        const rank = `b${RANK_DIGITS[Math.floor(i / 61)]}${RANK_DIGITS[(i % 61) + 1]}`;
        const attention = col === "in_progress" || col === "test" ? "interrupted" : null;
        const at = new Date(now - (BOARD_CARDS - cards) * 1_000).toISOString();
        insertCard.run(id, projectId, col, rank, `${label(col)} ${pad(i)}`, `Seeded card ${i} of ${col}.`, attention, at, at);
        cards++;
        for (let k = 0; k < ACTIVITY_PER_CARD; k++) {
          insertActivity.run(`${id}-a${k}`, id, new Date(now - (ACTIVITY_PER_CARD - k) * 60_000).toISOString(), `Moved to ${label(COLUMNS[k % COLUMNS.length]!)} by Claude`);
          activity++;
        }
      }
    });
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
  return { cards, activity };
}

const boardCards = (page: Page): Locator => page.locator('[data-testid="board-card"]');

async function closeBoard(page: Page): Promise<void> {
  await page.keyboard.press("Meta+KeyW");
  await expect(boardPanel(page)).toHaveCount(0, { timeout: UI_MS });
}

async function calibrate(page: Page, cdp: CDPSession): Promise<number> {
  const reports: FrameReport[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    await startFrameProbe(page, cdp);
    await sleep(IDLE_CALIBRATION_MS);
    const report = await stopFrameProbe(page);
    expect(report.rafAlive, "rAF ran during the idle calibration").toBe(true);
    reports.push(report);
  }
  const p50 = medianOf(reports, (r) => r.frameP50Ms);
  expect(p50, "the idle calibration measured a frame p50").not.toBeNull();
  return p50!;
}

type Point = { x: number; y: number };

/** `n` points evenly spaced by distance along the polyline `via` (phase 6's drag path). */
function pathPoints(via: readonly Point[], n: number): Point[] {
  const seg: number[] = [];
  for (let i = 1; i < via.length; i++) seg.push(Math.hypot(via[i]!.x - via[i - 1]!.x, via[i]!.y - via[i - 1]!.y));
  const total = seg.reduce((a, b) => a + b, 0);
  const out: Point[] = [];
  for (let k = 1; k <= n; k++) {
    let d = (total * k) / n;
    let i = 0;
    while (i < seg.length - 1 && d > seg[i]!) d -= seg[i++]!;
    const t = seg[i]! === 0 ? 1 : Math.min(1, d / seg[i]!);
    out.push({ x: via[i]!.x + (via[i + 1]!.x - via[i]!.x) * t, y: via[i]!.y + (via[i + 1]!.y - via[i]!.y) * t });
  }
  return out;
}

const columnCentreX = async (page: Page, col: string): Promise<number> => {
  const b = await column(page, col).getByTestId("board-column-body").boundingBox();
  if (b === null) throw new Error(`column ${col} has no box`);
  return b.x + b.width / 2;
};

async function dragIdle(page: Page): Promise<void> {
  await expect(page.getByTestId("board-card-overlay")).toHaveCount(0, { timeout: UI_MS });
  await expect(page.locator('[data-testid="board-card"][data-drag-source="true"]')).toHaveCount(0, { timeout: UI_MS });
}

/** ⌘B keydown → the first frame of the ready board with every card painted; the longest task meanwhile. */
async function timedOpen(page: Page, projectId: string): Promise<{ openMs: number; longTaskMaxMs: number; longTasks: number[][] }> {
  await page.evaluate(() => {
    const w = window as unknown as { __bKeyAt?: number; __bLongMax?: number; __bLong?: number[][]; __bArmed?: boolean };
    w.__bKeyAt = undefined;
    w.__bLongMax = 0;
    w.__bLong = [];
    if (w.__bArmed === true) return;
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.metaKey && e.code === "KeyB") w.__bKeyAt = e.timeStamp;
      },
      { capture: true },
    );
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        w.__bLongMax = Math.max(w.__bLongMax ?? 0, entry.duration);
        // Each long task as [start after the keydown, duration] (evidence: where an open's time goes).
        w.__bLong?.push([Math.round(entry.startTime - (w.__bKeyAt ?? 0)), Math.round(entry.duration)]);
      }
    }).observe({ type: "longtask" });
    w.__bArmed = true;
  });
  const ready = page.evaluate(
    ({ want, pid, timeoutMs }) =>
      new Promise<number>((resolveOpen, rejectOpen) => {
        const w = window as unknown as { __bKeyAt?: number };
        const startedAt = performance.now();
        const channel = new MessageChannel();
        let frameAt = 0;
        const onFrame = (): void => {
          frameAt = performance.now();
          channel.port2.postMessage(null);
        };
        channel.port1.onmessage = () => {
          const panel = document.querySelector(`[data-testid="board-panel"][data-project-id="${pid}"]`);
          const keyAt = w.__bKeyAt;
          if (keyAt !== undefined && panel?.getAttribute("data-state") === "ready" && panel.querySelectorAll('[data-testid="board-card"]').length === want) {
            channel.port1.close();
            resolveOpen(frameAt - keyAt);
            return;
          }
          if (performance.now() - startedAt > timeoutMs) {
            channel.port1.close();
            rejectOpen(new Error("the board never became ready with every card"));
            return;
          }
          requestAnimationFrame(onFrame);
        };
        requestAnimationFrame(onFrame);
      }),
    { want: BOARD_CARDS, pid: projectId, timeoutMs: OPEN_TIMEOUT_MS },
  );
  await page.keyboard.press("Meta+KeyB");
  const openMs = await ready;
  await sleep(LONG_TASK_SETTLE_MS);
  const { longTaskMaxMs, longTasks } = await page.evaluate(() => {
    const w = window as unknown as { __bLongMax?: number; __bLong?: number[][] };
    return { longTaskMaxMs: w.__bLongMax ?? 0, longTasks: w.__bLong ?? [] };
  });
  return { openMs, longTaskMaxMs, longTasks };
}

test(BOARD_TEST, { tag: PERF_TAG }, async () => {
  test.setTimeout(BOARD_TEST_MS);
  const first = await setupP13(tr);
  await closeP13(tr, first);
  const seeded = seedBoardDb(first.dataDir, first.projectId);
  const launched = await launchBoard({ dataDir: first.dataDir });
  tr.apps.push(launched);
  const page = launched.page;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: OPEN_TIMEOUT_MS });
  await launched.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height), DRAG_WINDOW);
  if ((await boardPanel(page).count()) > 0) await closeBoard(page);
  await waitIdlePreload(page);
  const hostBefore = hostConditions();
  const conditions = await perfConditions(page);

  // Open: five ⌘B opens of the full board (median), the longest task of any.
  const opens: { openMs: number; longTaskMaxMs: number; longTasks: number[][] }[] = [];
  for (let i = 0; i < OPENS; i++) {
    opens.push(await timedOpen(page, first.projectId));
    if (i === 0) await screenshot(page, BOARD_TEST, "open");
    if (i < OPENS - 1) await closeBoard(page);
  }
  // One more open under the CPU profiler (not counted): where an open's time goes, kept beside
  // the numbers (`test-results/phase-4b/perf-kanban-board-open.cpuprofile`).
  await closeBoard(page);
  const profileCdp = await openCdp(page);
  await cpuProfile(profileCdp, `${BOARD_TEST}-open`, async () => {
    await timedOpen(page, first.projectId);
  });
  await expect(boardCards(page)).toHaveCount(BOARD_CARDS, { timeout: UI_MS });
  for (const [c, col] of COLUMNS.entries()) await expect(column(page, col).getByTestId("board-card")).toHaveCount(perColumn(c));

  // Drag: phase 6's pointer path through every column but Test (e2e) (a drop never lands there:
  // that would start a test run), and its keyboard drag; three rounds each.
  const cols = (await page.getByTestId("board-columns").boundingBox())!;
  for (const col of COLUMNS) {
    const x = await columnCentreX(page, col);
    expect(x > cols.x && x < cols.x + cols.width, `${col} is on screen`).toBe(true);
  }
  const cdp = await openCdp(page);
  const idleFrameP50Ms = await calibrate(page, cdp);
  type DragRound = { kind: "pointer" | "keyboard"; frame: FrameReport; foreign: number };
  const rounds: DragRound[] = [];
  /** Phase 6's pointer drag of the top To do card, dropped in Review; `round` 0 takes a screenshot. */
  const pointerDrag = async (round: number): Promise<DragRound> => {
    await dragIdle(page);
    const pTitle = (await cardsIn(page, "todo"))[0]!;
    const hb = (await handleOf(page, pTitle).boundingBox())!;
    const start = { x: hb.x + hb.width / 2, y: hb.y + hb.height / 2 };
    const y = start.y;
    const via: Point[] = [{ x: start.x + ACTIVATE_PX, y: y + 2 }];
    for (const col of ["backlog", "todo", "in_progress", "review", "done", "review"]) via.push({ x: await columnCentreX(page, col), y });
    const points = pathPoints(via, DRAG_STEPS);
    const before = await rendererBoard(page);
    await startFrameProbe(page, cdp);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + ACTIVATE_PX, start.y + 2, { steps: ACTIVATE_STEPS });
    await expect(page.getByTestId("board-card-overlay")).toBeVisible({ timeout: UI_MS });
    const t0 = Date.now();
    for (let i = 0; i < points.length; i++) {
      await page.mouse.move(points[i]!.x, points[i]!.y);
      const wait = t0 + ((i + 1) * DRAG_DURATION_MS) / DRAG_STEPS - Date.now();
      if (wait > 0) await sleep(wait);
    }
    if (round === 0) await screenshot(page, BOARD_TEST, "pointer-drag");
    await page.mouse.up();
    await sleep(DROP_SETTLE_MS);
    const pFrame = await stopFrameProbe(page, { idleFrameMs: idleFrameP50Ms });
    await expect(card(page, pTitle)).toHaveAttribute("data-column", "review", { timeout: UI_MS });
    return { kind: "pointer", frame: pFrame, foreign: foreignRenders(rendersDelta(before, await rendererBoard(page)), ["todo", "review"]) };
  };
  /** Phase 6's keyboard drag of the top To do card: ten arrow moves 100 ms apart, dropped in Review. */
  const keyboardDrag = async (): Promise<DragRound> => {
    await dragIdle(page);
    const kTitle = (await cardsIn(page, "todo"))[0]!;
    await handleOf(page, kTitle).focus();
    const kBefore = await rendererBoard(page);
    await startFrameProbe(page, cdp);
    await page.keyboard.press("Space");
    for (const key of KEY_MOVES) {
      await sleep(KEY_GAP_MS);
      await page.keyboard.press(key);
    }
    await sleep(KEY_GAP_MS);
    await page.keyboard.press("Space");
    await sleep(DROP_SETTLE_MS);
    const kFrame = await stopFrameProbe(page, { idleFrameMs: idleFrameP50Ms });
    await expect(card(page, kTitle)).toHaveAttribute("data-column", "review", { timeout: UI_MS });
    return { kind: "keyboard", frame: kFrame, foreign: foreignRenders(rendersDelta(kBefore, await rendererBoard(page)), ["todo", "review"]) };
  };
  for (let round = 0; round < ROUNDS; round++) {
    rounds.push(await pointerDrag(round));
    await sleep(CLICK_GUARD_MS);

    rounds.push(await keyboardDrag());
    await sleep(CLICK_GUARD_MS);
  }
  // One more pointer drag under the CPU profiler (not counted).
  await cpuProfile(profileCdp, `${BOARD_TEST}-drag`, async () => {
    await pointerDrag(-1);
  });
  await sleep(CLICK_GUARD_MS);
  await cpuProfile(profileCdp, `${BOARD_TEST}-keyboard`, async () => {
    await keyboardDrag();
  });
  await sleep(CLICK_GUARD_MS);
  await screenshot(page, BOARD_TEST, "after-drags");
  for (const r of rounds) expect(r.frame.rafAlive, `rAF ran during the ${r.kind} drag`).toBe(true);
  const pointer = rounds.filter((r) => r.kind === "pointer");
  const keyboard = rounds.filter((r) => r.kind === "keyboard");

  // The drawer of a card with a long history opens with its newest lines.
  await handleOf(page, "Review 000").click();
  await expect(page.getByTestId("card-drawer").getByTestId("drawer-activity-line")).toHaveCount(ACTIVITY_PER_CARD, { timeout: UI_MS });

  const metrics = {
    cards: seeded.cards,
    activityLines: seeded.activity,
    openMedianMs: median(opens.map((o) => o.openMs)),
    openLongTaskMaxMs: Math.max(...opens.map((o) => o.longTaskMaxMs)),
    idleFrameP50Ms,
    pointerFrameP95Ms: medianOf(pointer, (r) => r.frame.frameP95Ms),
    keyboardFrameP95Ms: medianOf(keyboard, (r) => r.frame.frameP95Ms),
    longTasks50: Math.max(...rounds.map((r) => r.frame.longTasks50)),
    droppedFramePct: Math.max(medianOf(pointer, (r) => r.frame.droppedFramePct) ?? Number.NaN, medianOf(keyboard, (r) => r.frame.droppedFramePct) ?? Number.NaN),
    foreignRenders: Math.max(...rounds.map((r) => r.foreign)),
  };
  perfEvidence(
    BOARD_TEST,
    [
      ...opens.map((o) => ({ kind: "open", ...o })),
      ...rounds.map((r) => ({
        kind: r.kind,
        frameP50Ms: r.frame.frameP50Ms,
        frameP95Ms: r.frame.frameP95Ms,
        droppedFramePct: r.frame.droppedFramePct,
        longTasks50: r.frame.longTasks50,
        longTaskMaxMs: r.frame.longTaskMaxMs,
        foreignRenders: r.foreign,
      })),
      { kind: "host", before: hostBefore, after: hostConditions() },
    ],
    metrics,
    conditions,
  );
  assertBudgets(BOARD_TEST, metrics);
});

// ---------------------------------------------------------------- test runs

const RUNS_TEST = "perf-kanban-test-runs";
/** Ten measured runs, alternating a passing and a failing card, after one warm-up run of each. */
const MEASURED_RUNS = 10;
const RUNS_TEST_MS = 1_200_000;
/** After the last run, everything it started is gone within this. */
const SETTLE_MS = 20_000;
const SETTLE_QUIET_MS = 2_000;
/**
 * Re-review A-M3: from half the runs to all of them the renderer gains no listener, and at most
 * this many DOM nodes (a toast or a status line may still be in the tree): the growth is a fixed
 * cost, not per run.
 */
const LATE_NODES_GROWTH_MAX = 30;
/** `TEST_REPORTS_KEPT_PER_CARD` (`packages/server/src/kanban/engine.ts`, ruling K-R10). */
const TEST_REPORTS_KEPT_PER_CARD = 5;

/** The server's open file descriptors (`lsof -p`, rows minus its header). */
function openFds(pid: number): number {
  const out = execFileSync("lsof", ["-nP", "-p", String(pid)], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  return out.split("\n").filter(Boolean).length - 1;
}

/** Every live descendant of `pid` (`ps`). */
function descendants(pid: number): number[] {
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
    .split("\n")
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 2 && Number.isInteger(r[0]));
  const out: number[] = [];
  const queue = [pid];
  while (queue.length > 0) {
    const p = queue.shift()!;
    for (const [child, parent] of rows) {
      if (parent === p) {
        out.push(child!);
        queue.push(child!);
      }
    }
  }
  return out;
}

const suitePids = (dataDir: string): number => {
  const file = join(dataDir, SUITE_PIDS_FILE);
  if (!existsSync(file)) return 0;
  return (JSON.parse(readFileSync(file, "utf8")) as { procs: unknown[] }).procs.length;
};

const reportDirs = (dataDir: string): string[] => {
  const dir = join(dataDir, TEST_REPORTS_DIR);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};

type RunRow = { id: string; state: string };
const testRuns = (dataDir: string, cardId: string): RunRow[] => {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare("SELECT id, state FROM card_runs WHERE card_id = ? AND kind = 'test' ORDER BY seq").all(cardId) as RunRow[];
  } finally {
    db.close();
  }
};

type TestCard = { id: string; title: string; ends: "done" | "in_progress"; state: "completed" | "failed" };

/** One test run of `c`: the owner's move into Test (e2e), then its outcome (column and run state). */
async function oneRun(e: P13Env, c: TestCard): Promise<number> {
  const before = testRuns(e.dataDir, c.id).length;
  const startedAt = Date.now();
  await rpcMove(e.page, c.id, "test", 0);
  await expect
    .poll(
      () => {
        const runs = testRuns(e.dataDir, c.id);
        return runs.length === before + 1 ? runs.at(-1)!.state : "none";
      },
      { timeout: TEST_RUN_MS, ...POLL },
    )
    .toBe(c.state);
  await expect(card(e.page, c.title)).toHaveAttribute("data-column", c.ends, { timeout: UI_MS });
  return Date.now() - startedAt;
}

type Snapshot = { fds: number; children: number; suitePids: number; heapUsed: number; nodes: number; listeners: number; serverHeapUsed: number };

async function snapshot(e: P13Env, pid: number): Promise<Snapshot> {
  const renderer = await rendererCounters(e.page);
  const server = await serverDiagnostics(e.page, true);
  return {
    fds: openFds(pid),
    children: descendants(pid).length,
    suitePids: suitePids(e.dataDir),
    heapUsed: renderer.heapUsed,
    nodes: renderer.nodes,
    listeners: renderer.jsEventListeners,
    serverHeapUsed: server.memory.heapUsed,
  };
}

test(RUNS_TEST, { tag: PERF_TAG }, async () => {
  test.setTimeout(RUNS_TEST_MS);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, DRAG_WINDOW);
  const conditions = await perfConditions(e.page);
  const hostBefore = hostConditions();
  const pass = await rpcCard(e.page, e.projectId, "e2e-pass loop card");
  const fail = await rpcCard(e.page, e.projectId, "e2e-fail loop card");
  const cards: TestCard[] = [
    { id: pass.id, title: "e2e-pass loop card", ends: "done", state: "completed" },
    { id: fail.id, title: "e2e-fail loop card", ends: "in_progress", state: "failed" },
  ];
  const pid = await appServerPid(e.page);
  // Warm-up: one run of each (first worktree, first suite, first report section), so the
  // baseline is the board in the very state every measured pair ends in.
  for (const c of cards) await oneRun(e, c);
  await waitIdlePreload(e.page);
  await sleep(SETTLE_QUIET_MS);
  const base = await snapshot(e, pid);
  expect(base.suitePids, "no suite process is recorded between runs").toBe(0);

  const durations: number[] = [];
  // Final review A-M3: the renderer's listener and node growth is also read halfway. The same
  // growth at half the runs as at all of them is a fixed cost (round 2 added one
  // IntersectionObserver per board column and the stepped column mount), not per-run growth.
  let half: { listenersGrowth: number; nodesGrowth: number } | null = null;
  for (let i = 0; i < MEASURED_RUNS; i++) {
    durations.push(await oneRun(e, cards[i % cards.length]!));
    if (i + 1 === MEASURED_RUNS / 2) {
      await waitIdlePreload(e.page);
      await sleep(SETTLE_QUIET_MS);
      const mid = await snapshot(e, pid);
      half = { listenersGrowth: mid.listeners - base.listeners, nodesGrowth: mid.nodes - base.nodes };
    }
  }
  await screenshot(e.page, RUNS_TEST, "after-runs");

  // Everything the runs started is gone: poll until the server's handles and children are back.
  const deadline = Date.now() + SETTLE_MS;
  while (Date.now() < deadline && (openFds(pid) > base.fds || descendants(pid).length > base.children || suitePids(e.dataDir) > 0)) await sleep(500);
  await sleep(SETTLE_QUIET_MS);
  const after = await snapshot(e, pid);

  // Kept reports: one folder per kept test run, named by it; none outlives its card.
  // K-R10: each card keeps its newest `TEST_REPORTS_KEPT_PER_CARD` reports.
  const allRuns = cards.map((c) => testRuns(e.dataDir, c.id).map((r) => r.id));
  expect(allRuns.flat()).toHaveLength(MEASURED_RUNS + cards.length);
  const runIds = allRuns.flatMap((ids) => ids.slice(-TEST_REPORTS_KEPT_PER_CARD)).sort();
  const dirs = reportDirs(e.dataDir);
  expect(dirs).toEqual(runIds);
  for (const c of cards) {
    const d = await cardDetail(e.page, c.id);
    expect(d.card.column).toBe(c.ends);
  }
  for (const c of cards) {
    // A Done card and a tests-failed card (no live run on either): the owner deletes each.
    const deleted = await rawRpc(e.page, "DeleteCard", { cardId: c.id });
    expect(deleted.ok, `DeleteCard ${JSON.stringify(deleted)}`).toBe(true);
  }
  await expect.poll(() => reportDirs(e.dataDir).length, { timeout: UI_MS, ...POLL }).toBe(0);

  const metrics = {
    runs: MEASURED_RUNS,
    runMedianMs: median(durations),
    fdsBaseline: base.fds,
    fdsGrowth: after.fds - base.fds,
    childrenBaseline: base.children,
    childrenGrowth: after.children - base.children,
    suitePidsAfter: after.suitePids,
    reportDirsExtra: dirs.length - runIds.length,
    reportDirsAfterDelete: reportDirs(e.dataDir).length,
    listenersGrowth: after.listeners - base.listeners,
    nodesGrowth: after.nodes - base.nodes,
    heapGrowthBytes: after.heapUsed - base.heapUsed,
    serverHeapGrowthBytes: after.serverHeapUsed - base.serverHeapUsed,
  };
  perfEvidence(
    RUNS_TEST,
    [{ durations }, { base, after }, { kind: "half-way", runs: MEASURED_RUNS / 2, ...half }, { kind: "host", before: hostBefore, after: hostConditions() }],
    metrics,
    conditions,
  );
  assertBudgets(RUNS_TEST, metrics);
  expect(half, "the half-way reading was taken").not.toBeNull();
  expect(after.listeners - base.listeners - half!.listenersGrowth, "listeners gained in the second half").toBeLessThanOrEqual(0);
  expect(after.nodes - base.nodes - half!.nodesGrowth, "DOM nodes gained in the second half").toBeLessThanOrEqual(LATE_NODES_GROWTH_MAX);
});
