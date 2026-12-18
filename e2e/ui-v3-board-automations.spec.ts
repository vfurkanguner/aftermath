// UI v3 P8 (BoardSettingsSheetSlack, P7f rules): the board settings sheet's Automations pane. The
// owner opens the sheet, goes to Automations, builds a rule ("card enters Review → set the bug
// label") in the rule builder, and a card moved into Review comes back with the bug label on the
// board. Then the rule's switch turns it off at once (stored off), and the "…" menu deletes it.
// On the real built app.
//
// How this can fail (written before the code):
// - the sheet has no Automations pane, or it sits elsewhere than after Workflow;
// - the builder saves a rule without a name (the client check is missing);
// - the saved rule never reaches the server, or the list does not show its "When … then …";
// - the rule is stored but never fires on a card entering the column (wrong column id);
// - the switch changes only the screen, not the stored rule;
// - Delete leaves the rule stored.
import { expect, test } from "@playwright/test";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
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

type StoredRule = { id: string; name: string; enabled: boolean; trigger: { kind: string; columnId?: string }; actions: { kind: string; label?: string }[] };

test("automations-rule-built-in-the-sheet-labels-a-card-entering-review", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  const rules = async (): Promise<StoredRule[]> => {
    const r = await rawRpc(e.page, "GetBoardRules", { projectId: e.projectId });
    if (!r.ok) throw new Error(`GetBoardRules failed: ${r.tag}`);
    return (r.value as { rules: StoredRule[] }).rules;
  };

  // The sheet: Automations sits between Workflow and Sources.
  await e.page.getByTestId("board-settings-open").click();
  const sheet = e.page.getByTestId("board-settings-sheet");
  await expect(sheet).toBeVisible({ timeout: UI_MS });
  const nav = await sheet.locator('[data-testid^="board-settings-nav-"]').evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
  expect(nav).toEqual([
    "board-settings-nav-general",
    "board-settings-nav-workflow",
    "board-settings-nav-automations",
    "board-settings-nav-sources",
    "board-settings-nav-advanced",
  ]);
  await sheet.getByTestId("board-settings-nav-automations").click();
  await expect(sheet).toHaveAttribute("data-pane", "automations");
  await expect(sheet.getByTestId("automations-empty")).toBeVisible({ timeout: UI_MS });
  await expect(sheet.getByTestId("automations-workflow-note")).toContainText("Column steps are set in Workflow");

  // The builder: Automations › New rule; no name is refused on the client.
  await sheet.getByTestId("automations-new-rule").click();
  const page = sheet.getByTestId("automation-rule-page");
  await expect(page).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("rule-crumb")).toHaveText("New rule");
  await page.getByTestId("rule-save").click();
  await expect(page.getByTestId("rule-error")).toContainText("needs a name");
  expect(await rules(), "nothing stored by a refused save").toEqual([]);

  await page.getByTestId("rule-name").fill("Review cards are bugs");
  await page.getByTestId("rule-trigger").selectOption("enters-column");
  await page.getByTestId("rule-trigger-column").selectOption("review");
  // The builder never offers what the server refuses.
  const actionKinds = await page.getByTestId("rule-action-kind").first().locator("option").evaluateAll((els) => els.map((el) => (el as HTMLOptionElement).value));
  expect(actionKinds).not.toContain("ask-owner");
  expect(actionKinds).not.toContain("update-from-main");
  await page.getByTestId("rule-action-kind").first().selectOption("add-label");
  await page.getByTestId("rule-action-label").selectOption("bug");
  await screenshot(e.page, "automations-rule-built-in-the-sheet-labels-a-card-entering-review", "builder");
  await page.getByTestId("rule-save").click();

  // Back on the list: one row, its "When … then …", on; stored as built.
  await expect(page).toHaveCount(0, { timeout: UI_MS });
  const row = sheet.getByTestId("automation-rule");
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId("automation-rule-name")).toHaveText("Review cards are bugs");
  await expect(row.getByTestId("automation-rule-summary")).toContainText("Card enters");
  await expect(row.getByTestId("automation-rule-summary")).toContainText("Set the bug label");
  await expect(row.getByTestId("automation-rule-toggle")).toBeChecked();
  const stored = await rules();
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({ name: "Review cards are bugs", enabled: true, trigger: { kind: "enters-column", columnId: "review" }, actions: [{ kind: "add-label", label: "bug" }] });
  await screenshot(e.page, "automations-rule-built-in-the-sheet-labels-a-card-entering-review", "list");

  // The rule fires: a card moved into Review gets the bug label on the board.
  await e.page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0, { timeout: UI_MS });
  const title = "automation target card";
  const c = await rpcCard(e.page, e.projectId, title);
  await expect(card(e.page, title)).toBeVisible({ timeout: UI_MS });
  await expect(card(e.page, title).getByTestId("card-type")).toHaveCount(0);
  // The rules' watch takes a board's first look (silent: no events) one throttle (1 s,
  // `BOARD_RULES_THROTTLE_MS`) after the save; a card that changed before that look is its past.
  // Nothing on screen tells that look happened, so the move waits it out.
  await e.page.waitForTimeout(2_500);
  await rpcMove(e.page, c.id, "review", 0);
  await expect(card(e.page, title).getByTestId("card-type")).toHaveAttribute("data-type", "bug", { timeout: 30_000 });
  await screenshot(e.page, "automations-rule-built-in-the-sheet-labels-a-card-entering-review", "fired");

  // The switch saves at once: the stored rule is off. Then "…" › Delete removes it.
  await e.page.getByTestId("board-settings-open").click();
  await sheet.getByTestId("board-settings-nav-automations").click();
  await row.getByTestId("automation-rule-toggle").uncheck();
  await expect.poll(async () => (await rules())[0]?.enabled, { timeout: UI_MS }).toBe(false);
  await expect(row).toHaveAttribute("data-enabled", "false");
  await row.getByTestId("automation-rule-menu").click();
  await e.page.getByTestId("automation-rule-delete").click();
  await e.page.getByTestId("automation-rule-delete-dialog-confirm").click();
  await expect(row).toHaveCount(0, { timeout: UI_MS });
  await expect.poll(async () => (await rules()).length, { timeout: UI_MS }).toBe(0);
  evidence("automations-rule-built-in-the-sheet-labels-a-card-entering-review", { cardId: c.id, rule: stored[0] });
});
