import { describe, expect, test } from "vite-plus/test";
import {
  BOARD_VIEW_KEY,
  clearBoardFilters,
  columnCountText,
  getBoardFilter,
  getBoardView,
  getGoalFilter,
  matchesGoal,
  newCardRequestGoal,
  requestNewCard,
  resetBoardViewsForTest,
  revealPlan,
  setBoardFilter,
  setBoardView,
  shownCount,
  toggleGoalFilter,
  unfilterFor,
} from "./board-ui-store";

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

  test("Goals 2: the goal filter counts only the goal's cards; a reveal clears both filters", () => {
    const parents = new Map([["a", "g1"]]);
    const parentOf = (id: string) => parents.get(id);
    expect(shownCount(["a", "b"], title, "", "g1", parentOf)).toBe(1);
    expect(shownCount(["a", "b"], title, "beta", "g1", parentOf)).toBe(0);
    expect(shownCount(["a", "b"], title, "", null, parentOf)).toBe(2);
    expect(matchesGoal("g1", "g1")).toBe(true);
    expect(matchesGoal(undefined, "g1")).toBe(false);
    expect(matchesGoal(undefined, null)).toBe(true);
    expect(revealPlan("Alpha", "", true, false)).toBe("clear");
    expect(revealPlan("Alpha", "", false, false)).toBe("skip");

    toggleGoalFilter("p2", "g1");
    expect(getGoalFilter("p2")).toBe("g1");
    // A card of another goal is hidden by it: asking for it clears the goal filter and the text.
    setBoardFilter("p2", "alp");
    expect(unfilterFor("p2", "Alpha card", "g2")).toBe(true);
    expect(getGoalFilter("p2")).toBeNull();
    expect(getBoardFilter("p2")).toBe("");
    // The same goal's chip twice: on, then off.
    toggleGoalFilter("p2", "g1");
    toggleGoalFilter("p2", "g1");
    expect(getGoalFilter("p2")).toBeNull();
    toggleGoalFilter("p2", "g1");
    clearBoardFilters("p2");
    expect(getGoalFilter("p2")).toBeNull();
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

describe("Goals 2: the board's view", () => {
  test("flat by default; Group by goal is kept per project in localStorage, flat is not stored", () => {
    const store = new Map<string, string>();
    const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    Object.assign(globalThis, { window: { localStorage } });
    try {
      resetBoardViewsForTest();
      expect(getBoardView("p1")).toBe("flat");
      setBoardView("p1", "goals");
      expect(getBoardView("p1")).toBe("goals");
      expect(getBoardView("p2")).toBe("flat");
      expect(JSON.parse(store.get(BOARD_VIEW_KEY) ?? "{}")).toEqual({ p1: "goals" });
      // A new window reads it back; an unknown value is no choice.
      store.set(BOARD_VIEW_KEY, JSON.stringify({ p1: "goals", p3: "weird" }));
      resetBoardViewsForTest();
      expect(getBoardView("p1")).toBe("goals");
      expect(getBoardView("p3")).toBe("flat");
      setBoardView("p1", "flat");
      expect(JSON.parse(store.get(BOARD_VIEW_KEY) ?? "{}")).toEqual({});
      // A broken store keeps the choice for the session.
      store.set(BOARD_VIEW_KEY, "{not json");
      resetBoardViewsForTest();
      expect(getBoardView("p1")).toBe("flat");
    } finally {
      Reflect.deleteProperty(globalThis, "window");
      resetBoardViewsForTest();
    }
  });

  test("Add card to this goal: the form's request carries the goal; a plain New card none", () => {
    requestNewCard("p1", "backlog", "g1");
    expect(newCardRequestGoal("p1", "backlog")).toBe("g1");
    requestNewCard("p1", "backlog");
    expect(newCardRequestGoal("p1", "backlog")).toBeUndefined();
  });
});
