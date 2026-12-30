// Phase 13 (kanban Test (e2e) column), Task 1: the sixth column, the migration that adds it, and
// the owner's move into it (drag, move menu, Undo), behind the same undo window as a move into In
// progress. Since Task 2 the test then runs (phase-13-test-runs.spec.ts): here a project without
// an e2e setup ends at `test-error` before any agent turn, and a test waits ("Waiting for another
// test run") only behind another test run of its project (a `hang` holder). Each test
// runs the app on a fresh scratch home and data dir with the scripted agent (no live Claude), the
// window hidden. Evidence holds column ids, labels, widths, counts and run kinds/states only.
import { expect, test } from "@playwright/test";
import { closeBoardSettings, openBoardSettings } from "./helpers/board-settings";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { announcements, cardDetail, card, cardsIn, column, diag, dragCard, handleOf, readyBoard, recordAnnouncements, rpcCard, rpcMove, setResumeAfterRestart, startToast } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { P9_FIXTURES_DIR as P9_FIXTURES } from "./helpers/phase9";
import { search } from "./helpers/phase10";
import {
  closeP13,
  COPY_SET_UP_E2E,
  COPY_WAITING_TEST,
  HEAD_MIGRATION_ID,
  setupP13E2e,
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
/**
 * The triggers on `cards` at head, by name: the search triggers (0010), which a rebuild of the
 * table must keep, and the transition triggers (0058_card_metrics), which the downgrade drops and
 * the re-run of 0058 at boot makes again.
 */
const CARD_TRIGGERS = [
  "cards_search_ad",
  "cards_search_ai",
  "cards_search_au",
  "cards_transitions_ai",
  "cards_transitions_attention",
  "cards_transitions_column",
  "cards_transitions_merge",
  "cards_transitions_owner",
  "worktree_slots_release_on_card_delete",
];
/** The board header's quiet meta (unslop audit item 5). */
const RUNNING_META = "Running 0 of 3";
/** Final review A-M1: the board's log when @dnd-kit's Accessibility plugin is not found. */
const A11Y_PLUGIN_MISSING = "Accessibility plugin was not found";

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
  // The max stepper is in Board settings › General (the board's `…` menu is gone, 2026-12-19).
  await openBoardSettings(e.page, "general");
  await expect(e.page.getByTestId("board-settings")).toBeVisible({ timeout: UI_MS });
  const header = await e.page.evaluate(() => {
    const style = (id: string) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      if (el === null) return null;
      const s = getComputedStyle(el);
      return { font: s.fontFamily, border: s.borderTopWidth, borderStyle: s.borderTopStyle, background: s.backgroundColor };
    };
    return { running: style("board-running"), settings: style("board-settings"), mode: style("card-mode-chip") };
  });
  expect(header.running?.font ?? "", "the running meta is mono").toMatch(/mono|Menlo|SF Mono|monospace/i);
  expect(header.settings?.borderStyle === "none" || header.settings?.border === "0px", "the max stepper has no outline").toBe(true);
  expect(header.mode?.font ?? "", "the mode tag is mono").toMatch(/mono|Menlo|SF Mono|monospace/i);
  expect(header.mode?.borderStyle === "none" || header.mode?.border === "0px", "the mode tag is not boxed").toBe(true);
  await closeBoardSettings(e.page);
  await expect(e.page.getByTestId("board-settings")).toHaveCount(0);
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
    // Columns hold their minimum and the strip scrolls sideways instead of squeezing them
    // (owner's call: wider columns over six fitting at 1440 px).
    expect(overflow, `the strip scrolls at ${size.width} px`).toBeGreaterThan(0);
    sizes[name] = { overflow, widths: facts.map((f) => Math.round(f.width)) };
    await screenshot(e.page, "board-six-columns", name);
    if (name === "window-min") {
      await column(e.page, "merge").scrollIntoViewIfNeeded();
      await expect(column(e.page, "merge")).toBeInViewport();
      await screenshot(e.page, "board-six-columns", "window-min-scrolled");
    }
  }

  // Final review A-M1: the board's own announcer replaced @dnd-kit's Accessibility plugin (found
  // by its source); were it not found, the board logs it. A board mounted afresh logs nothing.
  const logged: string[] = [];
  e.page.on("console", (msg) => {
    if (msg.type() === "error" && msg.text().includes(A11Y_PLUGIN_MISSING)) logged.push(msg.text());
  });
  await setWindowSize(e, WINDOW_WIDE);
  await e.page.keyboard.press("Meta+KeyW");
  await expect(e.page.getByTestId("board-panel")).toHaveCount(0, { timeout: UI_MS });
  await e.page.keyboard.press("Meta+KeyB");
  await expect(card(e.page, "ask card")).toBeVisible({ timeout: UI_MS });
  await dragCard(e.page, "ask card", "review", 0);
  await waitColumn(e.page, "ask card", "review");
  expect(logged).toEqual([]);
  evidence("board-six-columns", {
    columns: [...COLUMNS],
    labels: COLUMNS.map((c) => COLUMN_LABELS[c]),
    running: RUNNING_META,
    sizes,
    accessibilityPluginReplaced: true,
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

  // Boots: no refusal, the board shows every column (Merge too) with every card where it was.
  e = await relaunchP13(tr, e);
  const board = readyBoard(e.page, e.projectId);
  await expect(board).toBeVisible({ timeout: UI_MS });
  const facts = await columnFacts(board);
  expect(facts.map((f) => f.id)).toEqual([...COLUMNS]);
  for (const [col, title] of Object.entries(placed)) expect(await cardsIn(e.page, col)).toEqual([title]);
  await expect(column(e.page, "test"), "Verify shows the test stage: no column of its own").toHaveCount(0);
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
  expect(after.maxMigration).toBeGreaterThanOrEqual(TEST_COLUMN_MIGRATION_ID);
  expect(after.maxMigration).toBe(HEAD_MIGRATION_ID);
  expect(after.cardsAllowTest).toBe(true);
  expect(after.cardsAllowTestAttention).toBe(true);
  expect(after.cardTriggers).toEqual(CARD_TRIGGERS);
  expect(after.foreignKeyViolations).toBe(0);
  expect(after.cards).toBe(5);
  // The seeded run and the move into Test's own `test` run.
  expect(after.cardRuns).toBe(2);
  evidence("board-migration-applies", { downgrade: down, before, after });
});

