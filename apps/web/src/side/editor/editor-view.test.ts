import { parsePathLine } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { closeTabText, deleteText, fuzzyRank, fuzzyScore, marksByPath, parentsOf, pathLinesIn, validName } from "./editor-view";

describe("fuzzy quick open", () => {
  test("letters in order match; out of order do not", () => {
    expect(fuzzyScore("edst", "apps/web/src/side/editor/editor-store.ts")).not.toBeNull();
    expect(fuzzyScore("zz", "apps/web/src/a.ts")).toBeNull();
  });

  test("the file name beats folders; a name prefix beats a scattered match; shorter wins ties", () => {
    const paths = ["src/store/index.ts", "packages/server/src/editor/files.ts", "src/files.ts", "src/x/f/i/l/e/s.ts"];
    expect(fuzzyRank("files", paths)[0]).toBe("src/files.ts");
    expect(fuzzyRank("files", paths).slice(0, 2)).toEqual(["src/files.ts", "packages/server/src/editor/files.ts"]);
    expect(fuzzyRank("", paths, 2)).toEqual(paths.slice(0, 2));
  });
});

test("git marks: files and their folders, the strongest mark winning", () => {
  const m = marksByPath([
    { path: "src/a/x.ts", mark: "modified" },
    { path: "src/a/y.ts", mark: "untracked" },
    { path: "src/b.ts", mark: "conflicted" },
  ]);
  expect(m.get("src/a/x.ts")).toBe("modified");
  expect(m.get("src/a")).toBe("untracked");
  expect(m.get("src")).toBe("conflicted");
});

describe("path:line", () => {
  test.each([
    ["apps/web/src/x.tsx:120", { path: "apps/web/src/x.tsx", line: 120, column: null }],
    ["src/a.ts:3:7", { path: "src/a.ts", line: 3, column: 7 }],
    ["./README.md:1", { path: "README.md", line: 1, column: null }],
    ["Makefile/inner:2", { path: "Makefile/inner", line: 2, column: null }],
    ["src/a.ts#L9", { path: "src/a.ts", line: 9, column: null }],
    // A domain-like name inside a folder is still a file.
    ["docs/example.com:4", { path: "docs/example.com", line: 4, column: null }],
  ])("%s", (text, ref) => {
    expect(parsePathLine(text)).toEqual(ref);
  });

  test.each(["/etc/passwd:1", "../x.ts:1", "http://x.com:80", "a.ts:0", "a.ts", "12:30", "foo:bar", "127.0.0.1:8080", "example.com:443", "api.example.io:80", "1.2:3"])("not %s", (text) => {
    expect(parsePathLine(text)).toBeNull();
  });

  test("references in test output: relative, and absolute into a card worktree", () => {
    const text = [
      "Error: expected 1 to be 2",
      "    at Object.<anonymous> (/Users/o/p/.aftermath/worktrees/fix-x/e2e/a.spec.ts:42:10)",
      "    at e2e/a.spec.ts:42:10",
      "    at /usr/lib/node/internal.js:9:1",
      "    at node_modules/x/y.js:3:1",
      "  src/b.ts:7",
    ].join("\n");
    expect(pathLinesIn(text)).toEqual([
      { path: "e2e/a.spec.ts", line: 42 },
      { path: "src/b.ts", line: 7 },
    ]);
  });
});

test("parents and names", () => {
  expect(parentsOf("a/b/c.ts")).toEqual(["a", "a/b"]);
  expect(validName("x.ts")).toBe(true);
  expect(validName("dir/x.ts")).toBe(true);
  expect(validName("../x")).toBe(false);
  expect(validName(" x")).toBe(false);
  expect(validName(".git")).toBe(false);
});

test("line endings: the first one a file uses, kept on save", async () => {
  const { eolOf } = await import("./editor-store");
  expect(eolOf("a\r\nb\r\n")).toBe("\r\n");
  expect(eolOf("a\nb")).toBe("\n");
  expect(eolOf("a\rb")).toBe("\r");
  expect(eolOf("one line")).toBe("\n");
  const { EditorState } = await import("@codemirror/state");
  const doc = EditorState.create({ doc: "a\r\nb\r\n" }).doc;
  expect(doc.sliceString(0, doc.length, "\r\n")).toBe("a\r\nb\r\n");
});

test("the Trash and close confirms say how many unsaved files go", async () => {
  expect(deleteText(0)).toBe("You can get it back from the Trash.");
  expect(deleteText(1)).toContain("unsaved changes in 1 file open here are lost");
  expect(deleteText(3)).toContain("3 files");
  expect(closeTabText(2)).toBe("Unsaved changes in 2 files are lost.");
  const { dirtyUnder } = await import("./editor-store");
  const doc = (path: string, dirty: boolean) => ({ path, dirty }) as unknown as import("./editor-store").EditorDoc;
  const docs = [doc("src/a.ts", true), doc("src/b.ts", false), doc("src/deep/c.ts", true), doc("srcx.ts", true), doc("lib/d.ts", true)];
  expect(dirtyUnder(docs, "src").map((d) => d.path)).toEqual(["src/a.ts", "src/deep/c.ts"]);
  expect(dirtyUnder(docs, "src/a.ts").map((d) => d.path)).toEqual(["src/a.ts"]);
  expect(dirtyUnder(docs, "src/b.ts")).toEqual([]);
});
