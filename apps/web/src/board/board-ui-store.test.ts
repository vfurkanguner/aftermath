import { describe, expect, test } from "vite-plus/test";
import { columnCountText, getBoardFilter, revealPlan, setBoardFilter, shownCount, unfilterFor } from "./board-ui-store";

/* UI 7 follow-ups: the toolbar filter and what it hides (counts, reveals, new cards). */

describe("board filter", () => {
  const titles = new Map([
    ["a", "Alpha card"],
    ["b", "Beta card"],
  ]);
  const title = (id: string) => titles.get(id);

  test("shownCount counts the column's cards that pass, from the titles as they are now", () => {
    expect(shownCount(["a", "b"], title, "")).toBe(2);
    expect(shownCount(["a", "b"], title, "  ")).toBe(2);
    expect(shownCount(["a", "b"], title, "alpha")).toBe(1);
    // A rename into the filter counts at once (the column reads it through `useBoardSelect`).
    titles.set("b", "Beta, after alpha");
    expect(shownCount(["a", "b"], title, "alpha")).toBe(2);
    // A gone card never matches a filter.
    expect(shownCount(["a", "gone"], title, "card")).toBe(1);
  });

  test("the header count reads shown/total only while the filter hides some", () => {
    expect(columnCountText(5, 5)).toBe("5");
    expect(columnCountText(0, 5)).toBe("0/5");
    expect(columnCountText(2, 5)).toBe("2/5");
  });

  test("a reveal the owner asked for clears a filter that hides the card; an automatic one skips", () => {
    expect(revealPlan("Alpha", "", false)).toBe("show");
    expect(revealPlan("Alpha", "alp", true)).toBe("show");
    expect(revealPlan("Alpha", "beta", true)).toBe("clear");
    expect(revealPlan("Alpha", "beta", false)).toBe("skip");
  });

  test("unfilterFor clears the filter only when it hides the title", () => {
    setBoardFilter("p1", "alpha");
    expect(unfilterFor("p1", "Alpha card")).toBe(false);
    expect(getBoardFilter("p1")).toBe("alpha");
    expect(unfilterFor("p1", "Gamma card")).toBe(true);
    expect(getBoardFilter("p1")).toBe("");
    expect(unfilterFor("p1", "Gamma card")).toBe(false);
  });
});
