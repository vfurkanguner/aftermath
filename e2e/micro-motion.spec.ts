// Small motion on what the app already shows (owner 2026-12-27): the screen at rest is unchanged,
// and only a change in front of the owner moves. On the real built app with the scripted agent.
//  - board-card-slides-to-its-new-column: a card moved from outside travels there; nothing of the
//    trip is left in the page, the drag's own drop never plays it.
//  - sidebar-rows-slide-when-the-list-changes: pinning from outside slides the rows; opening does not.
//  - chat-glyphs-sent-text-and-side-tabs: the sent words leave the composer, the copy glyph grows into a check,
//    a file rises in; the selected tab's fill goes over from the tab before; its body fades in.
//    The selected tab's close button stays over the fill. None of it under Reduce Motion.
//
// How this can fail (written before the code was run): the copy of the card stays, or takes its
// place in a locator; a hidden card stays hidden; the first load animates; the fill covers a title.
import { dirname } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { card, dragCard, rpcCard } from "./helpers/board";
import { pasteFiles } from "./helpers/media";
import { rawRpc } from "./helpers/observe";
import { openColumn } from "./helpers/phase11";
import { disposeP13, newP13Tracker, type P13Env, setupP13, sleep, UI_MS, waitColumn } from "./helpers/phase13";
import { createReporter } from "./helpers/report";
import { launchChat, addProject, makeGitRepo, send } from "./helpers/project";

const { screenshot, record, writeReport } = createReporter("micro-motion");
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

interface Move {
  readonly on: string;
  readonly keys: string;
  readonly ms: number;
}

/** Notes every movement a script starts. `hold` (0..1) stops each there, for a picture of it. */
const watchMoves = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const w = window as unknown as { __moves?: Move[]; __hold: number | null; __held: Animation[] };
    type Move = { on: string; keys: string; ms: number };
    w.__held = [];
    w.__hold = null;
    if (w.__moves !== undefined) {
      w.__moves = [];
      return;
    }
    w.__moves = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, frames, options) {
      const ms = typeof options === "number" ? options : Number(options?.duration ?? 0);
      const list = Array.isArray(frames) ? frames : [];
      const at = this.closest("[data-testid]");
      w.__moves!.push({ on: `${at?.getAttribute("data-testid") ?? ""}|${this.getAttribute("class") ?? ""}|${this.getAttribute("data-icon") ?? ""}`, keys: Object.keys(list[0] ?? {}).sort().join(","), ms });
      const a = animate.call(this, frames, options);
      if (w.__hold !== null) {
        a.pause();
        a.currentTime = ms * w.__hold;
        w.__held.push(a);
      }
      return a;
    };
  });
const moves = (page: Page): Promise<Move[]> => page.evaluate(() => (window as unknown as { __moves: Move[] }).__moves);
const hold = (page: Page, at: number | null): Promise<void> =>
  page.evaluate((at) => {
    const w = window as unknown as { __hold: number | null; __held: Animation[] };
    w.__hold = at;
    if (at === null) for (const a of w.__held.splice(0)) a.play();
  }, at);
const board = (all: Move[]): Move[] => all.filter((m) => m.on.includes("board-card"));

const moveRpc = async (e: P13Env, id: string, toColumn: string, toIndex = 0): Promise<void> => {
  expect((await rawRpc(e.page, "MoveCard", { cardId: id, toColumn, toIndex })).ok, "MoveCard").toBe(true);
};

test("board-card-slides-to-its-new-column", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  const ids: string[] = [];
  for (const title of ["one", "two", "three", "four", "five"]) ids.push((await rpcCard(e.page, e.projectId, `card ${title}`, { column: "backlog" })).id);
  await expect(card(e.page, "card five")).toBeVisible({ timeout: UI_MS });
  await sleep(300);
  await watchMoves(e.page);
  await screenshot(e.page, "board", "before");

  await hold(e.page, 0.35);
  await moveRpc(e, ids[1]!, "todo");
  await expect(e.page.locator(".board-card-traveller")).toHaveCount(1, { timeout: UI_MS });
  await screenshot(e.page, "board", "on-its-way");
  // The page holds the card once: the picture answers to nothing.
  await expect(card(e.page, "card two")).toHaveCount(1);
  await expect(e.page.locator(".board-card-traveller [id], .board-card-traveller [role], .board-card-traveller [data-testid]")).toHaveCount(0);
  const seen = board(await moves(e.page));
  expect(seen.some((m) => m.keys === "translate" && m.ms === 420), JSON.stringify(seen)).toBe(true);
  expect(seen.some((m) => m.keys === "translate" && m.ms === 240), "the cards under it close the gap").toBe(true);
  await hold(e.page, null);
  await expect(e.page.locator(".board-card-traveller")).toHaveCount(0, { timeout: UI_MS });
  await waitColumn(e.page, "card two", "todo");
  await expect.poll(() => card(e.page, "card two").evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  await screenshot(e.page, "board", "after");

  // Moved again before it arrived: the first trip ends, and the card is seen once.
  await hold(e.page, 0.35);
  await moveRpc(e, ids[3]!, "todo");
  await expect(e.page.locator(".board-card-traveller")).toHaveCount(1, { timeout: UI_MS });
  await moveRpc(e, ids[3]!, "backlog");
  await waitColumn(e.page, "card four", "backlog");
  await sleep(200);
  await expect(e.page.locator(".board-card-traveller")).toHaveCount(1);
  await hold(e.page, null);
  await expect(e.page.locator(".board-card-traveller")).toHaveCount(0, { timeout: UI_MS });

  // Dragged by hand: the drag library's own drop, and nothing of ours.
  await watchMoves(e.page);
  await dragCard(e.page, "card three", "todo", 0);
  await waitColumn(e.page, "card three", "todo");
  await sleep(600);
  await expect(e.page.locator(".board-card-traveller")).toHaveCount(0);
  expect((await moves(e.page)).filter((m) => m.ms === 420)).toEqual([]);
});

