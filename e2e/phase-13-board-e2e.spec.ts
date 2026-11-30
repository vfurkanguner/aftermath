// Phase 13 (kanban Test (e2e) column), Task 1: the sixth column, the migration that adds it, and
// the owner's move into it (drag, move menu, Undo). No test run exists yet (Task 2): a move into
// Test records the intent only, behind the same undo window as a move into In progress. Each test
// runs the app on a fresh scratch home and data dir with the scripted agent (no live Claude), the
// window hidden. Evidence holds column ids, labels, widths, counts and run kinds/states only.
import { expect, test } from "@playwright/test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cardDetail, card, cardsIn, column, diag, dragCard, readyBoard, rpcCard, rpcMove, startToast } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { P9_FIXTURES_DIR as P9_FIXTURES } from "./helpers/phase9";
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
  RUN_TESTS_AGAIN,
  setCardWorktreeState,
  sleep,
  testingToast,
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
      expect(f.minWidth, `${f.id}'s min-width is board.css's (COLUMN_MIN_PX)`).toBe(COLUMN_MIN_PX);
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
  // Ruling K-R1: its own copy, never an agent's "Starting"; the card says Testing… in the window.
  await expect(toast).toContainText(testingToast("e2e card"));
  await expect(card(e.page, "e2e card").getByTestId("card-badge")).toHaveText("Testing…");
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

/** A run's kind and state, newest first, as `GetCard` lists them. */
const runsOf = async (e: { page: import("@playwright/test").Page }, id: string): Promise<string[]> =>
  (await cardDetail(e.page, id)).runs.map((r) => `${r.kind}:${r.state}`);
/** A scripted `hang` turn starts within the undo window plus this. */
const START_SLACK_MS = 10_000;

