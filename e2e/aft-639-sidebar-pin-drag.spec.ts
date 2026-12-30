// AFT-639 (owner 2026-12-22): a sidebar chat row drags between Pinned and Chats. Chats → Pinned
// pins it, Pinned → Chats unpins it; the menu's Pin/Unpin stays as it was. On the real built app
// with the demo workspace (scripted agent).
//  - drag-to-pinned-pins-with-no-pinned-chat-yet: with no pinned chat there is no Pinned section;
//    a drag shows a Pinned drop zone, and the drop pins the chat (it moves to the Pinned tree).
//  - drag-to-chats-unpins: a pinned chat dropped on the Chats list is unpinned.
//  - drop-on-folded-pinned-header-pins: Pinned folded, a drop on its heading still pins.
//  - drop-on-the-list-by-project-unpins: under Projects, a pinned chat dropped on the Chats tab
//    is unpinned.
//  - row-click-dblclick-contextmenu-still-work: click opens, double-click renames, right-click
//    opens the menu; a row dragged over a chat never raises the file drop overlay.
//
//  - put-in-order-by-hand: a thread held over the list has a slot there, and dropped it stays at that
//    place: in Pinned, in Threads (the sort turns to Manual), from one to the other, and after a
//    relaunch. Escape puts it back. Alt+Up/Down moves it too.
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
async function launchWithPins(pin: number, count = 2): Promise<{ page: Page; ids: string[]; relaunch: () => Promise<Page> }> {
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
           ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(count) as { id: string }[]
    ).map((r) => r.id);
    db.prepare("UPDATE threads SET pinned_at = NULL").run();
    for (const id of ids.slice(0, pin)) db.prepare("UPDATE threads SET pinned_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  } finally {
    db.close();
  }
  const launched = await launchTracked(tr, h);
  const { page } = launched;
  await showSidebarTab(page, "recents", UI_MS);
  const relaunch = async (): Promise<Page> => {
    await closeApp(tr, { launched } as P10Env);
    return (await launchTracked(tr, h)).page;
  };
  return { page, ids, relaunch };
}

const inTree = (page: Page, tree: "Pinned" | "Recent", id: string) =>
  page.locator(`[data-testid="thread-tree"][aria-label="${tree}"] [data-testid="thread-row"][data-thread-id="${id}"]`);