/** The card menu's "Run e2e tests": Verify's step from review to the e2e tests. */
async function runE2eFromMenu(page: import("@playwright/test").Page, title: string): Promise<void> {
  await card(page, title).getByTestId("card-menu-button").click();
  await page.getByTestId("card-menu-run-e2e").click();
}

test("board-move-into-test", async () => {
  test.setTimeout(TEST_MS);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await rpcCard(e.page, e.projectId, "e2e card");
  await rpcMove(e.page, await idOf(e.page, "e2e card"), "review", 0);
  await waitColumn(e.page, "e2e card", "review");
  await sleep(PAST_WINDOW_MS);
  await expect(card(e.page, "e2e card")).toBeVisible({ timeout: UI_MS });
  const id = await idOf(e.page, "e2e card");

  // 1. "Run e2e tests" in the card's menu: a start toast with Undo; Undo puts the card back in review.
  await runE2eFromMenu(e.page, "e2e card");
  await waitColumn(e.page, "e2e card", "test");
  const toast = startToast(e.page, "e2e card");
  await expect(toast).toBeVisible({ timeout: UI_MS });
  // Ruling K-R1: its own copy, never an agent's "Starting"; the card says Testing… in the window.
  await expect(toast).toContainText(testingToast("e2e card"));
  await expect(card(e.page, "e2e card").getByTestId("card-badge")).toHaveText("Testing…");
  // The card's state is the run-state lamp with muted text (unslop item 6).
  await expect(card(e.page, "e2e card").getByTestId("card-badge").locator("[data-run-lamp]")).toHaveCount(1);
  await screenshot(e.page, "board-move-into-test", "asked");
  await toast.getByTestId("start-toast-undo").click();
  await waitColumn(e.page, "e2e card", "review");
  await expect(startToast(e.page)).toHaveCount(0, { timeout: UI_MS });
  await screenshot(e.page, "board-move-into-test", "toast-undone");

  // 2. Asked again; the card's own Undo puts it back.
  await runE2eFromMenu(e.page, "e2e card");
  await waitColumn(e.page, "e2e card", "test");
  await card(e.page, "e2e card").getByTestId("board-card-undo").click();
  await waitColumn(e.page, "e2e card", "review");
  await screenshot(e.page, "board-move-into-test", "menu-undone");

  // 3. Past the window the test runs: this project has no e2e setup, so it ends `test-error` with
  // the set-up copy, the card stays in Test, and no agent turn starts (no thread). Moving it out
  // clears the error.
  await runE2eFromMenu(e.page, "e2e card");
  await waitColumn(e.page, "e2e card", "test");
  await sleep(PAST_WINDOW_MS);
  await waitColumn(e.page, "e2e card", "test");
  await expect(card(e.page, "e2e card")).toHaveAttribute("data-badge", "test-error", { timeout: UI_MS });
  const kept = await cardDetail(e.page, id);
  expect(kept.card.threadId, "no agent run started").toBeNull();
  expect(kept.lastError).toBe(COPY_SET_UP_E2E);
  expect(kept.runs.map((r) => [r.kind, r.state])).toEqual([
    ["test", "failed"],
    ["test", "cancelled"],
    ["test", "cancelled"],
  ]);
  await screenshot(e.page, "board-move-into-test", "past-window");
  await rpcMove(e.page, id, "review", 0);
  await waitColumn(e.page, "e2e card", "review");
  const out = await cardDetail(e.page, id);
  expect(out.runs[0]?.state, "nothing was left to cancel").toBe("failed");
  expect(out.card.badge, "moving out clears the test error").toBeNull();
  const d = await diag(e.page);
  expect({ pending: d.board.pending, queued: d.board.queued, running: d.board.running }).toEqual({ pending: 0, queued: 0, running: 0 });
  evidence("board-move-into-test", {
    toastUndo: "review",
    cardUndo: "review",
    pastWindow: { column: "test", runs: kept.runs.map((r) => [r.kind, r.state]), threadId: null, lastError: kept.lastError },
    movedOut: { column: "review", lastRun: out.runs[0]?.state },
  });
});

