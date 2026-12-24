// Card sub-chats, Task 4: the engine keeps card threads in the thread tree. A card a chat makes
// gets a thread under that chat; the thread leaves the sidebar (hidden) when its card reaches
// Done, and comes back when it leaves Done. Only Done and a card delete interrupt the thread's
// turn; a hide for a missing parent (an owner's card, a deleted parent chat) never stops a run.
// Review threads are hidden from their insert, under the card thread's parent.
//
// How this can fail (written before the code):
// - the card thread is made with no parent, or the parent is not bumped;
// - Done hides nothing, or leaving Done does not show the thread again;
// - rapid Done / Review / Done moves leave the thread shown (a stale sync wins);
// - an owner card's thread shows in the sidebar;
// - a deleted card's threads stay shown (its review links went with the card first);
// - deleting the parent chat stops the child's run;
// - a review thread is shown, even for a moment, or hangs under the wrong parent.
//
// The Task 4 tests check state at the database and RPC level only. Evidence holds ids, columns
// and states.
//
// Task 6 renders that tree in the sidebar (the `subchat-row-*`, `-tree-*`, `-child-menu`... tests
// below). How it can fail:
// - the child row sits at the top level, or under the wrong parent, or with no status;
// - a hidden thread (Done, an owner's card) still has a row, or a moved-back one does not return;
// - the caret or count stays when the last child leaves;
// - the arrow keys do not move between parent and child, or a fold is not remembered;
// - pinning the parent separates it from its children, or a child shows as pinned;
// - a child row offers Pin, Rename, or a Delete the server refuses (card In progress);
// - deleting the parent strands its card chat (no way back to it from the card).
import { expect, type Locator, type Page, test } from "@playwright/test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { card, cardDetail, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { createThread, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import {
  disposeP13,
  e2eLaunchEnv,
  newP13Tracker,
  p13,
  type P13Env,
  setupP13,
  sleep,
  TEST_RUN_MS,
  UI_MS,
} from "./helpers/phase13";
import { setBoardSettings } from "./helpers/pipeline";
import { openBoardIn } from "./helpers/project";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const here = dirname(fileURLToPath(import.meta.url));
const TOOLS_FIXTURES_DIR = resolve(here, "fixtures/agent/phase-13-tools");
const CHILD_TITLE = "subchat-hang child";
const TURN_MS = 30_000;
const POLL = { intervals: [250] };

/**
 * An unconfirmed `MoveCard` right after a run's turn ended: the turn's end is persisted a moment
 * before the engine lets go of the run, which answers `CardBusy` until then. Retried until accepted
 * (any other refusal still fails the poll).
 */
const moveSettled = async (page: Page, cardId: string, toColumn: string): Promise<void> => {
  await expect
    .poll(
      async () => {
        const exit = await rawRpc(page, "MoveCard", { cardId, toColumn, toIndex: 0 });
        return exit.ok ? "ok" : exit.tag;
      },
      { timeout: TURN_MS, ...POLL },
    )
    .toBe("ok");
};
const DB_FILE = "aftermath.db";
const TERMINALS = ["turn-completed", "turn-failed", "turn-interrupted"];

