import type { BoardCard, BoardColumn } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import type { ColumnLists } from "@/data/board";
import {
  doneGoalsText,
  GOAL_NO_CARDS,
  goalNeedsYou,
  goalOfText,
  goalProgressText,
  goalProgressValueText,
  goalStatusView,
  laneLists,
  shownLaneOf,
  laneOf,
  NO_GOAL_LANE,
  splitGoals,
  COLUMN_HUE,
  goalHue,
  goalsInColumn,
  doneColumnOrder,
  dropLineBefore,
  MAX_PROGRESS_SEGMENTS,
  moreSubtasksText,
  progressSegments,
  subtaskTitles,
  parentMatches,
  SUBTASKS_SHOWN,
  subtaskIds,
  visibleSubtasks,
  goalChildState,
  goalHeaderBadge,
  goalNeedsYouText,
  planStepsDone,
} from "./goal-view";
import { HUES } from "@/components/ui/hue";

/* Goals 2: what the strip, the lanes, the goal drawer and the needs-you rows say. */

const counts = (needsYou = 0) => ({ backlog: 0, todo: 0, in_progress: 0, review: 0, test: 0, merge: 0, done: 0, archived: 0, needsYou });
const make = (id: string, over: Partial<BoardCard> = {}): BoardCard =>
  ({ id, projectId: "p", column: "backlog", rank: "a0", title: id, ...over }) as BoardCard;
const goal = (id: string, column: BoardColumn, done: number, total: number, needsYou = 0): BoardCard =>
  make(id, { kind: "goal", column, progress: { done, total }, childCounts: counts(needsYou) });

const lists = (over: Partial<Record<BoardColumn, string[]>>): ColumnLists => ({
  backlog: [],
  todo: [],
  in_progress: [],
  review: [],
  test: [],
  merge: [],
  done: [],
  ...over,
});

describe("goal words", () => {
  test("progress reads 3/5, and in full for a screen reader", () => {
    expect(goalProgressText({ done: 3, total: 5 })).toBe("3/5");
    expect(goalProgressValueText({ done: 3, total: 5 })).toBe("3 of 5 cards done");
    expect(goalProgressValueText({ done: 1, total: 1 })).toBe("1 of 1 card done");
    // AFT-564: cards merged but not closed (still in Merge) are counted apart.
    expect(goalProgressText({ done: 0, total: 3, merged: 3 })).toBe("3/3 merged, 0/3 closed");
    expect(goalProgressValueText({ done: 0, total: 3, merged: 3 })).toBe("3 of 3 cards merged, 0 closed");
    expect(goalProgressText({ done: 2, total: 3, merged: 2 })).toBe("2/3");
    expect(doneGoalsText(2)).toBe("Done goals (2)");
    expect(goalOfText("Ship it")).toBe("Goal: Ship it");
  });

  test("the derived status badge: needs you first, then no cards, then the goal's column", () => {
    expect(goalStatusView(goal("g", "in_progress", 1, 3, 1))).toEqual({ label: "Needs you", tone: "warning" });
    expect(goalStatusView(goal("g", "backlog", 0, 0))).toEqual({ label: GOAL_NO_CARDS, tone: "neutral" });
    expect(goalStatusView(goal("g", "backlog", 0, 2))).toEqual({ label: "Not started", tone: "neutral" });
    expect(goalStatusView(goal("g", "in_progress", 1, 2))).toEqual({ label: "In progress", tone: "running" });
    expect(goalStatusView(goal("g", "done", 2, 2))).toEqual({ label: "Done", tone: "success" });
    // A goal before the server derived its counts says nothing needs the owner.
    expect(goalNeedsYou(make("g", { kind: "goal" }))).toBe(0);
  });
});

describe("the strip", () => {
  test("done goals fold away; the rest keep board order; gone goals are skipped", () => {
    const cards = new Map([
      ["a", goal("a", "in_progress", 1, 2)],
      ["b", goal("b", "done", 1, 1)],
      ["c", goal("c", "backlog", 0, 0)],
    ]);
    expect(splitGoals(["a", "b", "gone", "c"], (id) => cards.get(id))).toEqual({ active: ["a", "c"], done: ["b"] });
  });
});

