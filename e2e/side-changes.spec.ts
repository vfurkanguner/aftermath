// Side panel Changes (owner request 2026-12-10, "git diff on the right side, when needed"), on the
// real built app: a chat's Changes tab over its checkout.
//
// How this can fail (written before the code):
// - the tab lists another checkout's files (the root's for a worktree chat, or the other way);
// - a file shows the wrong status letter or no +/− counts; selecting it shows no diff;
// - the base switch does nothing: Uncommitted still lists a committed change, or Branch drops it;
// - an agent's edit does not appear until the owner refreshes by hand;
// - the badge does not count the changed files, or does not say which base it counts;
// - Open in Editor opens the file at line 1 instead of its first change;
// - Stage or Discard act on a card's worktree, or are offered while its agent runs.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { card, cardDetail, git, rpcCard, rpcMove } from "./helpers/board";
import { expectCssInEveryTheme } from "./helpers/design-system";
import { panelOf } from "./helpers/dock";
import { rawRpc } from "./helpers/observe";
import { sendAndWait } from "./helpers/phase10";
import { disposeTracker, newTracker, openColumn, openThreadPanel, p11, setupP10, setWindowSize, threadOf, UI_MS, WIDE_WINDOW, type P10Env } from "./helpers/phase11";
import { createWorktreeChatRpc, worktreeOfThread } from "./helpers/worktree-chat";
import { openBoardIn } from "./helpers/project";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
/** A card's run starts after the board's undo window (5 s) plus its spawn. */
const CARD_START_MS = 20_000;

test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const APP_TS = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n";

function seedFiles(repo: string): void {
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/app.ts"), APP_TS);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "changes fixtures");
}

const row = (page: Page, path: string): Locator => page.locator(`[data-testid="changes-row"][data-path="${path}"]`);
const badge = (page: Page): Locator => page.locator('[data-testid="side-tab"][data-kind="changes"]').getByTestId("changes-badge");

/** Opens the chat's column on a new Changes tab. */
async function openChanges(page: Page): Promise<Locator> {
  await openColumn(page);
  const existing = page.locator('[data-testid="side-tab"][data-kind="changes"]');
  if ((await existing.count()) > 0) await existing.first().click();
  else {
    if ((await page.getByTestId("side-kind-card").count()) === 0) await page.getByTestId("side-new-tab").click();
    await page.locator('[data-testid="side-kind-card"][data-kind="changes"]').click();
  }
  const tab = page.getByTestId("changes-tab");
  await expect(tab).toBeVisible({ timeout: UI_MS });
  return tab;
}

