// Follow-ups 5.3 (2026-12-11): Group by goal's drag rules, and the goal drawer's "Archive goal and
// cards". A drag never changes a card's goal, so in the lanes view:
// - a drop on another goal's lane is refused: the drop line stays in the card's own lane and the
//   card stays where it was (before: it landed at the end of that column, in its own lane, away
//   from the pointer);
// - a drop on its own lane's cell of another column moves it there (lane cells are droppables);
// - starting a drag keeps the goal chip's filter (before: every other lane popped back in mid-drag);
// - a card whose goal is archived is shown under "No goal" and can be dragged there (review fix:
//   before, every drag of it was refused).
// And archiving a goal with its open cards takes them out of their columns at once (no snapshot wait).
//
// How this can fail (written before the tests):
// - the card lands in another column after a drop on another lane; the other lane shows a drop line;
// - a drop on its own lane's cell does not move it;
// - the "No goal" lane shows while a filtered drag is held;
// - an archived goal's card cannot be moved in the lanes view;
// - after "Archive goal and cards" a card still shows in its column.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden. Evidence holds
// ids, columns and counts only.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { boardSnapshot, card, column, handleOf, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, setupP13, setWindowSize, UI_MS, WINDOW_WIDE, type P13Env } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
/** The board's pointer activation distance is below this. */
const ACTIVATE_PX = 12;
/** The board's drag-click guard: a click this soon after a drop is ignored. */
const SETTLE_MS = 350;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** A lane (`laneId` "" = "No goal"). */
const lane = (page: Page, laneId: string): Locator =>
  page.locator(`[data-testid="board-lane"][data-lane="${laneId === "" ? "none" : laneId}"]`);
/** A lane's cell of one column, by its droppable id (`column@lane`). */
const cell = (page: Page, laneId: string, col: string): Locator => page.locator(`[data-testid="lane-cell"][data-drop-id="${col}@${laneId}"]`);

/** The snapshot's cards with their goal id (`CardInfo` leaves it out). */
const withParent = (board: Awaited<ReturnType<typeof boardSnapshot>>) =>
  board.cards as unknown as { id: string; column: string; badge: string | null; parentId?: string }[];

const columnOf = async (e: P13Env, id: string): Promise<string | undefined> =>
  (await boardSnapshot(e.page, e.projectId)).cards.find((c) => c.id === id)?.column;

const lanesView = async (e: P13Env): Promise<void> => {
  await e.page.locator('[data-testid="board-view"][data-view="goals"]').click();
  await expect(e.page.getByTestId("board-lanes")).toBeVisible({ timeout: UI_MS });
};

/** Presses the card's handle and moves past the activation distance: the drag overlay shows. */
async function pickUp(page: Page, title: string): Promise<void> {
  await expect(page.getByTestId("board-card-overlay")).toHaveCount(0, { timeout: UI_MS });
  const handle = handleOf(page, title);
  await handle.scrollIntoViewIfNeeded();
  const box = await handle.boundingBox();
  if (box === null) throw new Error(`pickUp: "${title}" has no handle box`);
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + ACTIVATE_PX, at.y + 2, { steps: 4 });
  await expect(page.getByTestId("board-card-overlay")).toBeVisible({ timeout: UI_MS });
}

