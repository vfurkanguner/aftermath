import { expect, test } from "vite-plus/test";
import { parseSummary, SUMMARY_ITEM_MAX, SUMMARY_ITEMS_MAX, summaryPrompt } from "./thread-summary.js";

test("parseSummary reads the object, also inside a fence or prose", () => {
  const json = '{"about":"You were releasing 2.4.","done":["Changelog"],"left":["Commit 2 files"]}';
  const summary = { about: "You were releasing 2.4.", done: ["Changelog"], left: ["Commit 2 files"] };
  expect(parseSummary(json)).toEqual(summary);
  expect(parseSummary(`Here it is:\n\`\`\`json\n${json}\n\`\`\``)).toEqual(summary);
});

test("parseSummary refuses a reply that holds no summary", () => {
  for (const reply of ["", "No.", "{oops}", "[]", "{}", '{"about":" ","done":[],"left":["  "]}']) expect(parseSummary(reply)).toBeNull();
});

test("parseSummary drops what is not text and caps the rest", () => {
  const s = parseSummary(JSON.stringify({ about: 3, done: [1, "a\n b", "x".repeat(900)], left: Array.from({ length: 20 }, (_, i) => `i${i}`) }))!;
  expect(s.about).toBe("");
  expect(s.done[0]).toBe("a b");
  expect(s.done[1]).toHaveLength(SUMMARY_ITEM_MAX);
  expect(s.left).toHaveLength(SUMMARY_ITEMS_MAX);
});

test("summaryPrompt carries the history, and the uncommitted files only when there are some", () => {
  const base = { title: "Release", turns: [{ user: "Do both.", reply: "Done." }], agent: "claude", agentLabel: "Claude", model: "opus" } as const;
  const prompt = summaryPrompt({ ...base, changedFiles: 2 });
  expect(prompt).toContain("Do both.");
  expect(prompt).toContain("Uncommitted files in its folder now: 2");
  expect(summaryPrompt({ ...base, changedFiles: 0 })).not.toContain("Uncommitted");
  expect(summaryPrompt({ ...base, changedFiles: null })).not.toContain("Uncommitted");
});
