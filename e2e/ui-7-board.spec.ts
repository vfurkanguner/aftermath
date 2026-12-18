// UI 7 (owner request 2026-12-08): the board's toolbar and its cards, calm. One toolbar row (the
// project, Running, the filter; New card, Auto-pull, the merge queue chip, `…`), a slim "Needs
// you" banner only when a card needs the owner, columns with an icon and a count each, and cards
// that are a title (two lines at most) and one status row. On the real built app.
//
// How this can fail (written before the code):
// - the toolbar wraps onto a second row, or Source Control / the git line are back on the board;
// - a settings control is still loose in the header instead of in the `…` menu;
// - New card opens nothing, or a form that is not focused;
// - the filter hides the wrong cards, or Escape does not bring them back;
// - a column has no icon, or the columns are not the same width;
// - a card with every state at once (attention, rounds, merge, mode, dependency, a long title)
//   grows past three lines, or its status row wraps, in some theme.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { closeBoardSettings, openBoardSettings } from "./helpers/board-settings";
import { card, column, rpcCard } from "./helpers/board";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const withDb = (e: P13Env, run: (db: DatabaseSync) => void): void => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    run(db);
  } finally {
    db.close();
  }
};

const box = async (page: P13Env["page"], testId: string) => {
  const b = await page.getByTestId(testId).first().boundingBox();
  if (b === null) throw new Error(`${testId} has no box`);
  return b;
};

