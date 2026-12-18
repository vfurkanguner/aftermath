import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, expect } from "@playwright/test";
import type { Launched } from "./helpers/launch";
import { expectCssInEveryTheme } from "./helpers/design-system";
import { rpcCard } from "./helpers/board";
import { addProject, launchChat, makeGitRepo } from "./helpers/project";
import { addProjectRpc } from "./helpers/phase9";
import { createReporter } from "./helpers/report";

/*
 * Docs (UI v2, Goal 7: "Docs"): the sidebar's Docs opens one dock
 * panel with every project's pages (its README and docs/**.md). A folder with a README is a page
 * with its pages under it; the chosen page reads with a breadcrumb and its own H1; search narrows
 * the list; Edit writes the file in the project's checkout; + makes a new page.
 *
 * How this can fail: the Docs button stays disabled or opens nothing; non-Markdown files or files
 * outside docs/ show as pages; a nested page is unreachable; Save does not reach the file on disk.
 */

const { screenshot, record, writeReport } = createReporter("docs-panel");

const UI_MS = 10_000;

let apps: Launched[] = [];
let tempDirs: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  } finally {
    apps = [];
    tempDirs = [];
  }
});
test.afterAll(() => writeReport());

test("docs-panel-read-search-edit-new", async () => {
  test.setTimeout(90_000);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  writeFileSync(join(repo, "README.md"), "# My project\n\nThe overview.\n");
  mkdirSync(join(repo, "docs", "architecture"), { recursive: true });
  writeFileSync(join(repo, "docs", "architecture", "README.md"), "# Architecture\n\nHow it fits.\n");
  writeFileSync(join(repo, "docs", "architecture", "board-server.md"), "# Board server\n\nThe board server runs the kanban.\n\n## How a card moves\n");
  writeFileSync(join(repo, "docs", "release-process.md"), "Ship it.\n");
  writeFileSync(join(repo, "docs", "notes.txt"), "not a page\n");

  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  await addProject(launched, repo);

  await page.getByTestId("sidebar-docs").click();
  const panel = page.getByTestId("docs-panel");
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await expect(page.locator('[data-kind="docs"]').first()).toBeVisible();

  // The first page (Overview, the root README) opens by itself, its H1 as the title.
  const rows = panel.getByTestId("docs-page-row");
  await expect(rows).toHaveCount(3, { timeout: UI_MS });
  await expect(rows).toHaveText(["Overview", "Architecture", "Release process"]);
  await expect(panel.getByTestId("docs-page")).toHaveAttribute("data-path", "README.md");
  await expect(panel.getByTestId("docs-title")).toHaveText("My project");
  await expect(panel.locator('[data-path="docs/notes.txt"]')).toHaveCount(0);

  // A folder with a README is a page; expanding it shows the page under it.
  await panel.getByRole("button", { name: "Expand Architecture" }).click();
  await panel.locator('[data-testid="docs-page-row"][data-path="docs/architecture/board-server.md"]').getByRole("button").click();
  const doc = panel.getByTestId("docs-page");
  await expect(doc).toHaveAttribute("data-path", "docs/architecture/board-server.md");
  await expect(panel.getByTestId("docs-title")).toHaveText("Board server");
  await expect(doc.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Architecture");
  await expect(doc.getByRole("heading", { name: "How a card moves" })).toBeVisible();
  // UI v3 (DocsSlack): search 10 px corners, tree rows 8 (no project tile), the page body
  // 14/23, in every theme.
  await expectCssInEveryTheme(page, [
    [panel.getByTestId("docs-search").locator(".."), "border-top-left-radius", "10px"],
    [rows.first(), "border-top-left-radius", "8px"],
    [doc.getByTestId("docs-body"), "font-size", "14px"],
    [doc.getByTestId("docs-body"), "line-height", "23px"],
  ]);
  await screenshot(page, "docs-panel-read-search-edit-new", "page");

  // Search narrows the list to the matching pages.
  await panel.getByTestId("docs-search").fill("release");
  await expect(rows).toHaveText(["Release process"]);
  await panel.getByTestId("docs-search").fill("zzz");
  await expect(panel.getByTestId("docs-no-results")).toBeVisible();
  await panel.getByTestId("docs-search").fill("");

  // Edit writes the file in the checkout.
  await panel.getByTestId("docs-edit").click();
  await panel.getByTestId("docs-editor").fill("# Board server\n\nEdited from Docs.\n");
  await panel.getByTestId("docs-save").click();
  // The textarea mirrors its value as text: wait for it to close before reading the rendered page.
  await expect(panel.getByTestId("docs-editor")).toHaveCount(0, { timeout: UI_MS });
  await expect(doc.getByText("Edited from Docs.")).toBeVisible();
  await expect
    .poll(() => readFileSync(join(repo, "docs", "architecture", "board-server.md"), "utf8"), { timeout: UI_MS })
    .toBe("# Board server\n\nEdited from Docs.\n");

  // + makes docs/untitled.md and opens it to edit.
  await panel.getByTestId("docs-new-page").click();
  await expect(panel.getByTestId("docs-editor")).toBeVisible({ timeout: UI_MS });
  await expect(doc).toHaveAttribute("data-path", "docs/untitled.md");
  expect(readFileSync(join(repo, "docs", "untitled.md"), "utf8")).toBe("# Untitled\n\n");
});

// A docs/untitled.md the list does not show (gitignored here; past the file cap in a huge repo)
// still exists: + must not silently do nothing, but take the next free name.
test("docs-panel-new-page-skips-an-unlisted-name", async () => {
  test.setTimeout(90_000);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  writeFileSync(join(repo, "README.md"), "# My project\n");
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), "docs/untitled.md\n");
  writeFileSync(join(repo, "docs", "untitled.md"), "# Hidden\n");

  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  await addProject(launched, repo);

  await page.getByTestId("sidebar-docs").click();
  const panel = page.getByTestId("docs-panel");
  await expect(panel.getByTestId("docs-page")).toHaveAttribute("data-path", "README.md", { timeout: UI_MS });
  await expect(panel.locator('[data-testid="docs-page-row"][data-path="docs/untitled.md"]')).toHaveCount(0);

  await panel.getByTestId("docs-new-page").click();
  await expect(panel.getByTestId("docs-editor")).toBeVisible({ timeout: UI_MS });
  await expect(panel.getByTestId("docs-page")).toHaveAttribute("data-path", "docs/untitled-2.md");
  await expect(panel.getByTestId("docs-new-page-error")).toHaveCount(0);
  expect(readFileSync(join(repo, "docs", "untitled-2.md"), "utf8")).toBe("# Untitled\n\n");
  expect(readFileSync(join(repo, "docs", "untitled.md"), "utf8")).toBe("# Hidden\n");
  // The project's list is complete here: no truncation note.
  await expect(panel.getByTestId("docs-truncated")).toHaveCount(0);
});

