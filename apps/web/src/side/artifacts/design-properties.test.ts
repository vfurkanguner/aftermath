import { expect, test } from "vite-plus/test";
import { snapped } from "./design-geometry";
import { rulerMarks } from "./design-guides";
import { inspectedOf } from "./design-pick";
import { ASKED, boxText, cssText, FIELDS, hexOf, lookOf, shared, stepped, written } from "./design-properties";

const field = (name: string) => FIELDS.find((f) => f.name === name)!;

test("a field shows a length as its number and writes a number as pixels", () => {
  expect([boxText(field("width"), "120.504px"), boxText(field("width"), "auto"), boxText(field("opacity"), "0.5")]).toEqual(["120.5", "auto", "0.5"]);
  expect(["12", " 1.5em ", "", "auto", "var(--gap)", "10px 20px", "-4"].map((t) => written(field("padding-top"), t))).toEqual(["12px", "1.5em", "", "auto", "var(--gap)", "10px 20px", "0px"]);
  expect(["red; x: y", "wide", "</style>"].map((t) => written(field("width"), t))).toEqual([null, null, null]);
  expect(written(field("opacity"), "0.4")).toBe("0.4");
  expect([stepped(field("font-size"), "16", 1), stepped(field("font-size"), "1em", 10), stepped(field("opacity"), "0.5", -1), stepped(field("padding-top"), "0", -1), stepped(field("width"), "auto", 1)]).toEqual(["17", "11em", "0.45", "0", null]);
});

test("colours, what is copied, and what several share", () => {
  expect(["#ABC", "#11223344", "rgb(1, 2, 255)", "rgba(0, 0, 0, 0)", "rgba(1, 2, 3, 0.5)", "red"].map(hexOf)).toEqual(["#aabbcc", "#112233", "#0102ff", null, "#010203", null]);
  const shown = { color: "rgb(0, 0, 0)", width: "10px", "border-style": "none", "border-width": "0px", "border-color": "red", gap: "8px", display: "block", opacity: "1", "background-color": "rgba(0, 0, 0, 0)" };
  expect(lookOf(shown)).not.toHaveProperty("width");
  expect(cssText(shown)).toBe("color: rgb(0, 0, 0);\nwidth: 10px;\ndisplay: block;");
  expect(cssText({ ...shown, display: "flex" })).toContain("gap: 8px;");
  expect([shared([{ a: "1" }, { a: "1" }], "a"), shared([{ a: "1" }, { a: "2" }], "a")]).toEqual(["1", null]);
});

test("a screen's answer is cut to what was asked, and none when an element is gone", () => {
  const one = { box: { x: -5, y: 0, width: 50, height: 20 }, shown: { color: "x".repeat(900), odd: "1" }, own: {} };
  const read = (all: unknown) => inspectedOf({ aftermath: "inspected", n: 3, all }, 3, ["color"], 1, { width: 40, height: 40 });
  expect(read([one])).toEqual([{ box: { x: 0, y: 0, width: 40, height: 20 }, full: one.box, shown: { color: "x".repeat(400) }, own: { color: "" }, pull: { x: 0, y: 0 }, inside: false }]);
  expect([read([null]), read("no"), inspectedOf({ aftermath: "inspected", n: 2, all: [one] }, 3, [], 1, one.box)]).toEqual([null, undefined, undefined]);
  expect(ASKED).toContain("padding-left");
});

test("rulers have round marks, and a carried screen falls in with others and guides", () => {
  expect(rulerMarks(30, 0.5, 250)).toEqual([{ at: 30, value: 0 }, { at: 130, value: 200 }, { at: 230, value: 400 }]);
  expect(rulerMarks(-100, 1, 100).map((m) => m.value)).toEqual([100, 200]);
  const box = { x: 103, y: 48, width: 100, height: 100 };
  expect(snapped(box, [{ x: 100, y: 300, width: 10, height: 10 }], [], 6)).toEqual({ x: 100, y: 48, lines: [{ axis: "x", at: 100, from: 48, to: 310 }], gaps: [] });
  expect(snapped(box, [], [{ axis: "x", at: 205 }, { axis: "y", at: 100 }], 6)).toEqual({ x: 105, y: 50, lines: [], gaps: [] });
});
