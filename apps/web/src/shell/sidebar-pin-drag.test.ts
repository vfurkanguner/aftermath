import { expect, test } from "vite-plus/test";
import { beforeAt, carriesThreadDrag, decodeThreadDrag, encodeThreadDrag, orderWith, placeId, THREAD_DRAG_TYPE } from "./sidebar-pin-drag";

test("the drag's payload round-trips, and anything else reads as no thread", () => {
  expect(decodeThreadDrag(encodeThreadDrag({ id: "t1", pinned: true }))).toEqual({ id: "t1", pinned: true });
  expect(decodeThreadDrag("")).toBeNull();
  expect(decodeThreadDrag("not json")).toBeNull();
  expect(decodeThreadDrag(JSON.stringify({ id: 3, pinned: "yes" }))).toBeNull();
});

test("only the sidebar's own thread drag is taken; files and text are not", () => {
  expect(carriesThreadDrag([THREAD_DRAG_TYPE])).toBe(true);
  expect(carriesThreadDrag(["Files"])).toBe(false);
  expect(carriesThreadDrag(["text/plain"])).toBe(false);
});

const rows = (...ids: string[]) => ids.map((id, i) => ({ id, top: i * 34, height: 32 }));

test("a held thread goes past a row once the pointer is past its middle, and stays there", () => {
  // b (34..66) in hand.
  expect(beforeAt(rows("a", "b", "c", "d"), "b", 50)).toBe("c");
  expect(beforeAt(rows("a", "b", "c", "d"), "b", 15)).toBe("a");
  expect(beforeAt(rows("b", "a", "c", "d"), "b", 15)).toBe("a");
  expect(beforeAt(rows("a", "b", "c", "d"), "b", 85)).toBe("d");
  expect(beforeAt(rows("a", "c", "b", "d"), "b", 85)).toBe("d");
  expect(beforeAt(rows("a", "b", "c", "d"), "b", 500)).toBeNull();
  // From the other part: no slot of its own yet.
  expect(beforeAt(rows("a", "c"), "b", 40)).toBe("c");
  expect(beforeAt(rows("a", "c"), "b", 60)).toBeNull();
  expect(beforeAt([], "b", 0)).toBeNull();
});

test("the order sent is the one shown, with what a filter leaves out in its place", () => {
  expect(placeId(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
  expect(placeId(["a", "b"], "x", null)).toEqual(["a", "b", "x"]);
  expect(orderWith(["a", "b", "c", "d"], ["a", "c"], "c", "a")).toEqual(["c", "a", "b", "d"]);
  expect(orderWith(["a", "b", "c", "d"], ["a", "c"], "a", null)).toEqual(["b", "c", "a", "d"]);
  // Held still under the pointer, the list may show another order than the sort's.
  expect(orderWith(["a", "b", "c"], ["c", "b", "a"], "a", "b")).toEqual(["c", "a", "b"]);
  expect(orderWith([], [], "a", null)).toEqual(["a"]);
});
