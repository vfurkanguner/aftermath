import { describe, expect, test } from "vite-plus/test";
import { activityLabel, checkCounts, failurePeek, nestedLine, plainStep, stepLine, stepTitle } from "./step-line";
import type { ToolPart } from "./steps";

const tool = (name: string, input: unknown, output: string | null = "ok", isError = false): ToolPart => ({ kind: "tool", toolCallId: `${name}-1`, name, input, output, isError });
const said = (part: ToolPart): string => {
  const { label, detail, diff } = stepLine(part);
  return `${[label, detail, diff === undefined ? undefined : `+${diff.added} -${diff.removed}`].filter(Boolean).join(" | ")}`;
};

describe("a step's row", () => {
  test("says the kind of work, what was done and to what", () => {
    expect(said(tool("Read", { file_path: "/a/b/cart.ts" }))).toBe("Read | cart.ts");
    expect(said(tool("Read", { file_path: "/a/b/cart.ts" }, null))).toBe("Reading | cart.ts");
    expect(said(tool("Grep", { pattern: "runOn" }))).toBe("Searched | “runOn”");
    expect(said(tool("Edit", { file_path: "/a/cart.ts", old_string: "a", new_string: "b\nc" }))).toBe("Edited cart.ts | +2 -1");
    expect(said(tool("Edit", { file_path: "/a/cart.ts", old_string: "a", new_string: "b" }, "no", true))).toBe("Could not edit cart.ts");
    expect(said(tool("Edit", { file_path: "/a/x", paths: ["/a/x", "/a/y"] }))).toBe("Edited 2 files | x, y");
    expect(said(tool("WebFetch", { url: "https://www.stripe.com/docs" }))).toBe("Read | stripe.com");
  });
  test("a command shows itself after its words, once", () => {
    expect(said(tool("Bash", { command: "cd /r && ls -a\npwd", description: "List the files" }))).toBe("Listed the files | ls -a");
    expect(said(tool("Bash", { command: "ls", description: "ls" }))).toBe("ls");
    expect(said(tool("Bash", { command: "cd /r && find . -name x", description: "cd /r && find . -name x" }))).toBe("find . -name x");
    expect(said(tool("Bash", { command: "pnpm test" }, "Test Files 3 passed (3)\nTests 48 passed (48)"))).toBe("Ran the checks | 48 passed");
    expect(said(tool("Bash", { command: "pnpm test", description: "Run the cart checks" }, "Tests 1 failed | 47 passed (48)", true))).toBe("The checks did not pass | 1 failed, 47 passed");
    expect(said(tool("Bash", { command: "pnpm lint" }))).toBe("Ran the checks | pnpm lint");
  });
  test("a connected tool goes by its server, then what it did and to what", () => {
    expect(said(tool("mcp__linear__get_issue", { id: "AFT-712" }))).toBe("Linear | Get issue AFT-712");
    expect(said(tool("mcp__linear__create_issue", { body: "x" }))).toBe("Linear | Create issue");
  });
  test("a tool of no known kind goes by its own title, never as bare `Tool`", () => {
    expect(said(tool("Tool", { a: 1, description: "List open tabs" }))).toBe("List open tabs");
    expect(said(tool("Tool", { id: "AFT-7", description: "mcp__linear__get_issue" }))).toBe("Linear | Get issue AFT-7");
    expect(said(tool("Tool", { a: 1 }))).toBe("Used a tool");
    expect(said(tool("Tool", {}, null))).toBe("Using a tool");
    expect(stepTitle(tool("Tool", {}), true)).toBe("Used a tool");
  });
});

test("a call of several says what it was about", () => {
  expect(nestedLine("read", tool("Read", { file_path: "/repo/apps/web/src/data/board.ts" }))).toMatchObject({ label: "board.ts", detail: "apps/web/src/data" });
});

test("a check's counts and a failure's first lines come from its output", () => {
  expect(checkCounts("Test Files  1 failed (1)\nTests  2 failed | 47 passed (49)")).toBe("2 failed, 47 passed");
  expect(checkCounts("done")).toBeUndefined();
  const esc = String.fromCharCode(27);
  expect(checkCounts(`Tests ${esc}[31m2 failed${esc}[0m | ${esc}[32m47 passed${esc}[0m`)).toBe("2 failed, 47 passed");
  expect(failurePeek("start\n0 errors\nTypeError: x").lines).toEqual(["TypeError: x"]);
  expect(failurePeek("start\n0 errors, 1 failed").lines).toEqual(["0 errors, 1 failed"]);
  expect(failurePeek(`Exit code 1\n> vitest run\n\n${esc}[31mFAIL${esc}[0m a.test.ts\nexpected 1\n1\n2\n3\n4`)).toEqual({ lines: ["FAIL a.test.ts", "expected 1", "1", "2"], more: 3 });
  expect(failurePeek("Denied by the user.")).toEqual({ lines: ["Denied by the user."], more: 0 });
});

test("the live line says what goes on, never a raw command or pattern", () => {
  const run = (command: string, output: string | null, isError = false, description?: string) => tool("Bash", { command, ...(description === undefined ? {} : { description }) }, output, isError);
  expect(activityLabel([tool("Grep", { pattern: "a|b" }, null)])).toBe("Searching the files");
  expect(activityLabel([run("grep -rn x | head", null)])).toBe("Looking through the files");
  expect(activityLabel([run("./odd.sh --x", null, false, "./odd.sh --x")])).toBe("Running a command");
  expect(activityLabel([run("x", null, false, "Try a long reply")])).toBe("Try a long reply");
  expect(activityLabel([run("pnpm test", null)])).toBe("Running the checks");
  expect(activityLabel([tool("Agent", {}, null)])).toBe("Working with a helper");
  expect(activityLabel([tool("Read", {}), { kind: "text", partId: "t", text: "x" }])).toBe("Writing");
  expect(activityLabel([])).toBe("Thinking");
  // After checks that did not pass, until it runs something else.
  const failed = run("pnpm test", "Tests 2 failed | 46 passed", true);
  expect(activityLabel([failed])).toBe("Fixing what the checks found");
  expect(activityLabel([failed, tool("Edit", { file_path: "/a.ts" }, null)])).toBe("Fixing what the checks found");
  expect(activityLabel([failed, run("pnpm test", null)])).toBe("Running the checks");
  expect(activityLabel([failed, run("pnpm test", "48 passed")])).toBe("Thinking");
});

test("a command that failed was still run", () => {
  expect(plainStep(tool("Bash", { command: "pnpm test", description: "Run the cart checks" }, "1 failed", true))).toBe("Ran the cart checks");
  expect(plainStep(tool("Edit", { file_path: "/a/cart.ts" }, "no", true))).toBe("Could not edit cart.ts");
});
