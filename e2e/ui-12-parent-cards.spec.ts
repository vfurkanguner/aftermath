// UI 12 (owner 2026-12-12): parent cards on the board. A goal shows as a card at the top of its
// derived column, its header tinted in the goal's own hue with the goal icon, its progress, and its
// subtasks under it (column icon in the column's hue, title, priority and type marks); a long list
// folds to the first four behind "+N more". The header opens the goal, a subtask opens its card.
// The goal's child cards carry its hue on their goal chip (a click opens the goal), and the card
// drawer links back to the goal. The audit screens (`ui12-parent-<theme>`) are in `helpers/audit.ts`.
//
// How this can fail (written before the tests):
// - the goal shows nowhere in the columns, or as an ordinary (draggable) card, or in the wrong column;
// - the subtask list is not the goal's cards, does not fold, or goes stale when a card moves;
// - a click on a subtask opens the goal (or nothing) instead of that card;
// - the child chip's hue differs from its parent card's, or the chip / drawer link opens nothing;
// - the parent card counts as a card of its column, ignores the filters, or shows in the lanes;
// - a drag into the column that holds a parent card lands in the wrong slot;
// - the header or a subtask cannot be reached and used from the keyboard;
// - at the narrowest window the parent card overflows its column; some theme hides its text.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden. Evidence holds
// ids, counts and fixed copy only.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { card, column, dragCard, rpcCard, rpcMove } from "./helpers/board";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, setupP13, setWindowSize, UI_MS, WINDOW_MIN, WINDOW_WIDE } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();

/** Fixed copy (web `board/goal-view.ts`). */
const COPY = {
  more: (n: number) => `+${n} more`,
  fewer: "Show fewer",
} as const;

/** How many subtasks a parent card lists before "+N more" (`SUBTASKS_SHOWN`). */
const SUBTASKS_SHOWN = 4;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const parentCard = (page: Page, goalId: string): Locator => page.locator(`[data-testid="board-parent-card"][data-goal-id="${goalId}"]`);
const subtask = (parent: Locator, cardId: string): Locator => parent.locator(`[data-testid="parent-subtask"][data-card-id="${cardId}"]`);
const goalDrawer = (page: Page): Locator => page.locator('[data-testid="card-drawer"][data-kind="goal"]');
const cardDrawer = (page: Page, cardId: string): Locator => page.locator(`[data-testid="card-drawer"][data-card-id="${cardId}"]:not([data-kind="goal"])`);

async function closeDrawer(page: Page): Promise<void> {
  await page.getByTestId("drawer-close").click();
  await expect(page.getByTestId("card-drawer")).toHaveCount(0, { timeout: UI_MS });
}

