// Goals 2 (owner decision 2026-12-11): the board's goal UI. The goals strip under the toolbar (a
// chip per active goal with its progress, a click filters the board to it, done goals fold into
// "Done goals (N)"), the goal chip on a child card, the view toggle (Flat / Group by goal, kept per
// project), the goal drawer (brief, progress, status, its cards, Add card, the plan; no runs,
// review or tests), New goal, the new-card form's Goal picker, and the needs-you rows naming the
// goal. The audit screens (`goals2-*`, every theme) are in `helpers/audit.ts`.
//
// How this can fail (written before the tests):
// - a goal still shows as a card in a column (or is draggable), or its chip shows the wrong progress;
// - the chip's filter hides the goal's own cards, or a second click does not clear it;
// - a child card has no chip, or an ordinary card has one;
// - Group by goal loses a card (no lane for it), or the choice is gone after a relaunch;
// - the goal drawer shows the run tabs, or "Add card to this goal" makes a card of no goal;
// - a needs-you row of a goal's card does not say the goal.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden. Evidence holds
// ids, counts and fixed copy only.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, card, column, rpcCard, rpcMove } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, p13, relaunchP13, setupP13, setWindowSize, UI_MS, WINDOW_WIDE, type P13Env } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };

/** Fixed copy (web `board/goal-view.ts`, `board/goal-drawer.tsx`). */
const COPY = {
  doneGoals: (n: number) => `Done goals (${n})`,
  noCards: "No cards yet",
  goalOf: (title: string) => `Goal: ${title}`,
  needsYou: (n: number) => `${n} card${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} you`,
  auto: "Approve goal plans automatically",
} as const;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const chip = (e: P13Env, title: string) => e.page.getByTestId("goal-chip").filter({ hasText: title });
const parentOf = async (e: P13Env, title: string): Promise<string | undefined> =>
  ((await boardSnapshot(e.page, e.projectId)).cards as unknown as { title: string; parentId?: string }[]).find((c) => c.title === title)?.parentId;

