// Board settings, one place (2026-12-19): the board toolbar's `…` menu is folded into the Board
// settings sheet and the sheet is simplified (one save model, short groups, rarely used rows under
// "More"). The board's header and dock tab name the project, with the board's icon.
//
// How this can fail (written before the code):
// - the `…` menu is still in the toolbar, or one of its items has no home in the sheet;
// - the header or the tab still reads "Board" instead of the project's name;
// - a text field never saves (no Save button any more), or saves a refused value;
// - a deep link (the status bar's "Clean up workspaces") opens nothing, or the wrong group;
// - a row is shown in two places.
import { expect, test } from "@playwright/test";
import { workspace } from "./helpers/board";
import { commitField, openBoardSettings } from "./helpers/board-settings";
import { disposeP13, newP13Tracker, p13, setupP13, UI_MS } from "./helpers/phase13";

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

const TITLE = "board-settings-sheet-holds-every-board-setting";

test(TITLE, async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  const name = (await workspace(e.page)).projects.find((p) => p.project.id === e.projectId)!.project.name;

  // The header and the tab name the project; no `…` menu; the filter is one chip.
  const toolbar = e.page.getByTestId("board-toolbar");
  await expect(toolbar.getByTestId("board-project")).toHaveText(name, { timeout: UI_MS });
  await expect(toolbar.getByTestId("board-menu")).toHaveCount(0);
  const tab = e.page.locator(`[data-testid="dock-tab"][data-kind="board"][data-project-id="${e.projectId}"]`);
  await expect(tab).toContainText(name);
  const filter = await toolbar.getByTestId("board-filter").evaluate((el) => {
    const icon = el.parentElement!.querySelector("svg")!.getBoundingClientRect();
    return { iconRight: icon.right, inputLeft: el.getBoundingClientRect().left };
  });
  expect(filter.inputLeft, "the filter's text starts after its icon").toBeGreaterThan(filter.iconRight);
  await screenshot(e.page, TITLE, "header");

  // Each section once, as the owner sees it.
  const sheet = await openBoardSettings(e.page, "general");
  await expect(sheet.getByTestId("board-settings-value")).toHaveText(/\d+/, { timeout: UI_MS });
  await expect(sheet.getByTestId("board-settings-setup")).toBeVisible();
  await screenshot(e.page, TITLE, "general");
  await openBoardSettings(e.page, "workflow");
  await expect(sheet.getByTestId("pipeline-rounds")).toHaveText(/\d+/, { timeout: UI_MS });
  await screenshot(e.page, TITLE, "workflow");
  await openBoardSettings(e.page, "automations");
  await screenshot(e.page, TITLE, "automations");
  await openBoardSettings(e.page, "sources");
  await screenshot(e.page, TITLE, "sources");
  await openBoardSettings(e.page, "tests");
  await expect(sheet.getByTestId("board-test-settings")).toBeVisible();
  await screenshot(e.page, TITLE, "tests");
  await openBoardSettings(e.page, "advanced");
  for (const group of ["board-merge-settings", "board-agent-settings", "board-worktrees-settings", "board-environment", "board-card-key-settings"]) {
    await sheet.getByTestId(group).scrollIntoViewIfNeeded();
    await screenshot(e.page, TITLE, `advanced-${group}`);
  }
  // A setting is shown once.
  for (const id of ["pipeline-auto", "pipeline-update-from-main", "pipeline-rounds", "test-settings-worktree-setup", "board-settings-value"]) {
    await expect(sheet.getByTestId(id), id).toHaveCount(1);
  }

  // Agents › More: the watchdog, the default prompts, the folders and the extra environment.
  await openBoardSettings(e.page, "advanced", { more: "agent-settings-more" });
  await sheet.getByTestId("board-allowed-folders").scrollIntoViewIfNeeded();
  await screenshot(e.page, TITLE, "advanced-agents-more");

  // A field saves on blur: the card key, refused then saved.
  const key = sheet.getByTestId("card-key-settings-key");
  await key.fill("1x");
  await key.blur();
  await expect(sheet.getByTestId("card-key-settings-note")).toHaveText("Use 2–10 letters or digits, starting with a letter", { timeout: UI_MS });
  await key.fill("zq");
  await commitField(key, sheet.getByTestId("card-key-settings-saved"));
  await expect
    .poll(async () => (await workspace(e.page)).projects.find((p) => p.project.id === e.projectId)?.project.cardKey, { timeout: UI_MS })
    .toBe("ZQ");

  // The column page keeps its Save.
  await openBoardSettings(e.page, "workflow");
  await sheet.getByTestId("workflow-column").nth(2).click();
  await expect(sheet.getByTestId("column-save")).toBeVisible({ timeout: UI_MS });
  await screenshot(e.page, TITLE, "column");
  evidence(TITLE, { project: name });
});
