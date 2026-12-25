import { describe, expect, test } from "vite-plus/test";
import { filterShortcuts, SHORTCUT_GROUPS } from "./keyboard-shortcuts-list";

describe("the shortcuts dialog", () => {
  test("lists the keys that the app matches, one by one", () => {
    const keys = (label: string) => SHORTCUT_GROUPS.flatMap((g) => g.lines).find((l) => l.label === label)?.keys;
    expect(keys("Search and commands")).toEqual(["⌘", "K"]);
    expect(keys("Reopen closed tab")).toEqual(["⇧", "⌘", "T"]);
    expect(keys("Show or hide the sidebar")).toEqual(["⌘", "⌥", "S"]);
    expect(keys("Push")).toEqual(["⌥", "⌘", "↑"]);
  });

  test("search keeps the groups that still have a line; a group's name finds all of it", () => {
    expect(filterShortcuts("  ")).toBe(SHORTCUT_GROUPS);
    expect(filterShortcuts("split").map((g) => [g.title, g.lines.length])).toEqual([["Tabs", 2]]);
    expect(filterShortcuts("git").find((g) => g.title === "Git")?.lines).toHaveLength(3);
    expect(filterShortcuts("⌘K").flatMap((g) => g.lines)).toHaveLength(1);
    expect(filterShortcuts("nothing like it")).toEqual([]);
  });
});
