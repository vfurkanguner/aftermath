import { describe, expect, test } from "vite-plus/test";
import { pushPrompt, shownText, stepHistory, walksHistory, type HistoryWalk } from "./prompt-history";

/*
 * The composer's ↑/↓ history: what is kept, when an arrow walks it instead of moving the caret,
 * and that the unsent draft always comes back. Run with `npx vp test` in apps/web.
 */

describe("pushPrompt", () => {
  test("puts the newest first and caps the list", () => {
    expect(pushPrompt(["b", "a"], "c")).toEqual(["c", "b", "a"]);
    expect(pushPrompt(["c", "b", "a"], "d", 3)).toEqual(["d", "c", "b"]);
  });
  test("moves a repeated prompt to the front instead of keeping two", () => {
    expect(pushPrompt(["b", "a"], "a")).toEqual(["a", "b"]);
  });
  test("ignores blank text", () => {
    expect(pushPrompt(["a"], "  \n")).toEqual(["a"]);
  });
});

const entries = ["newest", "middle", "oldest"];
const walkAt = (index: number, draft = "draft"): HistoryWalk => ({ entries, index, draft });

describe("walksHistory", () => {
  test("↑ walks from the first line, never from below it", () => {
    expect(walksHistory("older", "", 0, 0, null)).toBe(true);
    expect(walksHistory("older", "one line", 4, 4, null)).toBe(true);
    expect(walksHistory("older", "a\nb", 3, 3, null)).toBe(false);
  });
  test("a selection keeps the arrows for the text", () => {
    expect(walksHistory("older", "abc", 0, 2, null)).toBe(false);
  });
  test("↓ needs a walk under way and the caret on the last line", () => {
    expect(walksHistory("newer", "", 0, 0, null)).toBe(false);
    expect(walksHistory("newer", "x\ny", 0, 0, { entries: ["z"], index: 0, draft: "" })).toBe(false);
    expect(walksHistory("newer", "x\ny", 3, 3, { entries: ["z"], index: 0, draft: "" })).toBe(true);
  });
  test("an unedited recalled prompt steps on from any line", () => {
    const walk: HistoryWalk = { entries: ["a\nb\nc"], index: 0, draft: "" };
    expect(walksHistory("older", "a\nb\nc", 5, 5, walk)).toBe(true);
    expect(walksHistory("newer", "a\nb\nc", 0, 0, walk)).toBe(true);
  });
});

describe("stepHistory", () => {
  test("↑ from no walk sets the text aside and shows the newest prompt", () => {
    const walk = stepHistory("older", "half typed", null, () => entries);
    expect(walk).toEqual({ entries, index: 0, draft: "half typed" });
    expect(shownText(walk!)).toBe("newest");
  });
  test("stops at the oldest prompt", () => {
    expect(stepHistory("older", "oldest", walkAt(2), () => entries)).toBeNull();
  });
  test("↓ past the newest brings the draft back", () => {
    const walk = stepHistory("newer", "newest", walkAt(0, "mine"), () => entries);
    expect(walk?.index).toBe(-1);
    expect(shownText(walk!)).toBe("mine");
  });
  test("an empty history has nowhere to go", () => {
    expect(stepHistory("older", "", null, () => [])).toBeNull();
  });
});
