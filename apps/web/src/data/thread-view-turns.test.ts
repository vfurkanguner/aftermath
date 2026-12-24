import type { EventBody, ThreadEvent } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { fullness, undoSince } from "@/chat/thread-facts";
import { emptyThreadView, foldEvents, type ThreadView } from "./thread-view";

let seq = 0;
const at = (turnId: string, body: EventBody): ThreadEvent => ({ threadId: "t", turnId, seq: (seq += 1), at: "2026-12-24T10:00:00Z", body }) as unknown as ThreadEvent;
const turn = (id: string, ...more: EventBody[]): ThreadEvent[] => [at(id, { type: "user-message", text: id }), ...more.map((b) => at(id, b)), at(id, { type: "turn-completed" })];
const changes = (undo: boolean): EventBody => ({ type: "turn-changes", files: [{ path: "a.ts", status: "modified", additions: 2, deletions: 1 }], undo });
const usage = (contextTokens: number): EventBody => ({ type: "usage", inputTokens: 1, outputTokens: 1, costUsd: null, cacheReadTokens: 0, cacheCreationTokens: 0, durationMs: 1, contextTokens, contextWindow: 200_000 }) as EventBody;
const ids = (view: ThreadView) => view.turns.map((t) => t.turnId);

test("a turn keeps its changes, and that they were undone", () => {
  const view = foldEvents(emptyThreadView, [...turn("a", changes(true)), at("a", { type: "turn-undone", files: 1 })]);
  expect(view.turns[0]!.changes).toEqual({ files: [{ path: "a.ts", status: "modified", additions: 2, deletions: 1 }], undo: true });
  expect(view.turns[0]!.undone).toBe(1);
});

test("the turns an edit took back are gone, also when an event of theirs comes late", () => {
  const before = foldEvents(emptyThreadView, [...turn("a"), ...turn("b"), ...turn("c")]);
  const after = foldEvents(before, [at("d", { type: "turns-rewound", fromTurnId: "b" }), ...turn("d")]);
  expect(ids(after)).toEqual(["a", "d"]);
  expect(ids(foldEvents(after, [at("c", { type: "text-delta", partId: "p", text: "late" })]))).toEqual(["a", "d"]);
  expect(ids(before)).toEqual(["a", "b", "c"]);
});

test("how full the thread is: known from a turn's usage, unknown again after a summing up", () => {
  const view = foldEvents(emptyThreadView, turn("a", usage(144_000)));
  expect(fullness(view)).toBe(72);
  const summed = foldEvents(view, [at("a", { type: "thread-summed-up" })]);
  expect(fullness(summed)).toBeNull();
  expect(summed.turns[0]!.summedUp).toBe(true);
  // Little used: nothing to say yet.
  expect(fullness(foldEvents(emptyThreadView, turn("b", usage(20_000))))).toBeNull();
});

test("undoing the changes since a message: only when every changed turn can go back", () => {
  const view = (...undo: boolean[]) => foldEvents(emptyThreadView, [...turn("a"), ...undo.flatMap((u, i) => turn(`t${i}`, changes(u)))]);
  expect(undoSince(view(), "a")).toBe("none");
  expect(undoSince(view(true, true), "a")).toBe("can");
  expect(undoSince(view(true, false), "a")).toBe("cannot");
});
