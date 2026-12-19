import type { Board, BoardCard, CardMerge } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { RUN_LIVE_REASON, transientMergeWait } from "../kanban/merge-queue.js";
import { type CreatorNotice, CreatorNoticeTracker } from "./creator-notices.js";

/*
 * AFT-602: the chat that created a card hears when it needs the owner, is held, merges, or its goal
 * finishes: once per card per state, never once per tick.
 */

const card = (id: string, over: Partial<BoardCard> = {}): BoardCard => ({
  id,
  projectId: "p1",
  column: "in_progress",
  rank: "a0",
  title: `Card ${id}`,
  agent: "claude",
  model: "m",
  permissionMode: "auto",
  accountId: "acc",
  threadId: `t-${id}`,
  branch: null,
  worktree: "active",
  badge: null,
  failureReason: null,
  waitingFor: null,
  retryAt: null,
  queuePosition: null,
  undoRunId: null,
  undoRemainingMs: null,
  imageCount: 0,
  testsPassed: null,
  liveKind: null,
  createdBy: null,
  dependsOn: [],
  todoWaiting: null,
  merge: null,
  baseBehind: null,
  updatedAt: "2026-12-07T00:00:00.000Z",
  ...over,
});

const board = (cards: ReadonlyArray<BoardCard>, over: Partial<Board> = {}): Board => ({
  projectId: "p1",
  maxRunning: 3,
  runningAll: 0,
  autoPull: false,
  git: null,
  mergePaused: false,
  mergeAuto: true,
  autoRounds: 3,
  cards,
  ...over,
});

const merge = (state: CardMerge["state"], reason: string | null = null): CardMerge => ({ state, reason, queuedBy: null, mergedSha: null, position: null });
const lines = (notices: ReadonlyArray<CreatorNotice>) => notices.map((n) => `${n.kind}:${n.cardId}: ${n.text}`);

describe("CreatorNoticeTracker", () => {
  test("a project's first board is taken silently", () => {
    const t = new CreatorNoticeTracker();
    expect(t.observe(board([card("a", { badge: "review-error", column: "review" }), card("b", { column: "merge", merge: merge("merged") })]))).toEqual([]);
  });

  test("needing the owner is told once, however often the board is rebuilt", () => {
    const t = new CreatorNoticeTracker();
    t.observe(board([card("a", { badge: "running", key: "AFT-1" })]));
    const stuck = board([card("a", { badge: "needs-decision", attentionNote: "Which API?", key: "AFT-1" })]);
    expect(lines(t.observe(stuck))).toEqual(["needs-you:a: Card AFT-1 “Card a” needs the owner: Which API?."]);
    expect(t.observe(stuck)).toEqual([]);
    expect(t.observe(stuck)).toEqual([]);
    // Left that state and came back: told again.
    t.observe(board([card("a", { badge: "running", key: "AFT-1" })]));
    expect(t.observe(stuck)).toHaveLength(1);
  });

  test("a test error is told as needing the owner", () => {
    const t = new CreatorNoticeTracker();
    t.observe(board([card("a", { column: "test", badge: "running" })]));
    expect(lines(t.observe(board([card("a", { column: "test", badge: "test-error" })])))).toEqual([
      "needs-you:a: Card “Card a” needs the owner: The tests could not run.",
    ]);
  });

  test("a merge hold is told once; a card's own live run's pause is not a hold", () => {
    const t = new CreatorNoticeTracker(transientMergeWait);
    t.observe(board([card("a", { column: "merge", merge: merge("queued") })]));
    expect(t.observe(board([card("a", { column: "merge", merge: merge("waiting", RUN_LIVE_REASON) })]))).toEqual([]);
    const held = board([card("a", { column: "merge", merge: merge("waiting", "main's checks are red") })]);
    expect(lines(t.observe(held))).toEqual(["held:a: Card “Card a” is held: its merge is held: main's checks are red."]);
    expect(t.observe(held)).toEqual([]);
  });

  test("a test run held while main is red is told once", () => {
    const t = new CreatorNoticeTracker();
    t.observe(board([card("a", { column: "test", badge: "queued" })]));
    const held = (ms: number) => board([card("a", { column: "test", badge: "queued", mainRedSlot: { standing: "held", waitingMs: ms } })]);
    expect(lines(t.observe(held(1000)))).toEqual(["held:a: Card “Card a” is held: its test run is held until main is green again."]);
    expect(t.observe(held(60_000))).toEqual([]);
  });

  test("a card waiting on a follow-up that is never pulled is told, and so is the follow-up", () => {
    const t = new CreatorNoticeTracker();
    const before = board([card("f", { column: "backlog", kind: "follow-up" }), card("a", { column: "todo" })]);
    t.observe(before);
    const stalled = board([
      card("f", { column: "todo", kind: "follow-up", key: "AFT-9", todoWaiting: { kind: "follow-up" } }),
      card("a", { column: "todo", dependsOn: ["f"], todoWaiting: { kind: "dependency", on: [{ id: "f", title: "Card f", done: false }] } }),
    ]);
    expect(lines(t.observe(stalled))).toEqual([
      "held:f: Card AFT-9 “Card f” is held: it is a follow-up other cards wait on, and follow-ups are never started automatically: start it.",
      "held:a: Card “Card a” is held: it waits on the follow-up AFT-9 “Card f”, which is never started automatically: start it.",
    ]);
    expect(t.observe(stalled)).toEqual([]);
  });

  test("a merge is told once", () => {
    const t = new CreatorNoticeTracker();
    t.observe(board([card("a", { column: "merge", merge: merge("merging") })]));
    const merged = board([card("a", { column: "done", merge: merge("merged") })]);
    expect(lines(t.observe(merged))).toEqual(["merged:a: Card “Card a” merged."]);
    expect(t.observe(merged)).toEqual([]);
  });

  test("a goal whose cards are all done is told once", () => {
    const t = new CreatorNoticeTracker();
    const goal = (done: number) => card("g", { kind: "goal", column: done === 3 ? "done" : "in_progress", title: "Ship it", progress: { done, total: 3 } });
    t.observe(board([goal(2)]));
    expect(lines(t.observe(board([goal(3)])))).toEqual(["goal-done:g: Goal “Ship it” is done: all 3 of its cards are done."]);
    expect(t.observe(board([goal(3)]))).toEqual([]);
  });
});