/** Read-only: rows the RPCs do not show (tree links, hidden flags). */
const readDb = <T>(e: P13Env, sql: string, ...args: (string | number)[]): T[] => {
  const db = new DatabaseSync(join(e.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(sql).all(...args) as T[];
  } finally {
    db.close();
  }
};

type TreeRow = { parent_thread_id: string | null; hidden_at: number | null };
const treeOf = (e: P13Env, threadId: string): TreeRow | undefined =>
  readDb<TreeRow>(e, "SELECT parent_thread_id, hidden_at FROM threads WHERE id = ?", threadId)[0];
const hiddenOf = (e: P13Env, threadId: string) => treeOf(e, threadId)?.hidden_at !== null;
const timesOf = (e: P13Env, threadId: string) =>
  readDb<{ created_at: string; updated_at: string }>(e, "SELECT created_at, updated_at FROM threads WHERE id = ?", threadId)[0]!;

const setup = async (): Promise<P13Env> => {
  const e = await setupP13(tr, e2eLaunchEnv({ AFTERMATH_TEST_SCRIPTED_AGENT: TOOLS_FIXTURES_DIR }));
  await setBoardSettings(e.page, { autoPipeline: false });
  return e;
};

const cardIdByTitle = async (e: P13Env, title: string): Promise<string> => {
  let id: string | undefined;
  await expect
    .poll(
      () => {
        id = readDb<{ id: string }>(e, "SELECT id FROM cards WHERE project_id = ? AND title = ?", e.projectId, title)[0]?.id;
        return id !== undefined;
      },
      { timeout: TURN_MS, ...POLL },
    )
    .toBe(true);
  return id!;
};

const threadOf = async (e: P13Env, cardId: string): Promise<string> => {
  let threadId: string | null = null;
  await expect
    .poll(
      async () => {
        threadId = (await cardDetail(e.page, cardId)).card.threadId;
        return threadId !== null;
      },
      { timeout: TURN_MS, ...POLL },
    )
    .toBe(true);
  return threadId!;
};

/** The thread's newest turn has started and not ended. */
const turnRunning = (e: P13Env, threadId: string) => {
  const events = storedEvents(e.dataDir, threadId);
  const turn = events.at(-1)?.turnId;
  return turn !== undefined && !events.some((ev) => ev.turnId === turn && TERMINALS.includes(ev.type));
};

/** A chat that makes the hang child card; waits for the child's thread and its running turn. */
const makeChild = async (e: P13Env) => {
  const chat = await createThread(e.page, e.projectId, "parent chat");
  const turn = await sendRpc(e.page, chat.id, "subchat-make please");
  await waitTurnEnd(e.dataDir, chat.id, turn, TURN_MS);
  const childId = await cardIdByTitle(e, CHILD_TITLE);
  const childThread = await threadOf(e, childId);
  await expect.poll(() => turnRunning(e, childThread), { timeout: TURN_MS, ...POLL }).toBe(true);
  return { chat, childId, childThread };
};

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("subchat-parent-set", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { chat, childId, childThread } = await makeChild(e);
  expect(treeOf(e, childThread)).toEqual({ parent_thread_id: chat.id, hidden_at: null });
  expect(timesOf(e, chat.id).updated_at >= timesOf(e, childThread).created_at).toBe(true);
  evidence("subchat-parent-set", { childId, parentIsChat: true, hidden: false });
});

test("subchat-hide-on-done-and-back", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { childId, childThread } = await makeChild(e);
  await rpcMove(e.page, childId, "done", 0, true);
  await expect.poll(() => hiddenOf(e, childThread), { timeout: TURN_MS, ...POLL }).toBe(true);
  const end = await waitTurnEnd(e.dataDir, childThread, undefined, TURN_MS);
  expect(end.type).toBe("turn-interrupted");
  await rpcMove(e.page, childId, "review", 0);
  await expect.poll(() => hiddenOf(e, childThread), { timeout: TURN_MS, ...POLL }).toBe(false);
  evidence("subchat-hide-on-done-and-back", { childId, doneHidden: true, turnEnd: end.type, reviewShown: true });
});

test("subchat-rapid-moves", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { childId, childThread } = await makeChild(e);
  await rpcMove(e.page, childId, "done", 0, true);
  await rpcMove(e.page, childId, "review", 0);
  await rpcMove(e.page, childId, "done", 0);
  await expect.poll(() => hiddenOf(e, childThread), { timeout: TURN_MS, ...POLL }).toBe(true);
  for (let i = 0; i < 4; i++) {
    await sleep(250);
    expect(hiddenOf(e, childThread)).toBe(true);
  }
  expect((await cardDetail(e.page, childId)).card.column).toBe("done");
  evidence("subchat-rapid-moves", { childId, column: "done", hidden: true });
});

