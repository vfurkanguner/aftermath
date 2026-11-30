// Phase 13 (kanban Test (e2e) column), Task 1: the sixth column, the migration that adds it, and
// the owner's move into it (drag, move menu, Undo). No test run exists yet (Task 2): a move into
// Test records the intent only, behind the same undo window as a move into In progress. Each test
// runs the app on a fresh scratch home and data dir with the scripted agent (no live Claude), the
// window hidden. Evidence holds column ids, labels, widths, counts and run kinds/states only.
import { expect, test } from "@playwright/test";
import { cardDetail, card, cardsIn, column, diag, dragCard, readyBoard, rpcCard, rpcMove, startToast } from "./helpers/board";
import { search } from "./helpers/phase10";
import {
  closeP13,
  COLUMN_LABELS,
  COLUMN_MIN_PX,
  COLUMNS,
  columnFacts,
  disposeP13,
  downgradeTo0012,
  idOf,
  newP13Tracker,
  p13,
  PREVIOUS_HEAD_MIGRATION_ID,
  PX_TOLERANCE,
  relaunchP13,
  schemaFacts,
  seedFinishedRun,
  setupP13,
  setWindowSize,
  sleep,
  START_UNDO_MS,
  stripOverflow,
  TEST_COLUMN_MIGRATION_ID,
  UI_MS,
  waitColumn,
  WINDOW_MIN,
  WINDOW_WIDE,
} from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const TEST_MS = 120_000;
/** Past the undo window: the server's window closes and nothing else may happen. */
const PAST_WINDOW_MS = START_UNDO_MS + 1_500;
/** The search triggers on `cards` (0010), which a rebuild of the table must keep. */
const CARD_TRIGGERS = ["cards_search_ad", "cards_search_ai", "cards_search_au"];
/** The board header's quiet meta (unslop audit item 5). */
const RUNNING_META = "Running 0 of 3";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("board-six-columns", async () => {
  test.setTimeout(TEST_MS);
  const e = await setupP13(tr);
  const board = readyBoard(e.page, e.projectId);
  // A card with a non-default mode shows its mode as quiet mono text (unslop audit item 6).
  await rpcCard(e.page, e.projectId, "ask card", { permissionMode: "ask" });
  await expect(card(e.page, "ask card")).toBeVisible({ timeout: UI_MS });

  // The header: quiet mono meta, a text button, a stepper without an outline (unslop item 5).
  const running = e.page.getByTestId("board-running");
  await expect(running).toHaveText(RUNNING_META);
  const header = await e.page.evaluate(() => {
    const style = (id: string) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      if (el === null) return null;
      const s = getComputedStyle(el);
      return { font: s.fontFamily, border: s.borderTopWidth, borderStyle: s.borderTopStyle, background: s.backgroundColor };
    };
    return { running: style("board-running"), orphans: style("board-orphans-open"), settings: style("board-settings"), mode: style("card-mode-chip") };
  });
  expect(header.running?.font ?? "", "the running meta is mono").toMatch(/mono|Menlo|SF Mono|monospace/i);
  expect(header.orphans?.borderStyle === "none" || header.orphans?.border === "0px", "Orphaned worktrees is a text button").toBe(true);
  expect(header.settings?.borderStyle === "none" || header.settings?.border === "0px", "the max stepper has no outline").toBe(true);
  expect(header.mode?.font ?? "", "the mode tag is mono").toMatch(/mono|Menlo|SF Mono|monospace/i);
  expect(header.mode?.borderStyle === "none" || header.mode?.border === "0px", "the mode tag is not boxed").toBe(true);
  await expect(card(e.page, "ask card").getByTestId("card-mode-chip")).toHaveText("ask");

  const sizes: Record<string, { overflow: number; widths: number[] }> = {};
  for (const [name, size] of [
    ["wide", WINDOW_WIDE],
    ["window-min", WINDOW_MIN],
  ] as const) {
    await setWindowSize(e, size);
    await expect.poll(() => e.page.evaluate(() => window.innerWidth), { timeout: UI_MS }).toBe(size.width);
    const facts = await columnFacts(board);
    expect(facts.map((f) => f.id)).toEqual([...COLUMNS]);
    expect(facts.map((f) => f.label)).toEqual(COLUMNS.map((c) => COLUMN_LABELS[c]));
    for (const f of facts) {
      expect(f.width, `${f.id} at ${size.width} px`).toBeGreaterThanOrEqual(COLUMN_MIN_PX - PX_TOLERANCE);
      expect(f.labelClipped, `${f.id}'s label at ${size.width} px`).toBe(false);
    }
    const overflow = await stripOverflow(e.page);
    // At 1440 px every column fits beside the sidebar; at the window minimum the strip scrolls.
    if (name === "wide") expect(overflow, "six columns fit at 1440 px").toBe(0);
    sizes[name] = { overflow, widths: facts.map((f) => Math.round(f.width)) };
    await screenshot(e.page, "board-six-columns", name);
    if (name === "window-min") {
      await column(e.page, "test").scrollIntoViewIfNeeded();
      await expect(column(e.page, "test")).toBeInViewport();
      await screenshot(e.page, "board-six-columns", "window-min-scrolled");
    }
  }
  evidence("board-six-columns", {
    columns: [...COLUMNS],
    labels: COLUMNS.map((c) => COLUMN_LABELS[c]),
    running: RUNNING_META,
    sizes,
  });
});

