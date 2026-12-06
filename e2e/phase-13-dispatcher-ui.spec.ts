// Regression set for the C0 trust gates, the C1 dispatcher and the C1 unattended runs: this spec runs whole after any of them changes.
// C1 dispatcher, the board's own controls (D5/C0-3 nits): the "Auto-pull from Todo" switch, the
// drawer's dependency picker, the lock on a dependent card and the Todo card's waiting line.
//
// How this can fail (written before the code):
// - the switch stays disabled, or does not follow a change made elsewhere (another window, an RPC);
// - picking a dependency in the drawer does not store it, or removing it leaves it stored;
// - the lock shows only on a Todo card that is waiting, not on every card that has dependencies;
// - a card waiting on several cards names none of them, or the count is wrong.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden. Auto-pull stays
// on only with no card a dispatch could start (every dependency is in Backlog).
import { expect, test } from "@playwright/test";
import { card, rpcCard } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, setupP13, UI_MS, type P13Env } from "./helpers/phase13";
import { pipelineDetail } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
/** A dispatch (refresh, pick) lands well within this. */
const DISPATCH_MS = 30_000;

const toggle = (e: P13Env) => e.page.getByTestId("board-auto-pull");
const drawer = (e: P13Env) => e.page.getByTestId("card-drawer");
const openDrawer = async (e: P13Env, title: string) => {
  await card(e.page, title).getByTestId("board-card-handle").click();
  await expect(drawer(e)).toBeVisible({ timeout: UI_MS });
  return drawer(e);
};
const autoPullOf = async (e: P13Env): Promise<boolean | null> => {
  const exit = await rawRpc(e.page, "GetBoardAutoPull", { projectId: e.projectId });
  return exit.ok ? (exit.value as { autoPull: boolean }).autoPull : null;
};
const depsOf = async (e: P13Env, id: string) =>
  ((await pipelineDetail(e, id)).card as unknown as { dependsOn: string[] }).dependsOn;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("auto-pull-toggle-follows-the-setting", async () => {
  const e = await setupP13(tr);
  // Off by default, and usable once the first snapshot is in.
  await expect(toggle(e)).toBeEnabled({ timeout: UI_MS });
  await expect(toggle(e)).toHaveAttribute("aria-checked", "false");
  await expect(e.page.getByTestId("board-auto-pull-error")).toHaveCount(0);

  // A click stores it.
  await toggle(e).click();
  await expect(toggle(e)).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
  await expect.poll(() => autoPullOf(e), { timeout: UI_MS, ...POLL }).toBe(true);

  // A change made elsewhere (another window's switch, here its RPC) shows without a reload.
  const off = await rawRpc(e.page, "SetBoardAutoPull", { projectId: e.projectId, autoPull: false });
  expect(off.ok).toBe(true);
  await expect(toggle(e)).toHaveAttribute("aria-checked", "false", { timeout: UI_MS });
  const on = await rawRpc(e.page, "SetBoardAutoPull", { projectId: e.projectId, autoPull: true });
  expect(on.ok).toBe(true);
  await expect(toggle(e)).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
  await expect(toggle(e)).toBeEnabled();

  await screenshot(e.page, "auto-pull-toggle-follows-the-setting", "board");
  evidence("auto-pull-toggle-follows-the-setting", { clickStored: true, followsRemoteChange: true });
});

test("dependency-picker-and-lock", async () => {
  const e = await setupP13(tr);
  const a = await rpcCard(e.page, e.projectId, "dep A", { column: "backlog" });
  const b = await rpcCard(e.page, e.projectId, "dep B", { column: "backlog" });
  await expect(card(e.page, "dep B")).toBeVisible({ timeout: UI_MS });
  // No dependencies: no lock.
  await expect(card(e.page, "dep B").getByTestId("card-dependency-lock")).toHaveCount(0);

  // Picked in B's drawer: stored, shown as a chip, and B's card (in Backlog, not waiting) has the lock.
  const d = await openDrawer(e, "dep B");
  await d.getByTestId("drawer-depends-on-add").click();
  const option = e.page.locator(`[data-testid="drawer-depends-on-option"][data-card-id="${a.id}"]`);
  await option.click();
  await expect(option).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
  await e.page.keyboard.press("Escape");
  await expect(d.locator(`[data-testid="drawer-dependency"][data-card-id="${a.id}"]`)).toBeVisible({ timeout: UI_MS });
  await expect.poll(() => depsOf(e, b.id), { timeout: UI_MS, ...POLL }).toEqual([a.id]);
  const lock = card(e.page, "dep B").getByTestId("card-dependency-lock");
  await expect(lock).toBeVisible({ timeout: UI_MS });
  await expect(lock).toHaveAttribute("aria-label", "Depends on 1 card");
  await expect(card(e.page, "dep A").getByTestId("card-dependency-lock")).toHaveCount(0);

  // Removed from the chip: no longer stored, and the lock goes.
  await d.locator(`[data-testid="drawer-dependency"][data-card-id="${a.id}"]`).getByTestId("drawer-dependency-remove").click();
  await expect.poll(() => depsOf(e, b.id), { timeout: UI_MS, ...POLL }).toEqual([]);
  await expect(card(e.page, "dep B").getByTestId("card-dependency-lock")).toHaveCount(0, { timeout: UI_MS });

  evidence("dependency-picker-and-lock", { a: a.id, b: b.id, picked: true, removed: true });
});

test("waiting-badge-names-the-dependencies", async () => {
  const e = await setupP13(tr);
  // Two Backlog cards (never started by a dispatch) and a Todo card that depends on both.
  const a = await rpcCard(e.page, e.projectId, "wait A", { column: "backlog" });
  const c = await rpcCard(e.page, e.projectId, "wait C", { column: "backlog" });
  await rpcCard(e.page, e.projectId, "wait B", { dependsOn: [a.id, c.id] });
  await expect(card(e.page, "wait B")).toBeVisible({ timeout: UI_MS });

  // Auto-pull off: no waiting line (it would sit on every Todo card), but the lock is there.
  await expect(card(e.page, "wait B").getByTestId("card-todo-waiting")).toHaveCount(0);
  await expect(card(e.page, "wait B").getByTestId("card-dependency-lock")).toBeVisible({ timeout: UI_MS });

  // On: B waits on both, says so with one of the titles and the count, and the lock moves into it.
  await toggle(e).click();
  await expect(toggle(e)).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
  const line = card(e.page, "wait B").getByTestId("card-todo-waiting");
  await expect(line).toHaveAttribute("data-kind", "dependency", { timeout: DISPATCH_MS });
  await expect(line).toHaveText(/^Waiting on wait [AC] and 1 more$/);
  await expect(line.getByTestId("card-dependency-lock")).toHaveCount(1);
  await expect(card(e.page, "wait B").getByTestId("card-dependency-lock")).toHaveCount(1);

  await screenshot(e.page, "waiting-badge-names-the-dependencies", "board");
  evidence("waiting-badge-names-the-dependencies", { text: await line.textContent() });
});
