import { expect, type Locator, type Page } from "@playwright/test";

/*
 * The sidebar header's workspace menu (the picker the rail's tiles were before the rail moved into
 * the sidebar): the header's button names the current workspace, its menu lists them all.
 */

/** The header's button; `data-workspace-id` is the current workspace. */
export const workspaceButton = (page: Page): Locator => page.getByTestId("sidebar").getByTestId("sidebar-workspace-menu");

/** Opens the menu when it is closed, and returns it. */
export async function openWorkspaceMenu(page: Page, timeout = 10_000): Promise<Locator> {
  const menu = page.getByTestId("sidebar-workspaces-menu");
  if ((await workspaceButton(page).getAttribute("aria-expanded")) !== "true") await workspaceButton(page).click();
  await expect(menu).toBeVisible({ timeout });
  return menu;
}

export async function closeWorkspaceMenu(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("sidebar-workspaces-menu")).toHaveCount(0);
}

/** A workspace's row in the open menu. */
export const workspaceOption = (page: Page, id: string): Locator =>
  page.getByTestId("sidebar-workspaces-menu").locator(`[data-testid="sidebar-workspace-option"][data-workspace-id="${id}"]`);

export async function pickWorkspace(page: Page, id: string): Promise<void> {
  await openWorkspaceMenu(page);
  await workspaceOption(page, id).click();
}

/** The menu's "Create an organization": opens the dialog. */
export async function openCreateOrganization(page: Page): Promise<Locator> {
  const menu = await openWorkspaceMenu(page);
  await menu.getByTestId("sidebar-create-organization").click();
  return page.getByTestId("create-org-dialog");
}
