import { expect, test } from "vite-plus/test";
import { diffWords, editDiff, lineDiff } from "./edit-diff";
import type { ToolPart } from "./steps";

const signs = (before: string, after: string): string[] => lineDiff(before, after).map((l) => l.sign + l.text);
const call = (name: string, input: unknown): ToolPart => ({ kind: "tool", toolCallId: "t", name, input, output: "ok", isError: false });

test("only the changed lines and what is next to them", () => {
  expect(signs("a\nb\nc\nd\ne\nf\ng", "a\nb\nc\nd\nX\nf\ng")).toEqual([" c", " d", "-e", "+X", " f", " g"]);
  expect(signs("one\ntwo", "one\ntwo\nthree\n")).toEqual([" one", " two", "+three"]);
  expect(signs("x\ny", "y\nx")).toEqual(["-x", " y", "+x"]);
  expect(signs("same", "same")).toEqual([]);
});

test("an edit's own input is its diff", () => {
  const d = editDiff(call("Edit", { file_path: "/a/cart.ts", old_string: "tax = a", new_string: "tax = b" }))!;
  expect(d).toMatchObject({ path: "/a/cart.ts", added: 1, removed: 1, hidden: 0 });
  expect(diffWords(d)).toBe("1 line changed");
  expect(diffWords(editDiff(call("Write", { file_path: "/a", content: "1\n2\n3\n" }))!)).toBe("3 lines added");
  expect(editDiff(call("Edit", { file_path: "/a", paths: ["/a"] }))).toBeNull();
  expect(editDiff(call("Write", { file_path: "/a", content: "x\n".repeat(100) }))!.hidden).toBe(20);
});
