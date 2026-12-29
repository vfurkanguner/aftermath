import { expect, it } from "vite-plus/test";
import { cleanTarget } from "./design-target.js";
import { designBuildOf, designBuildPrompt, designCopyPrompt, type DesignNote, designNoteOf, designNotePrompt, designNoteText, pageOfPlace, placeOnPage, withoutNoteMarker } from "./design-notes.js";

const note: DesignNote = { artifactId: "a-1", screenId: "payment", selector: "main > button:nth-of-type(2)", commentId: "c-1", label: "Comment 2 on Payment", text: "Shorter\n\nplease" };

it("a note reads back as it was written, with or without a comment", () => {
  expect(designNoteOf(designNoteText(note))).toEqual(note);
  const { commentId: _, ...picked } = note;
  expect(designNoteOf(designNoteText(picked))).toEqual(picked);
  const many = { ...picked, more: [{ screenId: "cart", selector: "main > h1" }, { screenId: "done", selector: "" }] };
  expect(designNoteOf(designNoteText(many))).toEqual(many);
  expect(designNotePrompt(many)).toContain("- screen cart, main > h1\n- screen done, the whole of it");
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

it("the building agent is told the version and each screen's file and size", () => {
  const prompt = designBuildPrompt({ id: "a-1", title: "Checkout", version: 3, screens: [{ id: "cart", name: "Cart", width: 390, height: 844 }] });
  expect(prompt).toContain("artifact a-1, version 3");
  expect(prompt).toContain("- Cart, 390 × 844: cart.html");
});

it("a hand-off reads back from the message that made it, with the owner's note", () => {
  const screens = [
    { id: "cart", name: "Cart: 1 × 2", width: 390, height: 844 },
    { id: "thank-you", name: "Thank you", width: 390, height: 844 },
  ];
  const d = { id: "a-1", title: "Check “out”", version: 3, screens, tweaks: [{ id: "accent", name: "Accent", kind: "color", value: "#112233" }] as never };
  const read = { artifactId: "a-1", title: "Check “out”", version: 3, screenIds: ["cart", "thank-you"] };
  expect(designBuildOf(designBuildPrompt({ ...d, note: " Keep the API.\n\nAs it is. " }))).toEqual({ ...read, note: "Keep the API.\n\nAs it is." });
  expect(designBuildOf(designBuildPrompt(d))).toEqual({ ...read, note: "" });
  expect(designBuildOf(`${designBuildPrompt(d)} And more.`)).toBeNull();
  expect(designBuildOf("Build the design “x” in this project.")).toBeNull();
});

it("an agent outside the app gets the screens' own HTML, fenced past their backticks", () => {
  const text = designCopyPrompt({ title: "Checkout", screens: [{ id: "cart", name: "Cart", width: 390, height: 844, html: "<p>```</p>" }] });
  expect(text).toContain("Cart, 390 × 844 (cart.html)\n````html\n<p>```</p>\n````");
  expect(text).not.toContain("artifact_read");
});

it("a comment on a page's empty canvas tells the page and the place", () => {
  const onPage: DesignNote = { ...note, screenId: placeOnPage("page-1"), selector: "500 -20", label: "Comment 3 on Page 1, right of Cart" };
  expect(designNoteOf(designNoteText(onPage))).toEqual(onPage);
  expect(designNotePrompt(onPage)).toContain("page page-1, x 500, y -20");
  expect(designNotePrompt(onPage)).not.toContain("page:page-1");
  expect([pageOfPlace("page:page-1"), pageOfPlace("payment")]).toEqual(["page-1", null]);
});
