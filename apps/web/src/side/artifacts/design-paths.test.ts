import { expect, test } from "vite-plus/test";
import { pathOn, pathsCopied } from "./design-paths";

test("paths of what was copied, and of the copies", () => {
  expect(pathsCopied(["main > h1"])).toEqual([{ own: "main > h1:nth-of-type(1)", copy: "main > h1:nth-of-type(2)" }]);
  expect(pathsCopied(["ul > li:nth-of-type(2)", "ul > li:nth-of-type(1)", "ul > p"])).toEqual([
    { own: "ul > li:nth-of-type(3)", copy: "ul > li:nth-of-type(4)" },
    { own: "ul > li:nth-of-type(1)", copy: "ul > li:nth-of-type(2)" },
    { own: "ul > p:nth-of-type(1)", copy: "ul > p:nth-of-type(2)" },
  ]);
  // What holds it goes on as well.
  expect(pathsCopied(["ul > li:nth-of-type(1)", "ul > li:nth-of-type(2) > b"])[1]).toEqual({ own: "ul > li:nth-of-type(3) > b:nth-of-type(1)", copy: "ul > li:nth-of-type(3) > b:nth-of-type(2)" });
  expect(pathsCopied(["#hero", "#list > li"])).toEqual([{ own: "#hero", copy: "#hero" }, { own: "#list > li:nth-of-type(1)", copy: "#list > li:nth-of-type(2)" }]);
  expect([pathOn("main > p", 1), pathOn("div:nth-of-type(3)", -1), pathOn("#a", 1)]).toEqual(["main > p:nth-of-type(2)", "div:nth-of-type(2)", "#a"]);
});