test("subchat-owner-card-hidden", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const c = await rpcCard(e.page, e.projectId, "echo owner card");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOf(e, c.id);
  await waitTurnEnd(e.dataDir, threadId, undefined, TURN_MS);
  const row = treeOf(e, threadId)!;
  expect(row.parent_thread_id).toBeNull();
  expect(row.hidden_at).not.toBeNull();
  evidence("subchat-owner-card-hidden", { cardId: c.id, parent: null, hidden: true });
});

test("subchat-delete-hides", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { childId, childThread } = await makeChild(e);
  // Into Review (the pipeline is off: no review run), its run stopped; then shown again.
  await rpcMove(e.page, childId, "review", 0, true);
  await waitTurnEnd(e.dataDir, childThread, undefined, TURN_MS);
  await expect.poll(() => hiddenOf(e, childThread), { timeout: TURN_MS, ...POLL }).toBe(false);
  // The stopped run may hold the card briefly: retry until the delete is accepted.
  await expect
    .poll(async () => (await rawRpc(e.page, "DeleteCard", { cardId: childId })).ok, { timeout: TURN_MS, ...POLL })
    .toBe(true);
  const row = treeOf(e, childThread);
  expect(row).toBeDefined();
  expect(row!.hidden_at).not.toBeNull();
  evidence("subchat-delete-hides", { childId, threadKept: true, hidden: true });
});

test("subchat-delete-parent", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { chat, childId, childThread } = await makeChild(e);
  const deleted = await rawRpc(e.page, "DeleteThread", { threadId: chat.id });
  expect(deleted.ok, "DeleteThread").toBe(true);
  const row = treeOf(e, childThread)!;
  expect(row.parent_thread_id).toBeNull();
  expect(row.hidden_at).not.toBeNull();
  await sleep(2_000);
  expect(turnRunning(e, childThread)).toBe(true);
  expect(storedEvents(e.dataDir, childThread).some((ev) => ev.type === "turn-interrupted")).toBe(false);
  expect((await cardDetail(e.page, childId)).card.column).toBe("in_progress");
  evidence("subchat-delete-parent", { childId, parent: null, hidden: true, stillRunning: true });
});

test("subchat-review-thread-hidden", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  await setBoardSettings(e.page, { autoPipeline: true });
  const { chat, childId, childThread } = await makeChild(e);
  // Into Review: the run is stopped and, with the pipeline on, a review run starts after its window.
  await rpcMove(e.page, childId, "review", 0, true);
  let reviewThread: string | null = null;
  await expect
    .poll(
      () => {
        reviewThread =
          readDb<{ thread_id: string | null }>(
            e,
            "SELECT thread_id FROM card_runs WHERE card_id = ? AND kind = 'review' AND thread_id IS NOT NULL",
            childId,
          )[0]?.thread_id ?? null;
        return reviewThread !== null;
      },
      { timeout: TURN_MS, ...POLL },
    )
    .toBe(true);
  const row = treeOf(e, reviewThread!)!;
  expect(row.hidden_at).not.toBeNull();
  const cardParent = treeOf(e, childThread)!.parent_thread_id;
  expect(cardParent).toBe(chat.id);
  expect(row.parent_thread_id).toBe(cardParent);
  evidence("subchat-review-thread-hidden", { childId, hidden: true, parentIsCardParent: true });
});

// ---------------------------------------------------------------- Task 6: the sidebar tree

const rowSel = (threadId: string) => `[data-testid="thread-row"][data-thread-id="${threadId}"]`;
const rowOf = (e: P13Env, threadId: string): Locator => e.page.locator(rowSel(threadId));
const caretOf = (e: P13Env, threadId: string): Locator =>
  e.page.locator(`[data-testid="thread-caret"][data-thread-id="${threadId}"]`);
