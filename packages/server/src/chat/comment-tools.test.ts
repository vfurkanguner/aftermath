import { commentAnswerOf } from "@aftermath/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { COMMENT_TOOL_COPY, commentToolServer } from "./comment-tools.js";

const call = (input: Record<string, unknown>) => Effect.runPromise(commentToolServer().tools[0]!.call(input));

describe("comment_answer", () => {
  it("tells the window what became of a comment", async () => {
    const r = await call({ comment: "2", state: "question", text: "Use the one in billing?", choices: "Use that one | Keep them apart || c | d" });
    expect(commentAnswerOf("mcp__aftermath-comments__comment_answer", r.text, r.isError)).toEqual({ n: 2, state: "question", text: "Use the one in billing?", choices: ["Use that one", "Keep them apart", "c"] });
    expect(commentAnswerOf("x", (await call({ comment: 1, state: "working" })).text, false)).toMatchObject({ n: 1, state: "working", text: "" });
  });

  it("refuses what it cannot show", async () => {
    expect(await call({ comment: 0, state: "done", text: "x" })).toEqual({ text: COMMENT_TOOL_COPY.badNumber, isError: true });
    expect(await call({ comment: 1, state: "fixed" })).toEqual({ text: COMMENT_TOOL_COPY.badState, isError: true });
    expect(await call({ comment: 1, state: "done" })).toEqual({ text: COMMENT_TOOL_COPY.noText, isError: true });
  });
});
