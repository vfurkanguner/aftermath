import type { GrantedScreen } from "@aftermath/contracts";
import { expect, it } from "vite-plus/test";
import { layersOf, saidOf, pickedOf, screenAt, within } from "./design-pick";
import { playStep } from "./design-play";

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

it("what a played screen says is a link or one of Play's keys, nothing else", () => {
  expect(saidOf({ aftermath: "go", to: "payment" })).toEqual({ aftermath: "go", to: "payment" });
  expect(saidOf({ aftermath: "key", key: "Escape" })).toEqual({ aftermath: "key", key: "Escape" });
  for (const no of [null, "go", { aftermath: "go" }, { aftermath: "key", key: "a" }, { aftermath: "run", to: "x" }]) expect(saidOf(no)).toBeNull();
});

it("a link leads to a screen there is, back, or to the start", () => {
  const known = (id: string) => ["a", "b"].includes(id);
  expect(playStep(["a"], "b", known)).toEqual(["a", "b"]);
  expect(playStep(["a", "b"], "back", known)).toEqual(["a"]);
  expect(playStep(["a", "b", "a"], "restart", known)).toEqual(["a"]);
  expect([playStep(["a"], "zzz", known), playStep(["a"], "back", known), playStep(["a"], "a", known)]).toEqual([null, null, null]);
});

it("a page's outline is cut and checked", () => {
  const node = { label: "", kind: "area", selector: "body > x{}", tag: "nav", depth: 40, box: { x: -5, y: 0, width: 999, height: 10 } };
  expect(layersOf({ aftermath: "outlined", n: 1, nodes: [node] }, 1, screen)).toEqual([{ name: "Navigation", depth: 12, target: { label: "", kind: "area", selector: "" }, box: { x: 0, y: 0, width: 200, height: 10 } }]);
  expect(layersOf({ aftermath: "outlined", n: 2, nodes: [] }, 1, screen)).toBeUndefined();
});
