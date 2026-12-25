import { expect, test } from "vite-plus/test";
import { boundsOf, fitView, MAX_SCALE, MIN_SCALE, zoomAt, zoomStep } from "./canvas-view";

const phone = (x: number, y = 0) => ({ x, y, width: 390, height: 844 });
const viewport = { width: 640, height: 740 };

test("fits every screen, centred, and never enlarges one", () => {
  const box = boundsOf([phone(0), phone(470), phone(940, 100)])!;
  expect(box).toEqual({ x: 0, y: 0, width: 1330, height: 944 });
  const v = fitView(box, viewport);
  expect(v.x).toBeGreaterThanOrEqual(32);
  expect(v.x + box.width * v.scale).toBeCloseTo(640 - v.x);
  expect(v.y + box.height * v.scale).toBeCloseTo(740 - v.y);
  expect(fitView({ x: 50, y: 50, width: 100, height: 100 }, viewport)).toEqual({ scale: 1, x: 220, y: 270 });
  expect(boundsOf([])).toBeNull();
});

test("zooming keeps the point under the pointer, within limits", () => {
  const v = { x: 10, y: 20, scale: 0.5 };
  const at = { x: 200, y: 300 };
  const z = zoomAt(v, 1, at);
  expect([(at.x - z.x) / z.scale, (at.y - z.y) / z.scale]).toEqual([(at.x - v.x) / v.scale, (at.y - v.y) / v.scale]);
  expect(zoomAt(v, 100, at).scale).toBe(MAX_SCALE);
  expect(zoomAt(v, 0, at).scale).toBe(MIN_SCALE);
  expect(zoomStep(zoomStep(v, 1, viewport), -1, viewport).scale).toBeCloseTo(0.5);
});
