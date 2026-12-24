// Side panel Editor (owner request 2026-12-10, "a simple IDE on the right side"), on the real
// built app: a chat's Editor tab over its checkout.
//
// How this can fail (written before the code):
// - the tree lists `.git`, `node_modules` or ignored files, or shows no git dot on a changed file;
// - a file opens empty or in the wrong checkout; an edit is not saved, or saved over a change made
//   on disk meanwhile (the etag must stop it);
// - quick open or project search cannot find the file, or a result opens at the wrong line;
// - a `path:line` in a chat message is plain text, or opens the file without going to the line;
// - an external change to a clean open file is not picked up; a dirty one is silently replaced
//   instead of showing the conflict bar;
// - a write into a card's worktree goes through while that card's agent runs;
// - closing the Editor tab or trashing a folder drops unsaved buffers without the app's confirm.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { cardDetail, git, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { sendAndWait } from "./helpers/phase10";
import { disposeTracker, newTracker, openColumn, openThreadPanel, p11, setupP10, setWindowSize, threadOf, UI_MS, WIDE_WINDOW, type P10Env } from "./helpers/phase11";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
/** A card's run starts after the board's undo window (5 s) plus its spawn. */
const CARD_START_MS = 20_000;
/** The server polls open files every 500 ms; a reload lands within this. */
const WATCH_MS = 10_000;

test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const APP_TS = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n";

/** The project's files: committed sources, an ignored build folder, a dependency folder. */
function seedFiles(repo: string): void {
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "dist"), { recursive: true });
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "src/app.ts"), APP_TS);
  writeFileSync(join(repo, "src/util.ts"), "// the needle is here\nexport const n = 0;\n");
  writeFileSync(join(repo, ".gitignore"), "dist/\nnode_modules/\n");
  writeFileSync(join(repo, "dist/out.js"), "built\n");
  writeFileSync(join(repo, "node_modules/dep/index.js"), "dep\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "editor fixtures");
}

const treeRow = (page: Page, path: string) => page.locator(`[data-testid="editor-tree-row"][data-path="${path}"]`);
const code = (page: Page) => page.getByTestId("editor-code");
const content = (page: Page) => page.locator('[data-testid="editor-code"] .cm-content');
const activeLine = (page: Page) => page.locator('[data-testid="editor-code"] .cm-activeLine');
const docTab = (page: Page, path: string) => page.locator(`[data-testid="editor-doc-tab"][data-path="${path}"]`);

/** A chat on the project, its column open on a new Editor tab. */
async function openEditor(e: P10Env, title: string) {
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const thread = await threadOf(e.page, e.projectId, title);
  const panel = await openThreadPanel(e.page, thread);
  await openColumn(e.page);
  await e.page.locator('[data-testid="side-kind-card"][data-kind="editor"]').click();
  await expect(e.page.getByTestId("editor-tab")).toBeVisible({ timeout: UI_MS });
  await expect(treeRow(e.page, "src")).toBeVisible({ timeout: UI_MS });
  return { thread, panel };
}

async function openPath(page: Page, path: string): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const dir = treeRow(page, parts.slice(0, i).join("/"));
    if ((await dir.getAttribute("aria-expanded")) !== "true") await dir.click();
  }
  await treeRow(page, path).click();
  await expect(code(page)).toHaveAttribute("data-path", path, { timeout: UI_MS });
}

/** Types at the end of the open file. */
async function typeAtEnd(page: Page, text: string): Promise<void> {
  await content(page).click();
  await page.keyboard.press("Meta+End");
  await page.keyboard.type(text);
}

