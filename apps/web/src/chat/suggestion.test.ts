import type { ThreadEvent } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { emptyThreadView, foldEvents } from "@/data/thread-view";
import { composerSuggestion, suggestionKey } from "./suggestion";

let seq = 0;
const ev = (turnId: string, body: ThreadEvent["body"]): ThreadEvent => ({
  threadId: "t",
  seq: ++seq,
  turnId,
  at: "2026-12-16T00:00:00.000Z",
  body,
});
const turn = (turnId: string, end: ThreadEvent["body"] | null, suggestion?: string): ThreadEvent[] => [
  ev(turnId, { type: "user-message", text: "hi" }),
  ev(turnId, { type: "text-delta", partId: "p", text: "Done." }),
  ...(end === null ? [] : [ev(turnId, end)]),
  ...(suggestion === undefined ? [] : [ev(turnId, { type: "suggestion", text: suggestion })]),
];
const on = { enabled: true, running: false };

describe("composerSuggestion (AFT-530)", () => {
  test("shows the last completed turn's suggestion", () => {
    const view = foldEvents(emptyThreadView, turn("a", { type: "turn-completed" }, "Run the tests"));
    expect(composerSuggestion(view, on)).toBe("Run the tests");
    // Never a part of the turn.
    expect(view.turns[0]!.parts.map((p) => p.kind)).toEqual(["text"]);
  });

  test("skipped: setting off, a turn running, an empty new thread, no suggestion", () => {
    const view = foldEvents(emptyThreadView, turn("a", { type: "turn-completed" }, "Commit this"));
    expect(composerSuggestion(view, { enabled: false, running: false })).toBeNull();
    expect(composerSuggestion(view, { enabled: true, running: true })).toBeNull();
    expect(composerSuggestion(emptyThreadView, on)).toBeNull();
    expect(composerSuggestion(foldEvents(emptyThreadView, turn("a", { type: "turn-completed" })), on)).toBeNull();
  });

  test("skipped: a newer turn started, or the last one failed or was stopped", () => {
    const first = turn("a", { type: "turn-completed" }, "Commit this");
    expect(composerSuggestion(foldEvents(emptyThreadView, [...first, ...turn("b", null)]), on)).toBeNull();
    expect(composerSuggestion(foldEvents(emptyThreadView, turn("c", { type: "turn-failed", message: "x" }, "Retry")), on)).toBeNull();
    expect(
      composerSuggestion(foldEvents(emptyThreadView, turn("d", { type: "turn-interrupted", reason: "user" }, "Retry")), on),
    ).toBeNull();
  });

  test("skipped while an approval or question waits on the owner", () => {
    const events = turn("a", { type: "turn-completed" }, "Yes");
    events.splice(2, 0, ev("a", {
      type: "approval-request",
      requestId: "r1",
      toolCallId: "c1",
      toolName: "AskUserQuestion",
      input: {},
      reason: "ask-mode",
      path: null,
      allowAlways: false,
      app: true,
    } as ThreadEvent["body"]));
    expect(composerSuggestion(foldEvents(emptyThreadView, events), on)).toBeNull();
  });
});

describe("suggestionKey", () => {
  const k = (key: string, mods: Partial<Record<"shiftKey" | "altKey" | "ctrlKey" | "metaKey", boolean>> = {}) =>
    suggestionKey({ key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...mods });
  test("Tab and → accept, Esc dismisses, anything else (or a modifier) is the composer's", () => {
    expect(k("Tab")).toBe("accept");
    expect(k("ArrowRight")).toBe("accept");
    expect(k("Escape")).toBe("dismiss");
    expect(k("Enter")).toBeNull();
    expect(k("a")).toBeNull();
    expect(k("Tab", { shiftKey: true })).toBeNull();
  });
});
