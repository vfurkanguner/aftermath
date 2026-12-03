import { describe, expect, test } from "vite-plus/test";
import {
  compactTags,
  formatTag,
  mirrorSegments,
  onlyTags,
  removeTag,
  renameTags,
  splitTags,
  tagKindOf,
  tagLabelOf,
  type TagLabel,
} from "./attachment-tags";

/*
 * The tag helpers are pure string work the composer and a sent message both lean on; a wrong
 * number here sends the agent to the wrong file, so each rule is pinned by a table. Run with
 * `npx vp test` in apps/web.
 */

const tray = (...tags: Array<[TagLabel, string]>) => tags.map(([label, tag]) => ({ label, tag }));

describe("compactTags", () => {
  test.each([
    {
      name: "renumbers to the tray's order",
      text: "see [Image #2] and [File #3]",
      order: tray(["Image", "[Image #2]"], ["File", "[File #3]"]),
      out: "see [Image #1] and [File #2]",
      tags: ["[Image #1]", "[File #2]"],
    },
    {
      // #2 → #1 and #1 → #2 must not chain into #1 → #1.
      name: "renumbers in one pass",
      text: "[Image #1] then [Image #2]",
      order: tray(["Image", "[Image #2]"], ["Image", "[Image #1]"]),
      out: "[Image #2] then [Image #1]",
      tags: ["[Image #1]", "[Image #2]"],
    },
    {
      name: "renumbers every occurrence of the same tag",
      text: "[Image #4] vs [Image #4]",
      order: tray(["Image", "[Image #4]"]),
      out: "[Image #1] vs [Image #1]",
      tags: ["[Image #1]"],
    },
    {
      // Left as written, it would name photo.jpg once photo.jpg becomes #1.
      name: "strips the brackets of a tag that names no attachment",
      text: "echo [Image #2], not [Image #1]",
      order: tray(["Image", "[Image #2]"]),
      out: "echo [Image #1], not Image #1",
      tags: ["[Image #1]"],
    },
    {
      name: "keeps the label of each attachment",
      text: "[File #3] [Image #5]",
      order: tray(["File", "[File #3]"], ["Image", "[Image #5]"]),
      out: "[File #1] [Image #2]",
      tags: ["[File #1]", "[Image #2]"],
    },
    {
      name: "leaves text without tags alone",
      text: "plain [Image] and [Image #0] text",
      order: tray(["Image", "[Image #1]"]),
      out: "plain [Image] and [Image #0] text",
      tags: ["[Image #1]"],
    },
  ])("$name", ({ text, order, out, tags }) => {
    expect(compactTags(text, order)).toEqual({ text: out, tags });
  });
});

describe("removeTag", () => {
  test.each([
    { name: "takes the space after the tag", text: "look at [Image #1] [Image #2] ", out: "look at [Image #2] " },
    { name: "else the space before it", text: "look at [Image #1]", out: "look at" },
    { name: "else just the tag", text: "x[Image #1]y", out: "xy" },
    {
      name: "takes every occurrence, each with one space",
      text: "echo [Image #2] then [Image #2], not [Image #1] or [Image #1]",
      out: "echo [Image #2] then [Image #2], not or",
    },
    { name: "leaves other tags and text alone", text: "keep [Image #12] here", out: "keep [Image #12] here" },
  ])("$name", ({ text, out }) => {
    expect(removeTag(text, "[Image #1]").text).toBe(out);
  });

  test.each([
    // "look at [Image #1] [Image #2] |" → the 11 removed characters were before the caret.
    { name: "shifts a caret after the tag left", text: "look at [Image #1] [Image #2] ", at: 30, to: 19 },
    { name: "keeps a caret before the tag", text: "ab [Image #1] cd", at: 1, to: 1 },
    { name: "moves a caret inside the tag onto the cut", text: "ab [Image #1] cd", at: 6, to: 3 },
    {
      name: "shifts once per removed occurrence",
      text: "echo [Image #2] then [Image #2], not [Image #1] or [Image #1]",
      at: 60,
      to: 39,
    },
  ])("$name", ({ text, at, to }) => {
    expect(removeTag(text, "[Image #1]", { start: at, end: at }).selection).toEqual({ start: to, end: to });
  });

  test("shifts both ends of a selection", () => {
    expect(removeTag("ab [Image #1] cd ef", "[Image #1]", { start: 1, end: 16 }).selection).toEqual({ start: 1, end: 5 });
  });

  test("has no selection to move without one", () => {
    expect(removeTag("x [Image #1]", "[Image #1]").selection).toBeNull();
  });
});

