import { type BoardCard, type BoardColumn, isArchived } from "@aftermath/contracts";
import { afterEach, expect, test, vi } from "vite-plus/test";

afterEach(() => {
  vi.unstubAllGlobals();
});

const card = (id: string, column: BoardColumn, extra: Partial<BoardCard> = {}): BoardCard =>
  ({ id, column, badge: null, parentId: "g", kind: null, ...extra }) as unknown as BoardCard;

const lists = (p: Partial<Record<BoardColumn, string[]>>) =>
  ({ backlog: [], todo: [], in_progress: [], review: [], test: [], merge: [], done: [], ...p }) as Record<BoardColumn, readonly string[]>;

test("Goals 2 follow-up: the goal's open cards show archived at the top of Backlog at once", async () => {
  // board.ts reads `window` at load (diagnostics gate): a bare one will do.
  vi.stubGlobal("window", {});
  const { archivedWithGoal } = await import("./board");
  const cards = new Map<string, BoardCard>([
    ["g", card("g", "backlog", { parentId: undefined, kind: "goal" })],
    ["a", card("a", "todo")],
    ["b", card("b", "in_progress")],
    ["shipped", card("shipped", "done")],
    ["gone", card("gone", "backlog", { badge: "cancelled" })],
    ["other", card("other", "todo", { parentId: "h" })],
  ]);
  const before = lists({ backlog: ["g", "gone"], todo: ["a", "other"], in_progress: ["b"], done: ["shipped"] });
  const after = archivedWithGoal(before, cards, "g");
  expect(after.lists).toMatchObject({ backlog: ["a", "b", "g", "gone"], todo: ["other"], in_progress: [], done: ["shipped"] });
  expect(after.cards.map((c) => c.id)).toEqual(["a", "b"]);
  expect(after.cards.every(isArchived)).toBe(true);
  // The inputs are left alone (the snapshot still compares against them).
  expect(before.todo).toEqual(["a", "other"]);
  expect(cards.get("a")!.column).toBe("todo");
});
