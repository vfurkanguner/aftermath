import { expect, test } from "vite-plus/test";
import { narrowPresence } from "./filters.js";

/** Cloud 4b: a person's presence report keeps only threads, cards and boards of granted projects. */

const threads = new Map([
  ["t-web", "web"],
  ["t-api", "api"],
]);
const cards = new Map([
  ["c-web", "web"],
  ["c-api", "api"],
]);

test("ungranted and unknown threads, cards and boards are dropped", () => {
  const out = narrowPresence(
    {
      visibleThreadIds: ["t-web", "t-api", "t-unknown"],
      visibleCardIds: ["c-api", "c-web", "c-unknown"],
      visibleBoardProjectIds: ["api", "web", "nope"],
    },
    new Set(["web"]),
    threads,
    cards,
  );
  expect(out).toEqual({ visibleThreadIds: ["t-web"], visibleCardIds: ["c-web"], visibleBoardProjectIds: ["web"] });
});

test("an older client's report (threads only) stays threads only; no grants: nothing", () => {
  expect(narrowPresence({ visibleThreadIds: ["t-web"] }, new Set(["web"]), threads, cards)).toEqual({ visibleThreadIds: ["t-web"] });
  expect(
    narrowPresence({ visibleThreadIds: ["t-web"], visibleCardIds: ["c-web"], visibleBoardProjectIds: ["web"] }, new Set(), threads, cards),
  ).toEqual({ visibleThreadIds: [], visibleCardIds: [], visibleBoardProjectIds: [] });
});
