import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page } from "@playwright/test";

/**
 * Shows the Threads list plain ("recents": every thread, newest first, Pinned above) or grouped by
 * project ("projects") with the folder button beside its heading. The choice is remembered across
 * launches.
 */
export async function showSidebarTab(page: Page, view: "recents" | "projects", timeout = 10_000): Promise<void> {
  const list = page.getByTestId("sidebar-recent");
  await expect(list).toBeVisible({ timeout });
  const want = view === "projects" ? "project" : "none";
  const now = await list.getAttribute("data-group-by");
  if (now !== want) await page.getByTestId("sidebar-group-project").click({ timeout });
  // From another grouping the first press groups by project.
  if (want === "none" && now !== "project" && now !== "none") await page.getByTestId("sidebar-group-project").click({ timeout });
  await expect(list).toHaveAttribute("data-group-by", want, { timeout });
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

/** The same rows' states as Recents ranks them (`rowRank`): failed or waiting 0, running 1, the rest 2. */
const recentsRanks = (page: Page): Promise<Map<string, number>> =>
  page
    .locator('[data-testid="thread-tree"][aria-label="Recent"] [data-testid="thread-row"][aria-level="1"]')
    .evaluateAll((els) =>
      els.map((el): [string, number] => {
        const own = el.getAttribute("data-own-state");
        return [el.getAttribute("data-thread-id") ?? "", own === "failed" || own === "needs-you" ? 0 : own === "running" ? 1 : 2];
      }),
    )
    .then((entries) => new Map(entries));

/**
 * Recents lists its top-level chats newest activity first (every project's mixed), under the ones
 * that failed or wait for the person, then the running ones. The pointer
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
        const ranks = await recentsRanks(page);
        const times = ids.map((id) => activity.get(id)!);
        const rank = ids.map((id) => ranks.get(id) ?? 2);
        const jump = rank.findIndex((r, i) => i > 0 && r < rank[i - 1]!);
        if (jump >= 0) return `${ids[jump]} (rank ${rank[jump]}) is under ${ids[jump - 1]} (rank ${rank[jump - 1]})`;
        const out = times.findIndex((t, i) => i > 0 && rank[i] === rank[i - 1] && t > times[i - 1]!);
        return out < 0 ? "newest first" : `${ids[out]} is newer than ${ids[out - 1]} above it`;
      },
      { timeout },
    )
    .toBe("newest first");
  return ids;
}
