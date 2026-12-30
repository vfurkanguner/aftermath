import { describe, expect, test } from "vite-plus/test";
import type { PartView } from "@/data/thread-view";
import { liveCall, segmentParts } from "./segments";
import { activityLine, batchLine, checkCounts, failurePeek, nestedLine, plainLine, stepLine, stepTitle } from "./step-line";
import type { ToolPart } from "./steps";

const tool = (name: string, input: unknown, output: string | null = "ok", isError = false): ToolPart => ({ kind: "tool", toolCallId: `${name}-1`, name, input, output, isError });
const said = (part: ToolPart): string => {
  const { icon, label, detail, diff } = stepLine(part);
  return `${icon}: ${[label, detail, diff === undefined ? undefined : `+${diff.added} -${diff.removed}`].filter(Boolean).join(" | ")}`;
};

describe("a step's row", () => {
  test("says the kind of work, what was done and to what", () => {
    expect(said(tool("Read", { file_path: "/a/b/cart.ts" }))).toBe("fileText: Read | cart.ts");
    expect(said(tool("Read", { file_path: "/a/b/cart.ts" }, null))).toBe("fileText: Reading | cart.ts");
    expect(said(tool("Grep", { pattern: "runOn" }))).toBe("search: Searched | “runOn”");
    expect(said(tool("Edit", { file_path: "/a/cart.ts", old_string: "a", new_string: "b\nc" }))).toBe("edit: Edited cart.ts | +2 -1");
    expect(said(tool("Edit", { file_path: "/a/cart.ts", old_string: "a", new_string: "b" }, "no", true))).toBe("edit: Could not edit cart.ts");
    expect(said(tool("Edit", { file_path: "/a/x", paths: ["/a/x", "/a/y"] }))).toBe("edit: Edited 2 files | x, y");
    expect(said(tool("WebFetch", { url: "https://www.stripe.com/docs" }))).toBe("web: Read | stripe.com");
  });
  test("a command shows itself after its words, once", () => {
    expect(said(tool("Bash", { command: "cd /r && ls -a\npwd", description: "List the files" }))).toBe("terminal: Listed the files | ls -a");
    expect(said(tool("Bash", { command: "ls", description: "ls" }))).toBe("terminal: ls");
    expect(said(tool("Bash", { command: "cd /r && find . -name x", description: "cd /r && find . -name x" }))).toBe("terminal: find . -name x");
    expect(said(tool("Bash", { command: "pnpm test" }, "Test Files 3 passed (3)\nTests 48 passed (48)"))).toBe("terminal: Ran the checks | 48 passed");
    expect(said(tool("Bash", { command: "pnpm test", description: "Run the cart checks" }, "Tests 1 failed | 47 passed (48)", true))).toBe("terminal: The checks did not pass | 1 failed, 47 passed");
    expect(said(tool("Bash", { command: "pnpm lint" }))).toBe("terminal: Ran the checks | pnpm lint");
  });
  test("a connected tool goes by its server, then what it did and to what", () => {
    expect(said(tool("mcp__linear__get_issue", { id: "AFT-712" }))).toBe("mcp: Linear | Get issue AFT-712");
    expect(said(tool("mcp__linear__create_issue", { body: "x" }))).toBe("mcp: Linear | Create issue");
  });
  test("a tool of no known kind goes by its own title, never as bare `Tool`", () => {
    expect(said(tool("Tool", { a: 1, description: "List open tabs" }))).toBe("tool: List open tabs");
    expect(said(tool("Tool", { id: "AFT-7", description: "mcp__linear__get_issue" }))).toBe("mcp: Linear | Get issue AFT-7");
    expect(said(tool("Tool", { a: 1 }))).toBe("tool: Used a tool");
    expect(said(tool("Tool", {}, null))).toBe("tool: Using a tool");
    expect(stepTitle(tool("Tool", {}), true)).toBe("Used a tool");
  });
});

test("a batch says its files, its patterns or its last command", () => {
  const read = (p: string) => tool("Read", { file_path: p });
  expect(batchLine("read", [read("/x/a.ts"), read("/x/b.ts")])).toMatchObject({ label: "Read 2 files", detail: "a.ts, b.ts" });
  expect(batchLine("read", [read("/x/a.ts"), read("/x/a.ts")])).toMatchObject({ label: "Read a.ts", detail: undefined });
  const edit = (p: string) => tool("Edit", { file_path: p, old_string: "a\nb", new_string: "c" });
  expect(batchLine("edit", [edit("/x/a.ts"), edit("/x/b.ts")])).toMatchObject({ label: "Edited 2 files", detail: undefined, diff: { added: 2, removed: 4 } });
  expect(batchLine("command", [tool("Bash", { command: "ls" }), tool("Bash", { command: "cd /x && pwd" })])).toMatchObject({ label: "Ran 2 commands", detail: "pwd" });
  expect(nestedLine("read", read("/repo/apps/web/src/data/board.ts"))).toMatchObject({ label: "board.ts", detail: "apps/web/src/data" });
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

test("the live line speaks for the running call, whose row waits until it is done", () => {
  const read = tool("Read", { file_path: "/a.ts" });
  const grep = tool("Grep", { pattern: "x" }, null);
  expect(activityLine([read, grep])).toEqual({ label: "Searching the files" });
  expect(liveCall([read, grep])).toBe(grep);
  expect(liveCall([grep, read])).toBeNull();
  // A helper has its own card, and a helper's call its own page.
  expect(liveCall([tool("Agent", {}, null)])).toBeNull();
  expect(liveCall([{ ...grep, parent: "p" }])).toBeNull();
  expect(liveCall([{ ...grep, parent: "p" }], "p")).toMatchObject({ name: "Grep" });
  // Its request, once answered, comes after it; one still open keeps the row on show.
  const ask = { kind: "approval", requestId: "r", toolName: "Grep", input: {}, decision: "allowed" } as unknown as PartView;
  expect(liveCall([read, grep, ask])).toBe(grep);
  expect(liveCall([grep, { ...ask, decision: null } as PartView])).toBeNull();
  expect(segmentParts([read, grep, ask], grep).map((s) => s.index)).toEqual([0, 2]);
  const text: PartView = { kind: "text", partId: "t", text: "x" };
  expect(activityLine([grep, text])).toEqual({ label: "Writing" });
  expect(activityLine([])).toEqual({ label: "Thinking" });
});

test("in plain words a step names no command and no pattern", () => {
  expect(plainLine(tool("Grep", { pattern: "maxSpeed|accel" })).label).toBe("Searched the files");
  expect(plainLine(tool("Bash", { command: "node x.js", description: "node x.js" })).label).toBe("Ran a command");
  expect(plainLine(tool("Bash", { command: "node x.js" })).label).toBe("Ran a command");
  expect(plainLine(tool("Bash", { command: "node x.js", description: "Drive a test lap" })).label).not.toContain("node");
  expect(plainLine(tool("mcp__aftermath-jobs__board_run_job", { command: "npm run dev" })).label).toBe("Started a background job");
  expect(plainLine(tool("mcp__aftermath-browser__browser_click", {})).label).toBe("Browser: click");
  expect(plainLine(tool("Bash", { command: "x", description: "Create the page" }), "error")).toMatchObject({ label: "Create the page", detail: "failed" });
});