test("ui12-parent-card-lists-its-subtasks-and-opens-one", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const goal = await rpcCard(e.page, e.projectId, "Ship the checkout", { column: "backlog", kind: "goal" });
  const kids = [];
  for (let i = 1; i <= 6; i++) kids.push(await rpcCard(e.page, e.projectId, `checkout step ${i}`, { column: "backlog", parentId: goal.id }));
  const fields = await rawRpc(e.page, "SetCardFields", { cardId: kids[0]!.id, priority: "high", type: "bug" });
  expect(fields.ok).toBe(true);
  await rpcCard(e.page, e.projectId, "loose card", { column: "backlog" });

  // All its cards in Backlog: the goal's parent card is at the top of Backlog, not an ordinary card.
  const parent = parentCard(e.page, goal.id);
  await expect(column(e.page, "backlog").locator(`[data-testid="board-parent-card"][data-goal-id="${goal.id}"]`)).toBeVisible({ timeout: UI_MS });
  await expect(card(e.page, "Ship the checkout")).toHaveCount(0);
  await expect(parent.getByTestId("parent-card-title")).toHaveText("Ship the checkout");
  await expect(parent.getByTestId("parent-card-icon")).toBeVisible();
  await expect(parent.getByTestId("parent-card-progress")).toHaveText("0/6");
  // It is the first thing in the column, and not counted as one of its cards (6 children + loose).
  const firstInBody = await column(e.page, "backlog")
    .getByTestId("board-column-body")
    .evaluate((body) => body.querySelector('[data-testid="board-parent-card"], [data-testid="board-card"]')?.getAttribute("data-testid"));
  expect(firstInBody).toBe("board-parent-card");
  await expect(column(e.page, "backlog").getByTestId("board-column-count")).toHaveText("7");
  // Not draggable: it has no card handle.
  await expect(parent.getByTestId("board-card-handle")).toHaveCount(0);

  // The family's hue: the parent card's, on each child's goal chip.
  const hue = await parent.getAttribute("data-hue");
  expect(hue).not.toBeNull();
  for (const k of kids) {
    await expect(e.page.locator(`[data-testid="board-card"][data-card-id="${k.id}"]`).getByTestId("card-goal-chip")).toHaveAttribute("data-hue", hue!);
  }

  // Its subtasks: the first four, then "+2 more"; expanded, all six; folded again.
  const list = parent.getByTestId("parent-subtasks");
  await expect(list).toHaveAttribute("data-count", "6");
  await expect(parent.getByTestId("parent-subtask")).toHaveCount(SUBTASKS_SHOWN);
  const more = parent.getByTestId("parent-subtasks-more");
  await expect(more).toHaveText(COPY.more(2));
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await more.click();
  await expect(parent.getByTestId("parent-subtask")).toHaveCount(6);
  await expect(more).toHaveText(COPY.fewer);
  // Each row (UI v2): its column's icon in the column's hue, its title and its owner (the agent).
  const first = subtask(parent, kids[0]!.id);
  await expect(first).toHaveAttribute("data-column", "backlog");
  await expect(first.getByTestId("parent-subtask-state")).toHaveAttribute("data-hue", "orange");
  await expect(first.getByTestId("parent-subtask-owner")).toHaveAttribute("data-agent", "claude");
  // UI v2: the head says "Goal", the progress is one segment per card, "Open goal" opens it, and
  // two layers under the card make it a stack.
  await expect(parent.getByTestId("parent-card-kind")).toHaveText(/^Goal/);
  await expect(parent.getByTestId("parent-card-segments").locator(".board-parent-seg")).toHaveCount(6);
  await expect(parent.getByTestId("parent-card-segments")).toHaveAttribute("aria-valuenow", "0");
  await expect(parent.getByTestId("parent-card-layer")).toHaveCount(2);
  await expect(parent.getByTestId("parent-card-open-goal")).toBeVisible();
  await screenshot(e.page, "ui12-parent-card-lists-its-subtasks-and-opens-one", "backlog");
  await more.click();
  await expect(parent.getByTestId("parent-subtask")).toHaveCount(SUBTASKS_SHOWN);

  // Live: a card moved to To do moves the goal to In progress, and its row says To do; a card Done
  // counts in the progress.
  await rpcMove(e.page, kids[1]!.id, "todo", 0);
  await rpcMove(e.page, kids[2]!.id, "done", 0);
  await expect(column(e.page, "in_progress").locator(`[data-testid="board-parent-card"][data-goal-id="${goal.id}"]`)).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "backlog").getByTestId("board-parent-card")).toHaveCount(0);
  // (In its new column the card starts folded: show all its subtasks.)
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await more.click();
  await expect(subtask(parent, kids[1]!.id)).toHaveAttribute("data-column", "todo", { timeout: UI_MS });
  await expect(subtask(parent, kids[1]!.id).getByTestId("parent-subtask-state")).toHaveAttribute("data-hue", "blue");
  await expect(subtask(parent, kids[2]!.id)).toHaveAttribute("data-column", "done");
  await expect(parent.getByTestId("parent-card-progress")).toHaveText("1/6");
  await expect(parent.getByTestId("parent-card-segments").locator('.board-parent-seg[data-done="true"]')).toHaveCount(1);
  // A done subtask is struck through.
  await expect(subtask(parent, kids[2]!.id).getByTestId("parent-subtask-title")).toHaveCSS("text-decoration-line", "line-through");
  // In progress still counts no card of its own.
  await expect(column(e.page, "in_progress").getByTestId("board-column-count")).toHaveText("0");
  await expect(column(e.page, "in_progress").getByTestId("board-column-empty")).toHaveCount(0);

  // A click on a subtask opens that card; the drawer links back to the goal, which opens it.
  await subtask(parent, kids[1]!.id).click();
  await expect(cardDrawer(e.page, kids[1]!.id)).toBeVisible({ timeout: UI_MS });
  const link = cardDrawer(e.page, kids[1]!.id).getByTestId("drawer-goal-link");
  await expect(link).toHaveAttribute("data-goal-id", goal.id);
  await expect(link).toHaveAttribute("data-hue", hue!);
  await link.click();
  await expect(goalDrawer(e.page)).toBeVisible({ timeout: UI_MS });
  await closeDrawer(e.page);
  // The header opens the goal; a child card's goal chip does too.
  await parent.getByTestId("parent-card-open").click();
  await expect(goalDrawer(e.page)).toBeVisible({ timeout: UI_MS });
  await closeDrawer(e.page);
  // So does "Open goal" in its footer.
  await parent.getByTestId("parent-card-open-goal").click();
  await expect(goalDrawer(e.page)).toBeVisible({ timeout: UI_MS });
  await closeDrawer(e.page);
  await card(e.page, "checkout step 4").getByTestId("card-goal-chip").click();
  await expect(goalDrawer(e.page)).toBeVisible({ timeout: UI_MS });
  await closeDrawer(e.page);
  // A click elsewhere on that card still opens the card.
  await card(e.page, "checkout step 4").getByTestId("card-title").click();
  await expect(cardDrawer(e.page, kids[3]!.id)).toBeVisible({ timeout: UI_MS });
  await closeDrawer(e.page);

  evidence("ui12-parent-card-lists-its-subtasks-and-opens-one", { subtasks: 6, shownFolded: SUBTASKS_SHOWN, more: COPY.more(2), hue });
});

