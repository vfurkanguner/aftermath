import { describe, expect, it } from "vite-plus/test";
import { bulkCloseIndexes, isPinnedFirst, moveIndex, pinIndex, pinnedCount, pinnedFirstOrder } from "./tab-order";

const T = true;
const F = false;

describe("tab-order", () => {
  it("counts pinned tabs", () => {
    expect(pinnedCount([T, T, F])).toBe(2);
    expect(pinnedCount([])).toBe(0);
  });

  it("bulk closes spare pinned tabs", () => {
    // [pinned, pinned, a, b, c], menu on b (3).
    const tabs = [T, T, F, F, F];
    expect(bulkCloseIndexes(tabs, 3, "others")).toEqual([2, 4]);
    expect(bulkCloseIndexes(tabs, 3, "right")).toEqual([4]);
    expect(bulkCloseIndexes(tabs, 3, "all")).toEqual([2, 3, 4]);
    // On a pinned tab: "others" and "right" still leave every pinned tab.
    expect(bulkCloseIndexes(tabs, 0, "others")).toEqual([2, 3, 4]);
    expect(bulkCloseIndexes(tabs, 0, "right")).toEqual([2, 3, 4]);
    // Nothing to the right of the last tab.
    expect(bulkCloseIndexes(tabs, 4, "right")).toEqual([]);
  });

  it("moves within the group, never across the pinned line", () => {
    const tabs = [T, T, F, F];
    expect(moveIndex(tabs, 2, 1)).toBe(3);
    expect(moveIndex(tabs, 3, -1)).toBe(2);
    expect(moveIndex(tabs, 2, -1)).toBeNull();
    expect(moveIndex(tabs, 1, 1)).toBeNull();
    expect(moveIndex(tabs, 1, -1)).toBe(0);
    expect(moveIndex(tabs, 0, -1)).toBeNull();
    expect(moveIndex(tabs, 3, 1)).toBeNull();
  });

  it("puts a pinned tab last of the pinned, an unpinned one first of the rest", () => {
    expect(pinIndex([T, F, F, F], 3, true)).toBe(1);
    expect(pinIndex([F, F], 1, true)).toBe(0);
    expect(pinIndex([T, T, T, F], 0, false)).toBe(2);
    expect(pinIndex([T, F], 0, false)).toBe(0);
    // No change asked: stays where it is.
    expect(pinIndex([T, F], 0, true)).toBe(0);
    expect(pinIndex([T, F], 1, false)).toBe(1);
  });

  it("orders pinned tabs first, stably", () => {
    expect(pinnedFirstOrder([F, T, F, T])).toEqual([1, 3, 0, 2]);
    expect(isPinnedFirst([T, T, F])).toBe(true);
    expect(isPinnedFirst([F, T])).toBe(false);
    expect(isPinnedFirst([])).toBe(true);
  });
});