test("editor-tree-edit-save-quick-open-search", async () => {
  test.setTimeout(90_000);
  const e = await setupP10(tr);
  seedFiles(e.repo);
  writeFileSync(join(e.repo, "notes.md"), "untracked\n");
  await openEditor(e, "editor chat");
  const page = e.page;

  // The tree: sources and the untracked note; never .git, node_modules or the ignored dist/.
  await expect(treeRow(page, ".gitignore")).toBeVisible();
  for (const hidden of [".git", "node_modules", "dist"]) await expect(treeRow(page, hidden)).toHaveCount(0);
  await expect(treeRow(page, "notes.md").getByTestId("editor-tree-mark")).toHaveAttribute("data-mark", "untracked", { timeout: UI_MS });

  // Open from the tree, edit, ⌘S.
  await openPath(page, "src/app.ts");
  await expect(content(page)).toContainText("export const c = 3;");
  await typeAtEnd(page, "export const d = 4;");
  await expect(docTab(page, "src/app.ts")).toHaveAttribute("data-dirty", "true");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => readFileSync(join(e.repo, "src/app.ts"), "utf8"), { timeout: UI_MS }).toBe(`${APP_TS}export const d = 4;`);
  await expect(docTab(page, "src/app.ts")).toHaveAttribute("data-dirty", "false");
  await expect(treeRow(page, "src/app.ts").getByTestId("editor-tree-mark")).toHaveAttribute("data-mark", "modified", { timeout: UI_MS });
  await expect(treeRow(page, "src").getByTestId("editor-tree-mark")).toBeVisible();
  await expect(page.getByTestId("editor-status")).toContainText("TypeScript");
  await screenshot(page, "editor-tree-edit-save-quick-open-search", "saved");

  // ⌘P quick open: fuzzy, opens the file.
  await page.keyboard.press("Meta+p");
  await page.getByTestId("editor-quick-open-input").fill("utl");
  await expect(page.getByTestId("editor-quick-open-item").first()).toHaveAttribute("data-path", "src/util.ts", { timeout: UI_MS });
  await page.keyboard.press("Enter");
  await expect(code(page)).toHaveAttribute("data-path", "src/util.ts", { timeout: UI_MS });
  await expect(content(page)).toContainText("the needle is here");

  // ⌘⇧F project search: a result jumps to its line.
  await expect(content(page)).toBeFocused();
  await page.keyboard.press("Meta+Shift+f");
  const input = page.getByTestId("editor-search-input");
  await expect(input).toBeFocused({ timeout: UI_MS });
  await input.fill("const c");
  await page.keyboard.press("Enter");
  const result = page.locator('[data-testid="editor-search-result"][data-path="src/app.ts"]');
  await expect(result).toHaveAttribute("data-line", "3", { timeout: UI_MS });
  // Nothing from the ignored or hidden folders.
  await expect(page.locator('[data-testid="editor-search-result"][data-path^="dist/"]')).toHaveCount(0);
  await result.click();
  await expect(code(page)).toHaveAttribute("data-path", "src/app.ts", { timeout: UI_MS });
  await expect(activeLine(page)).toHaveText("export const c = 3;", { timeout: UI_MS });
  await screenshot(page, "editor-tree-edit-save-quick-open-search", "search");
});

