import { expect, test } from "vite-plus/test";
import { validPinnedFile } from "./domain.js";

test("a pinned file is a checkout-relative path, normalised", () => {
  expect(validPinnedFile("src/a.ts")).toBe("src/a.ts");
  expect(validPinnedFile("  ./src/a.ts ")).toBe("src/a.ts");
  expect(validPinnedFile("docs/")).toBe("docs");
  expect(validPinnedFile("src\\win\\b.ts")).toBe("src/win/b.ts");
});

test("anything that could leave the checkout, or is no path, is refused", () => {
  for (const bad of ["", "   ", "/etc/passwd", "~/x", "../x", "a/../../x", "a//b", "a/./b", "a\u0000b", "x".repeat(513)]) {
    expect(validPinnedFile(bad), bad).toBeNull();
  }
});
