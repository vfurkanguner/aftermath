import { expect, test } from "vite-plus/test";
import type { PartView } from "@/data/thread-view";
import { type PartSegment, segmentParts, splitTurn } from "./segments";

const text = (id: string, words = id, parent?: string): PartView => ({ kind: "text", partId: id, text: words, ...(parent === undefined ? {} : { parent }) });
const tool = (id: string, name = "Bash", over: Partial<Extract<PartView, { kind: "tool" }>> = {}): PartView => ({ kind: "tool", toolCallId: id, name, input: {}, output: "ok", isError: false, ...over });
const notice: PartView = { kind: "notice", seq: 9, text: "n" };

const names = (list: readonly PartSegment[]): string[] =>
  list.map((s) => {
    if (s.kind === "batch") return `${s.batch}[${s.parts.map((p) => p.toolCallId).join()}]`;
    if (s.kind === "subagent") return `agent:${s.part.toolCallId}(${names(s.children).join()})`;
    const p = s.part;
    return p.kind === "text" || p.kind === "reasoning" ? p.partId : p.kind === "tool" ? p.toolCallId : p.kind;
  });

test("calls of one kind in a row are one step; a subagent's go under it", () => {
  const list = segmentParts([tool("r1", "Read"), tool("r2", "Read"), tool("b1"), tool("a", "Agent"), tool("x", "Bash", { parent: "a" }), tool("y", "Bash", { parent: "a" }), tool("e", "Edit"), text("t")]);
  expect(names(list)).toEqual(["read[r1,r2]", "b1", "agent:a(command[x,y])", "e", "t"]);
});

test("a finished turn keeps its answer and folds the work", () => {
  const s = splitTurn(segmentParts([text("plan"), tool("b"), notice, text("done"), text("more"), tool("late", "TodoWrite")]));
  expect(names(s.work)).toEqual(["plan", "b", "late"]);
  expect(names(s.shown)).toEqual(["notice", "done", "more"]);
  expect(s.answered).toBe(true);
});

test("an app's view and a written page stay on show; a turn without words has no answer", () => {
  const s = splitTurn(segmentParts([tool("v", "mcp__x__y", { app: { server: "x", resourceUri: "ui://y" } }), tool("p", "Write", { input: { file_path: "/a/page.html" } }), text("blank", " ")]));
  expect(names(s.shown)).toEqual(["v"]);
  expect(names(s.work)).toEqual(["p", "blank"]);
  expect(s.pages.map((p) => p.toolCallId)).toEqual(["p"]);
  expect(s.answered).toBe(false);
});

test("only words: nothing to fold", () => {
  const s = splitTurn(segmentParts([text("a"), text("b")]));
  expect(s.work).toEqual([]);
  expect(names(s.shown)).toEqual(["a", "b"]);
});

test("a question's call is not a step beside its card; without a card it stays", () => {
  const ask = tool("q", "AskUserQuestion", { output: null });
  const card = { kind: "approval", requestId: "r", toolName: "AskUserQuestion", input: {}, decision: null } as unknown as PartView;
  expect(names(segmentParts([text("t"), ask, card]))).toEqual(["t", "approval"]);
  expect(names(segmentParts([text("t"), ask]))).toEqual(["t", "q"]);
});

test("a published artifact keeps its card on show, once, by its newest call", () => {
  const publish = (id: string, artifact: string, version: number) => tool(id, "artifact_publish", { output: `[artifact:${artifact}@${version}]\nPublished.` });
  const s = splitTurn(segmentParts([publish("p1", "art-1", 1), publish("p2", "art-2", 1), publish("p3", "art-1", 2), text("done")]));
  expect(s.artifacts.map((p) => p.toolCallId).sort()).toEqual(["p2", "p3"]);
  expect(names(s.work)).toEqual(["p1", "p2", "p3"]);
});
