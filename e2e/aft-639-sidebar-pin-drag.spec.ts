// AFT-639 (owner 2026-12-22): a sidebar chat row drags between Pinned and Chats. Chats → Pinned
// pins it, Pinned → Chats unpins it; the menu's Pin/Unpin stays as it was. On the real built app
// with the demo workspace (scripted agent).
//  - drag-to-pinned-pins-with-no-pinned-chat-yet: with no pinned chat there is no Pinned section;
//    a drag shows a Pinned drop zone, and the drop pins the chat (it moves to the Pinned tree).
//  - drag-to-chats-unpins: a pinned chat dropped on the Chats list is unpinned.
//  - drop-on-folded-pinned-header-pins: Pinned folded, a drop on its heading still pins.
//  - drop-on-chats-tab-from-projects-unpins: under Projects, a pinned chat dropped on the Chats tab
//    is unpinned.
//  - row-click-dblclick-contextmenu-still-work: click opens, double-click renames, right-click
//    opens the menu; a row dragged over a chat never raises the file drop overlay.
//
// How this can fail (written before the code): the row is not draggable (or rename's input is);
// the drop zone never shows while Pinned is empty or stays after the drag; a drop on the same
// section toggles the pin; the file overlay opens for a sidebar drag; the drag swallows clicks.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { seedDemoWorkspace } from "./helpers/demo-seed";
import { closeApp, disposeTracker, homeOf, launchTracked, newTracker, UI_MS, type P10Env } from "./helpers/phase10";
import { createReporter } from "./helpers/report";
import { showSidebarTab } from "./helpers/sidebar-tab";

const { screenshot, record, writeReport } = createReporter("aft-639-sidebar-pin-drag");
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

/** The demo workspace with no pins, then `pin` of its plain chats pinned. Returns two plain chats' ids. */
async function launchWithPins(pin: number): Promise<{ page: Page; ids: string[] }> {
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  seedDemoWorkspace(h.dataDir, h.home);
  const db = new DatabaseSync(join(h.dataDir, "aftermath.db"));
  let ids: string[];
  try {
    ids = (
      db
        .prepare(
          `SELECT id FROM threads WHERE parent_thread_id IS NULL AND hidden_at IS NULL
             AND id NOT IN (SELECT thread_id FROM cards WHERE thread_id IS NOT NULL)
             AND id NOT IN (SELECT thread_id FROM card_runs WHERE thread_id IS NOT NULL)
           ORDER BY updated_at DESC LIMIT 2`,
        )
        .all() as { id: string }[]
    ).map((r) => r.id);
    db.prepare("UPDATE threads SET pinned_at = NULL").run();
    for (const id of ids.slice(0, pin)) db.prepare("UPDATE threads SET pinned_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  } finally {
    db.close();
  }
  const { page } = await launchTracked(tr, h);
  await showSidebarTab(page, "recents", UI_MS);
  return { page, ids };
}

const inTree = (page: Page, tree: "Pinned" | "Recent", id: string) =>
  page.locator(`[data-testid="thread-tree"][aria-label="${tree}"] [data-testid="thread-row"][data-thread-id="${id}"]`);

/** A mouse drag from `from` to whatever `to` names once the drag has started (it may only appear then). */
async function drag(page: Page, from: Locator, to: () => Locator, via?: Locator): Promise<void> {
  await from.hover();
  await page.mouse.down();
  const box = (await from.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 8, { steps: 4 });
  if (via !== undefined) await via.hover();
  const target = to();
  await expect(target).toBeVisible({ timeout: UI_MS });
  await target.hover();
  await page.mouse.up();
}

test("drag-to-pinned-pins-with-no-pinned-chat-yet", async () => {
  test.setTimeout(120_000);
  const { page, ids } = await launchWithPins(0);
  const id = ids[0]!;
  await expect(inTree(page, "Recent", id)).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("sidebar-pinned")).toHaveCount(0);
  await drag(page, inTree(page, "Recent", id), () => page.getByTestId("sidebar-pinned-drop"));
  await expect(inTree(page, "Pinned", id)).toHaveAttribute("data-pinned", "true", { timeout: UI_MS });
  await expect(inTree(page, "Recent", id)).toHaveCount(0);
  // The temporary zone goes with the drag.
  await expect(page.getByTestId("sidebar-pinned-drop")).toHaveCount(0);
});

test("drag-to-chats-unpins", async () => {
  test.setTimeout(120_000);
  const { page, ids } = await launchWithPins(1);
  const id = ids[0]!;
  await expect(inTree(page, "Pinned", id)).toBeVisible({ timeout: UI_MS });
  await drag(page, inTree(page, "Pinned", id), () => page.getByTestId("sidebar-recent"));
  await expect(inTree(page, "Recent", id)).toHaveAttribute("data-pinned", "false", { timeout: UI_MS });
  await expect(inTree(page, "Pinned", id)).toHaveCount(0);
});

test("drop-on-folded-pinned-header-pins", async () => {
  test.setTimeout(120_000);
  const { page, ids } = await launchWithPins(1);
  const other = ids[1]!;
  await page.getByTestId("sidebar-pinned-header").click();
  await expect(page.getByTestId("sidebar-pinned-header")).toHaveAttribute("aria-expanded", "false");
  await drag(page, inTree(page, "Recent", other), () => page.getByTestId("sidebar-pinned-header"));
  await expect(inTree(page, "Pinned", other)).toHaveAttribute("data-pinned", "true", { timeout: UI_MS });
});

test("drop-on-chats-tab-from-projects-unpins", async () => {
  test.setTimeout(120_000);
  const { page, ids } = await launchWithPins(1);
  const id = ids[0]!;
  await showSidebarTab(page, "projects", UI_MS);
  await drag(page, inTree(page, "Pinned", id), () => page.getByTestId("sidebar-tab-recents"));
  await expect(inTree(page, "Pinned", id)).toHaveCount(0, { timeout: UI_MS });
  await showSidebarTab(page, "recents", UI_MS);
  await expect(inTree(page, "Recent", id)).toHaveAttribute("data-pinned", "false");
});

test("row-click-dblclick-contextmenu-still-work", async () => {
  test.setTimeout(120_000);
  const { page, ids } = await launchWithPins(0);
  const [a, b] = [ids[0]!, ids[1]!];
  // Click opens the chat.
  await inTree(page, "Recent", a).click();
  await expect(inTree(page, "Recent", a)).toHaveAttribute("aria-current", "true", { timeout: UI_MS });
  // A row dragged over the open chat raises no file drop overlay, and dropped there pins nothing.
  const composer = page.getByTestId("composer-input").first();
  await drag(page, inTree(page, "Recent", b), () => composer, composer);
  await expect(page.getByTestId("chat-drop-overlay")).toHaveCount(0);
  await expect(inTree(page, "Recent", b)).toHaveAttribute("data-pinned", "false");
  // Right-click opens the menu; Escape closes it.
  await inTree(page, "Recent", b).click({ button: "right" });
  await expect(page.getByTestId("thread-menu-pin")).toBeVisible();
  await page.keyboard.press("Escape");
  // Double-click renames.
  await inTree(page, "Recent", b).dblclick();
  await expect(page.getByTestId("thread-rename-input")).toBeVisible();
  await page.keyboard.press("Escape");
});
