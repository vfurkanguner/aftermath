import { describe, expect, test } from "vite-plus/test";
import { getPrView, PR_VIEW_KEY, resetPrViewsForTest, setPrView } from "./pull-requests-prefs";
import { DEFAULT_PR_VIEW, type PrView } from "./pull-requests-view";

describe("Pull requests' Filter and Sort", () => {
  test("are kept per project in localStorage; the default is not stored", () => {
    const store = new Map<string, string>();
    const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    const before = (globalThis as { window?: unknown }).window;
    Object.assign(globalThis, { window: { localStorage } });
    try {
      resetPrViewsForTest();
      expect(getPrView("p1")).toEqual(DEFAULT_PR_VIEW);
      const mine: PrView = { sort: "oldest", filter: { review: ["needs"], checks: [], opener: "agent" } };
      setPrView("p1", mine);
      expect(getPrView("p1")).toEqual(mine);
      expect(getPrView("all")).toEqual(DEFAULT_PR_VIEW);
      expect(JSON.parse(store.get(PR_VIEW_KEY) ?? "{}")).toEqual({ p1: mine });
      // A new window reads it back.
      resetPrViewsForTest();
      expect(getPrView("p1")).toEqual(mine);
      // Back to the default: nothing stored for it.
      setPrView("p1", DEFAULT_PR_VIEW);
      expect(JSON.parse(store.get(PR_VIEW_KEY) ?? "{}")).toEqual({});
      // A broken store is no choice.
      store.set(PR_VIEW_KEY, "{not json");
      resetPrViewsForTest();
      expect(getPrView("p1")).toEqual(DEFAULT_PR_VIEW);
    } finally {
      Object.assign(globalThis, { window: before });
      resetPrViewsForTest();
    }
  });
});
