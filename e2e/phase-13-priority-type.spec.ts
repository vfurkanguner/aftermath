// Card fields (2026-12-12): a card's priority (Urgent · High · Medium · Low · None) and type (Bug ·
// Feature · Chore) as the shipped app shows, sets and uses them.
//
// How this can fail (written before the code):
// - 0065 is not in the shipped database, or the board drops `priority` / `type` (no icon on the
//   card, nothing in the drawer);
// - the drawer's Select or the card's Priority ▸ / Type ▸ menu does not write the field
//   (`SetCardFields`), or the change is not kept across a restart;
// - a new card is not Medium, or a Medium card shows an icon (noise);
// - the dispatcher still follows the To do order only: an Urgent card waits behind the cards above it.
//
// The agent is the scripted one (`hang`: a turn that never ends and holds its slot). Everything
// else is the real app; evidence holds ids, fields and the start order.
import { expect, test } from "@playwright/test";
import { boardSnapshot, card, rpcCard, rpcDetailed, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";
import { pipelineDetail, setBoardSettings } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
/** A dispatch (refresh, pick, start) lands well within this, the scripted turn's start included. */
const DISPATCH_MS = 30_000;

type FieldsCard = { id: string; title: string; column: string; priority?: string; type?: string };
const cardOf = async (e: Parameters<typeof pipelineDetail>[0], id: string) =>
  (await pipelineDetail(e, id)).card as unknown as FieldsCard;
const startedOrder = async (e: { page: Parameters<typeof boardSnapshot>[0]; projectId: string }) =>
  ((await boardSnapshot(e.page, e.projectId)).cards as unknown as FieldsCard[])
    .filter((c) => c.column === "in_progress")
    .map((c) => c.title);

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("card-fields-set-priority-and-type-from-the-drawer-and-the-card-menu", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr);
  const fix = await rpcCard(e.page, e.projectId, "fields login fix", { column: "backlog" });
  const tidy = await rpcCard(e.page, e.projectId, "fields tidy up", { column: "backlog" });

  // New owner cards are Medium with no type: Medium's bars in the footer (UI v2), no type chip.
  expect((await cardOf(e, fix.id)).priority).toBe("medium");
  expect((await cardOf(e, fix.id)).type).toBeUndefined();
  await expect(card(e.page, "fields login fix").getByTestId("card-priority")).toHaveAttribute("data-priority", "medium", { timeout: UI_MS });
  await expect(card(e.page, "fields login fix").getByTestId("card-type")).toHaveCount(0);

  // The drawer: priority Urgent, type Bug.
  await card(e.page, "fields login fix").getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toHaveAttribute("data-card-id", fix.id, { timeout: UI_MS });
  await drawer.locator('[data-testid="drawer-tab"][data-tab="overview"]').click();
  await drawer.getByTestId("drawer-priority").click();
  await e.page.locator('[data-testid="drawer-priority-option"][data-priority="urgent"]').click();
  await expect(drawer.getByTestId("drawer-priority")).toHaveAttribute("data-priority", "urgent", { timeout: UI_MS });
  await drawer.getByTestId("drawer-type").click();
  await e.page.locator('[data-testid="drawer-type-option"][data-type="bug"]').click();
  await expect(drawer.getByTestId("drawer-type")).toHaveAttribute("data-type", "bug", { timeout: UI_MS });
  // A bug shows that its regression test is still missing.
  await expect(drawer.getByTestId("drawer-bug-test-missing")).toBeVisible();
  await screenshot(e.page, "card-fields", "drawer");
  await e.page.keyboard.press("Escape");

  const fixCard = card(e.page, "fields login fix");
  await expect(fixCard.getByTestId("card-priority")).toHaveAttribute("data-priority", "urgent", { timeout: UI_MS });
  await expect(fixCard.getByTestId("card-type")).toHaveAttribute("data-type", "bug");

  // The card's menu: Low and Chore.
  const tidyCard = card(e.page, "fields tidy up");
  await tidyCard.getByTestId("card-menu-button").click();
  await e.page.getByTestId("card-menu-priority").click();
  await e.page.locator('[data-testid="card-menu-priority-option"][data-priority="low"]').click();
  await expect(tidyCard.getByTestId("card-priority")).toHaveAttribute("data-priority", "low", { timeout: UI_MS });
  await tidyCard.getByTestId("card-menu-button").click();
  await e.page.getByTestId("card-menu-type").click();
  await e.page.locator('[data-testid="card-menu-type-option"][data-type="chore"]').click();
  await expect(tidyCard.getByTestId("card-type")).toHaveAttribute("data-type", "chore", { timeout: UI_MS });
  await screenshot(e.page, "card-fields", "board");

  // The activity says who changed what; an unknown card is refused.
  const activity = (await pipelineDetail(e, fix.id)).activity.map((a) => a.text);
  expect(activity).toContain("Priority: Urgent (by the owner)");
  expect(activity).toContain("Type: Bug (by the owner)");
  const missing = await rpcDetailed(e.page, "SetCardFields", { cardId: "no-such-card", priority: "high" });
  expect(!missing.ok && missing.tag).toBe("CardNotFound");

  // Kept across a restart.
  e = await relaunchP13(tr, e);
  await expect(card(e.page, "fields login fix").getByTestId("card-priority")).toHaveAttribute("data-priority", "urgent", {
    timeout: UI_MS,
  });
  expect(await cardOf(e, tidy.id)).toMatchObject({ priority: "low", type: "chore" });

  evidence("card-fields", { fix: { id: fix.id, priority: "urgent", type: "bug" }, tidy: { id: tidy.id, priority: "low", type: "chore" } });
});