test("goals-ui-strip-filter-and-child-chips", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const ship = await rpcCard(e.page, e.projectId, "Ship goals", { column: "backlog", kind: "goal" });
  const docs = await rpcCard(e.page, e.projectId, "Write the docs", { column: "backlog", kind: "goal" });
  const a = await rpcCard(e.page, e.projectId, "ship a", { column: "backlog", parentId: ship.id });
  await rpcCard(e.page, e.projectId, "ship b", { column: "backlog", parentId: ship.id });
  const d = await rpcCard(e.page, e.projectId, "docs a", { column: "backlog", parentId: docs.id });
  await rpcCard(e.page, e.projectId, "plain card", { column: "backlog" });

  // The strip: one chip per goal, 0/2 and 0/1; no goal is a card in any column.
  await expect(e.page.getByTestId("goals-strip")).toBeVisible({ timeout: UI_MS });
  await expect(chip(e, "Ship goals").getByTestId("goal-chip-progress")).toHaveText("0/2", { timeout: UI_MS });
  await expect(chip(e, "Write the docs").getByTestId("goal-chip-progress")).toHaveText("0/1");
  // (Its cards carry its title in their goal chip: match the card title itself.)
  await expect(card(e.page, "Ship goals")).toHaveCount(0);
  // UI 12: each goal shows as a parent card instead, at the top of Backlog (its cards are all there),
  // and is not counted as one of the column's cards (4: ship a, ship b, docs a, plain card).
  const backlogParent = (goalId: string) => column(e.page, "backlog").locator(`[data-testid="board-parent-card"][data-goal-id="${goalId}"]`);
  await expect(backlogParent(ship.id)).toBeVisible({ timeout: UI_MS });
  await expect(backlogParent(docs.id)).toBeVisible();
  await expect(backlogParent(ship.id).getByTestId("parent-subtask")).toHaveCount(2);
  await expect(column(e.page, "backlog").getByTestId("board-column-count")).toHaveText("4");

  // Child cards carry their goal's chip; an ordinary card none.
  await expect(card(e.page, "ship a").getByTestId("card-goal-chip")).toHaveAttribute("data-goal-id", ship.id, { timeout: UI_MS });
  await expect(card(e.page, "docs a").getByTestId("card-goal-chip")).toContainText("Write the docs");
  await expect(card(e.page, "plain card").getByTestId("card-goal-chip")).toHaveCount(0);

  // A card Done: 1/2.
  await rpcMove(e.page, a.id, "done", 0);
  await expect(chip(e, "Ship goals").getByTestId("goal-chip-progress")).toHaveText("1/2", { timeout: UI_MS });

  // The chip filters the board to its goal; a second click clears it.
  await chip(e, "Ship goals").getByTestId("goal-chip-filter").click();
  await expect(chip(e, "Ship goals")).toHaveAttribute("data-active", "true");
  await expect(card(e.page, "docs a")).toBeHidden({ timeout: UI_MS });
  await expect(card(e.page, "plain card")).toBeHidden();
  await expect(card(e.page, "ship b")).toBeVisible();
  // Backlog holds "ship b", "docs a" and "plain card" ("ship a" is Done): only "ship b" shows.
  await expect(column(e.page, "backlog").getByTestId("board-column-count")).toHaveText("1/3");
  // UI 12: the goal filter keeps only its own goal's parent card.
  await expect(e.page.locator(`[data-testid="board-parent-card"][data-goal-id="${docs.id}"]`)).toBeHidden({ timeout: UI_MS });
  await expect(e.page.locator(`[data-testid="board-parent-card"][data-goal-id="${ship.id}"]`)).toBeVisible();
  await screenshot(e.page, "goals-ui-strip-filter-and-child-chips", "filtered");
  await chip(e, "Ship goals").getByTestId("goal-chip-filter").click();
  await expect(card(e.page, "plain card")).toBeVisible({ timeout: UI_MS });
  await expect(card(e.page, "docs a")).toBeVisible();

  // Its only card Done: "Write the docs" folds into "Done goals (1)".
  await rpcMove(e.page, d.id, "done", 0);
  await expect(e.page.getByTestId("goals-done-toggle")).toHaveText(COPY.doneGoals(1), { timeout: UI_MS });
  await expect(chip(e, "Write the docs")).toHaveCount(0);
  await e.page.getByTestId("goals-done-toggle").click();
  await expect(e.page.getByTestId("goals-done-row")).toHaveAttribute("data-goal-id", docs.id);
  evidence("goals-ui-strip-filter-and-child-chips", { chips: 2, filteredBacklog: "1/3", doneGoals: 1 });
});