/** The parent's summary in words ("1 card chat · 1 reviewing"): how many card chats it has. */
const summaryOf = (e: P13Env, threadId: string): Locator => e.page.locator(`#thread-children-${threadId}-summary`);
const menuOf = (e: P13Env, threadId: string): Locator =>
  e.page.locator(`[data-testid="thread-menu"][data-thread-id="${threadId}"]`);
/** The sidebar tree that holds `threadId`'s row. */
const treeWith = (e: P13Env, threadId: string): Locator =>
  e.page.getByTestId("thread-tree").filter({ has: e.page.locator(rowSel(threadId)) });
const treeOrder = (tree: Locator): Promise<(string | null)[]> =>
  tree.locator('[data-testid="thread-row"]').evaluateAll((els) => els.map((el) => el.getAttribute("data-thread-id")));

const openRowMenu = async (e: P13Env, threadId: string): Promise<void> => {
  await rowOf(e, threadId).hover();
  await menuOf(e, threadId).click();
};

/** Opens the parent's children with its caret, unless they are open already. */
const expandParent = async (e: P13Env, parentId: string): Promise<void> => {
  if ((await rowOf(e, parentId).getAttribute("aria-expanded")) === "false") await caretOf(e, parentId).click();
  await expect(rowOf(e, parentId)).toHaveAttribute("aria-expanded", "true");
};

/** The child's chat, opened from its card's drawer on the project's board. */
const openFromCard = async (e: P13Env, childThread: string): Promise<Locator> => {
  await openBoardIn(e.page, e.projectId);
  await card(e.page, CHILD_TITLE).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawer.getByTestId("drawer-open-thread").click();
  const panel = e.page.locator(`[data-testid="chat-panel"][data-thread-id="${childThread}"]`);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  return panel;
};

test("subchat-row-under-parent", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { chat, childId, childThread } = await makeChild(e);
  const child = treeWith(e, chat.id).locator(rowSel(childThread));
  await expect(child).toHaveCount(1, { timeout: TURN_MS });
  await expect(child).toHaveAttribute("aria-level", "2");
  await expect(child).toHaveAttribute("role", "treeitem");
  await expect(child).toHaveAttribute("data-parent-id", chat.id);
  await expect(child).toHaveAttribute("data-child-status", "running", { timeout: TURN_MS });
  await expect(rowOf(e, chat.id)).toHaveAttribute("aria-level", "1");
  await expect(summaryOf(e, chat.id)).toHaveText(/^1 card thread\b/);
  await expect(rowOf(e, chat.id)).toHaveAttribute("aria-expanded", "true");
  await expect(child).toBeVisible();
  // UI v2 audit follow-up (Sidebar.dc.html): a child row is 32 px tall with 10 px corners, as every row.
  expect(await child.evaluate((el) => [Math.round(el.getBoundingClientRect().height), getComputedStyle(el).borderTopLeftRadius])).toEqual([32, "10px"]);
  // A long card title truncates inside the column: the sidebar never grows sideways.
  const wider = await child.evaluate((el) => {
    const title = el.firstElementChild as HTMLElement;
    const before = title.textContent;
    title.textContent = "A very long card title that has to end in an ellipsis ".repeat(4);
    const scroller = el.closest<HTMLElement>('[data-testid="sidebar-scroller"]')!;
    const out = [scroller.scrollWidth - scroller.clientWidth, Math.max(0, Math.round(el.getBoundingClientRect().right - scroller.getBoundingClientRect().right))];
    title.textContent = before;
    return out;
  });
  expect(wider).toEqual([0, 0]);
  await screenshot(e.page, "subchat-row-under-parent", "tree");
  evidence("subchat-row-under-parent", { childId, level: 2, status: "running", count: 1, expanded: true, height: 32 });
});

