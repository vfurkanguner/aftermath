import type { BoardCard, BoardColumn } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { needsYouIds } from "./needs-you-ids";

const card = (id: string, column: BoardColumn, badge: BoardCard["badge"]): BoardCard =>
  ({ id, column, badge, merge: null, rounds: null, attentionNote: null, harnessCard: null }) as unknown as BoardCard;

const lists = (backlog: string[], todo: string[] = []) =>
  ({ backlog, todo, in_progress: [], review: [], test: [], merge: [], done: [] }) as Record<BoardColumn, readonly string[]>;

test("an interrupted Backlog card is in Needs you; once archived (cancelled) it is not", () => {
  const before = new Map([
    ["a", card("a", "backlog", "interrupted")],
    ["b", card("b", "todo", "interrupted")],
  ]);
  expect(needsYouIds(lists(["a"], ["b"]), before, 3)).toEqual(["a", "b"]);
  const after = new Map(before).set("a", card("a", "backlog", "cancelled"));
  expect(needsYouIds(lists(["a"], ["b"]), after, 3)).toEqual(["b"]);
});

test("board order, and ids with no card are skipped", () => {
  const cards = new Map([
    ["x", card("x", "todo", "interrupted")],
    ["y", card("y", "backlog", "interrupted")],
  ]);
  expect(needsYouIds(lists(["y", "gone"], ["x"]), cards, 3)).toEqual(["y", "x"]);
});

test("card fields: Urgent cards come first, the rest keep board order", () => {
  const urgent = { ...card("u", "todo", "interrupted"), priority: "urgent" } as BoardCard;
  const cards = new Map([
    ["y", card("y", "backlog", "interrupted")],
    ["u", urgent],
    ["x", card("x", "todo", "interrupted")],
  ]);
  expect(needsYouIds(lists(["y"], ["x", "u"]), cards, 3)).toEqual(["u", "y", "x"]);
});