describe("splitTags", () => {
  const sent = ["[Image #1]", "[File #2]"];
  test.each([
    {
      name: "cuts known tags out of the text",
      text: "see [File #2] and [Image #1]",
      out: [
        { text: "see ", tag: false },
        { text: "[File #2]", tag: true },
        { text: " and ", tag: false },
        { text: "[Image #1]", tag: true },
      ],
    },
    {
      // There are only two attachments: #3 is plain text, and so is a label that does not match.
      name: "keeps a tag naming no attachment as text",
      text: "[Image #3] [Image #2] [Image #1]",
      out: [
        { text: "[Image #3] [Image #2] ", tag: false },
        { text: "[Image #1]", tag: true },
      ],
    },
    {
      name: "marks the same tag twice",
      text: "[Image #1][Image #1]",
      out: [
        { text: "[Image #1]", tag: true },
        { text: "[Image #1]", tag: true },
      ],
    },
    { name: "returns nothing for empty text", text: "", out: [] },
  ])("$name", ({ text, out }) => {
    expect(splitTags(text, sent)).toEqual(out);
  });
});

describe("renameTags", () => {
  test("swaps known tags in one pass, so renames never chain", () => {
    const renames = new Map([["[Image #1]", "[Image #2]"], ["[Image #2]", "[Image #3]"]]);
    expect(renameTags("see [Image #1] then [Image #2]", renames)).toBe("see [Image #2] then [Image #3]");
  });
  test("leaves unknown tags and plain text alone", () => {
    const renames = new Map([["[File #1]", "[File #4]"]]);
    expect(renameTags("[Image #1] and [File #1] and [File #2]", renames)).toBe("[Image #1] and [File #4] and [File #2]");
  });
  test("renames every occurrence of a tag", () => {
    expect(renameTags("[Image #1][Image #1]", new Map([["[Image #1]", "[Image #3]"]]))).toBe("[Image #3][Image #3]");
  });
});

describe("onlyTags", () => {
  test.each([
    { text: "", out: true },
    { text: " [Image #3] \n[File #4] ", out: true },
    { text: "hi [Image #3]", out: false },
    { text: "[Image]", out: false },
  ])("$text → $out", ({ text, out }) => {
    expect(onlyTags(text)).toBe(out);
  });
});

describe("tagKindOf", () => {
  test.each([
    { tag: "[Image #1]", kind: "image" },
    { tag: "[File #12]", kind: "file" },
  ])("$tag is $kind", ({ tag, kind }) => {
    expect(tagKindOf(tag)).toBe(kind);
  });

  test("a formatted tag of each label maps to that label's kind, and a non-tag is a file", () => {
    expect(tagKindOf(formatTag(tagLabelOf("image"), 3))).toBe("image");
    expect(tagKindOf(formatTag(tagLabelOf("video"), 3))).toBe("file");
    expect(tagKindOf("Image #1")).toBe("file");
    expect(tagKindOf("x [Image #1]")).toBe("file");
  });
});

describe("mirrorSegments", () => {
  const tags = ["[Image #1]"];
  test("adds a trailing space after a final newline", () => {
    expect(mirrorSegments("see [Image #1]\n", tags)).toEqual([
      { text: "see ", tag: false },
      { text: "[Image #1]", tag: true },
      { text: "\n", tag: false },
      { text: " ", tag: false },
    ]);
  });
  test("leaves text without a final newline as splitTags cuts it", () => {
    expect(mirrorSegments("[Image #1] x", tags)).toEqual(splitTags("[Image #1] x", tags));
  });
  test("does not mark a tag that names no tray attachment", () => {
    expect(mirrorSegments("[Image #9]", tags)).toEqual([{ text: "[Image #9]", tag: false }]);
  });
});