test("goals-ui-new-goal-add-card-and-drawer", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);

  // New goal: the strip's input; Enter makes the goal and opens its drawer.
  await e.page.getByTestId("board-new-goal").click();
  await e.page.getByTestId("new-goal-input").fill("Launch the beta");
  await e.page.getByTestId("new-goal-input").press("Enter");
  const drawer = e.page.locator('[data-testid="card-drawer"][data-kind="goal"]');
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  const goalId = await drawer.getAttribute("data-card-id");
  expect(goalId).not.toBeNull();
  // The goal drawer: status, progress, its cards (none yet), the plan; no run tabs.
  await expect(drawer.getByTestId("goal-status-badge")).toHaveText(COPY.noCards);
  await expect(drawer.getByTestId("goal-progress")).toHaveText("0/0");
  await expect(drawer.getByTestId("goal-children-empty")).toBeVisible();
  await expect(drawer.getByTestId("goal-plan")).toBeVisible();
  await expect(drawer.getByTestId("drawer-tab")).toHaveCount(0);
  // UI v2 (GoalDrawer.dc.html): 620 px, tinted in the goal's hue, "Approve goal plans automatically" last.
  await expect(drawer).toHaveAttribute("data-hue", /^(blue|teal|green|amber|orange|red|pink|violet)$/);
  // To a hundredth of a pixel: an edge on a sub-pixel position reads 620.00006, the same 620 px drawer.
  expect((await drawer.boundingBox())?.width).toBeCloseTo(620, 2);
  await expect(drawer.getByTestId("goal-drawer-kind")).toHaveText("Goal");
  await expect(drawer.getByTestId("goal-plan-auto-row")).toContainText(COPY.auto);

  // "Add card to this goal": the Backlog form opens with the goal picked.
  await drawer.getByTestId("goal-add-card").click();
  const input = column(e.page, "backlog").getByTestId("new-card-input");
  await expect(input).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "backlog").getByTestId("new-card-goal")).toHaveAttribute("data-goal-id", goalId!);
  await input.fill("beta child");
  await input.press("Enter");
  await expect(card(e.page, "beta child").getByTestId("card-goal-chip")).toHaveAttribute("data-goal-id", goalId!, { timeout: UI_MS });
  await expect.poll(() => parentOf(e, "beta child"), { timeout: UI_MS, ...POLL }).toBe(goalId);

  // The drawer again, from the chip's Open: the card is listed, a click opens it.
  await chip(e, "Launch the beta").getByTestId("goal-chip-filter").click();
  await chip(e, "Launch the beta").getByTestId("goal-chip-open").click();
  await expect(drawer.getByTestId("goal-progress")).toHaveText("0/1", { timeout: UI_MS });
  await expect(drawer.getByTestId("goal-child")).toHaveCount(1);
  await expect(drawer.getByTestId("goal-child-column")).toHaveText("Backlog");
  await expect(drawer.getByTestId("goal-child-owner")).toBeVisible();
  await screenshot(e.page, "goals-ui-new-goal-add-card-and-drawer", "drawer");
  await drawer.getByTestId("goal-child").click();
  await expect(e.page.locator('[data-testid="card-drawer"]:not([data-kind="goal"])')).toBeVisible({ timeout: UI_MS });
  evidence("goals-ui-new-goal-add-card-and-drawer", { goalChildren: 1, runTabs: 0 });
});

test("goals-ui-swimlanes-persisted", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const goal = await rpcCard(e.page, e.projectId, "Lane goal", { column: "backlog", kind: "goal" });
  await rpcCard(e.page, e.projectId, "lane child", { column: "backlog", parentId: goal.id });
  await rpcCard(e.page, e.projectId, "loose card", { column: "backlog" });

  // Group by goal: a lane for the goal and "No goal", each card in its own.
  await e.page.locator('[data-testid="board-view"][data-view="goals"]').click();
  await expect(e.page.getByTestId("board-lanes")).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("board-columns")).toHaveCount(0);
  const lane = e.page.locator(`[data-testid="board-lane"][data-lane="${goal.id}"]`);
  const none = e.page.locator('[data-testid="board-lane"][data-lane="none"]');
  await expect(lane.getByTestId("board-card").filter({ hasText: "lane child" })).toHaveCount(1);
  await expect(none.getByTestId("board-card").filter({ hasText: "loose card" })).toHaveCount(1);
  await expect(lane.getByTestId("lane-progress")).toHaveText("0/1");
  // In its lane the card does not repeat its goal.
  await expect(lane.getByTestId("card-goal-chip")).toHaveCount(0);
  await screenshot(e.page, "goals-ui-swimlanes-persisted", "lanes");

  // "Add card to this goal" works in this view too: the Backlog form above the lanes opens with
  // the goal picked, and the card lands in the goal's lane. The toolbar's New card opens it too.
  await lane.getByTestId("lane-open-goal").click();
  await e.page.locator('[data-testid="card-drawer"][data-kind="goal"]').getByTestId("goal-add-card").click();
  const head = e.page.locator('[data-testid="lane-column-head"][data-column="backlog"]');
  await expect(head.getByTestId("new-card-goal")).toHaveAttribute("data-goal-id", goal.id, { timeout: UI_MS });
  await head.getByTestId("new-card-input").fill("lane added");
  await head.getByTestId("new-card-input").press("Enter");
  await expect(lane.getByTestId("board-card").filter({ hasText: "lane added" })).toHaveCount(1, { timeout: UI_MS });
  await expect(lane.getByTestId("lane-progress")).toHaveText("0/2");
  await e.page.getByTestId("board-new-card").click();
  await expect(head.getByTestId("new-card-input")).toBeVisible({ timeout: UI_MS });
  await head.getByTestId("new-card-input").press("Escape");
  // The text filter: a lane's count says how many of its cards show.
  await e.page.getByTestId("board-filter").fill("lane added");
  await expect(lane.getByTestId("lane-count")).toHaveText("1/2", { timeout: UI_MS });
  await e.page.getByTestId("board-filter-clear").click();

  // A lane folds away.
  await lane.getByTestId("lane-toggle").click();
  await expect(lane).toHaveAttribute("data-collapsed", "true");
  await expect(lane.getByTestId("board-card")).toHaveCount(0);

  // The view is kept for the project: Group by goal again after a relaunch.
  await closeP13(tr, e);
  e = await relaunchP13(tr, e);
  await expect(e.page.getByTestId("board-lanes")).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("board-view-toggle")).toHaveAttribute("data-view", "goals");
  await e.page.locator('[data-testid="board-view"][data-view="flat"]').click();
  await expect(e.page.getByTestId("board-columns")).toBeVisible({ timeout: UI_MS });
  evidence("goals-ui-swimlanes-persisted", { lanes: 2, persisted: "goals" });
});