/** A run's kind and state, newest first, as `GetCard` lists them. */
const runsOf = async (e: { page: import("@playwright/test").Page }, id: string): Promise<string[]> =>
  (await cardDetail(e.page, id)).runs.map((r) => `${r.kind}:${r.state}`);
/** A scripted `hang` turn starts within the undo window plus this. */
const START_SLACK_MS = 10_000;
/** How long the server holds a removal `removing` before its delete (AFTERMATH_TEST_REMOVE_HOLD_MS); under rawRpc's 5 s reply limit. */
const REMOVE_HOLD_MS = 3_000;
/** After the holder leaves Test, a promotion would have claimed the waiting test within this. */
const SLOT_FREED_MS = 1_000;

test("board-test-card-not-trapped", async () => {
  test.setTimeout(TEST_MS * 3);
  // The fixture e2e project; a removal is held open `REMOVE_HOLD_MS` before its delete (step 5).
  let e = await setupP13E2e(tr, { AFTERMATH_TEST_REMOVE_HOLD_MS: String(REMOVE_HOLD_MS) });
  await setWindowSize(e, WINDOW_WIDE);
  // One test slot (the default is 3): a second test run waits behind the first.
  expect((await rawRpc(e.page, "SetBoardSettings", { maxTestRuns: 1 })).ok).toBe(true);
  // "echo one" gets a worktree from one agent run (it ends in Review); "echo two" never runs.
  const one = await rpcCard(e.page, e.projectId, "echo one");
  const two = await rpcCard(e.page, e.projectId, "echo two");
  const holder = await rpcCard(e.page, e.projectId, "hang holder");
  await rpcMove(e.page, one.id, "in_progress", 0);
  await waitColumn(e.page, "echo one", "review", START_UNDO_MS + START_SLACK_MS);
  const wt = (await cardDetail(e.page, one.id)).worktree;
  expect(wt?.state).toBe("active");
  // The holder's test-writing turn never ends: its test run holds the project, so the others wait.
  await rpcMove(e.page, holder.id, "test", 0);
  await expect(card(e.page, "hang holder")).toHaveAttribute("data-badge", "running", { timeout: PAST_WINDOW_MS + UI_MS });
  for (const c of [one, two]) await rpcMove(e.page, c.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  expect(await runsOf(e, two.id)).toEqual(["test:queued"]);
  await expect(card(e.page, "echo one")).toHaveAttribute("data-badge", "queued");
  await expect(card(e.page, "echo one").getByTestId("card-waiting-for")).toHaveText(COPY_WAITING_TEST);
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
  // (C1 §5: with "resume after restart" off; on, boot would requeue both tests.)
  await closeP13(tr, e);
  expect(setCardWorktreeState(e.dataDir, one.id, "removal-failed")).toBe(1);
  setResumeAfterRestart(e.dataDir, false);
  e = await relaunchP13(tr, e);
  await expect(card(e.page, "echo one")).toHaveAttribute("data-badge", "interrupted", { timeout: UI_MS });
  await expect(card(e.page, "echo one").getByTestId("card-resume")).toHaveCount(0);
  // The holder was interrupted too: it runs its tests again and holds the project once more.
  await expect(card(e.page, "hang holder")).toHaveAttribute("data-badge", "interrupted", { timeout: UI_MS });
  await card(e.page, "hang holder").getByTestId("card-run-tests").click();
  await expect(card(e.page, "hang holder")).toHaveAttribute("data-badge", "running", { timeout: PAST_WINDOW_MS + UI_MS });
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

  // 5. The removal (a removal-failed retry is allowed from any column) that happens. Ruling K-R5:
  // while git holds the tree `removing`, the holder leaves Test, so the project's test slot is
  // free: the waiting test must still not start on a tree being removed. Once the tree is gone
  // the waiting test is cancelled.
  const removing = rawRpc(e.page, "RemoveWorktree", { cardId: one.id, force: true, deleteBranch: false });
  await expect.poll(async () => (await cardDetail(e.page, one.id)).worktree?.state, { timeout: UI_MS }).toBe("removing");
  await rpcMove(e.page, holder.id, "review", 0, true);
  await waitColumn(e.page, "hang holder", "review");
  await sleep(SLOT_FREED_MS);
  const duringRemoval = await runsOf(e, one.id);
  expect(duringRemoval[0], "no test starts on a tree being removed").toBe("test:queued");
  const removed = await removing;
  expect(removed.ok, "worktree removal under a waiting test").toBe(true);
  expect((removed.ok ? removed.value : {}) as { removed?: boolean }).toMatchObject({ removed: true });
  const afterRemoval = await runsOf(e, one.id);
  expect(afterRemoval[0]).toBe("test:cancelled");
  expect(afterRemoval.filter((r) => r === "test:failed" || r === "test:running"), "the test never ran").toEqual([]);
  await expect
    .poll(async () => {
      const d = await diag(e.page);
      return [d.board.pending, d.board.queued, d.board.running];
    }, { timeout: UI_MS })
    .toEqual([0, 0, 0]);
  await screenshot(e.page, "board-test-card-not-trapped", "worktree-removed");
  evidence("board-test-card-not-trapped", {
    deleteWaitingTest: "ok",
    recreateWaitingTest: { ok: true, testStill: "queued" },
    afterRestart: { badge: "interrupted", resume: 0, runTestsAgain: 1, undoRestores: "interrupted", requeued: requeued.slice(0, 3) },
    refusedRemoval: { refused: "dirty", test: "queued" },
    holderLeftDuringRemoval: { test: duringRemoval[0] },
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
  await dragCard(e.page, "hang alpha", "review", 0);
  await expect(e.page.getByTestId("confirm-dialog")).toBeVisible({ timeout: UI_MS });
  await e.page.getByTestId("confirm-dialog-confirm").click();
  await waitColumn(e.page, "hang alpha", "review");
  await runE2eFromMenu(e.page, "hang alpha");
  await waitColumn(e.page, "hang alpha", "test");
  await expect(startToast(e.page, "hang alpha")).toContainText(testingToast("hang alpha"), { timeout: UI_MS });
  await screenshot(e.page, "board-test-column-agent-paths", "alpha-toast-pending");
  const intoTest = await runsOf(e, alpha.id);
  expect(intoTest.slice(0, 2)).toEqual(["test:pending", "first:stopped"]);
  await expect(running).toHaveText("Running 0 of 1", { timeout: UI_MS });
  // The owner's own start: past the window the draining bar and the seconds go; the toast
  // lingers with Undo, which the server now refuses: the verb stands alone, "Already started".
  const alphaToast = startToast(e.page, "hang alpha");
  await expect(alphaToast.getByTestId("start-toast-bar")).toHaveCount(0, { timeout: START_UNDO_MS + UI_MS });
  await expect(alphaToast.getByTestId("start-toast-undo")).toHaveText("Undo");
  await screenshot(e.page, "board-test-column-agent-paths", "alpha-toast-window-closed");
  await alphaToast.getByTestId("start-toast-undo").click();
  const lateToast = e.page.locator('[data-testid="start-toast"][data-phase="expired"]');
  await expect(lateToast.getByTestId("start-toast-text")).toHaveText("Already started", { timeout: UI_MS });
  await expect(lateToast.getByTestId("start-toast-undo")).toHaveCount(0);
  await screenshot(e.page, "board-test-column-agent-paths", "alpha-toast-expired");
  // Past the window the test runs: no e2e setup here, so `test-error` before any agent turn.
  await sleep(PAST_WINDOW_MS);
  await expect(card(e.page, "hang alpha")).toHaveAttribute("data-badge", "test-error", { timeout: UI_MS });
  expect((await runsOf(e, alpha.id))[0]).toBe("test:failed");
  await screenshot(e.page, "board-test-column-agent-paths", "alpha-test-error");

  // 3. Beta takes the only slot at once: a test that ended before its agent phase holds none.
  await rpcMove(e.page, beta.id, "in_progress", 0);
  await expect(card(e.page, "hang beta")).toHaveAttribute("data-badge", "running", { timeout: START_UNDO_MS + START_SLACK_MS });
  await expect(running).toHaveText("Running 1 of 1");
  await rpcMove(e.page, beta.id, "review", 0, true);
  await expect(running).toHaveText("Running 0 of 1", { timeout: UI_MS });

  // 4. Back into In progress: a `continue` run starts on alpha. Its prompt ("Continue the
  // task.") is the scripted agent's echo, so it completes into Review.
  await dragCard(e.page, "hang alpha", "in_progress", 0);
  await waitColumn(e.page, "hang alpha", "in_progress");
  await expect(e.page.getByTestId("start-toast").filter({ hasText: "Starting “hang alpha”" })).toBeVisible({ timeout: UI_MS });
  await expect.poll(async () => (await runsOf(e, alpha.id))[0], { timeout: START_UNDO_MS + START_SLACK_MS }).toBe("continue:completed");
  await waitColumn(e.page, "hang alpha", "review");
  const back = await runsOf(e, alpha.id);
  expect(back.slice(0, 3)).toEqual(["continue:completed", "test:failed", "first:stopped"]);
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
    alphaTest: "test:failed (no e2e setup)",
    betaStartedAfterTestError: true,
    backInProgress: back.slice(0, 3),
  });
});

test("board-test-waits-without-login-badge", async () => {
  test.setTimeout(TEST_MS);
  // Phase 9's fixtures (`auth-failed` fails its turn with account-login-required, `hang` never
  // ends), on the fixture e2e project.
  const e = await setupP13E2e(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: P9_FIXTURES });
  await setWindowSize(e, WINDOW_WIDE);
  // One test slot (the default is 3): a second test run waits behind the first.
  expect((await rawRpc(e.page, "SetBoardSettings", { maxTestRuns: 1 })).ok).toBe(true);
  const holder = await rpcCard(e.page, e.projectId, "hang holder");
  const failing = await rpcCard(e.page, e.projectId, "auth-failed probe");
  const waiting = await rpcCard(e.page, e.projectId, "echo waits");
  // A test run holds the project.
  await rpcMove(e.page, holder.id, "test", 0);
  await expect(card(e.page, "hang holder")).toHaveAttribute("data-badge", "running", { timeout: PAST_WINDOW_MS + UI_MS });
  // The card's account (the default one) now needs login.
  await rpcMove(e.page, failing.id, "in_progress", 0);
  await expect(card(e.page, "auth-failed probe").getByTestId("card-account-badge")).toBeVisible({
    timeout: START_UNDO_MS + START_SLACK_MS,
  });
  // A test of a card on that account waits for the other test run, never for a login (review M1).
  await rpcMove(e.page, waiting.id, "test", 0);
  await sleep(PAST_WINDOW_MS);
  await expect(card(e.page, "echo waits")).toHaveAttribute("data-badge", "queued", { timeout: UI_MS });
  await expect(card(e.page, "echo waits").locator('[data-testid="card-waiting-for"][data-kind="account-login"]')).toHaveCount(0);
  await expect(card(e.page, "echo waits").getByTestId("card-waiting-for")).toHaveText(COPY_WAITING_TEST);
  expect((await cardDetail(e.page, waiting.id)).card).toMatchObject({ waitingFor: "test-run" });
  await screenshot(e.page, "board-test-waits-without-login-badge", "test-waits");
  evidence("board-test-waits-without-login-badge", { accountNeedsLogin: true, testBadge: "queued", waitingFor: "test-run" });
});

