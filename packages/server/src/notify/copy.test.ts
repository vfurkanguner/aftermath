import { titleFromPrompt } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { notificationText } from "./copy.js";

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
  expect(titleFromPrompt("[Image #1]")).toBe("New chat");
  expect(titleFromPrompt("Keep [brackets] that are not placeholders")).toBe("Keep [brackets] that are not placeholders");
});
