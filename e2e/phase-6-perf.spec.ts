import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, type CDPSession, type Locator, type Page, test } from "@playwright/test";
import { type Launched, makeTempRoot, removeTempRoot } from "./helpers/launch";
import { media } from "./helpers/media";
import { rawRpc, rpcSession } from "./helpers/observe";
import {
  countRaf,
  medianOf,
  median,
  openCdp,
  percentile,
  perfConditions,
  rendererCounters,
  serverStats,
  startFrameProbe,
  stopFrameProbe,
  type FrameReport,
} from "./helpers/perf";
import { addProject } from "./helpers/project";
import { createReporter, PERF_TAG } from "./helpers/report";
import {
  boardPanel,
  card,
  cardsIn,
  column,
  dragCard,
  git,
  handleOf,
  launchBoard,
  makeBoardRepo,
  openBoardViaKey,
  readyBoard,
  rpcCard,
  workspace,
  worktrees,
} from "./helpers/board";
import {
  BOARD_CARDS,
  BOARD_CARDS_PER_COLUMN,
  BOARD_COUNTERS_AFTER,
  BOARD_CYCLES,
  BOARD_DRAG_DROPPED_FRAME_PCT,
  BOARD_DRAG_FOREIGN_RENDERS,
  BOARD_DRAG_FRAME_FACTOR,
  BOARD_DRAG_LONG_TASKS_50,
  BOARD_DROP_CONFIRM_P95_MS,
  BOARD_FRAME_MARK,
  BOARD_IDLE_FRAMES,
  BOARD_IDLE_RAF_PER_SEC,
  BOARD_OPEN_LONG_TASK_MAX_MS,
  BOARD_OPEN_MAX_MS,
  BOARD_SNAPSHOT_SERVER_MAX_MS,
  DRAWER_CYCLES,
  GRANTS_GROWTH_MAX,
  LEAK_HEAP_SLACK_BYTES,
  LEAK_LISTENERS_SLACK,
  LEAK_NODES_SLACK,
  SERVER_HEAP_SLACK_BYTES,
  SERVER_LOOP_MAX_MS,
  STARTS_REPO_FILES,
  foreignRenders,
  hostConditions,
  pageBoardConfirm,
  recordBoardInfo,
  recordBoardPerf,
  rendererBoard,
  rendersDelta,
  seedBoard,
  serverBoard,
  startPageBoardWatch,
  stopPageBoardWatch,
  waitIdlePreload,
  type SeededBoard,
} from "./helpers/board-perf";

/*
 * Phase 6, Task 8: the board's perf and leak budgets on the real built app (hidden windows, the
 * scripted agent, the diagnostics probes, scratch git config). Each † test writes `<test>.json`
 * (numbers, booleans, fixed test titles and the host's load; never a token or a path) and
 * `perf.json` rows through `recordBoardPerf`. Hard lines are never relaxed. These tests share
 * `phase-6`'s reporter, so `report.json` lists Task 7's and Task 8's tests together.
 */

const PHASE = "phase-6";
const { screenshot, evidence, record, writeReport } = createReporter(PHASE);

const UI_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 20_000;
const OPEN_TIMEOUT_MS = 30_000;
const TEST_MS = 300_000;
const LEAK_TEST_MS = 420_000;
const ROUNDS = 3;
const OPENS = 5;
const LONG_TASK_SETTLE_MS = 150;
const IDLE_CALIBRATION_MS = 2_000;
/** The pointer drag: 60 `mouse.move` steps spread over 1 s. */
const DRAG_STEPS = 60;
const DRAG_DURATION_MS = 1_000;
const ACTIVATE_PX = 12;
const ACTIVATE_STEPS = 4;
/** After a drop: the commit render and the server's confirming snapshot. */
const DROP_SETTLE_MS = 400;
const KEY_MOVES = ["ArrowRight", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp", "ArrowUp", "ArrowLeft", "ArrowRight"] as const;
const KEY_GAP_MS = 100;
/** The board's drag-click guard (250 ms) after a drop. */
const CLICK_GUARD_MS = 300;
/** Wide enough for six columns side by side (6 × 180..320 px plus the sidebar). */
const DRAG_WINDOW = { width: 1920, height: 1080 } as const;
const DROPS = 20;
/** The narrow window the plan checks the drawer at. */
const NARROW_WINDOW = { width: 1100, height: 800 } as const;
const CONFIRM_TIMEOUT_MS = 5_000;
const CONFIRM_POLL_MS = 25;
const IDLE_WINDOW_MS = 5_000;
const IDLE_SETTLE_MS = 1_500;
const MS_PER_SECOND = 1_000;
const LEAK_SETTLE_MS = 2_000;
const POLL_COUNTERS_MS = 5_000;
const START_COUNT = 4;
const STARTS_RUNNING_MS = 60_000;
const STARTS_POLL_MS = 250;
const RUN_DONE_MS = 30_000;
/** The rebalance probe: moves alternate two cards into one slot, so the gap halves each time. */
const REBALANCE_MOVES_MAX = 2_000;
const REBALANCE_ARM_LENGTH = 44;
const REBALANCED_LENGTH = 8;
const REBALANCE_SETTLE_MS = 600;
/** One long task over this during the rebalance render makes it "costly" (fix, not note). */
const REBALANCE_COSTLY_MS = 50;
const FILES_PER_DIR = 100;

let apps: Launched[] = [];
let tempDirs: string[] = [];
let tempRoots: string[] = [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps.toReversed()) await launched.cleanup().catch(() => undefined);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    for (const root of tempRoots) removeTempRoot(root);
  } finally {
    apps = [];
    tempDirs = [];
    tempRoots = [];
  }
});
test.afterAll(() => writeReport());