test("board-migration-applies", async () => {
  test.setTimeout(TEST_MS);
  let e = await setupP13(tr);
  // One card in each column a previous-head board can hold (no move into In progress: no run).
  const placed: Record<string, string> = { backlog: "kept backlog", todo: "kept todo", review: "kept review", done: "kept done" };
  for (const [col, title] of Object.entries(placed)) {
    const c = await rpcCard(e.page, e.projectId, title);
    if (col !== "todo") await rpcMove(e.page, c.id, col, 0);
  }
  for (const [col, title] of Object.entries(placed)) await waitColumn(e.page, title, col);
  const reviewId = await idOf(e.page, "kept review");
  await closeP13(tr, e);

  const down = downgradeTo0012(e.dataDir);
  const seededRun = seedFinishedRun(e.dataDir, reviewId);
  const before = schemaFacts(e.dataDir);
  expect(before.maxMigration, "the database is at the previous head").toBe(PREVIOUS_HEAD_MIGRATION_ID);
  expect(before.cardsAllowTest).toBe(false);
  expect(before.cards).toBe(4);
  expect(before.cardRuns).toBe(1);

  // Boots: no refusal, the board shows six columns with every card where it was.
  e = await relaunchP13(tr, e);
  const board = readyBoard(e.page, e.projectId);
  await expect(board).toBeVisible({ timeout: UI_MS });
  const facts = await columnFacts(board);
  expect(facts.map((f) => f.id)).toEqual([...COLUMNS]);
  for (const [col, title] of Object.entries(placed)) expect(await cardsIn(e.page, col)).toEqual([title]);
  expect(await cardsIn(e.page, "test")).toEqual([]);
  await screenshot(e.page, "board-migration-applies", "after-upgrade");

  // The seeded run survived the rebuild (the drop's cascade did not take it).
  expect((await cardDetail(e.page, reviewId)).runs.map((r) => r.id)).toEqual([seededRun]);

  // The rebuilt table takes the new column and keeps working: an insert (search trigger) and a move into Test.
  const fresh = await rpcCard(e.page, e.projectId, "made after upgrade");
  await rpcMove(e.page, reviewId, "test", 0);
  await waitColumn(e.page, "kept review", "test");
  const hits = await search(e.page, "upgrade", { kinds: ["card"], projectId: e.projectId });
  expect(
    hits.hits.map((h) => h.cardId),
    "a card made after the rebuild is indexed",
  ).toContain(fresh.id);
  await screenshot(e.page, "board-migration-applies", "moved-into-test");
  await closeP13(tr, e);

  const after = schemaFacts(e.dataDir);
  expect(after.maxMigration).toBe(TEST_COLUMN_MIGRATION_ID);
  expect(after.cardsAllowTest).toBe(true);
  expect(after.cardsAllowTestAttention).toBe(true);
  expect(after.cardTriggers).toEqual(CARD_TRIGGERS);
  expect(after.foreignKeyViolations).toBe(0);
  expect(after.cards).toBe(5);
  // The seeded run and the move into Test's own `test` run.
  expect(after.cardRuns).toBe(2);
  evidence("board-migration-applies", { downgrade: down, before, after });
});

