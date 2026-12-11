import { expect, test } from "vite-plus/test";
import { droppableIdsAt, type MeasurableDroppable, refreshShapes } from "./drag-shapes";

/* Card e695cef2: the card and column under the pointer are re-measured during a drag. */

const el = (testId: string, attrs: Record<string, string> = {}): Element =>
  ({
    matches: (selector: string) => selector === `[data-testid="${testId}"]`,
    getAttribute: (name: string) => attrs[name] ?? null,
  }) as unknown as Element;

test("the ids at a point: the topmost card, then its column; the overlay and the rest are skipped", () => {
  const hits = [
    el("board-card-overlay"),
    el("board-card-handle"),
    el("board-card", { "data-card-id": "c1" }),
    el("board-column-body"),
    el("board-column", { "data-column": "review" }),
    el("board-columns"),
  ];
  expect(droppableIdsAt(hits)).toEqual(["c1", "review"]);
  // Empty space in a column: the column only.
  expect(droppableIdsAt([el("board-column-body"), el("board-column", { "data-column": "todo" })])).toEqual(["todo"]);
  // Outside the board.
  expect(droppableIdsAt([el("sidebar")])).toEqual([]);
});

test("Group by goal: the lane cell under the pointer, by its droppable id (column and lane)", () => {
  const cell = el("lane-cell", { "data-column": "todo", "data-drop-id": "todo@goal-1" });
  expect(droppableIdsAt([el("board-card", { "data-card-id": "c1" }), cell, el("board-lane")])).toEqual(["c1", "todo@goal-1"]);
  // An empty cell (the "No goal" lane's id ends at the `@`).
  expect(droppableIdsAt([el("lane-cell", { "data-column": "done", "data-drop-id": "done@" })])).toEqual(["done@"]);
});

const droppable = (opts: { accepts?: boolean; disabled?: boolean; fresh?: unknown; shape?: unknown; noRefresh?: boolean }) => {
  const d: { shape?: unknown; disabled: boolean; refreshed: number; accepts(): boolean; refreshShape?: () => unknown } = {
    shape: opts.shape,
    disabled: opts.disabled ?? false,
    refreshed: 0,
    accepts: () => opts.accepts ?? true,
  };
  if (!opts.noRefresh) {
    d.refreshShape = () => {
      d.refreshed += 1;
      // `@dnd-kit` keeps the same shape object when the new measure equals it.
      if (opts.fresh !== undefined) d.shape = opts.fresh;
      return d.shape;
    };
  }
  return d;
};

test("a missing or stale shape is re-measured and reported as changed", () => {
  const fresh = { y: 259 };
  const missing = droppable({ fresh });
  expect(refreshShapes(["c1"], () => missing as MeasurableDroppable, {})).toBe(true);
  expect(missing.shape).toBe(fresh);
  expect(missing.refreshed).toBe(1);
});

test("an unchanged shape is measured but not reported as changed", () => {
  const same = { y: 259 };
  const d = droppable({ shape: same });
  expect(refreshShapes(["c1", "review"], () => d as MeasurableDroppable, {})).toBe(false);
  expect(d.refreshed).toBe(2);
});

test("a droppable that does not take the card, is disabled, unknown or not a DOM droppable is left alone", () => {
  const refused = droppable({ accepts: false, fresh: {} });
  const disabled = droppable({ disabled: true, fresh: {} });
  const abstract = droppable({ noRefresh: true });
  const all: Record<string, MeasurableDroppable> = {
    refused: refused as MeasurableDroppable,
    disabled: disabled as MeasurableDroppable,
    abstract: abstract as MeasurableDroppable,
  };
  expect(refreshShapes(["refused", "disabled", "abstract", "gone"], (id) => all[id], {})).toBe(false);
  expect(refused.refreshed + disabled.refreshed).toBe(0);
});