// ---- helpers ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function repo(): string {
  const r = makeBoardRepo();
  tempDirs.push(dirname(r));
  return r;
}

/** A board repo with `STARTS_REPO_FILES` small committed files (the worktree add has work to do). */
function bigRepo(): string {
  const r = repo();
  for (let i = 0; i < STARTS_REPO_FILES; i++) {
    const dir = join(r, "files", `d${Math.floor(i / FILES_PER_DIR)}`);
    if (i % FILES_PER_DIR === 0) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `f${i}.txt`), `file ${i}\n`);
  }
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "files");
  return r;
}

function dataRoot(): string {
  const { root, dataDir } = makeTempRoot();
  tempRoots.push(root);
  return dataDir;
}

async function launch(dataDir: string): Promise<Launched> {
  const launched = await launchBoard({ dataDir });
  apps.push(launched);
  await expect(launched.page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_TIMEOUT_MS });
  return launched;
}

async function closeApp(launched: Launched): Promise<void> {
  await launched.app.close();
  apps = apps.filter((a) => a !== launched);
}

type Seeded = { launched: Launched; page: Page; projectId: string; repo: string; titles: SeededBoard; worktreesAfterSeed: number };

/**
 * A data dir with one project and 200 seeded cards (40 per column), relaunched: the 40 In
 * Progress cards were quit inside their undo window, so they come back `interrupted` and no
 * worktree, thread or agent call ever existed. The board is closed.
 */
async function seeded(r: string = repo()): Promise<Seeded> {
  const dataDir = dataRoot();
  const first = await launch(dataDir);
  await addProject(first, r);
  const projectId = (await workspace(first.page)).projects[0]!.project.id;
  const titles = await seedBoard(first.page, projectId);
  await closeApp(first);
  const launched = await launch(dataDir);
  const page = launched.page;
  if ((await boardPanel(page).count()) > 0) await closeBoard(page);
  // Every measurement starts after the app's own start-up idle work (the highlighter preload).
  await waitIdlePreload(page);
  const worktreesAfterSeed = worktrees(r).length - 1;
  expect(worktreesAfterSeed, "seeding started nothing: no card worktree exists").toBe(0);
  return { launched, page, projectId, repo: r, titles, worktreesAfterSeed };
}

const boardCards = (page: Page): Locator => page.locator('[data-testid="board-card"]');

async function openBoard(page: Page, projectId: string): Promise<void> {
  await openBoardViaKey(page, projectId);
  await expect(boardCards(page)).toHaveCount(BOARD_CARDS, { timeout: UI_TIMEOUT_MS });
}

async function closeBoard(page: Page): Promise<void> {
  await page.keyboard.press("Meta+KeyW");
  await expect(boardPanel(page)).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
}

/** Phase 4b's idle calibration: three quiet windows with the frame probe. */
async function calibrate(page: Page, cdp: CDPSession): Promise<{ reports: FrameReport[]; frameP50Ms: number }> {
  const reports: FrameReport[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    await startFrameProbe(page, cdp);
    await sleep(IDLE_CALIBRATION_MS);
    const report = await stopFrameProbe(page);
    expect(report.rafAlive, "rAF ran during the idle calibration").toBe(true);
    reports.push(report);
  }
  const frameP50Ms = medianOf(reports, (r) => r.frameP50Ms);
  expect(frameP50Ms, "the idle calibration measured a frame p50").not.toBeNull();
  return { reports, frameP50Ms: frameP50Ms! };
}

const cardIdOf = async (page: Page, title: string): Promise<string> => {
  await expect(card(page, title)).toHaveCount(1, { timeout: UI_TIMEOUT_MS });
  return (await card(page, title).getAttribute("data-card-id"))!;
};

/** No overlay, no drag source: the previous drop has finished animating. */
async function dragIdle(page: Page): Promise<void> {
  await expect(page.getByTestId("board-card-overlay")).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  await expect(page.locator('[data-testid="board-card"][data-drag-source="true"]')).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
}