/** Moves the held pointer to the middle of a lane cell and lets the board settle there. */
async function hover(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox();
  if (box === null) throw new Error("hover: the lane cell has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
  await page.waitForTimeout(SETTLE_MS);
}

async function drop(page: Page): Promise<void> {
  await page.mouse.up();
  await expect(page.getByTestId("board-card-overlay")).toHaveCount(0, { timeout: UI_MS });
  await page.waitForTimeout(SETTLE_MS);
}

test("goals-lanes-drag-stays-in-its-lane", async () => {
  test.setTimeout(150_000);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const a = await rpcCard(e.page, e.projectId, "Goal A", { column: "backlog", kind: "goal" });
  const b = await rpcCard(e.page, e.projectId, "Goal B", { column: "backlog", kind: "goal" });
  const a1 = await rpcCard(e.page, e.projectId, "lane a one", { column: "backlog", parentId: a.id });
  await rpcCard(e.page, e.projectId, "lane b one", { column: "backlog", parentId: b.id });
  await lanesView(e);
  await expect(lane(e.page, a.id).getByTestId("board-card").filter({ hasText: "lane a one" })).toHaveCount(1, { timeout: UI_MS });

  // Over another goal's lane: no drop line there; the line goes back to the card's own place (its
  // way there crossed its own lane's To do cell: a release must not land it there either).
  await pickUp(e.page, "lane a one");
  await hover(e.page, cell(e.page, b.id, "todo"));
  await expect(cell(e.page, b.id, "todo")).not.toHaveAttribute("data-drop-target", "true");
  await expect(lane(e.page, b.id).getByTestId("board-drop-indicator")).toHaveCount(0);
  await expect(cell(e.page, a.id, "backlog")).toHaveAttribute("data-drop-target", "true");
  await screenshot(e.page, "goals-lanes-drag-stays-in-its-lane", "refused");
  await drop(e.page);
  // The card stays where it was, in its own lane.
  await expect.poll(() => columnOf(e, a1.id), { timeout: UI_MS, ...POLL }).toBe("backlog");
  await expect(lane(e.page, a.id).getByTestId("board-card").filter({ hasText: "lane a one" })).toHaveAttribute("data-column", "backlog");

  // Over its own lane's To do cell: the line shows there, and the drop moves it.
  await pickUp(e.page, "lane a one");
  await hover(e.page, cell(e.page, a.id, "todo"));
  await expect(cell(e.page, a.id, "todo")).toHaveAttribute("data-drop-target", "true", { timeout: UI_MS });
  await drop(e.page);
  await expect.poll(() => columnOf(e, a1.id), { timeout: UI_MS, ...POLL }).toBe("todo");
  await expect(cell(e.page, a.id, "todo").getByTestId("board-card").filter({ hasText: "lane a one" })).toHaveCount(1, { timeout: UI_MS });
  evidence("goals-lanes-drag-stays-in-its-lane", { refusedColumn: "backlog", ownLaneColumn: "todo" });
});

test("goals-lanes-drag-keeps-the-goal-filter", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const a = await rpcCard(e.page, e.projectId, "Filter goal", { column: "backlog", kind: "goal" });
  const b = await rpcCard(e.page, e.projectId, "Other goal", { column: "backlog", kind: "goal" });
  await rpcCard(e.page, e.projectId, "filtered one", { column: "backlog", parentId: a.id });
  await rpcCard(e.page, e.projectId, "other one", { column: "backlog", parentId: b.id });
  await rpcCard(e.page, e.projectId, "no goal one", { column: "backlog" });
  await lanesView(e);

  // The chip's filter: only that goal's lane shows.
  const chip = e.page.getByTestId("goal-chip").filter({ hasText: "Filter goal" });
  await chip.getByTestId("goal-chip-filter").click();
  await expect(chip).toHaveAttribute("data-active", "true", { timeout: UI_MS });
  await expect(lane(e.page, "")).toHaveCount(0, { timeout: UI_MS });
  await expect(lane(e.page, b.id)).toHaveCount(0);

  // A drag keeps it: no lane pops back in under the pointer.
  await pickUp(e.page, "filtered one");
  await e.page.waitForTimeout(SETTLE_MS);
  await expect(lane(e.page, "")).toHaveCount(0);
  await expect(lane(e.page, b.id)).toHaveCount(0);
  await expect(chip).toHaveAttribute("data-active", "true");
  await screenshot(e.page, "goals-lanes-drag-keeps-the-goal-filter", "dragging");
  await e.page.keyboard.press("Escape");
  await e.page.mouse.up();
  await expect(e.page.getByTestId("board-card-overlay")).toHaveCount(0, { timeout: UI_MS });
  await expect(chip).toHaveAttribute("data-active", "true");
  evidence("goals-lanes-drag-keeps-the-goal-filter", { lanesShownWhileDragging: 1 });
});

