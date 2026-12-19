// UI v3 P8a: the board features the sheets left out, on the real built app.
// - The board's icon, picked in Settings › General, shows in the sheet's header and the sidebar's
//   Board card; Archive takes the board out of the boards menu into its "Archived" section, from
//   which Restore brings it back.
// - The board's default account is stored for the board.
// - Duplicate board makes a board for another checkout with this one's columns and icon, no cards.
// - Workflow columns reorder by drag (and Alt+Arrow), only within their stage.
// - Board setup's Dry run streams its steps and removes its worktree.
// - Within-stage chaining: Code review approved → Security review (both Review) runs a second
//   review before the card leaves Review.
//
// How this can fail (written before the code):
// - the icon is stored but the header or the sidebar still shows the Aftermath mark;
// - an archived board stays in the boards menu, or Restore does not bring it back;
// - Duplicate copies nothing (or copies the cards), or takes a folder a board already runs;
// - a drag moves a column into another stage, or the drop never reaches the server;
// - the dry run never ends, ends without its steps, or leaves its worktree or branch behind;
// - an approve in Code review leaves Review at once, skipping the Security review column.
import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { boardSnapshot, card, makeBoardRepo, rpcCard, rpcMove, workspace } from "./helpers/board";
import { comboboxValues, pickComboboxOption } from "./helpers/combobox";
import { rawRpc } from "./helpers/observe";
import { addProjectRpc } from "./helpers/phase9";
import { disposeP13, newP13Tracker, p13, runsOf, setupP13, UI_MS } from "./helpers/phase13";
import { PIPELINE_ENV, PIPELINE_TURN_MS, pipelineDetail } from "./helpers/pipeline";
import { stubFolderDialog } from "./helpers/project";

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

type Column = { id: string; name: string; countsAs: string; action?: string; onApproved?: string };
const FIXED: Column[] = [
  { id: "backlog", name: "Backlog", countsAs: "backlog" },
  { id: "todo", name: "To do", countsAs: "todo" },
  { id: "in_progress", name: "In progress", countsAs: "in_progress" },
  { id: "review", name: "Code review", countsAs: "review" },
  { id: "test", name: "Test", countsAs: "test" },
  { id: "merge", name: "Merge", countsAs: "merge" },
  { id: "done", name: "Done", countsAs: "done" },
];
/** The fixed columns with a Security review after Code review (Code review approved → Security review). */
const withSecurity = (): Column[] => {
  const cols = FIXED.map((c) => (c.id === "review" ? { ...c, onApproved: "security" } : { ...c }));
  cols.splice(4, 0, { id: "security", name: "Security review", countsAs: "review", action: "security" });
  return cols;
};
const ok = async <T>(r: Promise<{ ok: boolean; value?: unknown; tag?: string }>): Promise<T> => {
  const out = await r;
  if (!out.ok) throw new Error(`rpc failed: ${out.tag}`);
  return out.value as T;
};
const openSheet = async (page: import("@playwright/test").Page) => {
  await page.getByTestId("board-settings-open").click();
  const sheet = page.getByTestId("board-settings-sheet");
  await expect(sheet).toBeVisible({ timeout: UI_MS });
  return sheet;
};

test("p8a-icon-shows-everywhere-and-archive-restores-from-the-boards-menu", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  // A second board, so the sidebar keeps a Board card while this one is archived.
  await addProjectRpc(e.page, makeBoardRepo());
  const sheet = await openSheet(e.page);
  await expect(sheet.getByTestId("board-settings-mark")).toHaveAttribute("data-icon", "none");
  await sheet.getByTestId("board-settings-icon").click();
  await e.page.locator('[data-testid="board-icon-option"][data-icon="bug"]').click();
  await expect(sheet.getByTestId("board-settings-mark")).toHaveAttribute("data-icon", "bug", { timeout: UI_MS });
  await expect.poll(async () => (await workspace(e.page)).projects.find((p) => p.project.id === e.projectId)?.project as unknown, { timeout: UI_MS })
    .toMatchObject({ icon: "bug" });
  await screenshot(e.page, "p8a-icon", "sheet");

  // Archive (asks first): the board leaves the boards menu for its Archived section.
  await sheet.getByTestId("board-settings-archive").click();
  await e.page.getByTestId("board-archive-confirm").getByRole("button", { name: "Archive board" }).click();
  await expect(sheet.getByTestId("board-settings-archive")).toHaveAttribute("data-archived", "true", { timeout: UI_MS });
  await e.page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0, { timeout: UI_MS });
  await e.page.getByTestId("sidebar-board-switch").click();
  const menu = e.page.getByTestId("sidebar-boards-menu");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  await expect(menu.locator(`[data-testid="sidebar-board-option"][data-project-id="${e.projectId}"]`)).toHaveCount(0);
  const archived = menu.locator(`[data-testid="sidebar-board-archived"][data-project-id="${e.projectId}"]`);
  await expect(archived).toHaveCount(1);
  await screenshot(e.page, "p8a-archive", "menu");
  await archived.click();
  await expect.poll(async () => (await workspace(e.page)).projects.find((p) => p.project.id === e.projectId)?.project as unknown, { timeout: UI_MS })
    .not.toHaveProperty("archivedAt");
  await e.page.getByTestId("sidebar-board-switch").click();
  const option = menu.locator(`[data-testid="sidebar-board-option"][data-project-id="${e.projectId}"]`);
  await expect(option).toHaveCount(1, { timeout: UI_MS });
  await expect(option.getByTestId("sidebar-board-option-mark")).toHaveAttribute("data-icon", "bug");
  await e.page.keyboard.press("Escape");
  evidence("p8a-icon-shows-everywhere-and-archive-restores-from-the-boards-menu", { projectId: e.projectId });
});