type Point = { x: number; y: number };

/** `n` points evenly spaced by distance along the polyline `via`. */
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

// ---- tests ----

test("perf-board-open-200", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const { page, projectId, worktreesAfterSeed } = await seeded();
  const hostBefore = hostConditions();
  const conditions = await perfConditions(page);
  await page.evaluate(() => {
    const w = window as unknown as { __bKeyAt?: number; __bLongMax?: number; __bArmed?: boolean };
    if (w.__bArmed === true) return;
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.metaKey && e.code === "KeyB") w.__bKeyAt = e.timeStamp;
      },
      { capture: true },
    );
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) w.__bLongMax = Math.max(w.__bLongMax ?? 0, entry.duration);
    }).observe({ type: "longtask" });
    w.__bArmed = true;
  });
  const opens: { openMs: number; longTaskMaxMs: number }[] = [];
  for (let i = 0; i < OPENS; i++) {
    await page.evaluate(() => {
      const w = window as unknown as { __bKeyAt?: number; __bLongMax?: number };
      w.__bKeyAt = undefined;
      w.__bLongMax = 0;
    });
    // Stamped by the first frame that shows the ready board with every card in it.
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
            if (
              keyAt !== undefined &&
              panel?.getAttribute("data-state") === "ready" &&
              panel.querySelectorAll('[data-testid="board-card"]').length === want
            ) {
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
    const longTaskMaxMs = await page.evaluate(() => (window as unknown as { __bLongMax?: number }).__bLongMax ?? 0);
    opens.push({ openMs, longTaskMaxMs });
    if (i === 0) await screenshot(page, "perf-board-open-200", "board-open");
    await closeBoard(page);
  }
  const openMedianMs = median(opens.map((o) => o.openMs));
  const openLongTaskMaxMs = Math.max(...opens.map((o) => o.longTaskMaxMs));
  evidence("perf-board-open-200", {
    test: "perf-board-open-200",
    cards: BOARD_CARDS,
    perColumn: BOARD_CARDS_PER_COLUMN,
    worktreesAfterSeed,
    opens,
    openMedianMs,
    openLongTaskMaxMs,
    conditions,
    host: { before: hostBefore, after: hostConditions() },
  });
  recordBoardPerf("perf-board-open-200", "openMedianMs", openMedianMs, BOARD_OPEN_MAX_MS);
  recordBoardPerf("perf-board-open-200", "openLongTaskMaxMs", openLongTaskMaxMs, BOARD_OPEN_LONG_TASK_MAX_MS);
});

