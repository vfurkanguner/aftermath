import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { BoardSources, shownSources, sourceChipLabel } from "./board-sources";
import {
  clearBoardFilters,
  type FacetCard,
  getCardFacets,
  NO_FACETS,
  passesFacets,
  setWhose,
  shownCount,
  sourceCounts,
  toggleSource,
  unfilterFor,
} from "./board-ui-store";

/* UI v2, Shared board card 1: one board for Aftermath, Jira and Linear cards. */

vi.mock("@/data/accounts", () => ({ useAccounts: () => [{ id: "me" }] }));
// The row reads the board's cards through `useBoardSelect`: here, 8 Aftermath cards and 4 Jira ones.
vi.mock("@/data/board", () => ({
  useBoardSelect: <T,>(_p: string, select: (lists: Record<string, string[]>, card: (id: string) => unknown) => T): T => {
    const ids = Array.from({ length: 12 }, (_, i) => `c${i}`);
    const lists = { backlog: ids, todo: [], in_progress: [], review: [], test: [], merge: [], done: [] };
    return select(lists, (id) => (Number(id.slice(1)) < 8 ? { accountId: "me" } : { source: "jira", accountId: "me" }));
  },
}));

const P = "p-sources";
afterEach(() => clearBoardFilters(P));

const cards = new Map<string, FacetCard & { readonly title: string }>([
  ["a1", { title: "Mine, running", accountId: "me", threadId: "t1" }],
  ["a2", { title: "Mine, not started", accountId: "me", threadId: null }],
  ["j1", { title: "Jira, a teammate's", source: "jira", accountId: "ana", threadId: "t2" }],
  ["l1", { title: "Linear, mine", source: "linear", accountId: "me", threadId: null }],
]);
const card = (id: string) => cards.get(id);
const ids = [...cards.keys()];

describe("source chips", () => {
  test("counts every card per source; a card without a source is Aftermath's", () => {
    expect(sourceCounts([...ids, "gone"], card)).toEqual({ aftermath: 2, jira: 1, linear: 1 });
  });

  test("a chip turned off hides its source's cards, and on again shows them", () => {
    toggleSource(P, "jira");
    const f = getCardFacets(P);
    expect(passesFacets(card("j1"), f)).toBe(false);
    expect(passesFacets(card("a1"), f)).toBe(true);
    expect(shownCount(ids, (id) => card(id)?.title, "", null, () => undefined, f, card)).toBe(3);
    toggleSource(P, "jira");
    expect(getCardFacets(P)).toBe(NO_FACETS);
  });

  test("the row: Aftermath always, a tracker once it has cards or is turned off", () => {
    expect(shownSources({ aftermath: 0, jira: 0, linear: 0 }, NO_FACETS)).toEqual(["aftermath"]);
    expect(shownSources({ aftermath: 8, jira: 4, linear: 3 }, NO_FACETS)).toEqual(["aftermath", "jira", "linear"]);
    toggleSource(P, "linear");
    expect(shownSources({ aftermath: 8, jira: 0, linear: 0 }, getCardFacets(P))).toEqual(["aftermath", "linear"]);
  });

  test("a chip's name says the source and its count", () => {
    expect(sourceChipLabel("aftermath", 8)).toBe("Aftermath, 8 cards");
    expect(sourceChipLabel("jira", 1)).toBe("Jira, 1 card");
  });
});

describe("Everyone / Mine / My agents", () => {
  test("Mine: the cards on my accounts; My agents: those an agent has taken up", () => {
    setWhose(P, "mine", ["me"]);
    expect(ids.filter((id) => passesFacets(card(id), getCardFacets(P)))).toEqual(["a1", "a2", "l1"]);
    setWhose(P, "agents", ["me"]);
    expect(ids.filter((id) => passesFacets(card(id), getCardFacets(P)))).toEqual(["a1"]);
    setWhose(P, "everyone", ["me"]);
    expect(ids.filter((id) => passesFacets(card(id), getCardFacets(P)))).toEqual(ids);
  });

  test("a new card the facets hide clears them so it shows", () => {
    toggleSource(P, "aftermath");
    expect(unfilterFor(P, "New", undefined, { accountId: "me", threadId: null })).toBe(true);
    expect(getCardFacets(P)).toBe(NO_FACETS);
    toggleSource(P, "jira");
    expect(unfilterFor(P, "New", undefined, { accountId: "me", threadId: null })).toBe(false);
    expect(getCardFacets(P).hidden.has("jira")).toBe(true);
  });
});

describe("the row", () => {
  test("a local board: the source chips and + Source, no Everyone / Mine / My agents", () => {
    const html = renderToStaticMarkup(<BoardSources projectId={P} sharing={null} />);
    expect(html).toContain('aria-label="Sources"');
    expect(html).toContain('aria-label="Aftermath, 8 cards"');
    expect(html).toContain('aria-label="Jira, 4 cards"');
    // No Linear card yet: Linear is in the "+ Source" menu, not a chip.
    expect(html).not.toContain('data-source="linear"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-testid="board-source-add"');
    expect(html).not.toContain("board-whose");
  });

  test("a shared board adds Everyone / Mine / My agents", () => {
    const html = renderToStaticMarkup(<BoardSources projectId={P} sharing={{ people: [], agents: 0 }} />);
    expect(html).toContain('aria-label="Whose cards"');
    for (const label of ["Everyone", "Mine", "My agents"]) expect(html).toContain(label);
  });
});
