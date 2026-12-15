import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

/** The Recents tree's top-level chat rows, top to bottom (scheduled rows left out). */
export const recentsRootIds = (page: Page): Promise<string[]> =>
  page
    .locator('[data-testid="thread-tree"][aria-label="Recent"] [data-testid="thread-row"][aria-level="1"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-thread-id") ?? ""));

/**
 * Each chat's latest activity as Recents sorts it (`chatRecentItem`): the newest `updated_at` of the
 * chat and its shown card chats, in epoch ms, read from the app's database (read only; the app may
 * be running, SQLite's WAL lets a reader in).
 */
export function recentsActivity(dataDir: string, ids: ReadonlyArray<string>): Map<string, number> {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const at = db.prepare(
      `SELECT MAX(updated_at) AS at FROM threads WHERE id = ? OR (parent_thread_id = ? AND hidden_at IS NULL)`,
    );
    return new Map(ids.map((id) => [id, Date.parse(String((at.get(id, id) as { at: string }).at))]));
  } finally {
    db.close();
  }
}

/**
 * Recents lists its top-level chats newest activity first (every project's mixed). The pointer
 * leaves the list first (the order holds still under it), and the check polls while live updates land.
 */
export async function expectRecentsNewestFirst(page: Page, dataDir: string, timeout = 10_000): Promise<string[]> {
  await page.mouse.move(2, 2);
  let ids: string[] = [];
  await expect
    .poll(
      async () => {
        ids = await recentsRootIds(page);
        if (ids.length < 2) return "fewer than two chats";
        const activity = recentsActivity(dataDir, ids);
        const times = ids.map((id) => activity.get(id)!);
        const out = times.findIndex((t, i) => i > 0 && t > times[i - 1]!);
        return out < 0 ? "newest first" : `${ids[out]} is newer than ${ids[out - 1]} above it`;
      },
      { timeout },
    )
    .toBe("newest first");
  return ids;
}