test("card-fields-the-dispatcher-starts-by-priority-then-order", async () => {
  test.setTimeout(DISPATCH_MS * 6);
  const e = await setupP13(tr);
  await setBoardSettings(e.page, { maxRunning: 1 });

  // To do, top to bottom: a Low card, a Medium one, then the key fix made Urgent. Auto-pull is off
  // while they are set up.
  const low = await rpcCard(e.page, e.projectId, "hang low");
  const medium = await rpcCard(e.page, e.projectId, "hang medium");
  const urgent = await rpcCard(e.page, e.projectId, "hang urgent");
  // `CreateCard` puts each new card at the top: put them back in the order above.
  await rpcMove(e.page, low.id, "todo", 0);
  await rpcMove(e.page, medium.id, "todo", 1);
  await rpcMove(e.page, urgent.id, "todo", 2);
  for (const [id, priority] of [
    [low.id, "low"],
    [urgent.id, "urgent"],
  ] as const) {
    const set = await rpcDetailed(e.page, "SetCardFields", { cardId: id, priority });
    if (!set.ok) throw new Error(`SetCardFields failed: ${set.tag}`);
  }

  // On: the Urgent card starts first, though two cards sit above it.
  const on = await rawRpc(e.page, "SetBoardAutoPull", { projectId: e.projectId, autoPull: true });
  if (!on.ok) throw new Error(`SetBoardAutoPull failed: ${on.tag}`);
  await expect.poll(async () => (await cardOf(e, urgent.id)).column, { timeout: DISPATCH_MS, ...POLL }).toBe("in_progress");
  expect((await cardOf(e, low.id)).column).toBe("todo");
  expect((await cardOf(e, medium.id)).column).toBe("todo");

  // Its slot frees: Medium next, though Low sits above it.
  await rpcMove(e.page, urgent.id, "done", 0, true);
  await expect.poll(async () => (await cardOf(e, medium.id)).column, { timeout: DISPATCH_MS, ...POLL }).toBe("in_progress");
  expect((await cardOf(e, low.id)).column).toBe("todo");

  // Then Low.
  await rpcMove(e.page, medium.id, "done", 0, true);
  await expect.poll(async () => (await cardOf(e, low.id)).column, { timeout: DISPATCH_MS, ...POLL }).toBe("in_progress");
  expect(await startedOrder(e)).toEqual(["hang low"]);

  await screenshot(e.page, "card-fields-dispatch", "board");
  evidence("card-fields-dispatch", { order: ["hang urgent", "hang medium", "hang low"] });
});
