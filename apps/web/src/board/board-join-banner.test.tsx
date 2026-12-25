import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import { BoardJoinBannerView, offerOf } from "./board-join-banner-view";

const acme = {
  boardId: "b-1",
  orgId: "t-1",
  orgName: "Acme",
  boardName: "app",
  remote: "github.com/acme/aftermath",
  people: 4,
  members: ["furkan@acme.test", "ada@acme.test", "mia@acme.test", "kai@acme.test"],
};

const banner = (offer: typeof acme | null, localCards = 4, busy = false) =>
  renderToStaticMarkup(<BoardJoinBannerView offer={offer} localCards={localCards} busy={busy} onJoin={() => {}} onKeepLocal={() => {}} />);

/** The element's text, tags stripped. */
const textOf = (html: string, testId: string): string => {
  const at = html.indexOf(`data-testid="${testId}"`);
  const open = html.indexOf(">", at) + 1;
  const tag = html.lastIndexOf("<", at);
  const name = /^<(\w+)/.exec(html.slice(tag))![1]!;
  let depth = 1;
  let i = open;
  while (depth > 0) {
    const next = html.indexOf("<", i);
    if (html.startsWith(`</${name}`, next)) depth -= 1;
    else if (html.startsWith(`<${name}`, next)) depth += 1;
    i = next + 1;
  }
  return html.slice(open, i - 1).replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");
};

test("nothing without an offer", () => {
  expect(banner(null)).toBe("");
});

test("an offer, as the design has it: the organization, the repo, people, the local cards, faces and both actions", () => {
  const html = banner(acme);
  expect(html).toContain('data-testid="board-join-banner"');
  expect(html).toContain('data-board-id="b-1"');
  expect(html).toContain('role="status"');
  expect(textOf(html, "board-join-org")).toBe("A");
  expect(textOf(html, "board-join-title")).toBe("Acme shares a project for this repo");
  expect(textOf(html, "board-join-body")).toBe("github.com/acme/aftermath · 4 people · Your 4 local cards come along");
  expect(html).toMatch(/data-testid="board-join-remote" class="[^"]*font-mono/);
  expect(html.match(/data-slot="avatar"/g)).toHaveLength(4);
  expect(textOf(html, "board-join-keep-local")).toBe("Keep local");
  expect(textOf(html, "board-join-join")).toBe("Join project");
  expect(html).not.toContain('disabled=""');
});

test("counts read right, and what is not known is left out", () => {
  expect(textOf(banner({ ...acme, people: 1, members: [] }, 1), "board-join-body")).toBe("github.com/acme/aftermath · 1 person · Your 1 local card comes along");
  const bare = banner({ ...acme, remote: "", people: 0, members: [] }, 0);
  expect(textOf(bare, "board-join-body")).toBe("Your local cards come along");
  expect(bare).not.toContain("board-join-faces");
  expect(bare).not.toContain("board-join-remote");
});

test("both actions wait while a join is in flight", () => {
  expect(banner(acme, 4, true).match(/disabled=""/g)).toHaveLength(2);
});

test("a local board offers its offer; a shared board or an unread one offers nothing", () => {
  expect(offerOf({ mode: "local", board: null, offer: acme })).toEqual(acme);
  expect(offerOf({ mode: "local", board: null, offer: null })).toBeNull();
  expect(offerOf({ mode: "shared", board: acme, offer: null })).toBeNull();
  expect(offerOf(undefined)).toBeNull();
});