test("perf-board-drag-200", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const { launched, page, projectId } = await seeded();
  await launched.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height), DRAG_WINDOW);
  await openBoard(page, projectId);
  // Every column's centre must be on screen: the drag crosses all six without auto-scroll.
  const cols = (await page.getByTestId("board-columns").boundingBox())!;
  for (const col of ["backlog", "todo", "in_progress", "review", "test", "merge", "done"]) {
    const x = await columnCentreX(page, col);
    expect(x > cols.x && x < cols.x + cols.width, `${col} is on screen`).toBe(true);
  }
  const hostBefore = hostConditions();
  const conditions = await perfConditions(page);
  const cdp = await openCdp(page);
  const idle = await calibrate(page, cdp);
  const frameBudget = BOARD_DRAG_FRAME_FACTOR * idle.frameP50Ms;

  type DragRound = { kind: "pointer" | "keyboard"; title: string; frame: FrameReport; renders: Record<string, number>; foreign: number };
  const rounds: DragRound[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    // Pointer: the top To Do card through Backlog, To Do, In Progress, Review, Done and back to Review.
    await dragIdle(page);
    const pTitle = (await cardsIn(page, "todo"))[0]!;
    const handle = handleOf(page, pTitle);
    const hb = (await handle.boundingBox())!;
    const start = { x: hb.x + hb.width / 2, y: hb.y + hb.height / 2 };
    const xs = {
      backlog: await columnCentreX(page, "backlog"),
      todo: await columnCentreX(page, "todo"),
      in_progress: await columnCentreX(page, "in_progress"),
      review: await columnCentreX(page, "review"),
      done: await columnCentreX(page, "done"),
    };
    const y = start.y;
    const via: Point[] = [
      { x: start.x + ACTIVATE_PX, y: y + 2 },
      { x: xs.backlog, y },
      { x: xs.todo, y },
      { x: xs.in_progress, y },
      { x: xs.review, y },
      { x: xs.done, y },
      { x: xs.review, y },
    ];
    const points = pathPoints(via, DRAG_STEPS);
    const before = await rendererBoard(page);
    await startFrameProbe(page, cdp);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + ACTIVATE_PX, start.y + 2, { steps: ACTIVATE_STEPS });
    await expect(page.getByTestId("board-card-overlay")).toBeVisible({ timeout: UI_TIMEOUT_MS });
    const t0 = Date.now();
    for (let i = 0; i < points.length; i++) {
      await page.mouse.move(points[i]!.x, points[i]!.y);
      const due = t0 + ((i + 1) * DRAG_DURATION_MS) / DRAG_STEPS;
      const wait = due - Date.now();
      if (wait > 0) await sleep(wait);
    }
    if (round === 0) await screenshot(page, "perf-board-drag-200", "pointer-drag");
    await page.mouse.up();
    await sleep(DROP_SETTLE_MS);
    const pFrame = await stopFrameProbe(page, { idleFrameMs: idle.frameP50Ms });
    await expect(card(page, pTitle)).toHaveAttribute("data-column", "review", { timeout: UI_TIMEOUT_MS });
    const pRenders = rendersDelta(before, await rendererBoard(page));
    rounds.push({ kind: "pointer", title: pTitle, frame: pFrame, renders: pRenders, foreign: foreignRenders(pRenders, ["todo", "review"]) });
    await sleep(CLICK_GUARD_MS);

    // Keyboard: pick up the next To Do card, ten arrow moves 100 ms apart, drop in Review.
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
    if (round === 0) await screenshot(page, "perf-board-drag-200", "keyboard-drag");
    await page.keyboard.press("Space");
    await sleep(DROP_SETTLE_MS);
    const kFrame = await stopFrameProbe(page, { idleFrameMs: idle.frameP50Ms });
    await expect(card(page, kTitle)).toHaveAttribute("data-column", "review", { timeout: UI_TIMEOUT_MS });
    const kRenders = rendersDelta(kBefore, await rendererBoard(page));
    rounds.push({ kind: "keyboard", title: kTitle, frame: kFrame, renders: kRenders, foreign: foreignRenders(kRenders, ["todo", "review"]) });
  }
  await screenshot(page, "perf-board-drag-200", "after-drags");
  const pointer = rounds.filter((r) => r.kind === "pointer");
  const keyboard = rounds.filter((r) => r.kind === "keyboard");
  for (const r of rounds) expect(r.frame.rafAlive, `rAF ran during the ${r.kind} drag`).toBe(true);
  const pointerFrameP95Ms = medianOf(pointer, (r) => r.frame.frameP95Ms)!;
  const keyboardFrameP95Ms = medianOf(keyboard, (r) => r.frame.frameP95Ms)!;
  const longTasks50 = Math.max(...rounds.map((r) => r.frame.longTasks50));
  const droppedFramePct = Math.max(medianOf(pointer, (r) => r.frame.droppedFramePct)!, medianOf(keyboard, (r) => r.frame.droppedFramePct)!);
  const foreign = Math.max(...rounds.map((r) => r.foreign));
  evidence("perf-board-drag-200", {
    test: "perf-board-drag-200",
    cards: BOARD_CARDS,
    window: DRAG_WINDOW,
    idle: { frameP50Ms: idle.frameP50Ms, reports: idle.reports },
    frameBudgetMs: frameBudget,
    rounds: rounds.map((r) => ({
      kind: r.kind,
      title: r.title,
      frameP50Ms: r.frame.frameP50Ms,
      frameP95Ms: r.frame.frameP95Ms,
      droppedFramePct: r.frame.droppedFramePct,
      longTasks50: r.frame.longTasks50,
      longTaskMaxMs: r.frame.longTaskMaxMs,
      loafMaxBlockingMs: r.frame.loafMaxBlockingMs,
      mainBusyPct: r.frame.mainBusyPct,
      rendersByColumn: r.renders,
      foreignRenders: r.foreign,
    })),
    metrics: { pointerFrameP95Ms, keyboardFrameP95Ms, longTasks50, droppedFramePct, foreignRenders: foreign },
    conditions,
    host: { before: hostBefore, after: hostConditions() },
  });
  const rel = { relativeTo: "idleFrameP50Ms", factor: BOARD_DRAG_FRAME_FACTOR };
  recordBoardPerf("perf-board-drag-200", "pointerFrameP95Ms", pointerFrameP95Ms, frameBudget, rel);
  recordBoardPerf("perf-board-drag-200", "keyboardFrameP95Ms", keyboardFrameP95Ms, frameBudget, rel);
  recordBoardPerf("perf-board-drag-200", "longTasks50", longTasks50, BOARD_DRAG_LONG_TASKS_50);
  recordBoardPerf("perf-board-drag-200", "droppedFramePct", droppedFramePct, BOARD_DRAG_DROPPED_FRAME_PCT);
  recordBoardPerf("perf-board-drag-200", "foreignRenders", foreign, BOARD_DRAG_FOREIGN_RENDERS);
});

