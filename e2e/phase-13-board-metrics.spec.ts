// Metrics 1 (roadmap C4): the board's own numbers through `BoardMetrics({projectId, since})`.
// There is no metrics UI yet: the spec drives the real app (owner moves over the RPC, the board's
// columns as locators) and writes the history the merge queue and the harness would write straight
// into the database while the app is closed. Those writes go through migration 0058's triggers on
// `cards`, so the spec proves they are installed in the shipped database and record what happens.
//
// How this can fail (written before the code):
// - the RPC is missing, refused for the owner, or a bad `since` is not `CardInvalid("since")`;
// - the triggers are not installed (no column/attention/merge history: no column times, no stalls,
//   no merge checks), or a card dragged to Done counts as merged (inflated first-pass yield);
// - a stall still set is not reported, or not as needing the owner;
// - `since` drops cards still on the way, or keeps cards finished before it;
// - a deleted finished card disappears from the numbers (no `card_metrics` record), or comes back
//   wrong after a restart.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { column, rpcCard, rpcDetailed, rpcMove } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, p13, relaunchP13, setupP13, UI_MS, waitColumn } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();

type Stall = { reason: string; startedAt: string; clearedAt: string | null; durationMs: number; ownerActed: boolean };
type CardMetricsView = {
  cardId: string;
  title: string;
  column: string;
  finishedAt: string | null;
  merged: boolean;
  mergedAt: string | null;
  reverted: boolean;
  firstPassYield: boolean | null;
  rounds: number;
  runs: { implement: number; review: number; test: number; fix: number; mergeCheck: number };
  columnMs: Record<string, number>;
  stalls: Stall[];
  recorded: boolean;
};
type MetricsView = {
  projectId: string;
  since: string | null;
  cards: CardMetricsView[];
  aggregates: {
    cards: number;
    finished: number;
    merged: number;
    reverted: number;
    firstPassYieldPct: number | null;
    topStallReasons: { reason: string; count: number; ownerActed: number }[];
  };
};

async function metrics(page: Parameters<typeof rpcDetailed>[0], projectId: string, since?: string): Promise<MetricsView> {
  const exit = await rpcDetailed(page, "BoardMetrics", since === undefined ? { projectId } : { projectId, since });
  if (!exit.ok) throw new Error(`BoardMetrics failed: ${exit.tag} ${JSON.stringify(exit.error)}`);
  return exit.value as MetricsView;
}
const byTitle = (m: MetricsView, title: string): CardMetricsView | undefined => m.cards.find((c) => c.title === title);

