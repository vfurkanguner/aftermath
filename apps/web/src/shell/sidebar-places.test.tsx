import type { Thread } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import { rowGlyph, rowRank } from "./sidebar-tree";

/*
 * The sidebar without a rail beside it (SidebarSlack.dc.html): the footer's places, the top list's
 * rows, and the state a chat row shows at its right end.
 */

vi.mock("@/dock/dock-store", () => ({
  openBoard: () => {},
  openDocs: () => {},
  openPullRequests: () => {},
  openScm: () => {},
  openSettings: () => {},
}));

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

type Places = Parameters<typeof import("./sidebar-panel").FooterPlaces>[0];
const places = (over: Partial<Places> = {}): string =>
  renderToStaticMarkup(
    <TooltipProvider>
      <panel.FooterPlaces owner remote={false} reviews={0} activeKind={null} {...over} />
    </TooltipProvider>,
  );
const testIds = (html: string): string[] => [...html.matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]!);
/** The opening tag of the element carrying `testId` in `html`. */
const tagOf = (html: string, testId: string): string => {
  const at = html.indexOf(`data-testid="${testId}"`);
  expect(at, testId).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1);
};

describe("the footer's places", () => {
  test("GitHub, Machines, Docs, Settings, in this order; none current on an empty dock", () => {
    const html = places();
    expect(testIds(html)).toEqual(["sidebar-pull-requests", "open-machines", "sidebar-docs", "open-settings"]);
    expect(html).not.toContain("aria-current");
  });

  test("the panel in front lights its place", () => {
    expect(tagOf(places({ activeKind: "docs" }), "sidebar-docs")).toContain('aria-current="page"');
    expect(tagOf(places({ activeKind: "prs" }), "sidebar-pull-requests")).toContain('aria-current="page"');
    expect(places({ activeKind: "thread" })).not.toContain("aria-current");
  });

  test("GitHub says how many reviews wait, with a dot", () => {
    const html = places({ reviews: 3 });
    expect(tagOf(html, "sidebar-pull-requests")).toContain('aria-label="GitHub, 3 reviews waiting"');
    expect(testIds(html)).toContain("sidebar-pull-requests-dot");
  });

  test("a paired host's window has no Machines; without the owner GitHub and Docs are off", () => {
    const html = places({ owner: false, remote: true, reviews: 2 });
    expect(testIds(html)).toEqual(["sidebar-pull-requests", "sidebar-docs", "open-settings"]);
    expect(tagOf(html, "sidebar-pull-requests")).toContain('aria-disabled="true"');
    expect(tagOf(html, "sidebar-docs")).toContain('aria-disabled="true"');
    expect(tagOf(html, "open-settings")).not.toContain("aria-disabled");
  });
});

test("a place in the top list is current while its page is in front", () => {
  const row = (current: boolean) =>
    renderToStaticMarkup(<panel.NavRow testId="sidebar-skills" icon="skills" label="Skills" current={current} onClick={() => {}} />);
  expect(tagOf(row(true), "sidebar-skills")).toContain('aria-current="page"');
  expect(tagOf(row(false), "sidebar-skills")).not.toContain("aria-current");
});

test("rowGlyph and rowRank: failed and waiting before running before the rest", () => {
  const thread = (over: Partial<Thread>): Thread => ({ status: "idle", ...over }) as Thread;
  const glyphs = [thread({}), thread({ status: "running" }), thread({ status: "awaiting-approval" }), thread({ lastTurnErrored: true })].map(rowGlyph);
  expect(glyphs).toEqual(["idle", "running", "needs-you", "failed"]);
  expect(glyphs.map(rowRank)).toEqual([2, 1, 0, 0]);
});