test("perf-board-drop-commit", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const { page, projectId } = await seeded();
  await openBoard(page, projectId);
  const hostBefore = hostConditions();
  const conditions = await perfConditions(page);
  await startPageBoardWatch(page, projectId);
  await page.evaluate(() => {
    const w = window as unknown as { __lastUp?: number };
    window.addEventListener(
      "pointerup",
      (e) => {
        w.__lastUp = e.timeStamp;
      },
      { capture: true },
    );
  });
  const title = (await cardsIn(page, "todo"))[0]!;
  const id = await cardIdOf(page, title);
  const drops: { to: string; index: number; confirmMs: number }[] = [];
  for (let i = 0; i < DROPS; i++) {
    const to = i % 2 === 0 ? "review" : "todo";
    await dragCard(page, title, to, 0);
    const upAt = await page.evaluate(() => (window as unknown as { __lastUp?: number }).__lastUp ?? NaN);
    await expect(card(page, title)).toHaveAttribute("data-column", to, { timeout: UI_TIMEOUT_MS });
    // The slot the card settled in (the server's own order once confirmed).
    const index = (await cardsIn(page, to)).indexOf(title);
    expect(index).toBeGreaterThanOrEqual(0);
    let confirmMs: number | null = null;
    const end = Date.now() + CONFIRM_TIMEOUT_MS;
    while (confirmMs === null && Date.now() < end) {
      confirmMs = await pageBoardConfirm(page, upAt, id, to, index);
      if (confirmMs === null) await sleep(CONFIRM_POLL_MS);
    }
    expect(confirmMs, `drop ${i}: a WatchBoard frame confirmed it`).not.toBeNull();
    drops.push({ to, index, confirmMs: confirmMs! });
    if (i === 0) await screenshot(page, "perf-board-drop-commit", "dropped-in-review");
  }
  const dropConfirmP95Ms = percentile(
    drops.map((d) => d.confirmMs),
    95,
  );
  const snapshot = (await serverBoard(page)).board.snapshot;

  // Task 5's M12: a key past RANK_MAX_LENGTH rebalances the whole column in one transaction.
  // Two cards alternate into slot 1 of To Do (each lands between the top card and the other),
  // so the key grows until the column rebalances. The rebalancing move is measured alone.
  const todo = await cardsIn(page, "todo");
  const a = await cardIdOf(page, todo[2]!);
  const b = await cardIdOf(page, todo[3]!);
  const s = await rpcSession(page);
  let moves = 0;
  let prevLength = 0;
  let rebalance: { moves: number; keyLengthBefore: number; renders: Record<string, number>; frame: FrameReport } | null = null;
  const cdp = await openCdp(page);
  try {
    for (let i = 0; i < REBALANCE_MOVES_MAX && rebalance === null; i++) {
      const armed = prevLength >= REBALANCE_ARM_LENGTH;
      const before = armed ? await rendererBoard(page) : null;
      if (armed) await startFrameProbe(page, cdp);
      const exit = await s.call("MoveCard", { cardId: i % 2 === 0 ? a : b, toColumn: "todo", toIndex: 1 });
      if (!exit.ok) throw new Error(`MoveCard failed: ${exit.tag}`);
      moves++;
      const rank = (exit.value as { card: { rank: string } }).card.rank;
      if (armed) {
        await sleep(REBALANCE_SETTLE_MS);
        const frame = await stopFrameProbe(page);
        if (rank.length <= REBALANCED_LENGTH && prevLength > REBALANCED_LENGTH) {
          rebalance = { moves, keyLengthBefore: prevLength, renders: rendersDelta(before!, await rendererBoard(page)), frame };
        }
      }
      prevLength = rank.length;
    }
  } finally {
    s.close();
  }
  expect(rebalance, "the To Do column rebalanced").not.toBeNull();
  await expect(boardCards(page)).toHaveCount(BOARD_CARDS);
  await screenshot(page, "perf-board-drop-commit", "after-rebalance");
  await stopPageBoardWatch(page);
  const rebalanceTodoRenders = rebalance!.renders.todo ?? 0;
  const rebalanceForeign = foreignRenders(rebalance!.renders, ["todo"]);
  const rebalanceLongTaskMaxMs = rebalance!.frame.longTaskMaxMs;
  expect(rebalanceForeign, "a rebalance re-renders no other column").toBe(0);
  expect(rebalanceLongTaskMaxMs, "the rebalance render is not costly").toBeLessThanOrEqual(REBALANCE_COSTLY_MS);
  evidence("perf-board-drop-commit", {
    test: "perf-board-drop-commit",
    cards: BOARD_CARDS,
    drops,
    dropConfirmP95Ms,
    serverSnapshot: snapshot,
    rebalance: {
      movesToRebalance: rebalance!.moves,
      keyLengthBefore: rebalance!.keyLengthBefore,
      rendersByColumn: rebalance!.renders,
      longTaskMaxMs: rebalanceLongTaskMaxMs,
      longTasks50: rebalance!.frame.longTasks50,
      mainBusyMs: rebalance!.frame.mainBusyMs,
    },
    conditions,
    host: { before: hostBefore, after: hostConditions() },
  });
  recordBoardPerf("perf-board-drop-commit", "dropConfirmP95Ms", dropConfirmP95Ms, BOARD_DROP_CONFIRM_P95_MS);
  recordBoardPerf("perf-board-drop-commit", "snapshotServerMaxMs", snapshot.maxMs, BOARD_SNAPSHOT_SERVER_MAX_MS);
  recordBoardInfo("perf-board-drop-commit", "rebalanceColumnRenders", rebalanceTodoRenders, "count", "Task 5 M12: one rebalance re-renders its own column's cards (new ranks), no other column");
  recordBoardInfo("perf-board-drop-commit", "rebalanceLongTaskMaxMs", rebalanceLongTaskMaxMs, "ms", "Task 5 M12: the longest task while the rebalanced column re-renders");
});

