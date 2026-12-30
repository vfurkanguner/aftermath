import { PLAN_TOOL, QUESTION_TOOL } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { WAITING_DETAIL_MAX, waitingWords } from "./waiting.js";

test("a request is said in the agent's own words, with the whole call beside them", () => {
  expect(waitingWords("Bash", { command: "git push", description: "Push 3 commits." })).toEqual({ kind: "approval", text: "Wants to push 3 commits", detail: "git push" });
  expect(waitingWords("Bash", { command: "ls" })).toEqual({ kind: "approval", text: "Wants to run a command", detail: "ls" });
  expect(waitingWords("Edit", { file_path: "/a/b.ts" })).toEqual({ kind: "approval", text: "Wants to edit b.ts", detail: "/a/b.ts" });
  expect(waitingWords("WebFetch", { url: "https://example.com" }).detail).toBe("https://example.com");
});

test("a call too long to show, or one with no plain detail, is left for its thread", () => {
  expect(waitingWords("Bash", { command: "x".repeat(WAITING_DETAIL_MAX + 1), description: "Do it" }).detail).toBeUndefined();
  expect(waitingWords("mcp__linear__create_issue", { title: "x" })).toEqual({ kind: "approval", text: "Wants to use linear create issue" });
});

test("a bot's own tools say what they do", () => {
  expect(waitingWords("mcp__aftermath-bot__close_issue", { number: "483" }).text).toBe("Wants to close #483");
  expect(waitingWords("mcp__aftermath-bot__start_work", { title: "Fix the\ntotal" }).text).toBe("Wants to start on “Fix the total”");
});

test("a question is itself; a plan says there is one", () => {
  expect(waitingWords(QUESTION_TOOL, { questions: [{ question: "How should people\nsign in?" }] })).toEqual({ kind: "question", text: "How should people sign in?" });
  expect(waitingWords(QUESTION_TOOL, null).text).toBe("Has a question for you");
  expect(waitingWords(PLAN_TOOL, { plan: "…" }).kind).toBe("plan");
});
