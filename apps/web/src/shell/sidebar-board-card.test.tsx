import type { Project, Thread } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";

/*
 * The sidebar's Board card is split in two (owner 2026-12-15; UI v3 SidebarSlack.dc.html): the main
 * part opens the selected board in the dock, the caret part opens the Boards menu.
 */

const opened = vi.hoisted(() => [] as string[]);

vi.mock("@/dock/dock-store", () => ({
  openBoard: (projectId: string) => {
    opened.push(projectId);
  },
  openDocs: () => {},
  openPullRequests: () => {},
  openScm: () => {},
  openUsage: () => {},
}));
vi.mock("@/data/board", () => ({ useBoard: () => ({ state: "loading" }), useBoardSelect: () => 0 }));

let panel: typeof import("./sidebar-panel");
/** The first import transforms the shell's module graph: slow on a cold, loaded run. */
const IMPORT_TIMEOUT_MS = 60_000;
beforeAll(async () => {
  vi.stubGlobal("window", {});
  panel = await import("./sidebar-panel");
}, IMPORT_TIMEOUT_MS);
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  opened.length = 0;
});

const choice = (id: string, name: string) => ({ project: { id, name } as unknown as Project, threads: [] as Thread[] });
const boards = [choice("p-a", "aftermath"), choice("p-b", "posely-backend")];

/** The opening tag of the element carrying `testId` in `html`. */
const tagOf = (html: string, testId: string): string => {
  const at = html.indexOf(`data-testid="${testId}"`);
  expect(at, testId).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1);
};

describe("Board card", () => {
  test("its main part opens the selected board, the same as picking it in the menu", () => {
    panel.openCardBoard("p-b");
    expect(opened).toEqual(["p-b"]);
  });

  test("two real buttons: Open <board> board, and Switch board that opens the Boards menu", () => {
    // The app's root holds the tooltip provider.
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <panel.BoardCard boards={boards} selectedId="p-b" />
      </TooltipProvider>,
    );
    const card = tagOf(html, "sidebar-board");
    expect(card.startsWith("<div")).toBe(true);
    expect(card).toContain('data-project-id="p-b"');

    const open = tagOf(html, "sidebar-board-open");
    expect(open.startsWith("<button")).toBe(true);
    expect(open).toContain('type="button"');
    expect(open).toContain('aria-label="Open posely-backend board"');
    expect(open).not.toContain("aria-haspopup");

    const pick = tagOf(html, "sidebar-board-switch");
    expect(pick.startsWith("<button")).toBe(true);
    expect(pick).toContain('aria-label="Switch board"');
    expect(pick).toContain('aria-haspopup="listbox"');
    expect(pick).toContain('aria-expanded="false"');

    // The board's name and its summary sit in the main part, a hairline before the caret (UI v3).
    for (const id of ["sidebar-board-name", "sidebar-board-summary", "sidebar-board-divider"]) {
      expect(html.indexOf(`data-testid="${id}"`), id).toBeGreaterThan(html.indexOf('data-testid="sidebar-board-open"'));
      expect(html.indexOf(`data-testid="${id}"`), id).toBeLessThan(html.indexOf('data-testid="sidebar-board-switch"'));
    }
    expect(tagOf(html, "sidebar-board-divider")).not.toContain("opacity-0");
    // Before the board's first snapshot the summary reads the chats' counts.
    expect(html).toContain(">0 open<");
    // Rendering opens nothing.
    expect(opened).toEqual([]);
  });

  test("the names follow the board", () => {
    expect(panel.boardCardNames("aftermath")).toEqual({ open: "Open aftermath board", openTip: "Open board", switch: "Switch board" });
  });
});