test("perf-board-idle", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const { page, projectId } = await seeded();
  await openBoard(page, projectId);
  await sleep(IDLE_SETTLE_MS);
  const hostBefore = hostConditions();
  const conditions = await perfConditions(page);
  const cdp = await openCdp(page);
  let all = 0;
  let board = 0;
  const onFrame = (e: { response: { payloadData: string } }): void => {
    all++;
    if (e.response.payloadData.includes(BOARD_FRAME_MARK)) board++;
  };
  cdp.on("Network.webSocketFrameReceived", onFrame);
  const windows: { boardFrames: number; allFrames: number; rafCalls: number; framesRan: number; rafPerSec: number }[] = [];
  try {
    for (let i = 0; i < ROUNDS; i++) {
      all = 0;
      board = 0;
      const raf = await countRaf(page, IDLE_WINDOW_MS);
      expect(raf.framesRan, "frames ran while idle (rAF not throttled)").toBeGreaterThan(0);
      windows.push({ boardFrames: board, allFrames: all, rafCalls: raf.calls, framesRan: raf.framesRan, rafPerSec: raf.calls / (IDLE_WINDOW_MS / MS_PER_SECOND) });
    }
  } finally {
    cdp.off("Network.webSocketFrameReceived", onFrame);
  }
  await screenshot(page, "perf-board-idle", "idle-board");
  const boardFrames = median(windows.map((w) => w.boardFrames));
  const rafPerSec = median(windows.map((w) => w.rafPerSec));
  evidence("perf-board-idle", {
    test: "perf-board-idle",
    cards: BOARD_CARDS,
    windowMs: IDLE_WINDOW_MS,
    windows,
    boardFrames,
    rafPerSec,
    conditions,
    host: { before: hostBefore, after: hostConditions() },
  });
  recordBoardPerf("perf-board-idle", "boardFrames", boardFrames, BOARD_IDLE_FRAMES);
  recordBoardPerf("perf-board-idle", "rafPerSec", rafPerSec, BOARD_IDLE_RAF_PER_SEC);
});

type Baseline = { renderer: Awaited<ReturnType<typeof rendererCounters>>; serverHeap: number };

async function baseline(page: Page): Promise<Baseline> {
  await sleep(LEAK_SETTLE_MS);
  const serverHeap = (await serverBoard(page, true)).memory.heapUsed;
  const renderer = await rendererCounters(page);
  return { renderer, serverHeap };
}

/** Polls the server until no board watcher or timer is left, then reads every after-counter. */
async function boardCountersAfter(page: Page) {
  await expect
    .poll(async () => {
      const d = (await serverBoard(page)).board;
      return d.watchers + d.timers;
    }, { timeout: POLL_COUNTERS_MS })
    .toBeLessThanOrEqual(BOARD_COUNTERS_AFTER);
  const server = (await serverBoard(page)).board;
  const renderer = await rendererBoard(page);
  return { server, renderer };
}

function recordLeak(test: string, before: Baseline, after: Baseline, counters: Awaited<ReturnType<typeof boardCountersAfter>>): void {
  recordBoardPerf(test, "listenersGrowth", after.renderer.jsEventListeners - before.renderer.jsEventListeners, LEAK_LISTENERS_SLACK);
  recordBoardPerf(test, "nodesGrowth", after.renderer.nodes - before.renderer.nodes, LEAK_NODES_SLACK);
  recordBoardPerf(test, "heapGrowthBytes", after.renderer.heapUsed - before.renderer.heapUsed, LEAK_HEAP_SLACK_BYTES);
  recordBoardPerf(test, "serverHeapGrowthBytes", after.serverHeap - before.serverHeap, SERVER_HEAP_SLACK_BYTES);
  recordBoardPerf(test, "serverWatchersAfter", counters.server.watchers, BOARD_COUNTERS_AFTER);
  recordBoardPerf(test, "serverTimersAfter", counters.server.timers, BOARD_COUNTERS_AFTER);
  recordBoardPerf(test, "rendererSubscriptionsAfter", counters.renderer.subscriptions, BOARD_COUNTERS_AFTER);
  recordBoardPerf(test, "rendererToastTimersAfter", counters.renderer.toastTimers, BOARD_COUNTERS_AFTER);
  recordBoardPerf(test, "rendererDrawerMountedAfter", counters.renderer.drawerMounted, BOARD_COUNTERS_AFTER);
}

