import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import { BoardJoinBannerView, offerOf } from "./board-join-banner";

const acme = { boardId: "b-1", orgId: "t-1", orgName: "Acme", boardName: "app" };

const banner = (offer: typeof acme | null, busy = false) =>
  renderToStaticMarkup(<BoardJoinBannerView offer={offer} busy={busy} onJoin={() => {}} onKeepLocal={() => {}} />);

test("nothing without an offer", () => {
  expect(banner(null)).toBe("");
});

test("an offer: the organization's title, the local-cards note and both actions, sentence case", () => {
  const html = banner(acme);
  expect(html).toContain('data-testid="board-join-banner"');
  expect(html).toContain('data-board-id="b-1"');
  expect(html).toContain("Acme shares a board for this repo");
  expect(html).toContain("Your local cards come along.");
  expect(html).toMatch(/data-testid="board-join-keep-local"[^>]*>Keep local</);
  expect(html).toMatch(/data-testid="board-join-join"[^>]*>Join board</);
  expect(html).not.toContain('disabled=""');
});

test("both actions wait while a join is in flight", () => {
  expect(banner(acme, true).match(/disabled=""/g)).toHaveLength(2);
});

test("a local board offers its offer; a shared board or an unread one offers nothing", () => {
  expect(offerOf({ mode: "local", board: null, offer: acme })).toEqual(acme);
  expect(offerOf({ mode: "local", board: null, offer: null })).toBeNull();
  expect(offerOf({ mode: "shared", board: acme, offer: null })).toBeNull();
  expect(offerOf(undefined)).toBeNull();
});
