import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { askLine, awayState, firstLine } from "./away.js";

test("the first line that says something, without Markdown marks", () => {
  expect(firstLine("\n---\n## The **export** is ready\nmore")).toBe("The export is ready");
  expect(firstLine("- see [the page](https://x.test)")).toBe("see the page");
  expect(firstLine("```\n")).toBeNull();
  expect(firstLine("a".repeat(400))).toHaveLength(160);
});

test("a question is asked in the agent's own words", () => {
  expect(askLine({ toolName: "AskUserQuestion", input: { questions: [{ question: "Which plan?" }] } })).toBe("Which plan?");
  expect(askLine({ toolName: "Bash", input: { command: "ls" } })).toBe("Wants to use Bash");
});

test("what a thread is doing: at work, asking, done, failed", () => {
  const dir = mkdtempSync(join(tmpdir(), "away-"));
  return Effect.gen(function* () {
    const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "p") });
    yield* Threads.insert({ id: "t", projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: "ask", accountId: "claude-default" });
    yield* Events.append("t", "1", { type: "text-delta", partId: "a", text: "Looking at " });
    yield* Events.append("t", "1", { type: "text-delta", partId: "a", text: "the page" });
    yield* Events.append("t", "1", { type: "text-delta", partId: "s", text: "a subagent's words", parentToolCallId: "x" });
    expect(yield* awayState("t", "running", false)).toEqual({ state: "working", line: "Looking at the page" });
    yield* Events.append("t", "1", { type: "approval-request", requestId: "r", toolCallId: "c", toolName: "Bash", input: {}, reason: "ask-mode", path: null, allowAlways: true });
    expect(yield* awayState("t", "awaiting-approval", true)).toEqual({
      state: "asking",
      line: "Wants to use Bash",
      asks: [{ type: "approval-request", requestId: "r", toolCallId: "c", toolName: "Bash", input: {}, reason: "ask-mode", path: null, allowAlways: true }],
    });
    // One too big to send along: only its line.
    yield* Events.append("t", "1", { type: "approval-request", requestId: "big", toolCallId: "c2", toolName: "Write", input: { content: "x".repeat(600_000) }, reason: "ask-mode", path: null, allowAlways: true });
    expect(yield* awayState("t", "awaiting-approval", true)).toEqual({ state: "asking", line: "Wants to use Write" });
    yield* Events.append("t", "1", { type: "turn-completed" });
    expect(yield* awayState("t", "idle", false)).toEqual({ state: "done", line: "Looking at the page" });
    yield* Events.append("t", "2", { type: "turn-failed", message: "Usage limit reached" });
    expect(yield* awayState("t", "idle", false)).toEqual({ state: "failed", line: "Usage limit reached" });
  }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie, Effect.runPromise).finally(() => rmSync(dir, { recursive: true, force: true }));
});