/*
 * P8c (DocsSlack): "Edited by … · 2 h ago · Linked to N cards" under the title, from git (the
 * page's last commit, or "Edited here" while it has changes not committed) and the project's cards
 * that name the page's path, listed under "Linked cards"; a linked card opens its drawer.
 */
test("docs-panel-edited-by-linked-cards", async () => {
  test.setTimeout(90_000);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "# My project\n");
  writeFileSync(join(repo, "docs", "board-server.md"), "# Board server\n\nRuns the kanban.\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Claude", "-c", "user.email=claude@aftermath.invalid", ...args], { cwd: repo });
  git("add", ".");
  git("commit", "-q", "-m", "docs");

  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  const projectId = await addProjectRpc(page, repo);
  await rpcCard(page, projectId, "Goals 1-4 e2e specs", { description: "Keep docs/board-server.md in step." });
  await rpcCard(page, projectId, "Update docs/board-server.md");
  await rpcCard(page, projectId, "Unrelated card");

  await page.getByTestId("sidebar-docs").click();
  const panel = page.getByTestId("docs-panel");
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await panel.locator('[data-testid="docs-page-row"][data-path="docs/board-server.md"]').getByRole("button").click();
  const doc = panel.getByTestId("docs-page");
  await expect(doc).toHaveAttribute("data-path", "docs/board-server.md", { timeout: UI_MS });
  const meta = doc.getByTestId("docs-meta");
  await expect(meta).toHaveText(["·Edited by Claude · just now", "·Linked to 2 cards"], { timeout: UI_MS });
  const linked = doc.getByTestId("docs-linked-card");
  await expect(linked).toHaveCount(2);
  await expect(doc.getByTestId("docs-linked-cards")).toContainText("Update docs/board-server.md");
  await expect(doc.getByTestId("docs-linked-cards")).not.toContainText("Unrelated card");
  await expect(linked.first()).toContainText("To do");
  await screenshot(page, "docs-panel-edited-by-linked-cards", "meta");

  // An edit from Docs is not committed: the page reads as edited here.
  await panel.getByTestId("docs-edit").click();
  await panel.getByTestId("docs-editor").fill("# Board server\n\nEdited from Docs.\n");
  await panel.getByTestId("docs-save").click();
  await expect(panel.getByTestId("docs-editor")).toHaveCount(0, { timeout: UI_MS });
  await expect(meta.first()).toHaveText("·Edited here · just now", { timeout: UI_MS });

  // A linked card opens its drawer on the board.
  await linked.first().click();
  await expect(page.getByTestId("card-drawer")).toBeVisible({ timeout: UI_MS });
});