test("ui12-parent-card-keyboard-filters-lanes-and-drag", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const goal = await rpcCard(e.page, e.projectId, "Keyboard goal", { column: "backlog", kind: "goal" });
  const a = await rpcCard(e.page, e.projectId, "alpha subtask", { column: "backlog", parentId: goal.id });
  const b = await rpcCard(e.page, e.projectId, "beta subtask", { column: "backlog", parentId: goal.id });
  const other = await rpcCard(e.page, e.projectId, "Other goal", { column: "backlog", kind: "goal" });
  await rpcCard(e.page, e.projectId, "drag me", { column: "todo" });
  const parent = parentCard(e.page, goal.id);
  await expect(parent).toBeVisible({ timeout: UI_MS });

  // Keyboard: the header and each subtask are buttons; Enter opens them.
  await parent.getByTestId("parent-card-open").focus();
  await e.page.keyboard.press("Enter");
  await expect(goalDrawer(e.page)).toBeVisible({ timeout: UI_MS });
  await closeDrawer(e.page);
  await parent.getByTestId("parent-card-open").focus();
  await e.page.keyboard.press("Tab");
  const firstRow = parent.getByTestId("parent-subtask").first();
  await expect(firstRow).toBeFocused();
  const firstId = await firstRow.getAttribute("data-card-id");
  expect([a.id, b.id]).toContain(firstId);
  await e.page.keyboard.press("Enter");
  await expect(cardDrawer(e.page, firstId!)).toBeVisible({ timeout: UI_MS });
  await closeDrawer(e.page);

  // The text filter: a subtask's title keeps the parent card; other text hides it.
  await e.page.getByTestId("board-filter").fill("beta");
  await expect(parent).toBeVisible({ timeout: UI_MS });
  await expect(parentCard(e.page, other.id)).toBeHidden();
  await e.page.getByTestId("board-filter").fill("Keyboard");
  await expect(parent).toBeVisible({ timeout: UI_MS });
  await e.page.getByTestId("board-filter").fill("nothing like it");
  await expect(parent).toBeHidden({ timeout: UI_MS });
  await e.page.getByTestId("board-filter-clear").click();
  await expect(parent).toBeVisible({ timeout: UI_MS });
  // The goal filter: only that goal's parent card.
  const chip = e.page.getByTestId("goal-chip").filter({ hasText: "Other goal" });
  await chip.getByTestId("goal-chip-filter").click();
  await expect(parent).toBeHidden({ timeout: UI_MS });
  await expect(parentCard(e.page, other.id)).toBeVisible();
  await chip.getByTestId("goal-chip-filter").click();
  await expect(parent).toBeVisible({ timeout: UI_MS });

  // Drag and drop: a card dropped at the top of Backlog lands under the parent cards, first of the
  // column's cards.
  await dragCard(e.page, "drag me", "backlog", 0);
  await expect(card(e.page, "drag me")).toHaveAttribute("data-column", "backlog", { timeout: UI_MS });
  const order = await column(e.page, "backlog")
    .getByTestId("board-column-body")
    .evaluate((body) =>
      [...body.querySelectorAll<HTMLElement>('[data-testid="board-parent-card"], [data-testid="board-card"]')].map((el) =>
        el.dataset.testid === "board-parent-card" ? "parent" : (el.querySelector('[data-testid="card-title"]')?.textContent ?? ""),
      ),
    );
  expect(order.slice(0, 3)).toEqual(["parent", "parent", "drag me"]);

  // Compact: at the narrowest window the parent card fits its column, its text cut, not spilled.
  await setWindowSize(e, WINDOW_MIN);
  await expect(parent).toBeVisible({ timeout: UI_MS });
  const fit = await parent.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  expect(fit.scroll).toBeLessThanOrEqual(fit.client + 1);

  // Every theme: the title reads on the goal's tint (4.5:1), and a screenshot of each.
  const contrast: Record<string, number> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(e.page, theme);
    await e.page.evaluate(async () => {
      for (const el of document.querySelectorAll('[data-testid="board-parent-card"] *')) void getComputedStyle(el).color;
      await Promise.all(document.getAnimations().map((x) => x.finished.catch(() => undefined)));
    });
    contrast[theme.id] = await parent.evaluate((el) => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      ctx.canvas.width = 1;
      ctx.canvas.height = 1;
      const rgb = (color: string): number[] => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
      };
      const lum = (c: number[]) => {
        const [r, g, b] = c.map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const fg = rgb(getComputedStyle(el.querySelector('[data-testid="parent-card-title"]')!).color);
      const bg = rgb(getComputedStyle(el.querySelector('[data-testid="parent-card-head"]')!).backgroundColor);
      const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
      return Math.round(((hi! + 0.05) / (lo! + 0.05)) * 100) / 100;
    });
    expect(contrast[theme.id], `${theme.id}: the parent card's title on its tint`).toBeGreaterThanOrEqual(4.5);
    // UI v2 audit §3 (BoardCard.dc.html, ParentCard.dc.html): the cards' spacing, size and type,
    // measured, in every theme.
    const spacing = await e.page.evaluate(() => {
      const one = (sel: string) => document.querySelector<HTMLElement>(sel);
      const css = (sel: string) => {
        const el = one(sel);
        return el === null ? null : getComputedStyle(el);
      };
      const goal = '[data-testid="board-parent-card"]';
      const head = css(`${goal} [data-testid="parent-card-head"]`)!;
      const open = css(`${goal} [data-testid="parent-card-open"]`)!;
      const chip = css('[data-testid="board-card"] [data-testid="card-goal-chip"], [data-testid="board-card"] [data-testid="card-type"]');
      const status = css('[data-testid="board-card"] [data-testid="card-status-row"]');
      return {
        cardTitle: `${css('[data-testid="board-card"] [data-testid="card-title"]')!.fontSize}/${css('[data-testid="board-card"] [data-testid="card-title"]')!.lineHeight}`,
        chip: chip === null ? null : `${chip.height} ${chip.paddingLeft} ${chip.borderTopLeftRadius} ${chip.fontSize}`,
        status: status === null ? null : `${status.columnGap} ${status.fontSize}`,
        footerTop: css('[data-testid="board-card"] [data-testid="card-footer"]')!.marginTop,
        ref: css('[data-testid="board-card"] [data-testid="card-ref"]')!.fontSize,
        goalTitle: `${css(`${goal} [data-testid="parent-card-title"]`)!.fontSize} ${css(`${goal} [data-testid="parent-card-title"]`)!.fontWeight}`,
        headGap: head.rowGap,
        headTop: parseFloat(head.paddingTop) + parseFloat(open.paddingTop),
        segmentGap: css(`${goal} [data-testid="parent-card-segments"]`)?.columnGap ?? null,
        subtaskHeight: one(`${goal} [data-testid="parent-subtask"]`)!.getBoundingClientRect().height,
        footBottom: css(`${goal} [data-testid="parent-card-foot"]`)!.paddingBottom,
      };
    });
    expect(spacing, `${theme.id}: board and goal card spacing`).toEqual({
      cardTitle: "14px/20px",
      chip: spacing.chip === null ? null : "22px 8px 6px 12px",
      status: spacing.status === null ? null : "6px 12px",
      footerTop: "12px",
      ref: "12px",
      goalTitle: "14px 600",
      headGap: "10px",
      headTop: 12,
      segmentGap: "3px",
      subtaskHeight: 30,
      footBottom: "10px",
    });
    await screenshot(e.page, "ui12-parent-card-keyboard-filters-lanes-and-drag", theme.id);
  }
  await applyTheme(e.page, DS_THEMES[0]);
  await setWindowSize(e, WINDOW_WIDE);

  // Group by goal: the lanes already are the families; no parent card there, the lane's goal icon
  // in the goal's hue.
  const hue = await parent.getAttribute("data-hue");
  await e.page.locator('[data-testid="board-view"][data-view="goals"]').click();
  await expect(e.page.getByTestId("board-lanes")).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("board-parent-card")).toHaveCount(0);
  await expect(e.page.locator(`[data-testid="board-lane"][data-lane="${goal.id}"] [data-testid="lane-open-goal"] svg[data-hue]`)).toHaveAttribute("data-hue", hue!);
  await e.page.locator('[data-testid="board-view"][data-view="flat"]').click();
  await expect(parent).toBeVisible({ timeout: UI_MS });

  evidence("ui12-parent-card-keyboard-filters-lanes-and-drag", { order: order.slice(0, 3), contrast });
});