test("subchat-row-leaves-and-returns", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { chat, childId, childThread } = await makeChild(e);
  await expect(rowOf(e, childThread)).toHaveCount(1, { timeout: TURN_MS });
  await rpcMove(e.page, childId, "done", 0, true);
  await expect(rowOf(e, childThread)).toHaveCount(0, { timeout: TURN_MS });
  await expect(caretOf(e, chat.id)).toHaveCount(0);
  await expect(summaryOf(e, chat.id)).toHaveCount(0);
  await expect(rowOf(e, chat.id)).not.toHaveAttribute("aria-expanded");
  await rpcMove(e.page, childId, "review", 0);
  await expect(rowOf(e, childThread)).toHaveCount(1, { timeout: TURN_MS });
  // The row says what the board card says: its badge, else (the pipeline is off) its column.
  let boardSays = "";
  await expect
    .poll(
      async () => {
        const badge = (await cardDetail(e.page, childId)).card.badge;
        boardSays = badge ?? "review";
        return (await rowOf(e, childThread).getAttribute("data-child-status")) === boardSays;
      },
      { timeout: TURN_MS, ...POLL },
    )
    .toBe(true);
  await expect(rowOf(e, childThread)).toHaveAttribute("data-parent-id", chat.id);
  await expect(summaryOf(e, chat.id)).toHaveText(/^1 card thread\b/);
  evidence("subchat-row-leaves-and-returns", { childId, doneRows: 0, reviewStatus: boardSays });
});

// The row tells the board card's story in the board's words (owner report 2026-12-04: a running
// review showed a hollow "queued" ring, a test error a red dot with no words). How it can fail:
// - a review running on its hidden thread reads as idle or queued on the card chat's row;
// - a failure shows a dot with no words, or words that differ from the board card's badge;
// - the collapsed parent's summary uses other words than the rows.
test("subchat-row-board-words", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setup();
  const { chat, childId, childThread } = await makeChild(e);
  // A second child that ends its turn, then goes to Test (e2e): no e2e setup here, so Test error.
  const turn = await sendRpc(e.page, chat.id, "subchat-testerr please");
  await waitTurnEnd(e.dataDir, chat.id, turn, TURN_MS);
  const errId = await cardIdByTitle(e, "echo testerr child");
  const errThread = await threadOf(e, errId);
  await waitTurnEnd(e.dataDir, errThread, undefined, TURN_MS);
  // The run outlives its turn by a moment (it ends the run and moves the card to Review): a move
  // in between is refused as CardBusy, which a loaded machine hit. Move once the card has left.
  await expect.poll(async () => (await cardDetail(e.page, errId)).card.column, { timeout: TURN_MS, ...POLL }).not.toBe("in_progress");
  await rpcMove(e.page, errId, "test", 0);
  const errRow = rowOf(e, errThread);
  await expect(errRow).toHaveAttribute("data-badge", "test-error", { timeout: TURN_MS });
  await expect(errRow).toHaveAttribute("data-child-status", "test-error");
  await expect(errRow.getByTestId("thread-child-status")).toHaveText("Test error");
  await expect(errRow).toHaveAttribute("title", /\nTest \(e2e\) · Test error\. Run tests again on the board$/);
  await expect(errRow.locator('[data-run-lamp="failed"]')).toHaveCount(1);
  // The hang child into Review with the pipeline on: its review runs (and hangs) on a hidden
  // thread, so the card's own thread is idle; the row still says Reviewing, as the board does.
  await setBoardSettings(e.page, { autoPipeline: true });
  await rpcMove(e.page, childId, "review", 0, true);
  const reviewRow = rowOf(e, childThread);
  await expect(reviewRow).toHaveAttribute("data-badge", "reviewing", { timeout: TURN_MS });
  await expect(reviewRow).toHaveAttribute("data-status", "idle");
  await expect(reviewRow.getByTestId("thread-child-status")).toHaveText("Reviewing");
  await expect(reviewRow.locator('[data-run-lamp="running"]')).toHaveCount(1);
  await expect(reviewRow).toHaveAttribute("title", /\nCode Review · Reviewing$/);
  expect((await cardDetail(e.page, childId)).card.badge).toBe("reviewing");
  expect((await cardDetail(e.page, errId)).card.badge).toBe("test-error");
  const summary = e.page.locator(`#thread-children-${chat.id}-summary`);
  await expect(summary).toHaveText("2 card threads · 1 test error · 1 reviewing");
  await expect(rowOf(e, chat.id)).toHaveAttribute("aria-expanded", "true");
  await screenshot(e.page, "subchat-row-board-words", "reviewing-and-test-error");
  // Folded: the parent's lamp is the failure, its summary the same words.
  await caretOf(e, chat.id).click();
  await expect(rowOf(e, chat.id)).toHaveAttribute("aria-expanded", "false");
  await expect(rowOf(e, chat.id).locator("..").locator('[data-testid="thread-child-running"]')).toHaveAttribute(
    "data-run-lamp",
    "failed",
  );
  await screenshot(e.page, "subchat-row-board-words", "folded");
  // The card states are a stream (2026-12-05): a reload reads them whole from its snapshot, and a
  // later move sends only what changed. Both say the same words as the board.
  await e.page.reload();
  await expect(summary).toHaveText("2 card threads · 1 test error · 1 reviewing", { timeout: TURN_MS });
  if ((await rowOf(e, chat.id).getAttribute("aria-expanded")) === "true") await caretOf(e, chat.id).click();
  await expect(rowOf(e, chat.id)).toHaveAttribute("aria-expanded", "false");
  await expect(rowOf(e, chat.id).locator("..").locator('[data-testid="thread-child-running"]')).toHaveAttribute(
    "data-run-lamp",
    "failed",
  );
  await moveSettled(e.page, errId, "done");
  await expect(summary).toHaveText("1 card chat · 1 reviewing", { timeout: TURN_MS });
  await expect(rowOf(e, chat.id).locator("..").locator('[data-testid="thread-child-running"]')).toHaveAttribute(
    "data-run-lamp",
    "running",
  );
  expect((await cardDetail(e.page, childId)).card.badge).toBe("reviewing");
  evidence("subchat-row-board-words", {
    reviewing: { childId, badge: "reviewing", text: "Reviewing" },
    testError: { childId: errId, badge: "test-error", text: "Test error" },
    summary: "2 card threads · 1 test error · 1 reviewing",
  });
});