test("board-test-card-not-trapped", async () => {
  test.setTimeout(TEST_MS * 2);
  let e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  // "echo one" gets a worktree from one agent run (it ends in Review); "echo two" never runs.
  const one = await rpcCard(e.page, e.projectId, "echo one");
  const two = await rpcCard(e.page, e.projectId, "echo two");
  await rpcMove(e.page, one.id, "in_progress", 0);
  await waitColumn(e.page, "echo one", "review", START_UNDO_MS + START_SLACK_MS);
  const wt = (await cardDetail(e.page, one.id)).worktree;
  expect(wt?.state).toBe("active");
  for (const c of [one, two]) await rpcMove(e.page, c.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  expect(await runsOf(e, two.id)).toEqual(["test:queued"]);
  await expect(card(e.page, "echo one")).toHaveAttribute("data-badge", "queued");
  // Queued in Test: Resume is offered nowhere (nothing has stopped short).
  await expect(card(e.page, "echo one").getByTestId("card-resume")).toHaveCount(0);
  await expect(card(e.page, "echo one").getByTestId("card-run-tests")).toHaveCount(0);

  // 1. Delete a card whose test waits: the test is cancelled first, the card goes.
  const deleted = await rawRpc(e.page, "DeleteCard", { cardId: two.id });
  expect(deleted.ok, "delete of a waiting Test card").toBe(true);
  await expect(card(e.page, "echo two")).toHaveCount(0, { timeout: UI_MS });

  // 2. Recreate the worktree of a card whose test waits: allowed, and the test keeps waiting.
  rmSync(wt!.path, { recursive: true, force: true });
  const recreated = await rawRpc(e.page, "RecreateWorktree", { cardId: one.id });
  expect(recreated.ok, "recreate under a waiting test").toBe(true);
  expect((await cardDetail(e.page, one.id)).worktree?.state).toBe("active");
  expect((await runsOf(e, one.id))[0]).toBe("test:queued");
  await screenshot(e.page, "board-test-card-not-trapped", "queued-after-delete-and-recreate");

  // 3. A restart: the waiting test is interrupted; the card offers "Run tests again", not Resume.
  await closeP13(tr, e);
  expect(setCardWorktreeState(e.dataDir, one.id, "removal-failed")).toBe(1);
  e = await relaunchP13(tr, e);
  await expect(card(e.page, "echo one")).toHaveAttribute("data-badge", "interrupted", { timeout: UI_MS });
  await expect(card(e.page, "echo one").getByTestId("card-resume")).toHaveCount(0);
  const again = card(e.page, "echo one").getByTestId("card-run-tests");
  await expect(again).toHaveText(RUN_TESTS_AGAIN);
  await screenshot(e.page, "board-test-card-not-trapped", "interrupted-run-tests-again");
  // Ruling K-R4: the same undo window as a move into Test. Undo cancels it and the card is
  // interrupted again, in place.
  await again.click();
  const againToast = startToast(e.page, "echo one");
  await expect(againToast).toContainText(testingToast("echo one"), { timeout: UI_MS });
  await expect(card(e.page, "echo one").getByTestId("card-badge")).toHaveText("Testing…");
  expect((await runsOf(e, one.id))[0]).toBe("test:pending");
  await againToast.getByTestId("start-toast-undo").click();
  await expect(card(e.page, "echo one")).toHaveAttribute("data-badge", "interrupted", { timeout: UI_MS });
  expect((await runsOf(e, one.id)).slice(0, 2)).toEqual(["test:cancelled", "test:interrupted"]);
  await expect(card(e.page, "echo one")).toHaveAttribute("data-column", "test");
  // Again, past the window: the test waits.
  await card(e.page, "echo one").getByTestId("card-run-tests").click();
  await sleep(PAST_WINDOW_MS);
  await expect(card(e.page, "echo one")).toHaveAttribute("data-badge", "queued", { timeout: UI_MS });
  const requeued = await runsOf(e, one.id);
  expect(requeued.slice(0, 3)).toEqual(["test:queued", "test:cancelled", "test:interrupted"]);

  // 4. A removal that fails (git refuses a dirty tree without force) leaves the test waiting.
  writeFileSync(join(wt!.path, "scratch.txt"), "untracked\n");
  const refused = await rawRpc(e.page, "RemoveWorktree", { cardId: one.id, force: false, deleteBranch: false });
  expect(refused.ok, "a refused removal is a result, not an error").toBe(true);
  expect((refused.ok ? refused.value : {}) as { removed?: boolean; refused?: string | null }).toMatchObject({ removed: false, refused: "dirty" });
  expect((await runsOf(e, one.id))[0], "a refused removal keeps the test").toBe("test:queued");

  // 5. The removal (a removal-failed retry is allowed from any column) that happens: then the
  // waiting test is cancelled, since its tree is gone.
  const removed = await rawRpc(e.page, "RemoveWorktree", { cardId: one.id, force: true, deleteBranch: false });
  expect(removed.ok, "worktree removal under a waiting test").toBe(true);
  expect((removed.ok ? removed.value : {}) as { removed?: boolean }).toMatchObject({ removed: true });
  expect((await runsOf(e, one.id))[0]).toBe("test:cancelled");
  const d = await diag(e.page);
  expect({ pending: d.board.pending, queued: d.board.queued, running: d.board.running }).toEqual({ pending: 0, queued: 0, running: 0 });
  await screenshot(e.page, "board-test-card-not-trapped", "worktree-removed");
  evidence("board-test-card-not-trapped", {
    deleteWaitingTest: "ok",
    recreateWaitingTest: { ok: true, testStill: "queued" },
    afterRestart: { badge: "interrupted", resume: 0, runTestsAgain: 1, undoRestores: "interrupted", requeued: requeued.slice(0, 3) },
    refusedRemoval: { refused: "dirty", test: "queued" },
    removeWaitingTest: { removed: true, test: "cancelled" },
  });
});

test("board-test-column-agent-paths", async () => {
  test.setTimeout(TEST_MS * 2);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  expect((await rawRpc(e.page, "SetBoardSettings", { maxRunning: 1 })).ok).toBe(true);
  const running = e.page.getByTestId("board-running");
  const alpha = await rpcCard(e.page, e.projectId, "hang alpha");
  const beta = await rpcCard(e.page, e.projectId, "hang beta");
  await expect(card(e.page, "hang beta")).toBeVisible({ timeout: UI_MS });

  // 1. An agent runs alpha (the one slot).
  await rpcMove(e.page, alpha.id, "in_progress", 0);
  await expect(card(e.page, "hang alpha")).toHaveAttribute("data-badge", "running", { timeout: START_UNDO_MS + START_SLACK_MS });
  await expect(running).toHaveText("Running 1 of 1");

  // 2. Into Test with the stop confirm: the agent run is stopped, a test run is requested.
  await dragCard(e.page, "hang alpha", "test", 0);
  await expect(e.page.getByTestId("confirm-dialog")).toBeVisible({ timeout: UI_MS });
  await e.page.getByTestId("confirm-dialog-confirm").click();
  await waitColumn(e.page, "hang alpha", "test");
  await expect(startToast(e.page, "hang alpha")).toContainText(testingToast("hang alpha"), { timeout: UI_MS });
  const intoTest = await runsOf(e, alpha.id);
  expect(intoTest.slice(0, 2)).toEqual(["test:pending", "first:stopped"]);
  await expect(running).toHaveText("Running 0 of 1", { timeout: UI_MS });
  await sleep(PAST_WINDOW_MS);
  expect((await runsOf(e, alpha.id))[0]).toBe("test:queued");
  await screenshot(e.page, "board-test-column-agent-paths", "alpha-waits-in-test");

  // 3. While alpha's test waits, beta takes the only slot at once: a waiting test holds none.
  await rpcMove(e.page, beta.id, "in_progress", 0);
  await expect(card(e.page, "hang beta")).toHaveAttribute("data-badge", "running", { timeout: START_UNDO_MS + START_SLACK_MS });
  await expect(running).toHaveText("Running 1 of 1");
  await rpcMove(e.page, beta.id, "review", 0, true);
  await expect(running).toHaveText("Running 0 of 1", { timeout: UI_MS });

  // 4. Back into In progress: the test is cancelled and a `continue` run starts on alpha. Its
  // prompt ("Continue the task.") is the scripted agent's echo, so it completes into Review.
  await dragCard(e.page, "hang alpha", "in_progress", 0);
  await waitColumn(e.page, "hang alpha", "in_progress");
  await expect(e.page.getByTestId("start-toast").filter({ hasText: "Starting “hang alpha”" })).toBeVisible({ timeout: UI_MS });
  await expect.poll(async () => (await runsOf(e, alpha.id))[0], { timeout: START_UNDO_MS + START_SLACK_MS }).toBe("continue:completed");
  await waitColumn(e.page, "hang alpha", "review");
  const back = await runsOf(e, alpha.id);
  expect(back.slice(0, 3)).toEqual(["continue:completed", "test:cancelled", "first:stopped"]);
  await screenshot(e.page, "board-test-column-agent-paths", "alpha-back-in-progress");

  // Baseline: nothing pending, queued or running.
  await expect(running).toHaveText("Running 0 of 1", { timeout: UI_MS });
  await expect
    .poll(async () => {
      const d = await diag(e.page);
      return [d.board.pending, d.board.queued, d.board.running];
    }, { timeout: UI_MS })
    .toEqual([0, 0, 0]);
  evidence("board-test-column-agent-paths", {
    maxRunning: 1,
    intoTest: intoTest.slice(0, 2),
    betaStartedWhileTestWaited: true,
    backInProgress: back.slice(0, 3),
  });
});

test("board-test-waits-without-login-badge", async () => {
  test.setTimeout(TEST_MS);
  // Phase 9's fixtures: `auth-failed` fails its turn with account-login-required.
  const e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: P9_FIXTURES });
  await setWindowSize(e, WINDOW_WIDE);
  const failing = await rpcCard(e.page, e.projectId, "auth-failed probe");
  const waiting = await rpcCard(e.page, e.projectId, "echo waits");
  // The card's account (the default one) now needs login.
  await rpcMove(e.page, failing.id, "in_progress", 0);
  await expect(card(e.page, "auth-failed probe").getByTestId("card-account-badge")).toBeVisible({
    timeout: START_UNDO_MS + START_SLACK_MS,
  });
  // A test of a card on that account waits for the suite, not for a login (review M1).
  await rpcMove(e.page, waiting.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  await expect(card(e.page, "echo waits")).toHaveAttribute("data-badge", "queued", { timeout: UI_MS });
  await expect(card(e.page, "echo waits").getByTestId("card-waiting-for")).toHaveCount(0);
  expect((await cardDetail(e.page, waiting.id)).card).toMatchObject({ waitingFor: null });
  await screenshot(e.page, "board-test-waits-without-login-badge", "test-waits");
  evidence("board-test-waits-without-login-badge", { accountNeedsLogin: true, testBadge: "queued", waitingFor: null });
});
