import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { turnInput } from "./index.js";
import { codexCommandsSignal, codexPromptsDir, expandCodexPrompt, fillPrompt, parsePromptFile } from "./prompts.js";

const promptsDir = () => {
  const home = mkdtempSync(join(tmpdir(), "aft-codex-"));
  const dir = codexPromptsDir(home);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "review-pr.md"), '---\ndescription: "Review a pull request"\nargument-hint: <number> [FOCUS=...]\n---\nReview PR #$1 focusing on $FOCUS.\nAll: $ARGUMENTS ($$5)\n');
  writeFileSync(join(dir, "plain.md"), "# Explain the code\nExplain $ARGUMENTS.\n");
  writeFileSync(join(dir, "notes.txt"), "not a prompt");
  return dir;
};

describe("Codex custom prompts", () => {
  it("lists the folder's prompts as /prompts:<name> with their description and hint", () => {
    const signal = codexCommandsSignal(promptsDir());
    expect(signal.commands).toEqual([
      { name: "prompts:plain", description: "Explain the code", argumentHint: "", source: "personal" },
      { name: "prompts:review-pr", description: "Review a pull request", argumentHint: "<number> [FOCUS=...]", source: "personal" },
    ]);
  });

  it("a missing folder lists none", () => {
    expect(codexCommandsSignal("/nowhere/prompts").commands).toEqual([]);
  });

  it("expands /prompts:<name> args as Codex's TUI does", () => {
    const dir = promptsDir();
    expect(expandCodexPrompt("/prompts:review-pr 42 FOCUS=tests", dir)).toBe(
      "Review PR #42 focusing on tests.\nAll: 42 FOCUS=tests ($5)",
    );
    expect(expandCodexPrompt("/prompts:unknown x", dir)).toBe("/prompts:unknown x");
    expect(expandCodexPrompt("hello", dir)).toBe("hello");
  });

  it("the turn's input carries the expanded prompt", () => {
    const dir = promptsDir();
    const input = turnInput({ input: { text: "/prompts:plain the parser", attachments: [] } } as never, dir);
    expect(input[0]).toEqual({ type: "text", text: "# Explain the code\nExplain the parser." });
  });

  it("fills quoted and positional arguments; parses frontmatter", () => {
    expect(fillPrompt("$1|$2|$3", '"a b" c')).toBe("a b|c|");
    expect(parsePromptFile("x", "---\ndescription: d\n---\nbody").body).toBe("body");
  });
});