/** A column's goals and cards as shown, top to bottom: `goal:<id>` or the card's title. */
const columnOrder = (page: Page, col: string): Promise<string[]> =>
  column(page, col)
    .getByTestId("board-column-body")
    .evaluate((body) =>
      [...body.querySelectorAll<HTMLElement>('[data-testid="board-parent-card"], [data-testid="board-card"]')].map((el) =>
        el.dataset.testid === "board-parent-card" ? `goal:${el.dataset.goalId}` : (el.querySelector('[data-testid="card-title"]')?.textContent ?? ""),
      ),
    );

// Owner 2026-12-14: in Done a goal is not pinned on top; Done is one list, newest finish first, and
// a goal sits where its last card finished.
test("ui12-done-column-sorts-goals-by-finish", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const goal = await rpcCard(e.page, e.projectId, "Finish goal", { column: "backlog", kind: "goal" });
  const k1 = await rpcCard(e.page, e.projectId, "goal card one", { column: "backlog", parentId: goal.id });
  const k2 = await rpcCard(e.page, e.projectId, "goal card two", { column: "backlog", parentId: goal.id });
  const early = await rpcCard(e.page, e.projectId, "early plain", { column: "backlog" });
  const late = await rpcCard(e.page, e.projectId, "late plain", { column: "backlog" });
  const finish = async (id: string, title: string) => {
    await rpcMove(e.page, id, "done", 0);
    await expect(card(e.page, title)).toHaveAttribute("data-column", "done", { timeout: UI_MS });
  };

  // One card of the goal, then a plain card, then the goal's last card: the goal enters Done on top,
  // just above that last card, above the plain card that finished before it.
  await finish(k1.id, "goal card one");
  await finish(early.id, "early plain");
  await finish(k2.id, "goal card two");
  const done = column(e.page, "done");
  await expect(done.locator(`[data-testid="board-parent-card"][data-goal-id="${goal.id}"]`)).toBeVisible({ timeout: UI_MS });
  await expect.poll(() => columnOrder(e.page, "done"), { timeout: UI_MS }).toEqual([
    `goal:${goal.id}`,
    "goal card two",
    "early plain",
    "goal card one",
  ]);

  // A plain card finishing later goes above the goal: the goal is no longer pinned to the top.
  await finish(late.id, "late plain");
  await expect.poll(() => columnOrder(e.page, "done"), { timeout: UI_MS }).toEqual([
    "late plain",
    `goal:${goal.id}`,
    "goal card two",
    "early plain",
    "goal card one",
  ]);
  // The count still leaves the goal out.
  await expect(done.getByTestId("board-column-count")).toHaveText("4");
  // The board scrolls sideways: bring Done into view so the screenshot shows its order.
  await done.scrollIntoViewIfNeeded();
  await screenshot(e.page, "ui12-done-column-sorts-goals-by-finish", "done");

  // Other columns keep their goals on top (Board.dc.html).
  const other = await rpcCard(e.page, e.projectId, "Open goal", { column: "backlog", kind: "goal" });
  await rpcCard(e.page, e.projectId, "open goal card", { column: "backlog", parentId: other.id });
  await rpcCard(e.page, e.projectId, "backlog plain", { column: "backlog" });
  await expect.poll(async () => (await columnOrder(e.page, "backlog"))[0], { timeout: UI_MS }).toBe(`goal:${other.id}`);

  evidence("ui12-done-column-sorts-goals-by-finish", { doneOrder: ["late", "goal", "k2", "early", "k1"] });
});