test("board-open-close-50", { tag: PERF_TAG }, async () => {
  test.setTimeout(LEAK_TEST_MS);
  const { page, projectId } = await seeded();
  const hostBefore = hostConditions();
  const cycle = async (): Promise<void> => {
    await page.keyboard.press("Meta+KeyB");
    await expect(readyBoard(page, projectId)).toBeVisible({ timeout: UI_TIMEOUT_MS });
    await closeBoard(page);
  };
  await cycle();
  const before = await baseline(page);
  for (let i = 0; i < BOARD_CYCLES; i++) await cycle();
  const after = await baseline(page);
  const counters = await boardCountersAfter(page);
  await screenshot(page, "board-open-close-50", "after-cycles");
  evidence("board-open-close-50", {
    test: "board-open-close-50",
    cycles: BOARD_CYCLES,
    cards: BOARD_CARDS,
    before,
    after,
    growth: {
      listeners: after.renderer.jsEventListeners - before.renderer.jsEventListeners,
      nodes: after.renderer.nodes - before.renderer.nodes,
      heapBytes: after.renderer.heapUsed - before.renderer.heapUsed,
      serverHeapBytes: after.serverHeap - before.serverHeap,
    },
    countersAfter: counters,
    host: { before: hostBefore, after: hostConditions() },
  });
  recordLeak("board-open-close-50", before, after, counters);
});

test("drawer-open-close-50", { tag: PERF_TAG }, async () => {
  test.setTimeout(LEAK_TEST_MS);
  const { launched, page, projectId } = await seeded();
  await openBoard(page, projectId);
  // One card with two images and a worktree: its drawer mounts grants and runs the diff stat.
  const title = "card-write drawer";
  const created = await rpcCard(page, projectId, title);
  const drawer = page.getByTestId("card-drawer");
  const open = async (): Promise<void> => {
    await handleOf(page, title).click();
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT_MS });
  };
  const close = async (): Promise<void> => {
    await page.getByTestId("drawer-close").click();
    await expect(drawer).toHaveCount(0, { timeout: UI_TIMEOUT_MS });
  };
  await open();
  await drawer.getByTestId("drawer-image-input").setInputFiles([media("red.png"), media("photo.jpg")]);
  await expect(drawer.getByTestId("drawer-image")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await close();
  const moved = await rawRpc(page, "MoveCard", { cardId: created.id, toColumn: "in_progress", toIndex: 0 });
  expect(moved.ok).toBe(true);
  await expect(card(page, title)).toHaveAttribute("data-column", "review", { timeout: RUN_DONE_MS });
  await expect(card(page, title)).toHaveAttribute("data-badge", "", { timeout: UI_TIMEOUT_MS });
  const hostBefore = hostConditions();
  const cycle = async (): Promise<void> => {
    await open();
    await expect(drawer.getByTestId("drawer-image")).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
    await expect(drawer.getByTestId("drawer-diff-stat")).toHaveText(/\+1\s*−0/, { timeout: UI_TIMEOUT_MS });
    await close();
  };
  await cycle();
  await screenshot(page, "drawer-open-close-50", "drawer");
  const before = await baseline(page);
  const grantsBefore = { server: (await serverBoard(page)).grants, renderer: await rendererCountersGrants(page) };
  for (let i = 0; i < DRAWER_CYCLES; i++) await cycle();
  const after = await baseline(page);
  const grantsAfter = { server: (await serverBoard(page)).grants, renderer: await rendererCountersGrants(page) };
  const drawerMountedOpen = (await rendererBoard(page)).drawerMounted;
  await screenshot(page, "drawer-open-close-50", "after-cycles");
  // The drawer at the narrow window the plan names: nothing overflows it or the window.
  await launched.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height), NARROW_WINDOW);
  await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: UI_TIMEOUT_MS }).toBe(NARROW_WINDOW.width);
  await open();
  await expect(drawer.getByTestId("drawer-diff-stat")).toHaveText(/\+1\s*−0/, { timeout: UI_TIMEOUT_MS });
  // Review P10-M1: phase 10's slide-in (`am-drawer-in`, translateX 24px → 0 over 180 ms) must have
  // finished before the edge is measured: the diff stat's text comes from a server reply and can
  // land inside the slide's last frames, where the drawer still sits a fraction of a pixel right
  // of its rest position.
  const slideIns = await drawer.evaluate(async (el) => {
    const running = el.getAnimations();
    await Promise.all(running.map((a) => a.finished.catch(() => undefined)));
    return running.length;
  });
  const narrow = await drawer.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      right: r.right,
      viewport: window.innerWidth,
      overflowX: el.scrollWidth - el.clientWidth,
      pageOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  expect(narrow.left).toBeGreaterThanOrEqual(0);
  expect(narrow.right).toBeLessThanOrEqual(narrow.viewport);
  expect(narrow.overflowX).toBeLessThanOrEqual(0);
  expect(narrow.pageOverflowX).toBeLessThanOrEqual(0);
  await screenshot(page, "drawer-open-close-50", "drawer-1100");
  await close();
  await closeBoard(page);
  const counters = await boardCountersAfter(page);
  evidence("drawer-open-close-50", {
    test: "drawer-open-close-50",
    cycles: DRAWER_CYCLES,
    cards: BOARD_CARDS + 1,
    images: 2,
    before,
    after,
    growth: {
      listeners: after.renderer.jsEventListeners - before.renderer.jsEventListeners,
      nodes: after.renderer.nodes - before.renderer.nodes,
      heapBytes: after.renderer.heapUsed - before.renderer.heapUsed,
      serverHeapBytes: after.serverHeap - before.serverHeap,
    },
    grantsBefore,
    grantsAfter,
    drawerMountedWithBoardOpen: drawerMountedOpen,
    narrowDrawer: narrow,
    slideInsAwaited: slideIns,
    countersAfter: counters,
    host: { before: hostBefore, after: hostConditions() },
  });
  expect(drawerMountedOpen).toBe(0);
  recordLeak("drawer-open-close-50", before, after, counters);
  recordBoardPerf("drawer-open-close-50", "serverGrantsGrowth", grantsAfter.server - grantsBefore.server, GRANTS_GROWTH_MAX);
  recordBoardPerf("drawer-open-close-50", "rendererGrantsMountedGrowth", grantsAfter.renderer - grantsBefore.renderer, GRANTS_GROWTH_MAX);
});