test("board-toolbar-is-one-row-with-new-card-filter-and-menu", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  await rpcCard(e.page, e.projectId, "alpha toolbar card", { column: "backlog" });
  await rpcCard(e.page, e.projectId, "beta toolbar card", { column: "todo" });
  await expect(card(e.page, "alpha toolbar card")).toBeVisible({ timeout: UI_MS });

  // One row: every control's middle is inside the toolbar's single line.
  const bar = await box(e.page, "board-toolbar");
  const row = e.page.getByTestId("board-toolbar").locator('[data-slot="toolbar"]');
  const rowBox = (await row.boundingBox())!;
  expect(rowBox.height, "one toolbar row").toBeLessThanOrEqual(49);
  for (const id of ["board-title", "board-running", "board-filter", "board-new-card", "board-auto-pull", "board-merge-chip", "board-settings-open"]) {
    const b = await box(e.page, id);
    const mid = b.y + b.height / 2;
    expect(mid, `${id} sits in the toolbar row`).toBeGreaterThan(rowBox.y);
    expect(mid, `${id} sits in the toolbar row`).toBeLessThan(rowBox.y + rowBox.height);
  }
  // UI v2 (Shared board card 1): the sources row sits under the toolbar, and nothing else while no
  // card needs the owner. Since the 2026-12-14 design sync it holds one Import button (Jira's and
  // Linear's logos, "Import", a caret) and no source chips.
  const sources = await box(e.page, "board-sources");
  expect(bar.height, "only the sources row under the toolbar while no card needs the owner").toBeLessThanOrEqual(
    rowBox.height + sources.height + 1,
  );
  await expect(e.page.getByTestId("board-source")).toHaveCount(0);
  await expect(e.page.getByTestId("board-source-add")).toHaveCount(0);
  const importButton = e.page.getByTestId("board-import");
  await expect(importButton).toHaveAccessibleName("Import from Jira or Linear");
  await expect(importButton).toHaveText("Import");
  await expect(importButton.locator("[data-source-logo]")).toHaveCount(2);
  const logos = await importButton.locator("[data-source-logo]").evaluateAll((els) => els.map((el) => el.getBoundingClientRect()));
  expect(logos.map((r) => Math.round(r.width)), "two 18 px logo tiles").toEqual([18, 18]);
  expect(Math.round(logos[1]!.left - logos[0]!.right), "the Linear tile overlaps the Jira one by 5 px").toBe(-5);
  expect(Math.round((await box(e.page, "board-import")).height), "a 28 px button").toBe(28);
  // In every theme: the hairline outline, the text colour, and each tile ringed in the surface.
  for (const theme of DS_THEMES) {
    await applyTheme(e.page, theme);
    const look = await importButton.evaluate((el) => {
      const cs = getComputedStyle(el);
      const tile = getComputedStyle(el.querySelector("[data-source-logo]") as Element);
      return { shadow: cs.boxShadow, color: cs.color, tileShadow: tile.boxShadow, tileBg: tile.backgroundColor };
    });
    expect(look.shadow, `${theme.id}: the button's hairline`).toContain("inset");
    expect(look.tileShadow, `${theme.id}: each tile ringed in the surface`).not.toBe("none");
    expect(look.tileBg, `${theme.id}: the tile's fill`).not.toBe("rgba(0, 0, 0, 0)");
    if (theme.id === "graphite" || theme.id === "daylight") await screenshot(e.page, "board-import-button-in-every-theme", theme.id);
  }
  await applyTheme(e.page, DS_THEMES[0]);
  await expect(e.page.getByTestId("needs-you-strip")).toHaveCount(0);
  // Source Control and the git line live in the sidebar (UI 2); the settings in Board settings
  // (the gear), the old `…` menu gone (2026-12-19).
  const board = e.page.getByTestId("board-panel");
  for (const id of ["board-git-line", "board-scm-open", "board-menu", "board-test-settings-open", "board-orphans-open", "board-settings", "board-merge-pause"]) {
    await expect(board.getByTestId(id), id).toHaveCount(0);
  }
  await screenshot(e.page, "board-toolbar-is-one-row-with-new-card-filter-and-menu", "toolbar");

  // Each column: an icon, its label and count; all the same width.
  const widths = await e.page.getByTestId("board-column").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().width)));
  expect(new Set(widths).size, `equal columns: ${widths.join(", ")}`).toBe(1);
  for (const id of ["backlog", "todo", "in_progress", "review", "test", "merge", "done"]) {
    await expect(column(e.page, id).getByTestId("board-column-header").locator("svg").first()).toBeVisible();
  }
  await expect(column(e.page, "in_progress").getByTestId("board-column-empty")).toBeVisible();

  // The gear: Board settings, agents at once in General, each old menu item in its section.
  const sheet = await openBoardSettings(e.page, "general");
  await expect(sheet.getByTestId("board-settings-value")).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, "board-toolbar-is-one-row-with-new-card-filter-and-menu", "menu");
  await openBoardSettings(e.page, "advanced");
  for (const id of ["board-test-settings", "board-agent-settings", "board-merge-settings", "board-orphans", "board-card-key-settings", "board-environment"]) {
    await expect(sheet.getByTestId(id), id).toHaveCount(1);
  }
  await openBoardSettings(e.page, "workflow");
  await expect(e.page.getByTestId("board-pipeline-settings")).toBeVisible({ timeout: UI_MS });
  await closeBoardSettings(e.page);
  await expect(e.page.getByTestId("board-pipeline-settings")).toHaveCount(0, { timeout: UI_MS });

  // New card: Backlog's form opens, focused; Enter creates the card.
  await e.page.getByTestId("board-new-card").click();
  const input = column(e.page, "backlog").getByTestId("new-card-input");
  await expect(input).toBeFocused({ timeout: UI_MS });
  await input.fill("gamma from the toolbar");
  await input.press("Enter");
  await expect(column(e.page, "backlog").getByTestId("board-card").filter({ hasText: "gamma from the toolbar" })).toBeVisible({ timeout: UI_MS });

  // The filter hides the cards whose title does not hold it; Escape brings them back.
  const filter = e.page.getByTestId("board-filter");
  await filter.fill("ALPHA");
  await expect(card(e.page, "alpha toolbar card")).toBeVisible();
  await expect(card(e.page, "beta toolbar card")).toBeHidden();
  await expect(column(e.page, "todo").getByTestId("board-column-empty")).toHaveText("No matching cards");
  // While filtering, the header says how many of the column's cards show: none of its one.
  await expect(column(e.page, "todo").getByTestId("board-column-count")).toHaveText("0/1");
  await screenshot(e.page, "board-toolbar-is-one-row-with-new-card-filter-and-menu", "filtered");
  await filter.press("Escape");
  await expect(filter).toHaveValue("");
  await expect(card(e.page, "beta toolbar card")).toBeVisible();
  evidence("board-toolbar-is-one-row-with-new-card-filter-and-menu", { rowHeight: rowBox.height, widths });
});

