import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import type { TurnView } from "@/data/thread-view";
import { AWAY_MS, offersSummary, restingTurn, SummaryCard, summaryText } from "./thread-return";

const NOW = 1_800_000_000_000;
const turn = (over: Partial<TurnView>): TurnView => ({ turnId: "t1", state: "completed", endedAt: NOW, ...over }) as TurnView;

test("a thread rests on its last turn once that ended", () => {
  expect(restingTurn({ turns: [] })).toBeNull();
  expect(restingTurn({ turns: [turn({}), turn({ turnId: "t2", state: "running", endedAt: undefined })] })).toBeNull();
  expect(restingTurn({ turns: [turn({}), turn({ turnId: "t2", state: "failed", endedAt: 5 })] })).toBe("t2|5");
});

test("the summary is offered after hours, until it is hidden or given for that turn", () => {
  const resting = { turnId: "t2", endedAt: NOW - AWAY_MS };
  expect(offersSummary(null, NOW, undefined)).toBe(false);
  expect(offersSummary({ ...resting, endedAt: resting.endedAt + 1 }, NOW, undefined)).toBe(false);
  expect(offersSummary(resting, NOW, undefined)).toBe(true);
  expect(offersSummary(resting, NOW, { turnId: "t2", state: "loading" })).toBe(true);
  expect(offersSummary(resting, NOW, { turnId: "t2", state: "hidden" })).toBe(false);
  expect(offersSummary(resting, NOW, { turnId: "t2", state: "done", summary: { about: "a", done: [], left: [] } })).toBe(false);
  // Hidden for an earlier turn: the thread moved on since.
  expect(offersSummary(resting, NOW, { turnId: "t1", state: "hidden" })).toBe(true);
});

test("the card and its copy leave an empty list out", () => {
  const summary = { about: "You were releasing 2.4.", done: ["Changelog written", "Version raised"], left: [] };
  expect(summaryText(summary)).toBe("You were releasing 2.4.\n\nDone\n- Changelog written\n- Version raised");
  const html = renderToStaticMarkup(<SummaryCard summary={summary} />);
  expect(html).toContain("Only you see this");
  expect(html).toContain("Changelog written");
  expect(html).not.toContain("Left");
});