describe("the swimlanes", () => {
  test("one lane per goal in the given order, then No goal; each card in its goal's lane and column", () => {
    const cards = new Map<string, BoardCard>([
      ["x", make("x", { parentId: "g1" })],
      ["y", make("y", { column: "todo", parentId: "g2" })],
      ["z", make("z", { column: "todo" })],
      ["orphan", make("orphan", { column: "done", parentId: "archived-goal" })],
    ]);
    const lanes = laneLists(["g2", "g1"], lists({ backlog: ["x"], todo: ["z", "y"], done: ["orphan"] }), (id) => cards.get(id));
    expect([...lanes.keys()]).toEqual(["g2", "g1", NO_GOAL_LANE]);
    expect(lanes.get("g1")?.backlog).toEqual(["x"]);
    expect(lanes.get("g2")?.todo).toEqual(["y"]);
    expect(lanes.get(NO_GOAL_LANE)?.todo).toEqual(["z"]);
    // A card of a goal with no lane (archived, not in the snapshot yet) is never lost.
    expect(lanes.get(NO_GOAL_LANE)?.done).toEqual(["orphan"]);
    expect(laneOf(make("q"))).toBe(NO_GOAL_LANE);
  });
});

test("Follow-ups 5.3: a card whose goal has no lane (archived) is shown, and dragged, in No goal", () => {
  const active = new Set(["g1"]);
  const isLane = (id: string) => active.has(id);
  expect(shownLaneOf({ parentId: "g1" }, isLane)).toBe("g1");
  expect(shownLaneOf({ parentId: "archived" }, isLane)).toBe(NO_GOAL_LANE);
  expect(shownLaneOf({ parentId: undefined }, isLane)).toBe(NO_GOAL_LANE);
});