/** The renderer's mounted grants (phase 3's media grant cache). */
async function rendererCountersGrants(page: Page): Promise<number> {
  return page.evaluate(() => {
    const probe = (window as unknown as { __aftermathDiag?: () => { grants: { mounted: number } } }).__aftermathDiag;
    if (typeof probe !== "function") throw new Error("window.__aftermathDiag is missing");
    return probe().grants.mounted;
  });
}

test("perf-board-starts", { tag: PERF_TAG }, async () => {
  test.setTimeout(TEST_MS);
  const { page, projectId, repo: r } = await seeded(bigRepo());
  await openBoard(page, projectId);
  const limit = await rawRpc(page, "SetBoardSettings", { maxRunning: START_COUNT });
  expect(limit.ok).toBe(true);
  const ids: string[] = [];
  for (let i = 0; i < START_COUNT; i++) ids.push((await rpcCard(page, projectId, `hang start ${i}`)).id);
  const hostBefore = hostConditions();
  // All four dropped at once.
  const exits = await Promise.all(ids.map((cardId) => rawRpc(page, "MoveCard", { cardId, toColumn: "in_progress", toIndex: 0 })));
  for (const exit of exits) expect(exit.ok).toBe(true);
  await serverStats(page, true);
  const startedAt = Date.now();
  let running = 0;
  while (running < START_COUNT) {
    if (Date.now() - startedAt > STARTS_RUNNING_MS) throw new Error(`only ${running} of ${START_COUNT} cards ran`);
    await sleep(STARTS_POLL_MS);
    running = (await serverBoard(page)).board.running;
  }
  const runningAfterMs = Date.now() - startedAt;
  const stats = await serverStats(page);
  for (let i = 0; i < START_COUNT; i++) await expect(card(page, `hang start ${i}`)).toHaveAttribute("data-badge", "running", { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "perf-board-starts", "four-running");
  const cardWorktrees = worktrees(r).length - 1;
  expect(cardWorktrees).toBe(START_COUNT);
  for (const cardId of ids) expect((await rawRpc(page, "StopCard", { cardId })).ok).toBe(true);
  await expect.poll(async () => (await serverBoard(page)).board.running, { timeout: UI_TIMEOUT_MS }).toBe(0);
  evidence("perf-board-starts", {
    test: "perf-board-starts",
    repoFiles: STARTS_REPO_FILES,
    cards: BOARD_CARDS + START_COUNT,
    maxRunning: START_COUNT,
    runningAfterMs,
    cardWorktrees,
    serverStats: { loopDelayMaxMs: stats.loopDelayMaxMs, loopDelayP99Ms: stats.loopDelayP99Ms },
    host: { before: hostBefore, after: hostConditions() },
  });
  recordBoardPerf("perf-board-starts", "serverLoopDelayMaxMs", stats.loopDelayMaxMs, SERVER_LOOP_MAX_MS);
});
