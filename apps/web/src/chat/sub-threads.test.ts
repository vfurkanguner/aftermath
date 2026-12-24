import type { ThreadEvent } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { emptyThreadView, foldEvents } from "@/data/thread-view";
import type { ToolPart } from "./steps";
import { askOf, childRow, settledText, spanOf, subagentRow } from "./sub-threads";

const view = (bodies: readonly object[]) =>
  foldEvents(emptyThreadView, bodies.map((body, i) => ({ threadId: "t", turnId: "a", seq: i + 1, at: "2026-12-24T00:00:00Z", body }) as unknown as ThreadEvent));
const agent = (over: Partial<ToolPart> = {}): ToolPart => ({ kind: "tool", toolCallId: "x", name: "Agent", input: { description: "Run it on Opus" }, output: null, isError: false, ...over });
const todos = { type: "tool-call", toolCallId: "l", name: "TodoWrite", input: { todos: [{ content: "Read", status: "completed" }, { content: "Answer", activeForm: "Answering", status: "in_progress" }] } };

describe("a turn's threads", () => {
  it("says what a subagent is doing, then how it ended", () => {
    expect(subagentRow(agent(), [], true)).toMatchObject({ state: "running", note: "Starting" });
    const own = view([todos]).turns[0]!.parts;
    expect(subagentRow(agent(), own, true)).toMatchObject({ note: "Answering", progress: { done: 1, total: 2 } });
    expect(subagentRow(agent({ output: "\n**All 20** answered\nmore" }), own, true)).toMatchObject({ state: "done", note: "All 20 answered", progress: null });
    expect(subagentRow(agent(), own, false).state).toBe("stopped");
  });
  it("reads a sub-thread from its own events", () => {
    const running = view([{ type: "user-message", text: "go" }, todos]);
    expect(childRow({ status: "running", lastSeq: 2 }, running)).toMatchObject({ state: "running", note: "Answering", progress: { done: 1, total: 2 } });
    expect(childRow({ status: "idle", lastSeq: 0 }, emptyThreadView).state).toBe("queued");
    const done = view([{ type: "user-message", text: "go" }, { type: "text-delta", partId: "p", text: "All answered." }, { type: "turn-completed" }]);
    expect(childRow({ status: "idle", lastSeq: 3 }, done)).toMatchObject({ state: "done", note: "All answered." });
  });
  it("finds the open request", () => {
    const asks = view([
      { type: "user-message", text: "go" },
      { type: "approval-request", requestId: "r", toolName: "Bash", input: { command: "ls", description: "List the files" }, reason: "ask-mode" },
    ]);
    expect(askOf(asks)).toMatchObject({ requestId: "r", toolName: "Bash" });
    expect(askOf(emptyThreadView)).toBeNull();
  });
  it("sums them up once they ended", () => {
    expect(settledText(["done", "done", "done"], 240_000)).toBe("3 threads, all done in 4m");
    expect(settledText(["done", "failed"], 1_000)).toBe("2 threads, 1 done");
    expect(spanOf([agent({ at: 1_000, endedAt: 5_000 }), agent({ at: 2_000, endedAt: 9_000 })])).toBe(8_000);
    expect(spanOf([agent({ at: 1 })])).toBeNull();
  });
});
