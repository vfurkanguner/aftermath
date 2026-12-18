import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { BoardSources, importItemLabel } from "./board-sources";
import {
  clearBoardFilters,
  closeTicketImport,
  type FacetCard,
  getCardFacets,
  NO_FACETS,
  openTicketImport,
  passesFacets,
  setWhose,
  shownCount,
  unfilterFor,
} from "./board-ui-store";
import { forTracker, IMPORT_COPY } from "./import/ticket-import-dialog";
import { parseTicketCsv } from "./import/ticket-csv";

/*
 * UI v2, Shared board card 1: one board for Aftermath, Jira and Linear cards. Since the 2026-12-14
 * design sync: one Import (Jira / Linear) button instead of the source chips.
 */

vi.mock("@/data/accounts", () => ({ useAccounts: () => [{ id: "me" }] }));
vi.mock("@/data/board", () => ({ importTickets: vi.fn() }));

const P = "p-sources";
afterEach(() => {
  clearBoardFilters(P);
  closeTicketImport(P);
});

const cards = new Map<string, FacetCard & { readonly title: string }>([
  ["a1", { title: "Mine, running", accountId: "me", threadId: "t1" }],
  ["a2", { title: "Mine, not started", accountId: "me", threadId: null }],
  ["j1", { title: "Jira, a teammate's", source: "jira", accountId: "ana", threadId: "t2" }],
  ["l1", { title: "Linear, mine", source: "linear", accountId: "me", threadId: null }],
]);
const card = (id: string) => cards.get(id);
const ids = [...cards.keys()];

describe("Everyone / Mine / My agents", () => {
  test("every source's cards show: nothing hides a source", () => {
    expect(ids.filter((id) => passesFacets(card(id), NO_FACETS))).toEqual(ids);
    expect(shownCount(ids, (id) => card(id)?.title, "", null, () => undefined, NO_FACETS, card)).toBe(4);
  });

  test("Mine: the cards on my accounts; My agents: those an agent has taken up", () => {
    setWhose(P, "mine", ["me"]);
    expect(ids.filter((id) => passesFacets(card(id), getCardFacets(P)))).toEqual(["a1", "a2", "l1"]);
    expect(shownCount(ids, (id) => card(id)?.title, "", null, () => undefined, getCardFacets(P), card)).toBe(3);
    setWhose(P, "agents", ["me"]);
    expect(ids.filter((id) => passesFacets(card(id), getCardFacets(P)))).toEqual(["a1"]);
    setWhose(P, "everyone", ["me"]);
    expect(getCardFacets(P)).toBe(NO_FACETS);
  });

  test("a new card the facets hide clears them so it shows", () => {
    setWhose(P, "agents", ["me"]);
    expect(unfilterFor(P, "New", undefined, { accountId: "me", threadId: null })).toBe(true);
    expect(getCardFacets(P)).toBe(NO_FACETS);
    setWhose(P, "mine", ["me"]);
    expect(unfilterFor(P, "New", undefined, { accountId: "me", threadId: null })).toBe(false);
    expect(getCardFacets(P).whose).toBe("mine");
  });
});

describe("the row", () => {
  test("a local board: one Import button (Jira and Linear logos, a caret), no source chips, no Everyone / Mine / My agents", () => {
    const html = renderToStaticMarkup(<BoardSources projectId={P} sharing={null} />);
    expect(html).toContain('data-testid="board-import"');
    expect(html).toContain('aria-label="Import from Jira or Linear"');
    expect(html).toContain(">Import<");
    expect(html).toContain('data-source-logo="jira"');
    expect(html).toContain('data-source-logo="linear"');
    expect(html).not.toContain('data-source-logo="aftermath"');
    expect(html).not.toContain('data-testid="board-source"');
    expect(html).not.toContain("board-source-add");
    expect(html).not.toContain('aria-pressed="');
    expect(html).not.toContain("board-whose");
  });

  test("a shared board starts the row with Everyone / Mine / My agents, then the Import button (UI v3)", () => {
    const html = renderToStaticMarkup(<BoardSources projectId={P} sharing={{ people: [], agents: 0 }} />);
    expect(html).toContain('aria-label="Whose cards"');
    for (const label of ["Everyone", "Mine", "My agents"]) expect(html).toContain(label);
    expect(html.indexOf("board-whose")).toBeLessThan(html.indexOf("board-import"));
  });

  test("the menu names each tracker", () => {
    expect(importItemLabel("jira")).toBe("Jira");
    expect(importItemLabel("linear")).toBe("Linear");
  });
});

describe("the Import dialog for one tracker", () => {
  const fixture = (name: string) => readFileSync(new URL(`./import/fixtures/${name}`, import.meta.url), "utf8");

  test("names the tracker it was opened for", () => {
    expect(IMPORT_COPY.title("jira")).toBe("Import from Jira");
    expect(IMPORT_COPY.title("linear")).toBe("Import from Linear");
    expect(IMPORT_COPY.title(null)).toBe("Import tickets");
    expect(IMPORT_COPY.description("linear")).toContain("Linear (Export → CSV)");
    expect(IMPORT_COPY.description("linear")).not.toContain("Jira");
    expect(IMPORT_COPY.agent("jira")).toContain("Atlassian connector");
  });

  test("takes that tracker's CSV, refuses the other's, and takes either from the board menu", () => {
    const jira = parseTicketCsv(fixture("jira-export.csv"));
    const linear = parseTicketCsv(fixture("linear-export.csv"));
    expect(forTracker(jira, "jira")).toBe(jira);
    expect(forTracker(linear, null)).toBe(linear);
    const refused = forTracker(linear, "jira");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toBe("This is a Linear export, not a Jira one. Choose Linear under Import, or drop a Jira CSV.");
  });

  test("Import opens the dialog with the tracker chosen", async () => {
    const { useTicketImport } = await import("./board-ui-store");
    let seen: unknown = null;
    const Probe = () => {
      seen = useTicketImport(P);
      return null;
    };
    renderToStaticMarkup(<Probe />);
    expect(seen).toEqual({ open: false, tracker: null });
    openTicketImport(P, "linear");
    renderToStaticMarkup(<Probe />);
    expect(seen).toEqual({ open: true, tracker: "linear" });
  });
});