/** The app closed: runs statements on its database, one by one (each fires the `cards` triggers). */
function writeDb(dataDir: string, statements: ReadonlyArray<readonly [string, ...(string | number)[]]>): void {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    for (const [sql, ...params] of statements) db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("board-metrics-yield-merge-checks-stalls-window-and-deleted-cards", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr);
  const dragged = await rpcCard(e.page, e.projectId, "metrics dragged card");
  const merged = await rpcCard(e.page, e.projectId, "metrics merged card");
  const stuck = await rpcCard(e.page, e.projectId, "metrics stuck card");

  // Fresh cards: on the way, nothing finished, no yield yet.
  const fresh = await metrics(e.page, e.projectId);
  expect(fresh.projectId).toBe(e.projectId);
  expect(fresh.aggregates).toMatchObject({ cards: 3, finished: 0, merged: 0, firstPassYieldPct: null });
  expect(byTitle(fresh, "metrics stuck card")).toMatchObject({ column: "todo", finishedAt: null, merged: false, stalls: [] });

  // The owner drags one card to Done: finished, but nothing was merged.
  await rpcMove(e.page, dragged.id, "done", 0);
  await waitColumn(e.page, "metrics dragged card", "done");
  await expect(column(e.page, "done").getByText("metrics dragged card")).toBeVisible({ timeout: UI_MS });

  // What the merge queue and the harness would write (the queue's worker is off in board specs).
  await closeP13(tr, e);
  writeDb(e.dataDir, [
    // Ranks of their own: a column's ranks are unique.
    ["UPDATE cards SET column_id = 'merge', rank = 'zz8' WHERE id = ?", merged.id],
    ["UPDATE cards SET merge_state = 'queued' WHERE id = ?", merged.id],
    ["UPDATE cards SET merge_state = 'merging' WHERE id = ?", merged.id],
    ["UPDATE cards SET merge_state = 'merged', merged_sha = 'abc1234' WHERE id = ?", merged.id],
    ["UPDATE cards SET column_id = 'done', rank = 'zz9' WHERE id = ?", merged.id],
    ["UPDATE cards SET attention = 'harness-error', last_error = 'sandbox denied' WHERE id = ?", stuck.id],
  ]);
  e = await relaunchP13(tr, e);
  await expect(column(e.page, "done").getByText("metrics merged card")).toBeVisible({ timeout: UI_MS });

  const m = await metrics(e.page, e.projectId);
  const d = byTitle(m, "metrics dragged card")!;
  expect(d).toMatchObject({ column: "done", merged: false, mergedAt: null, firstPassYield: null, recorded: false });
  expect(d.finishedAt).not.toBeNull();
  expect(Object.keys(d.columnMs).sort()).toEqual(["done", "todo"]);
  const g = byTitle(m, "metrics merged card")!;
  expect(g).toMatchObject({ column: "done", merged: true, reverted: false, firstPassYield: true, rounds: 0 });
  expect(g.runs).toEqual({ implement: 0, review: 0, test: 0, fix: 0, mergeCheck: 1 });
  expect(g.mergedAt).not.toBeNull();
  expect(Object.keys(g.columnMs).sort()).toEqual(["done", "merge", "todo"]);
  const s = byTitle(m, "metrics stuck card")!;
  expect(s.stalls).toHaveLength(1);
  expect(s.stalls[0]).toMatchObject({ reason: "harness-error", clearedAt: null, ownerActed: true });
  expect(m.aggregates).toMatchObject({ cards: 3, finished: 2, merged: 1, reverted: 0, firstPassYieldPct: 100 });
  expect(m.aggregates.topStallReasons).toEqual([{ reason: "harness-error", count: 1, ownerActed: 1, medianMs: expect.any(Number) }]);

  // A bad `since` is refused; a `since` after both finishes keeps only the card on the way.
  const bad = await rpcDetailed(e.page, "BoardMetrics", { projectId: e.projectId, since: "last week" });
  expect(!bad.ok && bad.tag).toBe("CardInvalid");
  expect(!bad.ok && bad.error?.reason).toBe("since");
  const later = await metrics(e.page, e.projectId, new Date(Date.now() + 60_000).toISOString());
  expect(later.cards.map((c) => c.title)).toEqual(["metrics stuck card"]);
  expect(later.aggregates.finished).toBe(0);

  // The merged card is deleted: its numbers stay (its recorded row), across a restart too.
  const deleted = await rpcDetailed(e.page, "DeleteCard", { cardId: merged.id });
  expect(deleted.ok, "DeleteCard").toBe(true);
  await expect(column(e.page, "done").getByText("metrics merged card")).toHaveCount(0, { timeout: UI_MS });
  e = await relaunchP13(tr, e);
  const after = await metrics(e.page, e.projectId);
  expect(byTitle(after, "metrics merged card")).toMatchObject({ recorded: true, merged: true, firstPassYield: true, runs: { mergeCheck: 1 } });
  expect(after.aggregates).toMatchObject({ cards: 3, merged: 1, firstPassYieldPct: 100 });

  await screenshot(e.page, "board-metrics-yield-merge-checks-stalls-window-and-deleted-cards", "board");
  evidence("board-metrics-yield-merge-checks-stalls-window-and-deleted-cards", {
    aggregates: m.aggregates,
    dragged: { merged: d.merged, columns: Object.keys(d.columnMs) },
    merged: { runs: g.runs, firstPassYield: g.firstPassYield },
    stall: s.stalls[0],
    deletedKept: byTitle(after, "metrics merged card")?.recorded,
  });
});