test("board-keyboard-drag-long-column", async () => {
  // Task 5 round 2, concern 3: only cards near their column's view accept a dragged card. A
  // keyboard drag 60 steps down a 200-card column (far past that margin) must still land exactly
  // 60 places down, with the live region announcing every step, and come back up 60.
  const CARDS = 200;
  const STEPS = 60;
  /** Above the live region's 500 ms debounce of move announcements: every step is said. */
  const STEP_GAP_MS = 650;
  test.setTimeout(TEST_MS * 3);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const title = (i: number) => `Long ${String(i).padStart(3, "0")}`;
  // CreateCard puts a card on top: bottom-up, so the column reads Long 000 … Long 199.
  for (let i = CARDS - 1; i >= 0; i--) await rpcCard(e.page, e.projectId, title(i));
  await expect(column(e.page, "todo").getByTestId("board-card")).toHaveCount(CARDS, { timeout: UI_MS });
  expect((await cardsIn(e.page, "todo")).slice(0, 3)).toEqual([title(0), title(1), title(2)]);
  await recordAnnouncements(e.page);
  const moving = title(0);
  const id = await idOf(e.page, moving);

  const drag = async (key: "ArrowDown" | "ArrowUp"): Promise<number[]> => {
    const before = (await announcements(e.page)).length;
    await handleOf(e.page, moving).focus();
    await e.page.keyboard.press("Space");
    for (let i = 0; i < STEPS; i++) {
      await sleep(STEP_GAP_MS);
      await e.page.keyboard.press(key);
    }
    await sleep(STEP_GAP_MS);
    await e.page.keyboard.press("Space");
    const said = (await announcements(e.page)).slice(before);
    return said.flatMap((s) => {
      const m = /“Long 000” will go to To do, position (\d+) of 200\./.exec(s);
      return m === null ? [] : [Number(m[1])];
    });
  };

  // Down 60: positions 2…61 announced in order, the card lands at index 60.
  const down = await drag("ArrowDown");
  expect(down).toEqual(Array.from({ length: STEPS }, (_, i) => i + 2));
  await expect.poll(async () => (await cardsIn(e.page, "todo")).indexOf(moving), { timeout: UI_MS }).toBe(STEPS);
  const said = await announcements(e.page);
  expect(said.some((s) => s.startsWith(`Dropped “${moving}” in To do, position ${STEPS + 1} of ${CARDS}`)), JSON.stringify(said.slice(-3))).toBe(true);
  expect((await cardDetail(e.page, id)).card.column).toBe("todo");
  await screenshot(e.page, "board-keyboard-drag-long-column", "down-60");

  // Up 60: positions 60…1 announced in order, back on top.
  await sleep(STEP_GAP_MS);
  const up = await drag("ArrowUp");
  expect(up).toEqual(Array.from({ length: STEPS }, (_, i) => STEPS - i));
  await expect.poll(async () => (await cardsIn(e.page, "todo")).indexOf(moving), { timeout: UI_MS }).toBe(0);
  expect((await cardsIn(e.page, "todo")).slice(0, 3)).toEqual([title(0), title(1), title(2)]);
  await screenshot(e.page, "board-keyboard-drag-long-column", "up-60");
  evidence("board-keyboard-drag-long-column", { cards: CARDS, steps: STEPS, downAnnounced: down.length, upAnnounced: up.length, landedDown: STEPS, landedUp: 0 });
});

