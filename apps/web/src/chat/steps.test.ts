import { describe, expect, test } from "vite-plus/test";
import type { PartView } from "@/data/thread-view";
import { activityLabel, batchText, checksOf, checksText, describedStep, isCheckCommand, plainCommand, spentTime, stepText, stepTime, type ToolPart, workedText } from "./steps";

const tool = (name: string, input: unknown, output: string | null = "ok", isError = false): ToolPart => ({ kind: "tool", toolCallId: `${name}-1`, name, input, output, isError });

describe("step words", () => {
  test("a command says what its description says, in the step's tense", () => {
    expect(describedStep("Count files in each folder", "done")).toBe("Counted files in each folder");
    expect(describedStep("Run the cart checks", "running")).toBe("Running the cart checks");
    // Not a verb this app knows, or a command that failed: the agent's words as they are.
    expect(describedStep("Find folders", "done")).toBe("Find folders");
    expect(describedStep("Run the cart checks", "error")).toBe("Run the cart checks");
  });
  test("a command without a description says only what the command shows", () => {
    expect(stepText(tool("Bash", { command: "pnpm test cart" }))).toBe("Ran the checks");
    expect(stepText(tool("Bash", { command: "pnpm test" }, "boom", true))).toBe("The checks did not pass");
    expect(stepText(tool("Bash", { command: "cd /repo && git commit -m x" }))).toBe("Committed the changes");
    expect(stepText(tool("Bash", { command: `/bin/zsh -lc "rg foo src"` }))).toBe("Looked through the files");
    expect(stepText(tool("Bash", { command: "./deploy.sh" }))).toBe("Ran a command");
  });
  test("files go by their name", () => {
    expect(stepText(tool("Read", { file_path: "/a/b/cart.ts" }, null))).toBe("Reading cart.ts");
    expect(stepText(tool("Edit", { file_path: "/a/b/cart.ts" }, "no", true))).toBe("Could not edit cart.ts");
    expect(stepText(tool("Edit", { file_path: "/a/x", paths: ["/a/x", "/a/y"] }))).toBe("Edited 2 files");
    expect(stepText(tool("mcp__linear__create_issue", {}))).toBe("Linear: create issue");
    expect(stepText(tool("WebFetch", { url: "https://www.stripe.com/docs" }))).toBe("Read stripe.com");
  });
  test("a run of the same kind counts files, not calls", () => {
    const edit = (p: string) => tool("Edit", { file_path: p });
    expect(batchText("edit", [edit("/a"), edit("/a"), edit("/b")])).toBe("Edited 2 files");
    expect(batchText("edit", [edit("/x/a.ts"), edit("/x/a.ts")])).toBe("Edited a.ts");
  });
});

test("check commands are told from others", () => {
  for (const c of ["pnpm test", "npm run test -- cart", "npx vitest run", "pytest -q", "cd x && cargo test", "vp run -r typecheck", "tsc --noEmit"]) expect(isCheckCommand(c), c).toBe(true);
  for (const c of ["cat test.ts", "echo pnpm test", "git add test", "pnpm run dev", "ls tests"]) expect(isCheckCommand(c), c).toBe(false);
  expect(plainCommand(`FOO=1 BAR="a b" cd "/x y" && ls`)).toBe("ls");
});

test("the checks line reads the last run", () => {
  const run = (output: string, isError = false) => tool("Bash", { command: "pnpm test" }, output, isError);
  expect(checksText(checksOf([run("1 failed"), run("Test Files 3 passed (3)\nTests 48 passed (48)")])!)).toBe("All 48 checks pass");
  expect(checksText(checksOf([run("47 passed, 1 failed", true)])!)).toBe("Some checks fail");
  expect(checksText(checksOf([run("0 errors")])!)).toBe("The checks pass");
  expect(checksOf([tool("Bash", { command: "ls" })])).toBeNull();
});

test("times read short", () => {
  expect([400, 24_000, 72_000, 7_500_000].map(spentTime)).toEqual(["1s", "24s", "1m 12s", "2h 05m"]);
  expect(stepTime([{ at: 0, endedAt: 900 }])).toBeNull();
  expect(stepTime([{ at: 0, endedAt: 4000 }, { at: 4000, endedAt: 19_000 }])).toBe("19s");
  expect(workedText({ startedAt: 1000, endedAt: 73_000, usage: null })).toBe("Worked for 1m 12s");
  expect(workedText({ usage: null })).toBe("Worked");
});

test("the live line says the running step", () => {
  const parts: PartView[] = [tool("Bash", { command: "pnpm test" }, null)];
  expect(activityLabel(parts)).toBe("Running the checks");
  expect(activityLabel([...parts, { kind: "text", partId: "t", text: "x" }])).toBe("Writing");
  expect(activityLabel([])).toBe("Thinking");
});