test("changes-root-chat-list-diff-editor-stage-discard", async () => {
  test.setTimeout(90_000);
  const e: P10Env = await setupP10(tr);
  seedFiles(e.repo);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const thread = await threadOf(e.page, e.projectId, "changes root chat");
  await openThreadPanel(e.page, thread);
  const page = e.page;
  const tab = await openChanges(page);

  // Nothing changed yet: the empty state; a root chat has no branch point to compare with.
  await expect(page.getByTestId("changes-empty")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("changes-base-branch")).toBeDisabled();
  await expect(badge(page)).toHaveCount(0);

  // A modified file and a new one: listed with M/A, counts, and the badge says 2.
  writeFileSync(join(e.repo, "src/app.ts"), "export const a = 1;\nexport const b = 20;\nexport const c = 3;\n");
  writeFileSync(join(e.repo, "notes.md"), "new\n");
  await page.getByTestId("changes-refresh").click();
  await expect(row(page, "src/app.ts")).toHaveAttribute("data-status", "M", { timeout: UI_MS });
  await expect(row(page, "notes.md")).toHaveAttribute("data-status", "A");
  await expect(row(page, "src/app.ts").getByTestId("changes-row-counts")).toContainText("+1");
  await expect(badge(page)).toHaveText("2", { timeout: UI_MS });
  // A root chat's badge counts what is uncommitted, and says so.
  await expect(badge(page)).toHaveAttribute("aria-label", "2 files uncommitted");

  // Selecting a file shows its diff; the split/unified choice is remembered.
  await row(page, "src/app.ts").locator("button").first().click();
  const file = page.getByTestId("changes-file");
  await expect(file).toHaveAttribute("data-path", "src/app.ts");
  await expect
    .poll(() => file.locator("diffs-container").evaluateAll((hs) => hs.some((h) => h.shadowRoot?.querySelector("[data-line]") !== null)), { timeout: UI_MS })
    .toBe(true);
  const style = page.getByTestId("changes-style");
  const before = await style.getAttribute("data-style");
  await style.click();
  await expect(style).not.toHaveAttribute("data-style", before ?? "");
  const stored = await page.evaluate(() => window.localStorage.getItem("aftermath.changes.diffStyle"));
  expect(stored).toBe(before === "split" ? "unified" : "split");
  await screenshot(page, "changes-root-chat-list-diff-editor-stage-discard", "listed");

  // Open in Editor: the Editor tab, at the first changed line.
  await page.getByTestId("changes-open-editor").click();
  await expect(page.getByTestId("editor-code")).toHaveAttribute("data-path", "src/app.ts", { timeout: UI_MS });
  await expect(page.locator('[data-testid="editor-code"] .cm-activeLine')).toHaveText("export const b = 20;", { timeout: UI_MS });

  // Back on Changes: the selection was kept. Stage the new file (the project checkout allows it).
  await openChanges(page);
  await expect(file).toHaveAttribute("data-path", "src/app.ts", { timeout: UI_MS });
  await row(page, "notes.md").locator("button").first().click();
  await page.getByTestId("changes-stage").click();
  await expect.poll(() => git(e.repo, "status", "--porcelain").includes("A  notes.md"), { timeout: UI_MS }).toBe(true);

  // Discard the modification, after the confirm.
  await row(page, "src/app.ts").locator("button").first().click();
  await page.getByTestId("changes-discard").click();
  // The undo is in the Source Control panel, not in this tab: the confirm says where.
  await expect(page.getByTestId("changes-discard-confirm-text")).toContainText("Source Control");
  await page.getByTestId("changes-discard-confirm").getByRole("button", { name: "Discard" }).click();
  await expect.poll(() => readFileSync(join(e.repo, "src/app.ts"), "utf8"), { timeout: UI_MS }).toBe(APP_TS);
  await expect(row(page, "src/app.ts")).toHaveCount(0, { timeout: UI_MS });
  await expect(badge(page)).toHaveText("1", { timeout: UI_MS });
  await expect(tab).toBeVisible();
});