test("board-card-with-every-badge-state-stays-within-three-lines-in-every-theme", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr);
  const dep = await rpcCard(e.page, e.projectId, "the card it waits on", { column: "backlog" });
  const long =
    "A card with a very long title that would run onto three or four lines of the column if nothing clamped it at two";
  const busy = await rpcCard(e.page, e.projectId, long, { column: "backlog", permissionMode: "ask", dependsOn: [dep.id] });
  const plain = await rpcCard(e.page, e.projectId, "plain card", { column: "backlog" });
  await closeP13(tr, e);
  withDb(e, (db) => {
    db.prepare(
      `UPDATE cards SET column_id = 'review', attention = 'rounds-exhausted', last_error = ?, auto_rounds = 3,
         merge_state = 'failed', merge_reason = ? WHERE id = ?`,
    ).run("Automatic rounds used up; waiting for the owner.", "Check failed: pnpm test exited 1 after a long run of output", busy.id);
  });
  e = await relaunchP13(tr, e);
  const busyCard = card(e.page, long);
  await expect(busyCard).toBeVisible({ timeout: UI_MS });
  // Every state is on the card at once.
  for (const id of ["card-badge", "card-attention-icon", "card-rounds", "card-merge-badge", "card-mode-chip", "card-dependency-lock", "card-agent"]) {
    await expect(busyCard.getByTestId(id), id).toHaveCount(1);
  }

  const measure = () =>
    busyCard.getByTestId("board-card-handle").evaluate((handle) => {
      const title = handle.querySelector<HTMLElement>('[data-testid="card-title"]')!;
      const row = handle.querySelector<HTMLElement>('[data-testid="card-status-row"]')!;
      const status = handle.querySelector<HTMLElement>('[data-testid="card-status"]')!;
      const footer = handle.querySelector<HTMLElement>('[data-testid="card-footer"]')!;
      const lh = parseFloat(getComputedStyle(title).lineHeight);
      const s = getComputedStyle(handle);
      const inner = handle.getBoundingClientRect().height - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom);
      return {
        titleLines: Math.round(title.getBoundingClientRect().height / lh),
        rowHeight: row.getBoundingClientRect().height,
        rowGap: parseFloat(getComputedStyle(row).marginTop),
        footerHeight: footer.getBoundingClientRect().height,
        footerGap: parseFloat(getComputedStyle(footer).marginTop),
        statusWraps: status.scrollHeight > status.clientHeight + 1,
        statusCut: status.scrollWidth > status.clientWidth,
        lineHeight: lh,
        inner,
        rowLines: Math.round(row.getBoundingClientRect().height / parseFloat(getComputedStyle(status).lineHeight)),
      };
    });

  const seen: Record<string, unknown> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(e.page, theme);
    const m = await measure();
    seen[theme.id] = m;
    expect(m.titleLines, `${theme.id}: the title is clamped at two lines`).toBeLessThanOrEqual(2);
    expect(m.rowLines, `${theme.id}: one status row`).toBe(1);
    expect(m.statusWraps, `${theme.id}: the status line never wraps`).toBe(false);
    // Two title lines, the status row and the footer (UI v2), each under its top margin.
    expect(m.inner, `${theme.id}: the card face is the title, one row and the footer`).toBeLessThanOrEqual(
      2 * m.lineHeight + m.rowGap + m.rowHeight + m.footerGap + m.footerHeight + 1,
    );
    if (theme.id === "graphite" || theme.id === "daylight") {
      await screenshot(e.page, "board-card-with-every-badge-state-stays-within-three-lines-in-every-theme", theme.id);
    }
  }
  await applyTheme(e.page, DS_THEMES[0]);

  // A plain card is the title and its footer (the agent mark there), with no status row.
  const plainCard = e.page.locator(`[data-testid="board-card"][data-card-id="${plain.id}"]`);
  await expect(plainCard.getByTestId("card-status-row")).toHaveCount(0);
  await expect(plainCard.getByTestId("card-footer").getByTestId("card-agent")).toHaveCount(1);
  await expect(plainCard.getByTestId("card-source")).toHaveAttribute("data-source", "aftermath");
  // Shared board follow-up (f7f681138): the scratch home's default account ("Claude (default)") has
  // no login, so its owner is unknown: the agent alone, never the account's name as a person
  // ("Assigned to Claude for Claude" with a "C" avatar).
  const assignee = plainCard.getByTestId("card-footer").getByTestId("card-agent");
  await expect(assignee).toHaveAttribute("aria-label", "Assigned to Claude");
  await expect(assignee).toHaveAttribute("title", "Claude");
  await expect(assignee.getByTestId("card-owner")).toHaveCount(0);
  evidence("board-card-with-every-badge-state-stays-within-three-lines-in-every-theme", seen);
});