// Verify shows two engine stages. A drag must never move a card between them (that starts a review
// or a test run): a new card dropped on a card in test still enters at review, and a reorder keeps
// each card's stage. The step between them is only in the card's menu.
test("board-verify-drag-keeps-stage", async () => {
  test.setTimeout(TEST_MS * 2);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const tested = await rpcCard(e.page, e.projectId, "in test");
  await rpcMove(e.page, tested.id, "test", 0);
  await expect(card(e.page, "in test")).toHaveAttribute("data-badge", "test-error", { timeout: PAST_WINDOW_MS + UI_MS });
  const testRuns = await runsOf(e, tested.id);

  // A new card, dropped on the only card in Verify, which is in test: review, above it.
  const fresh = await rpcCard(e.page, e.projectId, "new work");
  await expect(card(e.page, "new work")).toBeVisible({ timeout: UI_MS });
  await dragCard(e.page, "new work", "review", 0);
  await waitColumn(e.page, "new work", "review");
  await expect.poll(() => cardsIn(e.page, "review"), { timeout: UI_MS }).toEqual(["new work", "in test"]);
  await sleep(PAST_WINDOW_MS);
  const freshRuns = await runsOf(e, fresh.id);
  expect(freshRuns.filter((r) => r.startsWith("test:")), "no test run").toEqual([]);
  await screenshot(e.page, "board-verify-drag-keeps-stage", "entered-at-review");

  // By keyboard: the test card up over the review card, and back. Both keep their stage and runs.
  await handleOf(e.page, "in test").focus();
  await e.page.keyboard.press("Space");
  await e.page.keyboard.press("ArrowUp");
  await sleep(300);
  await e.page.keyboard.press("Space");
  await sleep(1_000);
  expect((await cardDetail(e.page, tested.id)).card.column).toBe("test");
  expect(await runsOf(e, tested.id)).toEqual(testRuns);
  expect((await cardDetail(e.page, fresh.id)).card.column).toBe("review");
  expect(await runsOf(e, fresh.id)).toEqual(freshRuns);
  expect(await cardsIn(e.page, "review")).toEqual(["new work", "in test"]);

  // The menu of the test card offers the way back to review.
  await card(e.page, "in test").getByTestId("card-menu-button").click();
  await e.page.getByTestId("card-menu-review-again").click();
  await waitColumn(e.page, "in test", "review");
  evidence("board-verify-drag-keeps-stage", { entered: "review", freshRuns, testRuns });
});
