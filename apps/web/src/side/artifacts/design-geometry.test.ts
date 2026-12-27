import { expect, test } from "vite-plus/test";
import { boxOf, distances, evenGaps, layersIn, resized, resizedAll, snapped, translated } from "./design-geometry";
import type { Layer } from "./design-pick";

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const layer = (selector: string, depth: number, kind: Layer["target"]["kind"], b: ReturnType<typeof box>): Layer => ({ name: selector, depth, target: { label: "", kind, selector }, box: b });

test("an area takes a whole group once all of it is inside, else what it touches", () => {
  const layers = [layer("main", 0, "area", box(0, 0, 100, 100)), layer("main > h1", 1, "heading", box(0, 0, 100, 20)), layer("main > div", 1, "area", box(0, 30, 100, 40)), layer("main > div > p", 2, "text", box(0, 30, 100, 20)), layer("main > a", 1, "link", box(0, 80, 100, 20))];
  const taken = (area: ReturnType<typeof box>, deep = false) => layersIn(layers, area, deep).map((l) => l.target.selector);
  expect(taken(boxOf({ x: 110, y: 110 }, { x: -5, y: -5 }))).toEqual(["main"]);
  expect(taken(box(-5, 25, 120, 50))).toEqual(["main > div"]);
  expect(taken(box(10, 10, 5, 30))).toEqual(["main > h1", "main > div > p"]);
  expect(taken(box(-5, -5, 120, 120), true)).toEqual(["main > h1", "main > div > p", "main > a"]);
  expect(taken(box(200, 200, 10, 10))).toEqual([]);
});

test("a handle moves its own sides, keeps proportions or the middle, within the limits", () => {
  const limits = { min: 10, max: 400 };
  const free = { keep: false, centre: false };
  const from = box(100, 100, 100, 50);
  expect(resized(from, "se", 20, 10, free, limits)).toEqual(box(100, 100, 120, 60));
  expect(resized(from, "nw", 20, 10, free, limits)).toEqual(box(120, 110, 80, 40));
  expect(resized(from, "e", 20, 99, free, limits)).toEqual(box(100, 100, 120, 50));
  expect(resized(from, "se", 100, 0, { keep: true, centre: false }, limits)).toEqual(box(100, 100, 200, 100));
  expect(resized(from, "e", 10, 0, { keep: false, centre: true }, limits)).toEqual(box(90, 100, 120, 50));
  expect(resized(from, "w", 500, 0, free, limits)).toEqual(box(190, 100, 10, 50));
  expect(resized(from, "se", 900, 900, { keep: true, centre: false }, limits)).toEqual(box(100, 100, 400, 200));
});

test("a carried box falls in with edges and middles, and says where", () => {
  expect(snapped(box(203, 0, 50, 50), [box(100, 200, 100, 20)], [], 6)).toEqual({ x: 200, y: 0, lines: [{ axis: "x", at: 200, from: 0, to: 220 }], gaps: [] });
  expect(snapped(box(127, 0, 50, 50), [box(100, 200, 100, 20)], [], 6)).toMatchObject({ x: 125 });
  expect(snapped(box(300, 0, 50, 50), [box(100, 200, 100, 20)], [], 6)).toEqual({ x: 300, y: 0, lines: [], gaps: [] });
});

test("distances are the gap between two boxes, or the four sides round one inside the other", () => {
  expect(distances(box(0, 0, 10, 10), box(30, 0, 10, 10))).toEqual([{ axis: "y", at: 5, from: 10, to: 30 }]);
  expect(distances(box(0, 0, 10, 10), box(30, 40, 10, 10)).map((l) => l.to - l.from)).toEqual([20, 30]);
  expect(distances(box(10, 20, 30, 40), box(0, 0, 100, 100)).map((l) => l.to - l.from)).toEqual([10, 60, 20, 40]);
});

test("a translate adds up, whatever it was written in", () => {
  expect(translated("none", 3, 0)).toBe("3px 0px");
  expect(translated("3px 4px", -3, -4)).toBe("none");
  expect(translated("-50%", 5, 2)).toBe("calc(-50% + 5px) 2px");
  expect(translated("calc(-50% + 5px) 2px", 0, 1)).toBe("calc(-50% + 5px) 3px");
});

test("several boxes grow in the box around them all, each within the limits", () => {
  const limits = { min: 10, max: 400 };
  const free = { keep: false, centre: false };
  const two = [box(0, 0, 100, 50), box(200, 100, 100, 100)];
  expect(resizedAll(two, "se", 300, 200, free, limits)).toEqual([box(0, 0, 200, 100), box(400, 200, 200, 200)]);
  expect(resizedAll(two, "w", 150, 0, free, limits)).toEqual([box(150, 0, 50, 50), box(250, 100, 50, 100)]);
  // The first that is as large as it may be stops them all, and the far side stays.
  expect(resizedAll(two, "e", 9999, 0, free, limits)).toEqual([box(0, 0, 400, 50), box(800, 100, 400, 100)]);
  expect(resizedAll(two, "nw", 9999, 0, { keep: true, centre: false }, limits)).toEqual([box(240, 160, 20, 10), box(280, 180, 20, 20)]);
  expect(resizedAll([two[0]!], "e", 10, 0, free, limits)).toEqual([box(0, 0, 110, 50)]);
  expect(resizedAll([], "e", 10, 0, free, limits)).toEqual([]);
});

test("a carried box falls in as far from the next as those are from each other", () => {
  const row = [box(0, 0, 50, 50), box(80, 0, 50, 50)];
  const after = snapped(box(157, 3, 40, 40), row, [], 6);
  expect(after).toMatchObject({ x: 160, gaps: [{ axis: "y", from: 50, to: 80 }, { axis: "y", from: 130, to: 160 }] });
  // In the middle of two.
  expect(snapped(box(107, 10, 40, 33), [box(0, 0, 50, 50), box(200, 0, 50, 50)], [], 6)).toMatchObject({ x: 105, gaps: [{ from: 50, to: 105 }, { from: 145, to: 200 }] });
  // Down a column too, and what holds them all is not one of them.
  expect(snapped(box(0, 158, 50, 40), [box(-100, -100, 900, 900), box(0, 0, 50, 50), box(0, 80, 50, 50)], [], 6)).toMatchObject({ y: 160 });
  expect(evenGaps(box(300, 0, 40, 40), row)).toEqual([]);
});