test("p8a-duplicate-board-copies-settings-not-cards-and-default-account-is-stored", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  await ok(rawRpc(e.page, "SetBoardColumns", { projectId: e.projectId, columns: withSecurity() }));
  await ok(rawRpc(e.page, "SetBoardIcon", { projectId: e.projectId, icon: "code" }));
  await rpcCard(e.page, e.projectId, "a card that stays here");

  // The board's default account: the first account, stored for this board only.
  const sheet = await openSheet(e.page);
  const account = sheet.getByTestId("board-settings-account");
  await expect(account).toBeEnabled({ timeout: UI_MS });
  // The first account after "Board default".
  const first = (await comboboxValues(e.page, account))[1];
  expect(first).toBeDefined();
  await pickComboboxOption(e.page, account, first!);
  await expect
    .poll(async () => ((await ok<{ defaultAccountId?: string | null }>(rawRpc(e.page, "GetBoardAgents", { projectId: e.projectId }))).defaultAccountId), { timeout: UI_MS })
    .toBe(first);

  // A folder a board already runs is refused; another checkout gets the copy.
  await stubFolderDialog(e.launched.app, e.repo);
  await sheet.getByTestId("board-settings-duplicate").click();
  await expect(sheet.getByTestId("board-settings-general-error")).toContainText("already runs", { timeout: UI_MS });
  const clone = makeBoardRepo();
  await stubFolderDialog(e.launched.app, clone);
  await sheet.getByTestId("board-settings-duplicate").click();
  await expect(sheet).toHaveCount(0, { timeout: UI_MS });
  let copyId = "";
  await expect
    .poll(async () => {
      const p = (await workspace(e.page)).projects.find((x) => x.project.id !== e.projectId);
      copyId = p?.project.id ?? "";
      return p?.project as unknown;
    }, { timeout: UI_MS })
    .toMatchObject({ icon: "code" });
  const cols = await ok<{ custom: boolean; columns: Column[] }>(rawRpc(e.page, "GetBoardColumns", { projectId: copyId }));
  expect(cols.custom).toBe(true);
  expect(cols.columns.map((c) => c.id)).toEqual(withSecurity().map((c) => c.id));
  const agents = await ok<{ defaultAccountId?: string | null }>(rawRpc(e.page, "GetBoardAgents", { projectId: copyId }));
  expect(agents.defaultAccountId).toBe(first);
  expect((await boardSnapshot(e.page, copyId)).cards).toHaveLength(0);
  expect((await boardSnapshot(e.page, e.projectId)).cards).toHaveLength(1);
  await screenshot(e.page, "p8a-duplicate", "copy");
  evidence("p8a-duplicate-board-copies-settings-not-cards-and-default-account-is-stored", { source: e.projectId, copy: copyId });
});