test("goals-ui-needs-you-row-names-goal", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr);
  const goal = await rpcCard(e.page, e.projectId, "Stuck goal", { column: "backlog", kind: "goal" });
  const child = await rpcCard(e.page, e.projectId, "stuck child", { column: "backlog", parentId: goal.id });
  const loose = await rpcCard(e.page, e.projectId, "stuck loose", { column: "backlog" });
  await closeP13(tr, e);
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const set = db.prepare("UPDATE cards SET column_id = 'review', attention = 'rounds-exhausted', auto_rounds = 3 WHERE id = ?");
    set.run(child.id);
    set.run(loose.id);
  } finally {
    db.close();
  }
  e = await relaunchP13(tr, e);

  // The goal's chip has the needs-you dot; the row of its card says the goal, the other row nothing.
  await expect(chip(e, "Stuck goal").getByTestId("goal-chip-needs-you")).toBeVisible({ timeout: UI_MS });
  await e.page.getByTestId("needs-you-toggle").click();
  const list = e.page.getByTestId("needs-you-list");
  await expect(list.locator(`[data-testid="needs-you-row"][data-card-id="${child.id}"]`).getByTestId("needs-you-goal")).toHaveText(
    COPY.goalOf("Stuck goal"),
    { timeout: UI_MS },
  );
  await expect(list.locator(`[data-testid="needs-you-row"][data-card-id="${loose.id}"]`).getByTestId("needs-you-goal")).toHaveCount(0);
  await screenshot(e.page, "goals-ui-needs-you-row-names-goal", "rows");
  await e.page.keyboard.press("Escape");

  // In the goal's drawer the card that needs the owner stands out.
  await chip(e, "Stuck goal").getByTestId("goal-chip-filter").click();
  await chip(e, "Stuck goal").getByTestId("goal-chip-open").click();
  const drawer = e.page.locator('[data-testid="card-drawer"][data-kind="goal"]');
  await expect(drawer.locator(`[data-testid="goal-child"][data-card-id="${child.id}"]`)).toHaveAttribute("data-needs-you", "true", { timeout: UI_MS });
  await expect(drawer.getByTestId("goal-status-badge")).toHaveText(COPY.needsYou(1));
  evidence("goals-ui-needs-you-row-names-goal", { rowsNamingGoal: 1 });
});
