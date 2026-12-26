import { expect, test } from "vite-plus/test";
import { alignScreens, type DesignScreen, newGroup, withGroups } from "./design-model.js";
import { applySystemEdits, EMPTY_SYSTEM, parseSystem, systemCss, systemDiff, systemText } from "./design-system.js";
import { unzipOf, zipOf } from "./zip.js";

const screen = (id: string, x: number, y: number, more: Partial<DesignScreen> = {}): DesignScreen => ({ id, name: id, x, y, width: 100, height: 200, rev: 1, ...more }) as DesignScreen;

test("a system's edits: put, replace, remove; what is no value is refused", () => {
  const one = applySystemEdits(EMPTY_SYSTEM, [
    { do: "token", token: { id: "brand", kind: "color", value: " #0a7a55 " } },
    { do: "component", component: { id: "button", name: "Button", html: "<button>Go</button>" } },
    { do: "rules", rules: "Calm." },
  ]);
  expect(systemCss(one)).toBe(":root{--brand:#0a7a55}");
  const two = applySystemEdits(one, [{ do: "token", token: { id: "brand", kind: "color", value: "red" } }, { do: "remove", ids: ["button"] }]);
  expect(two).toEqual({ rules: "Calm.", tokens: [{ id: "brand", kind: "color", value: "red" }], components: [] });
  expect(applySystemEdits(one, systemDiff(one, two))).toEqual(two);
  expect(parseSystem(systemText(two))).toEqual(two);
  for (const value of ["red;} body{display:none", "</style><script>", "a\nb", ""]) expect(() => applySystemEdits(one, [{ do: "token", token: { id: "brand", kind: "color", value } }])).toThrow();
  expect(() => applySystemEdits(one, [{ do: "remove", ids: ["nope"] }])).toThrow('"nope"');
});

test("screens line up, spread out and are taken with their group", () => {
  const all = [screen("a", 0, 10, { group: "Group 1" }), screen("b", 150, 0), screen("c", 500, 40, { group: "Group 1" })];
  expect(alignScreens(all, "top")).toEqual([{ do: "screen", screen: "a", y: 0 }, { do: "screen", screen: "c", y: 0 }]);
  expect(alignScreens(all, "spread-x")).toEqual([{ do: "screen", screen: "b", x: 250 }]);
  expect(alignScreens(all.slice(0, 1), "top")).toEqual([]);
  expect(withGroups(all, ["a"])).toEqual(["a", "c"]);
  expect(withGroups(all, ["b"])).toEqual(["b"]);
  expect(newGroup(all)).toBe("Group 2");
});

test("a zip opens to what went in", () => {
  const files = unzipOf(zipOf([{ path: "a/index.html", bytes: new TextEncoder().encode("<p>") }, { path: "b.png", bytes: new Uint8Array([1, 2]) }]));
  expect(new TextDecoder().decode(files["a/index.html"])).toBe("<p>");
  expect([...files["b.png"]!]).toEqual([1, 2]);
});
