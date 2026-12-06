// C3 merge queue, Task 1: a card that enters Done joins its project's merge queue (`merge_state =
// queued`, in `merge_queued_at` order); leaving Done takes it out; `merge.auto.<projectId>` off
// keeps cards in Done unqueued. (Merging itself is Task 2; the badges are Task 4.)
//
// How this can fail (written before the code):
// - a card entering Done is not queued, or is queued with the wrong `queuedBy` (the owner's own
//   move must read `owner`: it later skips only the approval check);
// - queue positions do not follow the order cards entered Done;
// - a card moved out of Done keeps a stale merge state, or the rest of the queue keeps its gap;
// - a card coming back into Done is not queued afresh (behind the others);
// - `merge.auto` off still queues, or the board loses the merge field across a restart.
//
// Each test runs the app on a fresh scratch home and data dir; the cards never ran (no worktree),
// so the owner's moves into Done pass the gates and the commit-before-Done at once. The agent's and
// the pipeline's routes into Done (`queuedBy: pipeline`) are covered in phase-13-agent-tools
// (`agent-move-to-done`).
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, column, rpcCard, rpcMove } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, p13, relaunchP13, setupP13, sleep, UI_MS, waitColumn } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };

type MergeView = { state: string; reason: string | null; queuedBy: string | null; mergedSha: string | null; position: number | null };

/** Each card's `BoardCard.merge` by title, from a `WatchBoard` snapshot. */
async function mergeOf(page: Parameters<typeof boardSnapshot>[0], projectId: string): Promise<Map<string, MergeView | null>> {
  const board = await boardSnapshot(page, projectId);
  return new Map(board.cards.map((c) => [c.title, (c as unknown as { merge: MergeView | null }).merge]));
}

/** A compact read of one card's merge state for the evidence: `state:queuedBy:position`, or null. */
const brief = (m: MergeView | null | undefined): string | null =>
  m === null || m === undefined ? null : `${m.state}:${m.queuedBy}:${m.position}`;

/** Writes `merge.auto.<projectId>` straight into the database (no setting UI until Task 4); the app must be closed. */
function setMergeAuto(dataDir: string, projectId: string, on: boolean): void {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(`merge.auto.${projectId}`, on ? "true" : "false");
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

test("merge-queue-owner-moves-into-done-queue-in-order", async () => {
  test.setTimeout(90_000);
  const e = await setupP13(tr);
  const first = await rpcCard(e.page, e.projectId, "merge first card");
  const second = await rpcCard(e.page, e.projectId, "merge second card");
  await rpcCard(e.page, e.projectId, "merge todo card");

  // Nothing is queued before a card reaches Done.
  const before = await mergeOf(e.page, e.projectId);
  expect([...before.values()]).toEqual([null, null, null]);

  // The owner moves two cards into Done, one after the other: both queued, by the owner, in that order.
  await rpcMove(e.page, first.id, "done", 0);
  // Apart in time (the queue's order is `merge_queued_at`, in ms).
  await sleep(50);
  await rpcMove(e.page, second.id, "done", 0);
  await waitColumn(e.page, "merge first card", "done");
  await waitColumn(e.page, "merge second card", "done");
  await expect(column(e.page, "done").getByText("merge first card")).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "done").getByText("merge second card")).toBeVisible({ timeout: UI_MS });
  const queued = await mergeOf(e.page, e.projectId);
  expect(queued.get("merge first card")).toEqual({ state: "queued", reason: null, queuedBy: "owner", mergedSha: null, position: 1 });
  expect(queued.get("merge second card")).toEqual({ state: "queued", reason: null, queuedBy: "owner", mergedSha: null, position: 2 });
  expect(queued.get("merge todo card")).toBeNull();
  // A reorder within Done keeps both places (the queue follows the time they entered, not the rank).
  await rpcMove(e.page, first.id, "done", 1);
  const reordered = await mergeOf(e.page, e.projectId);
  expect([brief(reordered.get("merge first card")), brief(reordered.get("merge second card"))]).toEqual([
    "queued:owner:1",
    "queued:owner:2",
  ]);
  await screenshot(e.page, "merge-queue-owner-moves-into-done-queue-in-order", "queued");

  // The first leaves Done: out of the queue (no stale state), and the second moves up.
  await rpcMove(e.page, first.id, "todo", 0);
  await waitColumn(e.page, "merge first card", "todo");
  await expect
    .poll(async () => brief((await mergeOf(e.page, e.projectId)).get("merge first card")), { timeout: UI_MS, ...POLL })
    .toBeNull();
  const left = await mergeOf(e.page, e.projectId);
  expect(brief(left.get("merge second card"))).toBe("queued:owner:1");

  // Back into Done: queued afresh, behind the card already waiting.
  await rpcMove(e.page, first.id, "done", 0);
  await waitColumn(e.page, "merge first card", "done");
  const back = await mergeOf(e.page, e.projectId);
  expect([brief(back.get("merge second card")), brief(back.get("merge first card"))]).toEqual([
    "queued:owner:1",
    "queued:owner:2",
  ]);
  await screenshot(e.page, "merge-queue-owner-moves-into-done-queue-in-order", "requeued");
  evidence("merge-queue-owner-moves-into-done-queue-in-order", {
    queued: { first: brief(queued.get("merge first card")), second: brief(queued.get("merge second card")) },
    afterLeaving: { first: null, second: brief(left.get("merge second card")) },
    afterReturning: { second: brief(back.get("merge second card")), first: brief(back.get("merge first card")) },
  });
});

test("merge-queue-auto-off-leaves-done-cards-unqueued", async () => {
  test.setTimeout(120_000);
  let e = await setupP13(tr);
  const kept = await rpcCard(e.page, e.projectId, "merge kept card");
  await rpcMove(e.page, kept.id, "done", 0);
  await waitColumn(e.page, "merge kept card", "done");
  expect(brief((await mergeOf(e.page, e.projectId)).get("merge kept card"))).toBe("queued:owner:1");

  // `merge.auto` off (written while the app is closed). The queued card keeps its place across the
  // restart; a card entering Done now is not queued.
  await closeP13(tr, e);
  setMergeAuto(e.dataDir, e.projectId, false);
  e = await relaunchP13(tr, e);
  expect(brief((await mergeOf(e.page, e.projectId)).get("merge kept card"))).toBe("queued:owner:1");
  const manual = await rpcCard(e.page, e.projectId, "merge manual card");
  await rpcMove(e.page, manual.id, "done", 0);
  await waitColumn(e.page, "merge manual card", "done");
  await expect(column(e.page, "done").getByText("merge manual card")).toBeVisible({ timeout: UI_MS });
  const off = await mergeOf(e.page, e.projectId);
  expect(off.get("merge manual card")).toBeNull();
  expect(brief(off.get("merge kept card"))).toBe("queued:owner:1");
  await screenshot(e.page, "merge-queue-auto-off-leaves-done-cards-unqueued", "auto-off");
  evidence("merge-queue-auto-off-leaves-done-cards-unqueued", {
    kept: brief(off.get("merge kept card")),
    enteredWithAutoOff: null,
  });
});