/** Done's goals, cards and drop line as shown, top to bottom: `line`, `goal:<id>` or the card's title. */
const columnOrderWithLine = (page: Page, col: string): Promise<string[]> =>
  column(page, col)
    .getByTestId("board-column-body")
    .evaluate((body) =>
      [
        ...body.querySelectorAll<HTMLElement>(
          '[data-testid="board-drop-indicator"], [data-testid="board-parent-card"], [data-testid="board-card"]',
        ),
      ].map((el) =>
        el.dataset.testid === "board-drop-indicator"
          ? "line"
          : el.dataset.testid === "board-parent-card"
            ? `goal:${el.dataset.goalId}`
            : (el.querySelector('[data-testid="card-title"]')?.textContent ?? ""),
      ),
    );

// Follow-up (review of the Done order): Done orders by finish time, not by drops, so while a card
// is dragged over Done the drop line sits at the column's top (above a goal there too), wherever
// the pointer is, and the dropped card lands there: no line beside an unrelated card, no jump.
test("ui12-done-column-drop-line-at-the-top", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const goal = await rpcCard(e.page, e.projectId, "Line goal", { column: "backlog", kind: "goal" });
  const g1 = await rpcCard(e.page, e.projectId, "line goal card", { column: "backlog", parentId: goal.id });
  const a = await rpcCard(e.page, e.projectId, "finished first", { column: "backlog" });
  const b = await rpcCard(e.page, e.projectId, "finished second", { column: "backlog" });
  await rpcCard(e.page, e.projectId, "dragged in", { column: "backlog" });
  for (const [id, title] of [
    [a.id, "finished first"],
    [b.id, "finished second"],
    [g1.id, "line goal card"],
  ] as const) {
    await rpcMove(e.page, id, "done", 0);
    await expect(card(e.page, title)).toHaveAttribute("data-column", "done", { timeout: UI_MS });
  }
  await expect.poll(() => columnOrder(e.page, "done"), { timeout: UI_MS }).toEqual([
    `goal:${goal.id}`,
    "line goal card",
    "finished second",
    "finished first",
  ]);

  // Hover the dragged card over Done's last card (slot 2 among its cards): the line is still at the top.
  let whileDragging: string[] = [];
  await dragCard(e.page, "dragged in", "done", 2, {
    anySlot: true,
    beforeDrop: async () => {
      await expect
        .poll(async () => (await columnOrderWithLine(e.page, "done")).filter((x) => x === "line").length, { timeout: UI_MS })
        .toBe(1);
      whileDragging = await columnOrderWithLine(e.page, "done");
      await screenshot(e.page, "ui12-done-column-drop-line-at-the-top", "dragging");
    },
  });
  expect(whileDragging[0]).toBe("line");
  expect(whileDragging.slice(1)).toEqual([`goal:${goal.id}`, "line goal card", "finished second", "finished first"]);

  // Released: the card lands where the line was, at the top, and stays there.
  await expect(card(e.page, "dragged in")).toHaveAttribute("data-column", "done", { timeout: UI_MS });
  await expect.poll(() => columnOrder(e.page, "done"), { timeout: UI_MS }).toEqual([
    "dragged in",
    `goal:${goal.id}`,
    "line goal card",
    "finished second",
    "finished first",
  ]);
  await expect(column(e.page, "done").getByTestId("board-drop-indicator")).toHaveCount(0);
  await screenshot(e.page, "ui12-done-column-drop-line-at-the-top", "dropped");

  evidence("ui12-done-column-drop-line-at-the-top", { lineAt: 0, doneOrder: ["dragged", "goal", "g1", "second", "first"] });
});
