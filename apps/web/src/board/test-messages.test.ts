import { describe, expect, test } from "vite-plus/test";
import { clippedMessage, messageIsLong, moreFailingText, moreFlakyText, moreNotNamedText, splitTestName } from "./test-messages";

/* UI 5: the drawer's Tests tab folds long messages and splits a test's name into spec and title. */

describe("failure messages", () => {
  test("folded past six lines or 600 characters, not at exactly either", () => {
    const six = ["1", "2", "3", "4", "5", "6"].join("\n");
    expect(messageIsLong(six)).toBe(false);
    expect(messageIsLong(`${six}\n7`)).toBe(true);
    expect(messageIsLong("x".repeat(600))).toBe(false);
    expect(messageIsLong("x".repeat(601))).toBe(true);
  });

  test("a long message keeps its first six lines, at most 600 characters, then …", () => {
    const short = "one\ntwo";
    expect(clippedMessage(short)).toBe(short);
    expect(clippedMessage(["1", "2", "3", "4", "5", "6", "7", "8"].join("\n"))).toBe("1\n2\n3\n4\n5\n6…");
    const wide = "x".repeat(700);
    expect(clippedMessage(wide)).toBe(`${"x".repeat(600)}…`);
  });
});

describe("test names", () => {
  test("spec › describe › test: the spec, then the rest as the title", () => {
    expect(splitTestName("a.spec.ts › group › does it")).toEqual({ spec: "a.spec.ts", test: "group › does it" });
    expect(splitTestName("plain title")).toEqual({ spec: null, test: "plain title" });
  });

  test("a › inside a title stays in the title", () => {
    expect(splitTestName("a.spec.ts › menu › File › Open works")).toEqual({ spec: "a.spec.ts", test: "menu › File › Open works" });
    // Without the spaces around it, › is not a separator.
    expect(splitTestName("File›Open")).toEqual({ spec: null, test: "File›Open" });
  });
});

describe("the line under a cut list", () => {
  test("skips are not named; failures and flakes are in the report", () => {
    expect(moreNotNamedText(3)).toBe("And 3 more not named.");
    expect(moreFailingText(1)).toBe("And 1 more failing test in the report.");
    expect(moreFailingText(20)).toBe("And 20 more failing tests in the report.");
    expect(moreFlakyText(2)).toBe("And 2 more flaky tests in the report.");
  });
});
