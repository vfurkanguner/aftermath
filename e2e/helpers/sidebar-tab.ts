import { expect, type Page } from "@playwright/test";

/**
 * Shows one of the sidebar's two tabs (owner 2026-12-15): Recents (every chat, newest first, Pinned
 * above) or Projects (the project accordions). The chosen tab is remembered across launches, and
 * the other tab's rows stay in the DOM, hidden.
 */
export async function showSidebarTab(page: Page, tab: "recents" | "projects", timeout = 10_000): Promise<void> {
  const tabs = page.getByTestId("sidebar-tabs");
  await expect(tabs).toBeVisible({ timeout });
  if ((await tabs.getAttribute("data-tab")) !== tab) await page.getByTestId(`sidebar-tab-${tab}`).click({ timeout });
  await expect(tabs).toHaveAttribute("data-tab", tab, { timeout });
}