test("editor-external-change-reloads-clean-and-conflicts-dirty", async () => {
  test.setTimeout(90_000);
  const e = await setupP10(tr);
  seedFiles(e.repo);
  await openEditor(e, "editor watch chat");
  const page = e.page;
  await openPath(page, "src/app.ts");
  const file = join(e.repo, "src/app.ts");

  // Clean: an agent's write reloads it in place, with a quiet notice.
  writeFileSync(file, "export const a = 42;\n");
  await expect(content(page)).toContainText("export const a = 42;", { timeout: WATCH_MS });
  await expect(page.getByTestId("editor-notice")).toContainText("Reloaded", { timeout: UI_MS });
  await expect(docTab(page, "src/app.ts")).toHaveAttribute("data-dirty", "false");

  // Dirty: the conflict bar, never a silent replace.
  await typeAtEnd(page, "\nexport const mine = 1;");
  await expect(docTab(page, "src/app.ts")).toHaveAttribute("data-dirty", "true");
  writeFileSync(file, "agent wrote this\n");
  const bar = page.getByTestId("editor-conflict-bar");
  await expect(bar).toContainText("Changed on disk", { timeout: WATCH_MS });
  await expect(content(page)).toContainText("export const mine = 1;");
  // ⌘S while in conflict writes nothing.
  await content(page).click();
  await page.keyboard.press("Meta+s");
  await expect(page.getByTestId("editor-message")).toContainText("changed on disk", { timeout: UI_MS });
  expect(readFileSync(file, "utf8")).toBe("agent wrote this\n");
  await screenshot(page, "editor-external-change-reloads-clean-and-conflicts-dirty", "conflict");

  // Compare shows both sides.
  await page.getByTestId("editor-conflict-compare").click();
  await expect(page.getByTestId("editor-compare")).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("editor-compare")).toHaveCount(0);

  // Keep mine: the next save overwrites what is on disk.
  await page.getByTestId("editor-conflict-keep").click();
  await expect(bar).toHaveCount(0);
  await content(page).click();
  await page.keyboard.press("Meta+s");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: UI_MS }).toBe("export const a = 42;\n\nexport const mine = 1;");

  // Reload: mine is dropped, the disk's text taken.
  await typeAtEnd(page, "\nexport const again = 2;");
  writeFileSync(file, "second agent write\n");
  await expect(bar).toBeVisible({ timeout: WATCH_MS });
  await page.getByTestId("editor-conflict-reload").click();
  await expect(bar).toHaveCount(0);
  await expect(content(page)).toHaveText("second agent write", { timeout: UI_MS });
  await expect(docTab(page, "src/app.ts")).toHaveAttribute("data-dirty", "false");
});

test("editor-open-path-line-from-chat", async () => {
  test.setTimeout(90_000);
  const e = await setupP10(tr);
  seedFiles(e.repo);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const thread = await threadOf(e.page, e.projectId, "editor link chat");
  const panel = await openThreadPanel(e.page, thread);
  await sendAndWait(e.page, e.dataDir, panel, thread.id, "editor-link");
  const link = panel.getByTestId("code-path-link");
  await expect(link).toHaveAttribute("data-path", "src/app.ts", { timeout: UI_MS });
  await expect(link).toHaveAttribute("data-line", "3");
  // The column is closed; the link opens it on an Editor tab at the line.
  await expect(e.page.getByTestId("side-panel")).not.toHaveAttribute("data-open", "true");
  await link.click();
  await expect(e.page.getByTestId("side-panel")).toHaveAttribute("data-open", "true", { timeout: UI_MS });
  await expect(code(e.page)).toHaveAttribute("data-path", "src/app.ts", { timeout: UI_MS });
  await expect(activeLine(e.page)).toHaveText("export const c = 3;", { timeout: UI_MS });
  await screenshot(e.page, "editor-open-path-line-from-chat", "opened");
});

