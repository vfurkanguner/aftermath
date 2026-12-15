import { expect, type Locator, type Page } from "@playwright/test";
import { readyBoard } from "./board";
import { showSidebarTab } from "./sidebar-tab";

/*
 * UI 2: Source Control's entry points from the sidebar. Its own file, not `board.ts`: a change to
 * a helper most specs import makes the board run the whole suite.
 */

/**
 * Opens `projectId`'s accordion under the panel's Projects (the rail has no project tiles): its
 * row shows the project's git line while it is open.
 */
export async function showProjectInSidebar(page: Page, projectId: string, timeout = 20_000): Promise<void> {
  await showSidebarTab(page, "projects", timeout);
  const accordion = page.locator(`[data-testid="sidebar-project"][data-project-id="${projectId}"]`);
  await expect(accordion).toBeVisible({ timeout });
  if ((await accordion.getAttribute("data-open")) !== "true") await accordion.getByTestId("sidebar-project-toggle").click({ timeout });
  await expect(accordion).toHaveAttribute("data-open", "true", { timeout });
  await expect(page.locator(`[data-testid="sidebar-project-header"][data-project-id="${projectId}"]`)).toBeVisible({ timeout });
}

/** A project accordion's git line ("main ↑1 · uncommitted"), shown while the accordion is open. */
export const projectGitLine = (page: Page, projectId: string): Locator =>
  page.locator(`[data-testid="project-git"][data-project-id="${projectId}"]`);

/** Opens (or brings back) the project's Source Control panel from the sidebar header's git line; waits for its status. */
export async function openScmFromSidebar(page: Page, projectId: string, timeout = 20_000): Promise<Locator> {
  await showProjectInSidebar(page, projectId, timeout);
  await projectGitLine(page, projectId).click({ timeout });
  const panel = page.locator(`[data-testid="scm-panel"][data-project-id="${projectId}"]`);
  await expect(panel).toHaveAttribute("data-state", "ok", { timeout });
  return panel;
}

/** Back to the project's board tab (Source Control opens as a tab beside it). */
export async function showBoardTab(page: Page, projectId: string, timeout = 20_000): Promise<void> {
  await page.locator(`[data-testid="dock-tab"][data-kind="board"][data-project-id="${projectId}"]`).click({ timeout });
  await expect(readyBoard(page, projectId)).toBeVisible({ timeout });
}