test("goals-lanes-archived-goal-card-drags-in-no-goal", async () => {
  test.setTimeout(150_000);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const goal = await rpcCard(e.page, e.projectId, "Gone goal", { column: "backlog", kind: "goal" });
  const kid = await rpcCard(e.page, e.projectId, "left behind", { column: "backlog", parentId: goal.id });
  // The goal archived with its card, then the card restored: it keeps its goal id, the goal has no lane.
  expect((await rawRpc(e.page, "SetCardArchived", { cardId: goal.id, archived: true, withChildren: true })).ok).toBe(true);
  expect((await rawRpc(e.page, "SetCardArchived", { cardId: kid.id, archived: false })).ok).toBe(true);
  await lanesView(e);
  await expect(lane(e.page, "").getByTestId("board-card").filter({ hasText: "left behind" })).toHaveCount(1, { timeout: UI_MS });
  await expect(lane(e.page, goal.id)).toHaveCount(0);

  // Dragged within "No goal", where it is shown: the line shows and the drop moves it.
  await pickUp(e.page, "left behind");
  await hover(e.page, cell(e.page, "", "todo"));
  await expect(cell(e.page, "", "todo")).toHaveAttribute("data-drop-target", "true", { timeout: UI_MS });
  await drop(e.page);
  await expect.poll(() => columnOf(e, kid.id), { timeout: UI_MS, ...POLL }).toBe("todo");
  evidence("goals-lanes-archived-goal-card-drags-in-no-goal", { column: "todo" });
});

test("goals-archive-with-cards-clears-columns-at-once", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const goal = await rpcCard(e.page, e.projectId, "Archive me", { column: "backlog", kind: "goal" });
  const a = await rpcCard(e.page, e.projectId, "open in todo", { column: "backlog", parentId: goal.id });
  await rpcCard(e.page, e.projectId, "open in backlog", { column: "backlog", parentId: goal.id });
  await rpcMove(e.page, a.id, "todo", 0);
  await expect(column(e.page, "todo").getByTestId("board-card").filter({ hasText: "open in todo" })).toHaveCount(1, { timeout: UI_MS });

  // The drawer's Archive asks first (open cards), then archives the goal and its cards.
  const chip = e.page.getByTestId("goal-chip").filter({ hasText: "Archive me" });
  await chip.getByTestId("goal-chip-filter").click();
  await chip.getByTestId("goal-chip-open").click();
  const drawer = e.page.locator('[data-testid="card-drawer"][data-kind="goal"]');
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawer.getByTestId("drawer-more").click();
  await e.page.getByTestId("goal-archive").click();
  const dialog = e.page.getByTestId("goal-archive-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("goal-archive-dialog-confirm").click();

  // Both cards leave the board's columns (archived), and the goal's chip goes.
  await expect(card(e.page, "open in todo")).toHaveCount(0, { timeout: UI_MS });
  await expect(card(e.page, "open in backlog")).toHaveCount(0);
  await expect(e.page.getByTestId("goal-chip").filter({ hasText: "Archive me" })).toHaveCount(0);
  await expect
    .poll(async () => withParent(await boardSnapshot(e.page, e.projectId)).filter((c) => c.parentId === goal.id).map((c) => [c.column, c.badge]), {
      timeout: UI_MS,
      ...POLL,
    })
    .toEqual([
      ["backlog", "cancelled"],
      ["backlog", "cancelled"],
    ]);
  await screenshot(e.page, "goals-archive-with-cards-clears-columns-at-once", "archived");
  evidence("goals-archive-with-cards-clears-columns-at-once", { archivedCards: 2 });
});