test("sidebar-rows-slide-when-the-list-changes", async () => {
  test.setTimeout(120_000);
  const launched = await launchChat();
  tr.apps.push(launched);
  const repo = makeGitRepo();
  tr.dirs.push(dirname(repo));
  await addProject(launched, repo);
  const { page } = launched;
  for (const text of ["echo-options first", "echo-options second", "echo-options third"]) {
    if ((await page.getByTestId("thread-row").count()) > 0) await page.keyboard.press("Meta+KeyT");
    await expect(page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_MS });
    await send(page, text);
    await expect(page.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", { timeout: UI_MS });
  }
  await page.mouse.move(700, 300);
  await expect(page.getByTestId("thread-row")).toHaveCount(3, { timeout: UI_MS });
  await sleep(400);
  await watchMoves(page);
  const rows = (all: Move[]) => all.filter((m) => m.keys === "transform" && m.ms === 180);
  await page.getByTestId("thread-row").nth(1).click();
  await page.mouse.move(700, 300);
  await sleep(300);
  expect(rows(await moves(page)), "opening a thread moves no row").toEqual([]);
  const id = (await page.getByTestId("thread-row").last().getAttribute("data-thread-id"))!;
  await hold(page, 0.4);
  expect((await rawRpc(page, "SetThreadPinned", { threadId: id, pinned: true })).ok).toBe(true);
  await expect(page.locator(`[data-testid="thread-tree"][aria-label="Pinned"] [data-thread-id="${id}"]`).first()).toBeVisible({ timeout: UI_MS });
  await screenshot(page, "sidebar", "on-its-way");
  expect(rows(await moves(page)).length).toBeGreaterThan(1);
  await hold(page, null);
  await sleep(300);
  await screenshot(page, "sidebar", "after");
});

test("chat-glyphs-sent-text-and-side-tabs", async () => {
  test.setTimeout(120_000);
  const launched = await launchChat();
  tr.apps.push(launched);
  const repo = makeGitRepo();
  tr.dirs.push(dirname(repo));
  await addProject(launched, repo);
  const { page } = launched;
  await watchMoves(page);
  await expect(page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_MS });

  // A file rises in, once.
  await pasteFiles(page, "composer-input", [{ name: "notes.txt", mime: "text/plain", bytes: Buffer.from("hello") }]);
  await expect(page.getByTestId("attachment-chip")).toBeVisible({ timeout: UI_MS });
  await expect(page.locator('[data-testid="attachment-chip"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  expect((await moves(page)).filter((m) => m.on.startsWith("attachment-chip"))).toHaveLength(1);

  await watchMoves(page);
  await hold(page, 0.4);
  await send(page, "code-langs go");
  await expect(page.locator(".am-sent-text")).toHaveCount(1);
  await screenshot(page, "chat", "sent-text-leaving");
  await hold(page, null);
  await expect(page.locator(".am-sent-text")).toHaveCount(0, { timeout: UI_MS });
  await expect(page.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", { timeout: UI_MS });
  await expect.poll(async () => (await moves(page)).some((m) => m.on.startsWith("composer-") && m.keys === "opacity,scale"), { message: "Send and Stop" }).toBe(true);

  // The owner's clipboard is left alone.
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.resolve();
  });
  await watchMoves(page);
  await page.getByTestId("message-copy").last().click({ force: true });
  await expect.poll(async () => (await moves(page)).some((m) => m.on.endsWith("|check"))).toBe(true);

  // Side panel: two tabs.
  await openColumn(page);
  const kind = (k: string) => page.locator(`[data-testid="side-kind-card"][data-kind="${k}"]`);
  await kind("terminal").click();
  await page.getByTestId("side-new-tab").click();
  await kind("files").or(kind("notes")).first().click();
  await expect(page.getByTestId("side-tab")).toHaveCount(2);
  await sleep(400);
  await screenshot(page, "side", "before");
  await watchMoves(page);
  await hold(page, 0.5);
  await page.getByTestId("side-tab").first().click();
  await screenshot(page, "side", "on-its-way");
  const side = await moves(page);
  expect(side.filter((m) => m.keys === "left,width")).toHaveLength(1);
  expect(side.filter((m) => m.on.startsWith("side-panel-body") && m.keys === "opacity")).toHaveLength(1);
  await hold(page, null);
  await sleep(300);
  await screenshot(page, "side", "after");

  // Reduce Motion: the same changes, and nothing moves.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await watchMoves(page);
  await page.getByTestId("side-tab").nth(1).click();
  await send(page, "echo-options quiet");
  await expect(page.locator("[data-turn-state]").last()).toHaveAttribute("data-turn-state", "completed", { timeout: UI_MS });
  expect(await moves(page)).toEqual([]);

  // The selected tab's close button lies over the fill, and takes the click.
  await page.locator('[data-testid="side-tab-close"]').nth(1).click();
  await expect(page.getByTestId("side-tab")).toHaveCount(1);
});