/** A mouse drag from `from` to whatever `to` names once the drag has started (it may only appear then); `held` looks before the drop. */
async function drag(page: Page, from: Locator, to: () => Locator, held?: () => Promise<void>): Promise<void> {
  await from.hover();
  await page.mouse.down();
  const box = (await from.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 8, { steps: 4 });
  const target = to();
  await expect(target).toBeVisible({ timeout: UI_MS });
  await target.hover();
  await held?.();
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
  await drag(page, inTree(page, "Pinned", id), () => page.getByTestId("sidebar-threads-header"));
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
  await drag(page, inTree(page, "Recent", b), () => composer, async () => {
    // The overlay would go with the drop: looked for while the row is still held over the chat,
    // moved once more so the chat has had a dragover, and past the browser's next one (350 ms).
    const box = (await composer.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2 + 5, box.y + box.height / 2, { steps: 3 });
    await page.waitForTimeout(500);
    await expect(page.getByTestId("chat-drop-overlay")).toHaveCount(0);
  });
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

/** The threads of `ids` a tree shows, from top to bottom. */
const shown = (page: Page, tree: "Pinned" | "Recent", ids: ReadonlyArray<string>): Promise<string[]> =>
  page
    .locator(`[data-testid="thread-tree"][aria-label="${tree}"] [data-testid="thread-row"]`)
    .evaluateAll((rows, wanted) => rows.map((r) => (r as HTMLElement).dataset["threadId"]!).filter((id) => wanted.includes(id)), [...ids]);

/** Holds `from` over the upper (or lower) end of `to`; `during` sees the list before the drop. */
async function dragBeside(page: Page, from: Locator, to: Locator, side: "above" | "below", during?: () => Promise<void>, drop = true): Promise<void> {
  const a = (await from.boundingBox())!;
  await page.mouse.move(a.x + 60, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 60, a.y + a.height / 2 + 6, { steps: 3 });
  await expect(page.locator('[data-held="true"]')).toHaveCount(1, { timeout: UI_MS });
  const b = (await to.boundingBox())!;
  await page.mouse.move(b.x + 60, side === "above" ? b.y + 4 : b.y + b.height - 4, { steps: 12 });
  // The browser says where the drag is every 350 ms while it rests.
  await page.waitForTimeout(500);
  await during?.();
  if (!drop) await page.keyboard.press("Escape");
  await page.mouse.up();
  const dropped = Date.now();
  await expect(page.locator("[data-held], [data-testid=thread-slot]")).toHaveCount(0, { timeout: UI_MS });
  // The host has it at once: a drop that waits out `awaitPlace` is not one it took as shown.
  expect(Date.now() - dropped).toBeLessThan(1_500);
}

test("put-in-order-by-hand", async () => {
  test.setTimeout(180_000);
  const { page, ids, relaunch } = await launchWithPins(3, 6);
  expect(ids).toHaveLength(6);
  const all = (tree: "Pinned" | "Recent") => shown(page, tree, ids);
  await expect(inTree(page, "Pinned", ids[2]!)).toBeVisible({ timeout: UI_MS });
  const [p, q, r] = (await all("Pinned")) as [string, string, string];
  const [x, y, z] = (await all("Recent")) as [string, string, string];

  // In Pinned: the slot is there before the drop.
  await dragBeside(page, inTree(page, "Pinned", p), inTree(page, "Pinned", r), "below", async () => {
    expect(await all("Pinned")).toEqual([q, r, p]);
    await screenshot(page, "put-in-order-by-hand", "held-in-pinned");
  });
  await expect.poll(() => all("Pinned")).toEqual([q, r, p]);

  // Escape: as it was.
  await dragBeside(page, inTree(page, "Pinned", q), inTree(page, "Pinned", p), "below", undefined, false);
  await expect.poll(() => all("Pinned")).toEqual([q, r, p]);

  // Threads to a place in Pinned: a slot in Pinned, no row in Threads.
  await dragBeside(page, inTree(page, "Recent", y), inTree(page, "Pinned", r), "above", async () => {
    await expect(page.getByTestId("sidebar-pinned").getByTestId("thread-slot")).toHaveCount(1);
    await expect(inTree(page, "Recent", y)).toBeHidden();
    await screenshot(page, "put-in-order-by-hand", "held-from-threads");
  });
  await expect.poll(() => all("Pinned")).toEqual([q, y, r, p]);
  await expect(page.getByTestId("thread-slot")).toHaveCount(0);

  // In Threads: the owner's order becomes the sort.
  await dragBeside(page, inTree(page, "Recent", z), inTree(page, "Recent", x), "above");
  await expect.poll(() => all("Recent")).toEqual([z, x]);
  await page.getByTestId("sidebar-view").click();
  await expect(page.getByTestId("view-sort")).toContainText("Manual");
  await page.keyboard.press("Escape");

  // Pinned to a place in Threads.
  await dragBeside(page, inTree(page, "Pinned", r), inTree(page, "Recent", x), "above");
  await expect.poll(() => all("Recent")).toEqual([z, r, x]);
  await expect.poll(() => all("Pinned")).toEqual([q, y, p]);

  // The keyboard.
  await inTree(page, "Pinned", q).focus();
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(() => all("Pinned")).toEqual([y, q, p]);
  await expect(inTree(page, "Pinned", q)).toBeFocused();
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(() => all("Pinned")).toEqual([q, y, p]);

  const again = await relaunch();
  await expect(inTree(again, "Pinned", q)).toBeVisible({ timeout: UI_MS });
  expect(await shown(again, "Pinned", ids)).toEqual([q, y, p]);
  expect(await shown(again, "Recent", ids)).toEqual([z, r, x]);
});