test("subchat-owner-card-not-in-sidebar", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const c = await rpcCard(e.page, e.projectId, "echo owner card");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOf(e, c.id);
  expect(await rowOf(e, threadId).count()).toBe(0);
  await waitTurnEnd(e.dataDir, threadId, undefined, TURN_MS);
  for (let i = 0; i < 8; i++) {
    expect(await rowOf(e, threadId).count()).toBe(0);
    await sleep(250);
  }
  evidence("subchat-owner-card-not-in-sidebar", { cardId: c.id, rows: 0 });
});

test("subchat-open-hidden-from-card", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { childId, childThread } = await makeChild(e);
  await rpcMove(e.page, childId, "done", 0, true);
  await expect(rowOf(e, childThread)).toHaveCount(0, { timeout: TURN_MS });
  await openFromCard(e, childThread);
  await expect(rowOf(e, childThread)).toHaveCount(0);
  await screenshot(e.page, "subchat-open-hidden-from-card", "opened");
  evidence("subchat-open-hidden-from-card", { childId, opened: true, sidebarRows: 0 });
});

test("subchat-open-panel-survives-done", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { childId, childThread } = await makeChild(e);
  await rowOf(e, childThread).click({ timeout: UI_MS });
  const panel = e.page.locator(`[data-testid="chat-panel"][data-thread-id="${childThread}"]`);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await rpcMove(e.page, childId, "done", 0, true);
  await expect(rowOf(e, childThread)).toHaveCount(0, { timeout: TURN_MS });
  await sleep(500);
  await expect(panel.getByTestId("composer-input")).toBeVisible();
  evidence("subchat-open-panel-survives-done", { childId, panelKept: true });
});