// The drawing's Editor: letters and colours in the tree, a bar on changed lines, the cursor and the
// save in the status line, a second file beside the first, a new file, and the way to Changes.
test("editor-changed-lines-split-new-file-and-show-changes", async () => {
  test.setTimeout(90_000);
  const e = await setupP10(tr);
  seedFiles(e.repo);
  writeFileSync(join(e.repo, "src/app.ts"), APP_TS.replace("export const c = 3;", "export const c = 33;"));
  await openEditor(e, "editor drawing chat");
  const page = e.page;
  const bars = page.locator('[data-testid="editor-pane"][data-path="src/app.ts"] .cm-changedLine');
  await openPath(page, "src/app.ts");
  await expect(treeRow(page, "src/app.ts").getByTestId("editor-tree-mark")).toContainText("M", { timeout: UI_MS });
  await expect(bars).toHaveCount(1, { timeout: UI_MS });
  await expect(bars.first()).toHaveAttribute("data-change", "modified");

  // Typing marks its line at once, and the status line says where and that it is not saved.
  await content(page).locator(".cm-line").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" // x");
  await expect(page.getByTestId("editor-status")).toContainText(/Ln 1, Col \d+/);
  await expect(page.getByTestId("editor-status")).toContainText("Unsaved");
  await expect(bars).toHaveCount(2);

  // Split needs a second file, which then stands beside the first; a tab click trades them.
  await expect(page.getByTestId("editor-split")).toBeDisabled();
  await treeRow(page, "src/util.ts").click();
  await page.getByTestId("editor-split").click();
  await expect(page.getByTestId("editor-pane")).toHaveCount(2);
  await screenshot(page, "editor-changed-lines-split-new-file-and-show-changes", "split");
  const paths = () => page.getByTestId("editor-pane").evaluateAll((els) => els.map((el) => el.getAttribute("data-path")));
  expect(await paths()).toEqual(["src/util.ts", "src/app.ts"]);
  await docTab(page, "src/app.ts").click();
  await expect.poll(paths).toEqual(["src/app.ts", "src/util.ts"]);
  await page.getByTestId("editor-split").click();
  await expect(page.getByTestId("editor-pane")).toHaveCount(1);
  await screenshot(page, "editor-changed-lines-split-new-file-and-show-changes", "unsaved");

  // Saved: the line stays marked, now from the diff.
  await content(page).click();
  await page.keyboard.press("Meta+s");
  await expect(docTab(page, "src/app.ts")).toHaveAttribute("data-dirty", "false", { timeout: UI_MS });
  await expect(page.getByTestId("editor-status")).not.toContainText("Unsaved");
  await expect(bars).toHaveCount(2);

  // A new file goes in the open file's folder.
  await page.getByTestId("editor-new-file").click();
  await page.getByTestId("editor-tree-name-input").fill("fresh.ts");
  await page.keyboard.press("Enter");
  await expect(treeRow(page, "src/fresh.ts")).toBeVisible({ timeout: UI_MS });
  await expect(code(page)).toHaveAttribute("data-path", "src/fresh.ts", { timeout: UI_MS });

  // Files hidden and shown again; Show changes opens the Changes tab on the file.
  await docTab(page, "src/app.ts").click();
  await page.getByTestId("editor-more").click();
  await page.getByTestId("editor-hide-tree").click();
  await expect(page.getByTestId("editor-tree")).toHaveCount(0);
  await page.getByTestId("editor-toggle-tree").click();
  await expect(page.getByTestId("editor-tree")).toBeVisible();
  await page.getByTestId("editor-show-changes").click();
  await expect(page.getByTestId("changes-file")).toHaveAttribute("data-path", "src/app.ts", { timeout: UI_MS });
});