test("board-move-into-test", async () => {
  test.setTimeout(TEST_MS);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await rpcCard(e.page, e.projectId, "e2e card");
  await expect(card(e.page, "e2e card")).toBeVisible({ timeout: UI_MS });
  const id = await idOf(e.page, "e2e card");

  // 1. Drag into Test: a start toast with Undo; Undo puts the card back in To do.
  await dragCard(e.page, "e2e card", "test", 0);
  await waitColumn(e.page, "e2e card", "test");
  const toast = startToast(e.page, "e2e card");
  await expect(toast).toBeVisible({ timeout: UI_MS });
  // The card's state is the run-state lamp with muted text (unslop item 6).
  await expect(card(e.page, "e2e card").getByTestId("card-badge").locator("[data-run-lamp]")).toHaveCount(1);
  await screenshot(e.page, "board-move-into-test", "dragged");
  await toast.getByTestId("start-toast-undo").click();
  await waitColumn(e.page, "e2e card", "todo");
  await expect(startToast(e.page)).toHaveCount(0, { timeout: UI_MS });
  await screenshot(e.page, "board-move-into-test", "drag-undone");

  // 2. The move menu into Test; the card's own Undo puts it back.
  await card(e.page, "e2e card").getByTestId("card-menu-button").click();
  await e.page.getByTestId("card-move-to").click();
  const target = e.page.locator('[data-testid="card-move-target"][data-column="test"]');
  await expect(target).toHaveText(COLUMN_LABELS.test);
  await target.click();
  await waitColumn(e.page, "e2e card", "test");
  await card(e.page, "e2e card").getByTestId("board-card-undo").click();
  await waitColumn(e.page, "e2e card", "todo");
  await screenshot(e.page, "board-move-into-test", "menu-undone");

  // 3. Past the window: the card stays in Test, its intent recorded as one `test` run, and no agent
  // turn starts (no thread). Moving it out cancels that intent.
  await card(e.page, "e2e card").getByTestId("card-menu-button").click();
  await e.page.getByTestId("card-move-to").click();
  await e.page.locator('[data-testid="card-move-target"][data-column="test"]').click();
  await waitColumn(e.page, "e2e card", "test");
  await sleep(PAST_WINDOW_MS);
  await waitColumn(e.page, "e2e card", "test");
  const kept = await cardDetail(e.page, id);
  expect(kept.card.threadId, "no agent run started").toBeNull();
  expect(kept.runs.map((r) => [r.kind, r.state])).toEqual([
    ["test", "queued"],
    ["test", "cancelled"],
    ["test", "cancelled"],
  ]);
  await screenshot(e.page, "board-move-into-test", "past-window");
  await rpcMove(e.page, id, "review", 0);
  await waitColumn(e.page, "e2e card", "review");
  const out = await cardDetail(e.page, id);
  expect(out.runs[0]?.state, "moving out of Test cancels its intent").toBe("cancelled");
  const d = await diag(e.page);
  expect({ pending: d.board.pending, queued: d.board.queued, running: d.board.running }).toEqual({ pending: 0, queued: 0, running: 0 });
  evidence("board-move-into-test", {
    dragUndo: "todo",
    menuUndo: "todo",
    pastWindow: { column: "test", runs: kept.runs.map((r) => [r.kind, r.state]), threadId: null },
    movedOut: { column: "review", lastRun: out.runs[0]?.state },
  });
});