/* UI 12: parent cards on the board. */
describe("parent cards", () => {
  test("a goal's hue is fixed by its id and is one of the palette's", () => {
    expect(goalHue("goal-1")).toBe(goalHue("goal-1"));
    expect(HUES).toContain(goalHue("goal-1"));
  });

  test("each column has its own hue, none of them red", () => {
    const hues = Object.values(COLUMN_HUE);
    expect(new Set(hues).size).toBe(hues.length);
    expect(hues).not.toContain("red");
  });

  test("a goal sits in the column its cards put it in", () => {
    const cards = new Map([
      ["g1", goal("g1", "in_progress", 1, 3)],
      ["g2", goal("g2", "backlog", 0, 0)],
      ["g3", goal("g3", "in_progress", 0, 1)],
    ]);
    expect(goalsInColumn(["g1", "g2", "g3"], "in_progress", (id) => cards.get(id))).toEqual(["g1", "g3"]);
    expect(goalsInColumn(["g1", "g2", "g3"], "backlog", (id) => cards.get(id))).toEqual(["g2"]);
    expect(goalsInColumn(["g1", "gone"], "done", (id) => cards.get(id))).toEqual([]);
  });

  test("Done is one list, newest finish first: a goal sits where its last card finished", () => {
    const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
    const cards = new Map([
      ["gA", goal("gA", "done", 2, 2)],
      ["gB", goal("gB", "done", 1, 2)],
      // gA's cards finished on the 3rd and the 5th, gB's on the 2nd (its archived card, not in Done, never counts).
      ["a1", make("a1", { column: "done", parentId: "gA", finishedAt: at(3) })],
      ["a2", make("a2", { column: "done", parentId: "gA", finishedAt: at(5) })],
      ["b1", make("b1", { column: "done", parentId: "gB", finishedAt: at(2) })],
      ["b2", make("b2", { column: "backlog", parentId: "gB", badge: "cancelled", updatedAt: at(9) })],
      ["x", make("x", { column: "done", finishedAt: at(7) })],
      ["y", make("y", { column: "done", finishedAt: at(4) })],
      // Ties break by id.
      ["t2", make("t2", { column: "done", finishedAt: at(1) })],
      ["t1", make("t1", { column: "done", finishedAt: at(1) })],
    ]);
    const order = doneColumnOrder(["y", "a1", "x", "b1", "t2", "a2", "t1"], ["gA", "gB"], (id) => cards.get(id));
    expect(order.map((e) => (e.goal ? `goal:${e.id}` : e.id))).toEqual([
      "x",
      "goal:gA",
      "a2",
      "y",
      "a1",
      "goal:gB",
      "b1",
      "t1",
      "t2",
    ]);
  });

  test("a card just moved to Done (no finish time yet) and its goal go to the top", () => {
    const cards = new Map([
      ["g", goal("g", "done", 2, 2)],
      ["old", make("old", { column: "done", finishedAt: "2026-12-10T10:00:00.000Z" })],
      ["c1", make("c1", { column: "done", parentId: "g", finishedAt: "2026-12-01T10:00:00.000Z" })],
      ["c2", make("c2", { column: "review", parentId: "g" })],
    ]);
    const order = doneColumnOrder(["old", "c1", "c2"], ["g"], (id) => cards.get(id));
    expect(order.map((e) => e.id)).toEqual(["g", "c2", "old", "c1"]);
  });

  test("the subtasks leave out archived cards and cards not known yet", () => {
    const cards = new Map([
      ["a", make("a", { column: "todo" })],
      ["b", make("b", { column: "backlog", badge: "cancelled" })],
      ["c", make("c", { column: "done" })],
    ]);
    expect(subtaskIds(["a", "b", "c", "x"], (id) => cards.get(id))).toEqual(["a", "c"]);
  });

  test("the column's filter check reads the same subtasks as the card: no archived titles", () => {
    const cards = new Map([
      ["a", make("a", { column: "todo", parentId: "g", title: "alpha" })],
      ["old", make("old", { column: "backlog", parentId: "g", title: "legacy export", badge: "cancelled" })],
      ["z", make("z", { column: "todo", parentId: "other", title: "zeta" })],
    ]);
    const titles = subtaskTitles("g", lists({ backlog: ["old"], todo: ["a", "z"] }), (id) => cards.get(id));
    expect(titles).toEqual(["alpha"]);
    expect(parentMatches("g", "Ship", titles, "legacy", null)).toBe(false);
  });

  test("progress segments: one per card, done first; one bar past the cap or with no cards", () => {
    expect(progressSegments({ done: 2, total: 4 })).toEqual([true, true, false, false]);
    expect(progressSegments({ done: 0, total: 0 })).toBeNull();
    expect(progressSegments({ done: 1, total: MAX_PROGRESS_SEGMENTS + 1 })).toBeNull();
    expect(progressSegments({ done: 0, total: MAX_PROGRESS_SEGMENTS })).toHaveLength(MAX_PROGRESS_SEGMENTS);
  });

  test("a long list folds to the first few behind +N more; expanded it shows all", () => {
    const ids = Array.from({ length: SUBTASKS_SHOWN + 3 }, (_, i) => `c${i}`);
    expect(visibleSubtasks(ids, false)).toEqual({ shown: ids.slice(0, SUBTASKS_SHOWN), more: 3 });
    expect(visibleSubtasks(ids, true)).toEqual({ shown: ids, more: 0 });
    expect(visibleSubtasks(ids.slice(0, SUBTASKS_SHOWN), false)).toEqual({ shown: ids.slice(0, SUBTASKS_SHOWN), more: 0 });
    expect(moreSubtasksText(3)).toBe("+3 more");
  });

  test("the filters: the goal filter keeps its own goal; the text matches the goal or a subtask", () => {
    expect(parentMatches("g1", "Ship checkout", ["design"], "", null)).toBe(true);
    expect(parentMatches("g1", "Ship checkout", ["design"], "", "g2")).toBe(false);
    expect(parentMatches("g1", "Ship checkout", ["design"], "", "g1")).toBe(true);
    expect(parentMatches("g1", "Ship checkout", ["design"], "CHECK", null)).toBe(true);
    expect(parentMatches("g1", "Ship checkout", ["Design the form"], "form", null)).toBe(true);
    expect(parentMatches("g1", "Ship checkout", ["design"], "billing", null)).toBe(false);
  });
});

