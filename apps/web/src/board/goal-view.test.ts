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
} from "./goal-view";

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
