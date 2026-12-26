import { expect, test } from "vite-plus/test";
import { currentPage, drawnPages, fitScale, layoutOf, linesOn, pageAt, rectFrom, zoomStep } from "./pdf-layout";

const A4 = { width: 595, height: 842 };

test("pages lie under each other, and only those near the view are drawn", () => {
  const layout = layoutOf([A4, { width: 842, height: 595 }, A4, A4, A4], 1);
  const { tops, height } = layout;
  expect(tops).toEqual([12, 866, 1473, 2327, 3181]);
  expect(height).toBe(3181 + 842 + 12);
  expect([pageAt(tops, 0), pageAt(tops, 866), pageAt(tops, 9999)]).toEqual([0, 1, 4]);
  expect(drawnPages(tops, 1500, 700)).toEqual([1, 3]);
  expect(drawnPages(tops, 0, 200)).toEqual([0, 1]);
  expect([currentPage(layout, 700, 600), currentPage(layout, 0, 9_000), currentPage(layout, height - 1_800, 1_800)]).toEqual([1, 3, 4]);
  expect(fitScale([A4], 595 + 24)).toBe(1);
  expect([zoomStep(1, 1), zoomStep(0.97, 1), zoomStep(0.25, -1), zoomStep(5, 1)]).toEqual([1.1, 1, 0.25, 5]);
});

test("a selection is one box a line, inside its page", () => {
  const page = { left: 100, top: 100, right: 700, bottom: 900 };
  const lines = linesOn(
    page,
    [
      { left: 150, top: 200, right: 200, bottom: 220 },
      { left: 204, top: 201, right: 300, bottom: 219 },
      { left: 50, top: 230, right: 180, bottom: 250 },
      { left: 100, top: 100, right: 700, bottom: 900 },
      { left: 150, top: 950, right: 200, bottom: 970 },
    ],
    2,
  );
  expect(lines).toEqual([
    { left: 25, top: 50, right: 100, bottom: 60 },
    { left: 0, top: 65, right: 40, bottom: 75 },
  ]);
  expect(rectFrom([10, 90, 30.123, 70])).toEqual([10, 70, 30.12, 90]);
});