test("changes-worktree-chat-base-switch-and-live-refresh", async () => {
  test.setTimeout(120_000);
  const e = await setupP10(tr);
  seedFiles(e.repo);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const created = await createWorktreeChatRpc(e.page, e.projectId, "Changes worktree chat");
  expect(created.ok).toBe(true);
  const id = (created as { id: string }).id;
  const page = e.page;
  await page.locator(`[data-testid="thread-row"][data-thread-id="${id}"]`).first().click();
  const panel = panelOf(page, id);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await openChanges(page);
  await expect(page.getByTestId("changes-tab")).toHaveAttribute("data-base", "default");
  await expect(page.getByTestId("changes-empty")).toBeVisible({ timeout: UI_MS });

  // The agent writes a file: it shows without a manual refresh.
  await sendAndWait(page, e.dataDir, panel, id, "wt-write changes");
  await expect(row(page, "wt-note.txt")).toHaveAttribute("data-status", "A", { timeout: UI_MS });
  await expect(badge(page)).toHaveText("1", { timeout: UI_MS });
  // The badge says which base it counts (the branch, not whatever the tab is switched to).
  await expect(badge(page)).toHaveAttribute("aria-label", "1 file changed on this branch");
  await expect(badge(page)).toHaveAttribute("title", "1 file changed on this branch");
  // A chat worktree is not a card's: no Source Control target, no stage or discard.
  await expect(page.getByTestId("changes-open-scm")).toHaveCount(0);
  await expect(page.getByTestId("changes-stage")).toHaveCount(0);

  // Committed in the worktree: gone from Uncommitted, still on the Branch.
  const wt = worktreeOfThread(e.dataDir, id);
  expect(wt).toBeDefined();
  git(wt!.path, "add", "wt-note.txt");
  git(wt!.path, "commit", "-q", "-m", "note");
  await page.getByTestId("changes-base-head").click();
  await expect(page.getByTestId("changes-tab")).toHaveAttribute("data-base", "head");
  await expect(page.getByTestId("changes-empty")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("changes-base-text")).toHaveAttribute("data-kind", "head");
  await page.getByTestId("changes-base-branch").click();
  await expect(row(page, "wt-note.txt")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("changes-base-text")).toHaveAttribute("data-kind", "branch-point");
  await screenshot(page, "changes-worktree-chat-base-switch-and-live-refresh", "branch");
});

test("changes-read-only-in-running-card-worktree", async () => {
  test.setTimeout(120_000);
  const e = await setupP10(tr);
  seedFiles(e.repo);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  // A card whose scripted turn never ends: its worktree is the agent's while it runs.
  const held = await rpcCard(e.page, e.projectId, "hang changes card");
  await rpcMove(e.page, held.id, "in_progress", 0);
  type Targets = { targets: Array<{ cardId: string | null; running: boolean }> };
  await expect
    .poll(
      async () => {
        const r = await rawRpc(e.page, "EditorTargets", { projectId: e.projectId });
        return r.ok ? (r.value as Targets).targets.find((x) => x.cardId === held.id)?.running === true : false;
      },
      { timeout: CARD_START_MS, intervals: [500] },
    )
    .toBe(true);
  const worktree = (await cardDetail(e.page, held.id)).worktree;
  expect(worktree).not.toBeNull();
  writeFileSync(join(worktree!.path, "src/app.ts"), `${APP_TS}export const d = 4;\n`);

  // The card's chat, from its drawer.
  const page = e.page;
  await openBoardIn(page, e.projectId);
  await card(page, "hang changes card").getByTestId("board-card-handle").click();
  const drawer = page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  // UI v2 audit detail pass (CardDrawer.dc.html): Open thread is 28 high, padded 10, at 12 px.
  const openThread = drawer.getByTestId("drawer-open-thread");
  await expectCssInEveryTheme(page, [
    [openThread, "height", "28px"],
    [openThread, "padding-left", "10px"],
    [openThread, "font-size", "12px"],
  ]);
  await drawer.getByTestId("drawer-open-thread").click();
  await openChanges(page);

  await expect(row(page, "src/app.ts")).toHaveAttribute("data-status", "M", { timeout: UI_MS });
  await expect(page.getByTestId("changes-readonly")).toContainText("An agent is running on this card", { timeout: UI_MS });
  await expect(page.getByTestId("changes-stage")).toHaveCount(0);
  await expect(page.getByTestId("changes-discard")).toHaveCount(0);
  await screenshot(page, "changes-read-only-in-running-card-worktree", "read-only");

  // Open in Source Control: the card's worktree, the file selected.
  await page.getByTestId("changes-open-scm").click();
  const scm = page.getByTestId("scm-panel");
  await expect(scm).toBeVisible({ timeout: UI_MS });
  await expect(scm.locator('[data-testid="scm-row"][data-path="src/app.ts"][data-selected="true"]')).toBeVisible({ timeout: UI_MS });
  expect(readFileSync(join(worktree!.path, "src/app.ts"), "utf8")).toBe(`${APP_TS}export const d = 4;\n`);
});