test("p8a-workflow-columns-reorder-by-drag-within-their-stage", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  await ok(rawRpc(e.page, "SetBoardColumns", { projectId: e.projectId, columns: withSecurity() }));
  const sheet = await openSheet(e.page);
  await sheet.getByTestId("board-settings-nav-workflow").click();
  const row = (id: string) => sheet.locator(`[data-testid="workflow-column"][data-column-id="${id}"]`);
  await expect(row("security")).toBeVisible({ timeout: UI_MS });
  const ids = async () => (await ok<{ columns: Column[] }>(rawRpc(e.page, "GetBoardColumns", { projectId: e.projectId }))).columns.map((c) => c.id);

  // Security review dragged above Code review: both Review, so it moves.
  await row("security").dragTo(row("review"));
  await expect.poll(ids, { timeout: UI_MS }).toEqual(["backlog", "todo", "in_progress", "security", "review", "test", "merge", "done"]);
  // Dragged onto Test (another stage): nothing moves.
  await row("security").dragTo(row("test"));
  await e.page.waitForTimeout(500);
  expect(await ids()).toEqual(["backlog", "todo", "in_progress", "security", "review", "test", "merge", "done"]);
  // The keyboard way back: Alt+ArrowDown.
  await row("security").focus();
  await e.page.keyboard.press("Alt+ArrowDown");
  await expect.poll(ids, { timeout: UI_MS }).toEqual(withSecurity().map((c) => c.id));
  await screenshot(e.page, "p8a-reorder", "workflow");
});

test("p8a-board-setup-dry-run-streams-its-steps-and-removes-its-worktree", async () => {
  test.setTimeout(240_000);
  const e = await setupP13(tr);
  // Checks that pass anywhere: the dry run is about the steps, not this repo's tooling.
  await ok(rawRpc(e.page, "SetMergeSettings", { projectId: e.projectId, checks: ["git status --short"] }));
  await ok(rawRpc(e.page, "ApplyBoardSetup", { projectId: e.projectId, worktreeSetup: "echo setup > .setup-ran" }));

  await e.page.getByTestId("sidebar-board-switch").click();
  await e.page.getByTestId("sidebar-board-new").click();
  const sheet = e.page.getByTestId("new-board-sheet");
  await expect(sheet).toBeVisible({ timeout: UI_MS });
  await sheet.getByTestId("new-board-project").click();
  await e.page.getByTestId("new-board-project-option").first().click();
  await sheet.getByTestId("new-board-continue").click();
  const setup = e.page.getByTestId("board-setup-sheet");
  await expect(setup).toBeVisible({ timeout: UI_MS });
  const button = setup.getByTestId("board-setup-dry-run-button");
  await expect(button).toBeEnabled({ timeout: 30_000 });
  await button.click();
  const panel = setup.getByTestId("board-setup-dry-run");
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await expect(panel).toHaveAttribute("data-state", "passed", { timeout: 180_000 });
  const steps = await panel.getByTestId("dry-run-step").evaluateAll((els) =>
    els.map((el) => `${el.getAttribute("data-kind")}:${el.getAttribute("data-state")}`),
  );
  expect(steps[0]).toBe("worktree:passed");
  expect(steps).toContain("setup:passed");
  expect(steps).toContain("check:passed");
  expect(steps.at(-1)).toBe("cleanup:passed");
  await screenshot(e.page, "p8a-dry-run", "passed");
  // Nothing left behind: one worktree (the checkout) and no dry-run branch.
  const worktrees = execFileSync("git", ["-C", e.repo, "worktree", "list", "--porcelain"], { encoding: "utf8" });
  expect(worktrees.split("\n").filter((l) => l.startsWith("worktree ")).length).toBe(1);
  const branches = execFileSync("git", ["-C", e.repo, "branch", "--list", "*dry-run*"], { encoding: "utf8" });
  expect(branches.trim()).toBe("");
  evidence("p8a-board-setup-dry-run-streams-its-steps-and-removes-its-worktree", { steps });
});

test("p8a-code-review-approved-runs-security-review-before-leaving-review", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 10);
  const e = await setupP13(tr, PIPELINE_ENV);
  await ok(rawRpc(e.page, "SetBoardColumns", { projectId: e.projectId, columns: withSecurity() }));
  const c = await rpcCard(e.page, e.projectId, "pipe-approve chained review");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const activity = async () => (await pipelineDetail(e, c.id)).activity.map((a) => a.text);
  await expect.poll(activity, { timeout: PIPELINE_TURN_MS * 6, intervals: [500] }).toContain("Approved: on to Security review");
  // The second review ran in Security review, then the card left Review.
  await expect
    .poll(async () => (await runsOf(e, c.id)).filter((r) => r === "review:completed").length, { timeout: PIPELINE_TURN_MS * 4, intervals: [500] })
    .toBe(2);
  await expect(card(e.page, "pipe-approve chained review")).not.toHaveAttribute("data-column", "review", { timeout: PIPELINE_TURN_MS * 2 });
  evidence("p8a-code-review-approved-runs-security-review-before-leaving-review", { runs: await runsOf(e, c.id) });
});
