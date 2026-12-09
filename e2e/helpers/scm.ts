import { expect, type Locator, type Page } from "@playwright/test";
import { readyBoard } from "./board";

/*
 * UI 2: Source Control's entry points from the sidebar. Its own file, not `board.ts`: a change to
 * a helper most specs import makes the board run the whole suite.
 */

/** The sidebar's git line under a project's row (branch, ↑↓, dirty dot). */
export const projectGitLine = (page: Page, projectId: string): Locator =>
  page.locator(`[data-testid="project-git"][data-project-id="${projectId}"]`);

/** Opens (or brings back) the project's Source Control panel from the sidebar's git line; waits for its status. */
export async function openScmFromSidebar(page: Page, projectId: string, timeout = 20_000): Promise<Locator> {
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
