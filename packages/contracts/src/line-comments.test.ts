import { describe, expect, it } from "vite-plus/test";
import { commentAnchor, commentAnswerMarker, commentAnswerOf, commentPlace, type LineComment, lineCommentsOf, lineCommentsText, withCommentGuidance } from "./line-comments.js";

const PATCH = `diff --git a/total.ts b/total.ts
--- a/total.ts
+++ b/total.ts
@@ -12,4 +12,5 @@
 export function total(cart) {
-  const sum = addPrices(cart.items);
-  return sum;
+  const sum = subtotal(cart.items);
+  const discount = sum * 0.1;
+  return sum - discount;
 }
`;
const comment = (over: Partial<LineComment> = {}): LineComment => ({ path: "src/a, line 3.ts", side: "new", start: 14, end: 14, code: "  const discount = sum * 0.1;", text: "Read this from the price list.", ...over });

describe("comments on changed lines", () => {
  it("come back from the message as they were written, with the words after them", () => {
    const comments = [comment({ text: "First.\n\n> quoted\n2. src/b.ts, line 3" }), comment({ side: "old", start: 3, end: 5, code: "a\n\n> b" })];
    expect(lineCommentsOf(lineCommentsText(comments, "1. x, line 2\n\nAlso this."))).toEqual({ comments, text: "1. x, line 2\n\nAlso this." });
    expect(lineCommentsOf(lineCommentsText(comments, ""))).toEqual({ comments, text: "" });
  });

  it("are not read from other words", () => {
    expect(lineCommentsOf("Hello")).toBeNull();
    expect(lineCommentsOf("2 comments on the changes:\n\n1. a.ts, line 3\n   > x\n   y")).toBeNull();
    expect(withCommentGuidance("Hello")).toBe("Hello");
  });

  it("are placed on the new text, or on removed lines alone", () => {
    expect(commentPlace(PATCH, { line: 14, side: "additions" }, { line: 13, side: "additions" })).toEqual({ side: "new", start: 13, end: 14, code: "  const sum = subtotal(cart.items);\n  const discount = sum * 0.1;" });
    expect(commentPlace(PATCH, { line: 13, side: "deletions" }, { line: 13, side: "deletions" })).toEqual({ side: "old", start: 13, end: 13, code: "  const sum = addPrices(cart.items);" });
    expect(commentPlace(PATCH, { line: 13, side: "deletions" }, { line: 13, side: "additions" })).toMatchObject({ side: "new", start: 13, end: 13 });
    expect(commentPlace(PATCH, { line: 90, side: "additions" }, { line: 13, side: "additions" })).toBeNull();
  });

  it("follow their lines, and say when those changed", () => {
    expect(commentAnchor(PATCH, comment({ start: 40, end: 40 }))).toEqual({ line: 14, changed: false });
    expect(commentAnchor(PATCH, comment({ start: 15, end: 15, code: "  return total;" }))).toEqual({ line: 15, changed: true });
    expect(commentAnchor("", comment())).toBeNull();
  });

  it("are answered by the tool's result alone", () => {
    const answer = { n: 2, state: "question" as const, text: "Which one? [a]", choices: ["This one", "Both"] };
    const said = `${commentAnswerMarker(answer)} Shown to the owner.`;
    expect(commentAnswerOf("mcp__aftermath-comments__comment_answer", said, false)).toEqual(answer);
    expect(commentAnswerOf("tool", JSON.stringify([{ type: "text", text: said }]), false)).toEqual(answer);
    expect(commentAnswerOf("mcp__other__x", said, false)).toBeNull();
    expect(commentAnswerOf("Bash", `log: ${said}`, false)).toBeNull();
  });
});
