// Goals 4 (owner decision 2026-12-11): follow-ups belong to their goal. A loose follow-up card
// whose source card belongs to a goal is moved at boot into that goal's one follow-up child
// ("Follow-ups: <goal title>", To do), which waits on the goal's other open cards, shows its
// finding count in the goal drawer, and holds the goal open until it is Done. A follow-up card
// of a card with no goal stays loose (the weekly batch's).
//
// How this can fail (written before the test):
// - the boot migration leaves the goal card's loose follow-up in Backlog, or moves the plain card's too;
// - the goal's follow-up child is not a child of the goal, or does not wait on its other cards;
// - the goal drawer does not show the follow-up child or its finding count;
// - the goal shows Done while its follow-up child is still open.
//
// The test runs the app on a fresh scratch home and data dir, the window hidden. Evidence holds
// ids, counts and fixed copy only.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, rpcCard, rpcMove } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, p13, relaunchP13, setupP13, setWindowSize, UI_MS, WINDOW_WIDE, type P13Env } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };

/** Fixed copy (web `board/goal-drawer.tsx`, `board/goals-strip.tsx`). */
const COPY = {
  findings: (n: number) => `Follow-ups · ${n} finding${n === 1 ? "" : "s"} · runs last`,
  doneGoals: (n: number) => `Done goals (${n})`,
} as const;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

type SnapCard = {
  id: string;
  title: string;
  column: string;
  badge: string | null;
  kind?: string;
  parentId?: string;
  dependsOn: string[];
  findingCount?: number;
};
const cardsOf = async (e: P13Env): Promise<SnapCard[]> => (await boardSnapshot(e.page, e.projectId)).cards as unknown as SnapCard[];
const byTitle = async (e: P13Env, title: string): Promise<SnapCard | undefined> => (await cardsOf(e)).find((c) => c.title === title);
const chip = (e: P13Env, title: string) => e.page.getByTestId("goal-chip").filter({ hasText: title });

test("goals-follow-ups-migrated-into-goal-child-runs-last", async () => {
  test.setTimeout(150_000);
  let e = await setupP13(tr);
  await setWindowSize(e, WINDOW_WIDE);
  const goal = await rpcCard(e.page, e.projectId, "Ship search", { column: "backlog", kind: "goal" });
  const index = await rpcCard(e.page, e.projectId, "search index", { column: "backlog", parentId: goal.id });
  const query = await rpcCard(e.page, e.projectId, "search query ui", { column: "backlog", parentId: goal.id });
  const plain = await rpcCard(e.page, e.projectId, "plain card", { column: "backlog" });
  // Follow-up cards as the review made them before Goals 4: loose, in Backlog, waiting on their source.
  const goalLoose = await rpcCard(e.page, e.projectId, "Follow-ups: search index", { column: "backlog" });
  const plainLoose = await rpcCard(e.page, e.projectId, "Follow-ups: plain card", { column: "backlog" });
  await closeP13(tr, e);
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const set = db.prepare("UPDATE cards SET kind = 'follow-up', follow_up_keys = ?, depends_on = ? WHERE id = ?");
    set.run(JSON.stringify(["k-index-1", "k-index-2"]), JSON.stringify([index.id]), goalLoose.id);
    set.run(JSON.stringify(["k-plain-1"]), JSON.stringify([plain.id]), plainLoose.id);
  } finally {
    db.close();
  }
  // The boot pass moves the goal card's follow-ups into the goal's follow-up child.
  e = await relaunchP13(tr, e);

  await expect
    .poll(async () => (await byTitle(e, "Follow-ups: Ship search"))?.parentId, { timeout: UI_MS, ...POLL })
    .toBe(goal.id);
  const child = (await byTitle(e, "Follow-ups: Ship search"))!;
  expect(child.kind).toBe("follow-up");
  expect(child.column).toBe("todo");
  expect(child.findingCount).toBe(2);
  // It waits on the goal's other open cards: it runs last.
  expect([...child.dependsOn].sort()).toEqual([index.id, query.id].sort());
  // The loose one is archived; the plain card's follow-up card is left loose for the weekly batch.
  expect((await byTitle(e, "Follow-ups: search index"))?.badge).toBe("cancelled");
  const plainNow = (await byTitle(e, "Follow-ups: plain card"))!;
  expect(plainNow.badge).not.toBe("cancelled");
  expect(plainNow.parentId).toBeUndefined();
  expect(plainNow.column).toBe("backlog");

  // The goal drawer lists the follow-up child with its finding count.
  await expect(chip(e, "Ship search").getByTestId("goal-chip-progress")).toHaveText("0/3", { timeout: UI_MS });
  await chip(e, "Ship search").getByTestId("goal-chip-filter").click();
  await chip(e, "Ship search").getByTestId("goal-chip-open").click();
  const drawer = e.page.locator('[data-testid="card-drawer"][data-kind="goal"]');
  await expect(drawer.getByTestId("goal-child")).toHaveCount(3, { timeout: UI_MS });
  const row = drawer.locator(`[data-testid="goal-child"][data-card-id="${child.id}"]`);
  await expect(row.getByTestId("goal-child-findings")).toHaveText(COPY.findings(2));
  await expect(drawer.locator(`[data-testid="goal-child"][data-card-id="${index.id}"]`).getByTestId("goal-child-findings")).toHaveCount(0);
  await screenshot(e.page, "goals-follow-ups-migrated-into-goal-child-runs-last", "drawer");
  await e.page.keyboard.press("Escape");
  await chip(e, "Ship search").getByTestId("goal-chip-filter").click();

  // The goal is Done only once its follow-up child is. (Parked in Backlog first: the test never starts a run.)
  await rpcMove(e.page, child.id, "backlog", 0);
  await rpcMove(e.page, index.id, "done", 0);
  await rpcMove(e.page, query.id, "done", 0);
  await expect(chip(e, "Ship search").getByTestId("goal-chip-progress")).toHaveText("2/3", { timeout: UI_MS });
  await expect(e.page.getByTestId("goals-done-toggle")).toHaveCount(0);
  await rpcMove(e.page, child.id, "done", 0);
  await expect(e.page.getByTestId("goals-done-toggle")).toHaveText(COPY.doneGoals(1), { timeout: UI_MS });
  evidence("goals-follow-ups-migrated-into-goal-child-runs-last", { goalChildren: 3, findingCount: 2, looseLeft: 1 });
});
