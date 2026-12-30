import { type CommentAnswer, commentAnswerMarker, type LineComment, lineCommentsText, type QueuedMessage } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import type { TurnView } from "@/data/thread-view";
import { commentsProgress, sentComments } from "./sent-comments";

const at = (start: number, text: string): LineComment => ({ path: "src/total.ts", side: "new", start, end: start, code: `line ${start}`, text });
const answered = (n: number, state: CommentAnswer["state"], text = "", isError = false) => ({ kind: "tool", toolCallId: `${n}`, name: "mcp__aftermath-comments__comment_answer", input: {}, output: commentAnswerMarker({ n, state, text, choices: [] }), isError });
const turn = (turnId: string, userText: string, state: TurnView["state"], parts: ReadonlyArray<object> = []) => ({ turnId, userText, state, parts }) as unknown as TurnView;
const queued = (id: string, text: string) => ({ id, text, attachments: [] }) as unknown as QueuedMessage;
const states = (list: ReturnType<typeof sentComments>) => list.map((c) => [c.text, c.state, c.answer]);

const three = lineCommentsText([at(14, "A"), at(15, "B"), at(20, "C")], "");

test("a running message says what became of each comment", () => {
  const parts = [answered(1, "working"), answered(1, "done", "Uses the list"), answered(2, "working"), answered(3, "done", "wrong", true)];
  const running = turn("t1", three, "running", parts);
  expect(states(sentComments([running], []))).toEqual([["A", "done", "Uses the list"], ["B", "working", ""], ["C", "next", ""]]);
  expect(commentsProgress(running)).toEqual({ done: 1, of: 3 });
  // Stopped in the middle: nothing is worked on any more.
  expect(states(sentComments([turn("t1", three, "interrupted", parts)], [])).map((s) => s[1])).toEqual(["done", "sent", "sent"]);
});

test("they stay until the owner writes about something else, a later one in an earlier one's place", () => {
  const first = turn("t1", three, "completed", [answered(1, "done", "ok"), answered(2, "question", "Which?")]);
  const reply = lineCommentsText([at(15, "Both")], "");
  expect(states(sentComments([first], [queued("q", reply)]))).toEqual([["A", "done", "ok"], ["C", "sent", ""], ["Both", "queued", ""]]);
  expect(states(sentComments([first, turn("t2", reply, "completed")], []))).toEqual([["A", "done", "ok"], ["C", "sent", ""], ["Both", "sent", ""]]);
  expect(sentComments([first, turn("t2", "Now the tests", "running")], [])).toEqual([]);
  expect(commentsProgress(turn("t2", "Now the tests", "running"))).toBeNull();
});
