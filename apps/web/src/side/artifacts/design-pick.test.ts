import type { GrantedScreen } from "@aftermath/contracts";
import { expect, it } from "vite-plus/test";
import { pickedOf, screenAt, within } from "./design-pick";

const screen: GrantedScreen = { id: "a", name: "A", x: 100, y: 0, width: 200, height: 400, rev: "r", url: null };

it("finds the screen and the place in it under the pointer, at any zoom", () => {
  const view = { x: 10, y: 20, scale: 0.5 };
  expect(screenAt([screen], view, { x: 10 + 75, y: 20 + 50 })).toEqual({ screen, point: { x: 50, y: 100 } });
  expect(screenAt([screen], view, { x: 10, y: 20 })).toBeNull();
});

it("a page's answer is checked, cut and kept inside the screen", () => {
  const box = { x: -10, y: 390, width: 50, height: 50 };
  const answer = { aftermath: "picked", n: 3, target: { label: " Pay  $84 ", kind: "button", selector: "x]", box } };
  expect(pickedOf(answer, 3, screen)).toEqual({ target: { label: "Pay $84", kind: "button", selector: "" }, box: { x: 0, y: 390, width: 40, height: 10 } });
  expect(pickedOf({ ...answer, target: null }, 3, screen)).toBeNull();
  expect(pickedOf(answer, 4, screen)).toBeUndefined();
  expect(pickedOf({ ...answer, target: { ...answer.target, kind: "<b>" } }, 3, screen)).toBeUndefined();
  expect(within({ x: 500, y: 0, width: 10, height: 10 }, screen).width).toBe(0);
});
