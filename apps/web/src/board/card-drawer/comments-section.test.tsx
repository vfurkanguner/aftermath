import type { CardComment } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import { CommentsSection } from "./comments-section";

/* Comments on cards (UI v2, Goal 4): the Comments tab's markup. */

const at = "2026-12-13T10:00:00.000Z";
const comments: CardComment[] = [
  { id: "c1", parentId: null, author: { kind: "owner" }, body: "@Claude why does it flake?", commit: null, mentions: ["agent"], at },
  {
    id: "c2",
    parentId: "c1",
    author: { kind: "agent", agent: "claude", role: "agent" },
    body: "A race in the fixture; fixed.",
    commit: { sha: "abcdef1234567", subject: "Read the filter from the store" },
    mentions: [],
    at,
  },
  { id: "c3", parentId: null, author: { kind: "agent", agent: "claude", role: "reviewer" }, body: "Looks right.", commit: null, mentions: [], at },
];

const render = (list: CardComment[]) =>
  renderToStaticMarkup(<CommentsSection post={() => Promise.resolve({ error: "" })} agent="claude" comments={list} ownerName="Furkan" viewerName="Furkan" onDetail={() => {}} />);

test("empty: the empty state and the composer pinned under it", () => {
  const html = render([]);
  expect(html).toContain("No comments yet");
  expect(html).toContain('data-testid="comment-composer"');
  expect(html).toContain("sticky bottom-0");
  expect(html).not.toContain('data-testid="card-comment"');
});

test("threads: replies under their top comment; agent comments carry the logo, the owner and a role tag", () => {
  const html = render(comments);
  expect(html.match(/data-testid="comment-thread"/g)?.length).toBe(2);
  expect(html.match(/data-testid="comment-replies"/g)?.length).toBe(1);
  expect(html).toContain(">Agent<");
  expect(html).toContain(">for Furkan<");
  expect(html).toContain("3 · 1 person, 2 agents");
  expect(html).toContain("Reviewer");
  expect(html).toContain('data-agent-mark="claude"');
  // The commit: its short id, the full one on hover.
  expect(html).toContain('title="abcdef1234567"');
  expect(html).toContain(">abcdef1<");
  expect(html).toContain("Read the filter from the store");
  // The mention is drawn apart from the text.
  expect(html).toContain('data-testid="comment-mention"');
  // Only top comments offer Reply (a reply answers its thread).
  expect(html.match(/data-testid="comment-reply"/g)?.length).toBe(2);
});
