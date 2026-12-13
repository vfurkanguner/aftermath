// Comments on cards (UI v2, Goal 4, 2026-12-13): the owner comments on a card from the drawer's
// Comments tab, mentions the card's agent with the @ menu, answers a comment, and finds it all
// again after a restart.
//
// How this can fail (written before the code):
// - 0068 is not in the shipped database, or `GetCard` drops `comments` (nothing in the tab);
// - the composer is not pinned at the bottom of the tab, or ⌘↩ / the button does not post;
// - the @ menu does not offer the card's agent, or picking it does not put `@Claude` in the text,
//   or the server does not read the mention (`mentions: ["agent"]`, the agent's next run gets it);
// - a reply is not drawn under the comment it answers;
// - an empty comment or an unknown card is not refused (`CardInvalid`, `CardNotFound`).
//
// Everything is the real app; no agent runs (the card stays in Backlog).
import { expect, test } from "@playwright/test";
import { card, rpcCard, rpcDetailed } from "./helpers/board";
import { disposeP13, newP13Tracker, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";
import { pipelineDetail } from "./helpers/pipeline";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();

type Comment = { id: string; parentId: string | null; body: string; mentions: string[]; author: { kind: string } };
const commentsOf = async (e: Parameters<typeof pipelineDetail>[0], id: string) =>
  ((await pipelineDetail(e, id)) as unknown as { comments?: Comment[] }).comments ?? [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("card-comments-post-mention-reply-and-keep-across-a-restart", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr);
  const c = await rpcCard(e.page, e.projectId, "comments flaky login", { column: "backlog" });

  await card(e.page, "comments flaky login").getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toHaveAttribute("data-card-id", c.id, { timeout: UI_MS });
  await drawer.locator('[data-testid="drawer-tab"][data-tab="comments"]').click();
  await expect(drawer.getByTestId("card-comments")).toBeVisible({ timeout: UI_MS });
  await expect(drawer.getByText("No comments yet")).toBeVisible();

  // @ opens the people and agents; the card's agent is first; Enter picks it.
  const input = drawer.getByTestId("comment-input");
  await input.click();
  await input.pressSequentially("@Cl");
  await expect(e.page.getByTestId("comment-mention-menu")).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("comment-mention-option").first()).toHaveAttribute("data-kind", "agent");
  await input.press("Enter");
  await expect(input).toHaveValue("@Claude ");
  await input.pressSequentially("why does the login test flake?");
  await drawer.getByTestId("comment-send").click();

  await expect(drawer.getByTestId("card-comment")).toHaveCount(1, { timeout: UI_MS });
  await expect(drawer.getByTestId("comment-mention").first()).toHaveText("@Claude");
  await expect(drawer.locator('[data-testid="drawer-tab"][data-tab="comments"] [data-testid="drawer-tab-count"]')).toHaveText("1");
  await expect(input).toHaveValue("");
  let comments = await commentsOf(e, c.id);
  expect(comments.map((x) => [x.body, x.mentions, x.author.kind, x.parentId])).toEqual([
    ["@Claude why does the login test flake?", ["agent"], "owner", null],
  ]);

  // A reply, sent with ⌘↩, goes under the comment it answers.
  await drawer.getByTestId("comment-reply").first().click();
  await expect(drawer.getByTestId("comment-replying")).toBeVisible();
  await input.pressSequentially("Seen it twice on CI.");
  await input.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
  await expect(drawer.getByTestId("comment-replies").getByTestId("card-comment")).toHaveCount(1, { timeout: UI_MS });
  await expect(drawer.getByTestId("comment-replying")).toHaveCount(0);
  comments = await commentsOf(e, c.id);
  expect(comments.map((x) => x.parentId)).toEqual([null, comments[0]!.id]);
  await screenshot(e.page, "card-comments", "drawer");

  // Refused: an empty comment, an unknown card.
  const empty = await rpcDetailed(e.page, "AddCardComment", { cardId: c.id, body: "   " });
  expect(!empty.ok && empty.tag).toBe("CardInvalid");
  const missing = await rpcDetailed(e.page, "AddCardComment", { cardId: "no-such-card", body: "hi" });
  expect(!missing.ok && missing.tag).toBe("CardNotFound");

  // Kept across a restart.
  e = await relaunchP13(tr, e);
  expect((await commentsOf(e, c.id)).map((x) => x.body)).toEqual(["@Claude why does the login test flake?", "Seen it twice on CI."]);
});
