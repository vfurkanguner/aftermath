import { titleFromPrompt } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { notificationText, replyQuote, replyText } from "./copy.js";

test("a finished turn says what happened and names the chat, without attachment placeholders", () => {
  expect(
    notificationText("turn-finished", { title: "[Image #1] Fix the add account flow", projectName: "aftermath" }),
  ).toEqual({ title: "Claude finished", body: "Fix the add account flow · aftermath" });
  expect(notificationText("approval", { title: "Deploy", projectName: "web" })).toEqual({
    title: "Claude needs your approval",
    body: "Deploy · web",
  });
  // A name that was only a placeholder reads as untitled, never as an empty body part.
  expect(notificationText("turn-failed", { title: "[Image #2]", projectName: "p" }).body).toBe("Untitled · p");
});

test("a chat named from its prompt leaves attachment placeholders out", () => {
  expect(titleFromPrompt("[Image #1] Buradan add another account dediğimde")).toBe("Buradan add another account dediğimde");
  expect(titleFromPrompt("[Image #1]\n[Pasted text #2 +40 lines]\nSecond line")).toBe("Second line");
  expect(titleFromPrompt("[Image #1]")).toBe("New thread");
  expect(titleFromPrompt("Keep [brackets] that are not placeholders")).toBe("Keep [brackets] that are not placeholders");
});

test("a finished turn quotes the opening of the reply, whole sentences while they fit", () => {
  const reply =
    "## Done\n\nI fixed the **scroll** on tab switch. The chat now opens at its bottom. I also added an e2e test that samples every frame, and ran the related specs.";
  expect(replyText({ title: "[Image #1] Scroll fix", projectName: "aftermath" }, reply)).toEqual({
    title: "Scroll fix",
    body: 'Claude replied: "I fixed the scroll on tab switch. The chat now opens at its bottom…"',
  });
  // A short reply is quoted whole, with no ellipsis.
  expect(replyQuote("Yes, it works.")).toBe("Yes, it works.");
  // One long sentence is cut, never left empty.
  expect(replyQuote("a".repeat(300)).length).toBeLessThanOrEqual(120);
  // Code and links are not quoted: only their plain words.
  expect(replyQuote("See [the docs](https://x.y).\n```ts\nconst a = 1;\n```")).toBe("See the docs.");
  // Nothing plain left: the names-only text.
  expect(replyText({ title: "T", projectName: "p" }, "```\ncode\n```")).toEqual({ title: "Claude finished", body: "T · p" });
  // Dotted tokens and identifiers stay whole.
  expect(replyQuote("Updated to v1.5 in foo.ts and snake_case_name. Next step.")).toBe("Updated to v1.5 in foo.ts and snake_case_name. Next step.");
  expect(replyQuote("It is **done** and `ok`.")).toBe("It is done and ok.");
});