test("subchat-tree-keys", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { chat, childThread } = await makeChild(e);
  const parent = rowOf(e, chat.id);
  const child = rowOf(e, childThread);
  await expect(child).toBeVisible({ timeout: TURN_MS });
  // One tab stop per tree (roving tabindex).
  await expect(treeWith(e, chat.id).locator('[role="treeitem"][tabindex="0"]')).toHaveCount(1);
  // The parent is open by default while its child runs.
  await expect(parent).toHaveAttribute("aria-expanded", "true");
  await parent.focus();
  // Down walks the shown rows: the child is the next one.
  await e.page.keyboard.press("ArrowDown");
  await expect(child).toBeFocused();
  await expect(child).toHaveAttribute("tabindex", "0");
  await e.page.keyboard.press("ArrowLeft");
  await expect(parent).toBeFocused();
  // Right on an open parent goes into its first child.
  await e.page.keyboard.press("ArrowRight");
  await expect(child).toBeFocused();
  // Down at the tree's end stays there: the Projects accordions are the other tab (owner 2026-12-15).
  await e.page.keyboard.press("ArrowDown");
  await expect(child).toBeFocused();
  // The keys stay inside the Recents tab: it stays chosen, and no Projects row takes the focus.
  await expect(e.page.getByTestId("sidebar-tabs")).toHaveAttribute("data-tab", "recents");
  await expect(e.page.getByTestId("sidebar-tab-panel-projects")).toBeHidden();
  expect(await e.page.evaluate(() => document.activeElement?.closest('[data-testid="sidebar-tab-panel-projects"]') != null)).toBe(false);
  await e.page.keyboard.press("ArrowLeft");
  await expect(parent).toBeFocused();
  await e.page.keyboard.press("ArrowLeft");
  await expect(parent).toHaveAttribute("aria-expanded", "false");
  await expect(child).toBeHidden();
  // The fold is the owner's choice now: it outlasts a reload, though the child still runs.
  await e.page.reload();
  await expect(rowOf(e, chat.id)).toHaveAttribute("aria-expanded", "false", { timeout: UI_MS });
  evidence("subchat-tree-keys", { downFocusesChild: true, rightEntersChild: true, downStaysAtListEnd: true, leftCollapses: true, survivesReload: true });
});

test("subchat-pinned-parent", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { chat, childThread } = await makeChild(e);
  const other = await createThread(e.page, e.projectId, "other chat");
  // The panel's chats in order: a pinned chat moves to Pinned (above the tabs since UI v3, outside
  // the list) with its card chats.
  const tree = e.page.getByTestId("sidebar");
  await expect(tree.locator(rowSel(other.id))).toHaveCount(1, { timeout: UI_MS });
  await openRowMenu(e, chat.id);
  await e.page.getByTestId("thread-menu-pin").click();
  // Recent holds its order while the pointer is on the list (no row jumps under it): move it away.
  await e.page.mouse.move(2, 2);
  await expect.poll(() => treeOrder(tree), { timeout: UI_MS }).toEqual([chat.id, childThread, other.id]);
  // The Pinned section (above Recents) holds the pinned parent with its card chat; the other stays in Recent.
  const pinnedTree = e.page.getByTestId("sidebar-pinned").getByTestId("thread-tree");
  await expect.poll(() => treeOrder(pinnedTree), { timeout: UI_MS }).toEqual([chat.id, childThread]);
  await expect(e.page.locator('[data-testid="thread-tree"][aria-label="Recent"]').locator(rowSel(other.id))).toHaveCount(1);
  await expect(e.page.locator('[data-testid="thread-tree"][aria-label="Recent"]').locator(rowSel(chat.id))).toHaveCount(0);
  await expect(tree.locator('[data-testid="thread-row"][data-pinned="true"]').first()).toHaveAttribute(
    "data-thread-id",
    chat.id,
  );
  await expect(rowOf(e, childThread)).toHaveAttribute("aria-level", "2");
  const pinned = await rawRpc(e.page, "SetThreadPinned", { threadId: childThread, pinned: true });
  expect(pinned.ok, "SetThreadPinned").toBe(true);
  await sleep(500);
  await expect(rowOf(e, childThread)).toHaveAttribute("data-pinned", "false");
  expect(readDb<{ p: string | null }>(e, "SELECT pinned_at AS p FROM threads WHERE id = ?", childThread)[0]?.p).toBeNull();
  expect(await treeOrder(tree)).toEqual([chat.id, childThread, other.id]);
  await screenshot(e.page, "subchat-pinned-parent", "pinned");
  evidence("subchat-pinned-parent", { parentFirst: true, childUnder: true, childPinned: false });
});

