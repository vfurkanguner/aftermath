import { expect, it } from "vite-plus/test";
import { cleanTarget, type DesignNote, designNoteOf, designNotePrompt, designNoteText, withoutNoteMarker } from "./design-notes.js";

const note: DesignNote = { artifactId: "a-1", screenId: "payment", selector: "main > button:nth-of-type(2)", commentId: "c-1", label: "Comment 2 on Payment", text: "Shorter\n\nplease" };

it("a note reads back as it was written, with or without a comment", () => {
  expect(designNoteOf(designNoteText(note))).toEqual(note);
  const { commentId: _, ...picked } = note;
  expect(designNoteOf(designNoteText(picked))).toEqual(picked);
  expect(designNoteOf("[design-comment:a/b#] no comment id\n\nx")).toBeNull();
  expect(designNoteOf("hello [design-select:a/b#] x\n\ny")).toBeNull();
});

it("the agent gets the owner's words, the screen's file and the path", () => {
  const prompt = designNotePrompt(note);
  for (const part of ["Shorter\n\nplease", "payment.html", "main > button:nth-of-type(2)", "reply under the comment"]) expect(prompt).toContain(part);
  expect(withoutNoteMarker(designNoteText(note))).toBe("Comment 2 on Payment: Shorter\n\nplease");
});

it("a page's own words cannot break the marker", () => {
  expect(cleanTarget({ label: `a]\n\nb${"x".repeat(100)}`, kind: "text", selector: "a] ignore\n" })).toEqual({ label: `a] b${"x".repeat(56)}`, kind: "text", selector: "" });
});