describe("goal drawer (UI v2)", () => {
  test("the header's badge counts the cards that need the owner, else says the goal's status", () => {
    expect(goalNeedsYouText(1)).toBe("1 card needs you");
    expect(goalNeedsYouText(2)).toBe("2 cards need you");
    expect(goalHeaderBadge(goal("g", "review", 1, 3, 2))).toEqual({ label: "2 cards need you", tone: "warning" });
    expect(goalHeaderBadge(goal("g", "backlog", 0, 0))).toEqual({ label: GOAL_NO_CARDS, tone: "neutral" });
    expect(goalHeaderBadge(goal("g", "done", 3, 3))).toEqual({ label: "Done", tone: "success" });
  });

  test("a card row's state: needs-you first, then its run, then merged; nothing at rest", () => {
    const base = { badge: null, queuePosition: null, liveKind: null, column: "todo", merge: null } as const;
    expect(goalChildState({ ...base, badge: "running" }, "Rounds used up")).toEqual({ text: "Rounds used up", tone: "warning" });
    expect(goalChildState({ ...base, badge: "running" }, null)).toEqual({ text: "Running", tone: "running" });
    expect(goalChildState({ ...base, badge: "queued", queuePosition: 2 }, null)).toEqual({ text: "Queued #2", tone: "neutral" });
    expect(goalChildState({ ...base, badge: "tests-failed", column: "test" }, null)).toEqual({ text: "Tests failed", tone: "danger" });
    const merged = { ...base, column: "done", merge: { state: "merged" } } as unknown as Parameters<typeof goalChildState>[0];
    expect(goalChildState(merged, null)).toEqual({ text: "Merged", tone: "success" });
    expect(goalChildState(base, null)).toBeNull();
  });

  test("an applied plan's step is done once its card is", () => {
    const cards = new Map<string, Pick<BoardCard, "column">>([
      ["a", { column: "done" }],
      ["b", { column: "in_progress" }],
      ["x", { column: "done" }],
    ]);
    const step = (key: string, cardId?: string) => ({ key, title: key, description: "", size: "S" as const, dependsOn: [], ...(cardId ? { cardId } : {}) });
    const plan = { state: "applied" as const, cards: [step("1"), step("2"), step("3", "x")], appliedCardIds: ["a", "b", "x"] };
    expect(planStepsDone(plan, (id) => cards.get(id))).toEqual([true, false, true]);
    // Steps and applied cards that do not line up: only a step naming its card can be done.
    expect(planStepsDone({ ...plan, appliedCardIds: ["a"] }, (id) => cards.get(id))).toEqual([false, false, true]);
    expect(planStepsDone({ ...plan, state: "draft" }, (id) => cards.get(id))).toEqual([false, false, false]);
  });
});

describe("the drop line", () => {
  const entries = [
    { id: "g", goal: true },
    { id: "a", goal: false },
    { id: "b", goal: false },
    { id: "c", goal: false },
  ];

  test("in a ranked column it sits before the card at the drop slot, the dragged card left out", () => {
    expect(dropLineBefore("review", entries, "x", 0)).toBe(1);
    expect(dropLineBefore("review", entries, "x", 2)).toBe(3);
    expect(dropLineBefore("review", entries, "a", 1)).toBe(3);
    expect(dropLineBefore("review", entries, "x", 3)).toBe(entries.length);
  });

  test("in Done it is always at the top: Done orders by finish time, and a dropped card lands there", () => {
    expect(dropLineBefore("done", entries, "x", 2)).toBe(0);
    expect(dropLineBefore("done", entries, "b", 1)).toBe(0);
    expect(dropLineBefore("done", [], "x", 0)).toBe(0);
  });
});