test("subchat-child-menu", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { chat, childId, childThread } = await makeChild(e);
  const child = rowOf(e, childThread);
  await expect(child).toBeVisible({ timeout: TURN_MS });
  // In progress: the server would refuse a delete, so there is no menu at all.
  await child.click({ button: "right" });
  await sleep(300);
  await expect(menuOf(e, childThread)).toHaveCount(0);
  await expect(e.page.getByTestId("thread-menu-delete")).toHaveCount(0);
  await expect(e.page.locator('[role="menu"]')).toHaveCount(0);
  // Back to To do (its turn interrupted): Delete, and only Delete.
  await rpcMove(e.page, childId, "todo", 0, true);
  await waitTurnEnd(e.dataDir, childThread, undefined, TURN_MS);
  await expect(menuOf(e, childThread)).toHaveCount(1, { timeout: TURN_MS });
  await expect(child).toHaveAttribute("data-status", "idle", { timeout: TURN_MS });
  await expandParent(e, chat.id);
  await child.click({ button: "right" });
  await expect(e.page.getByTestId("thread-menu-delete")).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("thread-menu-pin")).toHaveCount(0);
  await expect(e.page.getByTestId("thread-menu-rename")).toHaveCount(0);
  await screenshot(e.page, "subchat-child-menu", "menu");
  await e.page.getByTestId("thread-menu-delete").click();
  await expect(e.page.getByTestId("thread-delete-dialog")).toBeVisible({ timeout: UI_MS });
  await e.page.getByTestId("thread-delete-dialog-confirm").click();
  await expect(child).toHaveCount(0, { timeout: TURN_MS });
  const after = (await cardDetail(e.page, childId)).card;
  expect(after.column).toBe("todo");
  expect(after.threadId).toBeNull();
  evidence("subchat-child-menu", { childId, activeMenu: false, todoItems: ["delete"], deleted: true, cardKept: true });
});

test("subchat-delete-parent-ui", async () => {
  test.setTimeout(TEST_RUN_MS);
  const e = await setup();
  const { chat, childId, childThread } = await makeChild(e);
  await expect(rowOf(e, childThread)).toHaveCount(1, { timeout: TURN_MS });
  await openRowMenu(e, chat.id);
  await e.page.getByTestId("thread-menu-delete").click();
  const dialog = e.page.getByTestId("thread-delete-dialog");
  await expect(dialog).toContainText("Its card threads leave the sidebar; open them from their cards.", { timeout: UI_MS });
  await e.page.getByTestId("thread-delete-dialog-confirm").click();
  await expect(rowOf(e, chat.id)).toHaveCount(0, { timeout: TURN_MS });
  await expect(rowOf(e, childThread)).toHaveCount(0, { timeout: TURN_MS });
  await openFromCard(e, childThread);
  evidence("subchat-delete-parent-ui", { childId, rowsGone: true, openedFromCard: true });
});