// Follow-ups 5.1: unsaved buffers are never dropped without the app's own confirm. Closing the
// Editor side tab asks in a ConfirmDialog (not the native window.confirm); trashing a folder says
// how many unsaved open files go with it.
test("editor-unsaved-guards-close-tab-and-trash", async () => {
  test.setTimeout(90_000);
  const e = await setupP10(tr);
  seedFiles(e.repo);
  await openEditor(e, "editor guard chat");
  const page = e.page;
  await openPath(page, "src/app.ts");
  await typeAtEnd(page, "export const unsaved = 1;");
  await expect(docTab(page, "src/app.ts")).toHaveAttribute("data-dirty", "true");

  // Close the Editor side tab: the app's dialog asks; Cancel keeps the tab and the buffer.
  const editorTab = page.locator('[data-testid="side-tab"][data-kind="editor"]');
  const tabId = await editorTab.getAttribute("data-tab-id");
  const closeButton = page.locator(`[data-testid="side-tab-close"][data-tab-id="${tabId}"]`);
  await editorTab.hover();
  await closeButton.click();
  const closeAsk = page.getByTestId("editor-close-tab-confirm");
  await expect(closeAsk).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("editor-close-tab-confirm-text")).toHaveText("Unsaved changes in 1 file are lost.");
  await screenshot(page, "editor-unsaved-guards-close-tab-and-trash", "close-ask");
  await page.getByTestId("editor-close-tab-confirm-cancel").click();
  await expect(closeAsk).toHaveCount(0);
  await expect(page.getByTestId("editor-tab")).toBeVisible();
  await expect(docTab(page, "src/app.ts")).toHaveAttribute("data-dirty", "true");

  // Trash the folder holding it: the confirm counts the unsaved file. Cancel leaves it all.
  await treeRow(page, "src").click({ button: "right" });
  await page.getByTestId("editor-tree-menu").getByText("Move to Trash").click();
  await expect(page.getByTestId("editor-confirm")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("editor-confirm-text")).toContainText("unsaved changes in 1 file open here are lost");
  await page.getByTestId("editor-confirm-cancel").click();
  await expect(page.getByTestId("editor-confirm")).toHaveCount(0);
  await expect(treeRow(page, "src/app.ts")).toBeVisible();
  expect(readFileSync(join(e.repo, "src/app.ts"), "utf8")).toBe(APP_TS);

  // Close again and Discard: the tab goes, and nothing was written.
  await editorTab.hover();
  await closeButton.click();
  await expect(closeAsk).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("editor-close-tab-confirm-confirm").click();
  await expect(editorTab).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("editor-tab")).toHaveCount(0);
  expect(readFileSync(join(e.repo, "src/app.ts"), "utf8")).toBe(APP_TS);
});

test("editor-refuses-write-in-running-card-worktree", async () => {
  test.setTimeout(120_000);
  const e = await setupP10(tr);
  seedFiles(e.repo);
  // A card whose scripted turn never ends: its worktree is the agent's while it runs.
  const held = await rpcCard(e.page, e.projectId, "hang editor card");
  await rpcMove(e.page, held.id, "in_progress", 0);
  type Targets = { targets: Array<{ target: { kind: string; worktreeId?: string }; cardId: string | null; running: boolean; label: string }> };
  let worktreeId = "";
  await expect
    .poll(
      async () => {
        const r = await rawRpc(e.page, "EditorTargets", { projectId: e.projectId });
        const t = r.ok ? (r.value as Targets).targets.find((x) => x.cardId === held.id) : undefined;
        worktreeId = t?.target.worktreeId ?? "";
        return t?.running === true;
      },
      { timeout: CARD_START_MS, intervals: [500] },
    )
    .toBe(true);
  const target = { kind: "worktree", worktreeId };

  // The server refuses the write, whoever sends it.
  const before = await rawRpc(e.page, "EditorReadFile", { projectId: e.projectId, target, path: "src/app.ts" });
  expect(before.ok).toBe(true);
  const etag = (before.ok ? (before.value as { etag: string }).etag : "") ?? "";
  const write = await rawRpc(e.page, "EditorWriteFile", { projectId: e.projectId, target, path: "src/app.ts", content: "owner\n", ifMatch: etag });
  expect(write).toMatchObject({ ok: false, tag: "EditorRefused" });

  // The panel: picking the card's worktree shows it read-only; ⌘S is refused in the owner's words.
  await openEditor(e, "editor running chat");
  const page = e.page;
  await page.getByTestId("editor-target-picker").click();
  await page.getByTestId("editor-target-option").filter({ hasText: "hang editor card" }).click();
  await expect(page.getByTestId("editor-readonly-bar")).toContainText("An agent is running on this card", { timeout: UI_MS });
  await openPath(page, "src/app.ts");
  await typeAtEnd(page, "export const owner = 1;");
  await page.keyboard.press("Meta+s");
  await expect(page.getByTestId("editor-message")).toContainText("An agent is running on this card", { timeout: UI_MS });
  const worktree = (await cardDetail(page, held.id)).worktree;
  expect(worktree).not.toBeNull();
  expect(readFileSync(join(worktree!.path, "src/app.ts"), "utf8")).toBe(APP_TS);
  await screenshot(page, "editor-refuses-write-in-running-card-worktree", "refused");
});
