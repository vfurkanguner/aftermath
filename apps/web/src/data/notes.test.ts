import type { Note } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { noteFileName, noteMatches, noteTitleOf, scopeKey, sortNotes } from "./notes";

const note = (id: string, over: Partial<Note> = {}): Note => ({
  id,
  projectId: "p",
  title: id,
  body: "",
  createdMs: 0,
  updatedMs: 0,
  pinned: false,
  archivedMs: null,
  ...over,
});

describe("notes helpers", () => {
  test("pinned first, then the most recently updated, then by id", () => {
    const sorted = sortNotes([
      note("old", { updatedMs: 1 }),
      note("new", { updatedMs: 5 }),
      note("pinned-old", { updatedMs: 0, pinned: true }),
      note("b", { updatedMs: 3 }),
      note("a", { updatedMs: 3 }),
    ]);
    expect(sorted.map((n) => n.id)).toEqual(["pinned-old", "new", "a", "b", "old"]);
  });

  test("search: every word, in the title or body, any case", () => {
    const n = { title: "Release plan", body: "Ship the Beacon dashboard" };
    expect(noteMatches(n, "")).toBe(true);
    expect(noteMatches(n, "  beacon ")).toBe(true);
    expect(noteMatches(n, "release DASHBOARD")).toBe(true);
    expect(noteMatches(n, "release missing")).toBe(false);
  });

  test("an empty title shows as Untitled", () => {
    expect(noteTitleOf({ title: "  " })).toBe("Untitled");
    expect(noteTitleOf({ title: "Plan" })).toBe("Plan");
  });

  test("the export / attachment file name is the title, made safe, with .md", () => {
    expect(noteFileName({ title: "Release plan" })).toBe("Release plan.md");
    expect(noteFileName({ title: "a/b: c?" })).toBe("a-b- c-.md");
    expect(noteFileName({ title: "" })).toBe("Untitled.md");
    expect(noteFileName({ title: "x".repeat(300) })).toBe(`${"x".repeat(100)}.md`);
  });

  test("Global is its own scope key", () => {
    expect(scopeKey(null)).toBe("");
    expect(scopeKey("p1")).toBe("p1");
  });
});
