import type { ThreadEvent } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { emptyThreadView, foldEvents } from "@/data/thread-view";
import { findInTurns } from "./find";

const events = (turnId: string, from: number, user: string, reply: string): ThreadEvent[] =>
  [
    { type: "user-message", text: user },
    { type: "tool-call", toolCallId: `${turnId}-c`, name: "Bash", input: { command: "echo rounded" } },
    { type: "tool-result", toolCallId: `${turnId}-c`, output: "rounded", isError: false },
    { type: "text-delta", partId: "p", text: reply },
    { type: "turn-completed" },
  ].map((body, i) => ({ threadId: "t", turnId, seq: from + i, at: "2026-12-24T00:00:00Z", body }) as unknown as ThreadEvent);

const { turns } = foldEvents(emptyThreadView, [
  ...events("a", 1, "Why is it Rounded?", "Tax was **rounded** twice."),
  ...events("b", 6, "Thanks", "It is now rounded once."),
]);

describe("find in a thread", () => {
  it("finds the words on show, in order, whatever their case", () => {
    expect(findInTurns(turns, "rounded")).toEqual([
      { turnId: "a", nth: 0 },
      { turnId: "a", nth: 1 },
      { turnId: "b", nth: 0 },
    ]);
  });
  it("reads past Markdown marks and finds nothing for nothing", () => {
    expect(findInTurns(turns, "was rounded twice")).toHaveLength(1);
    expect(findInTurns(turns, "  ")).toEqual([]);
    expect(findInTurns(turns, "echo")).toEqual([]);
  });
});
