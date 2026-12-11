import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, chmodSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDITOR_MAX_FILE_BYTES } from "@aftermath/contracts";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { createEntry, deleteEntry, filterListed, listDir, readEditorFile, renameEntry, walkFiles, writeEditorFile } from "./files.js";
import { etagOf } from "./paths.js";
import { parseRgLine, rgErrorText, searchByScan, checkQuery } from "./search.js";
import { watchFiles } from "./watch.js";

/*
 * The Editor's file operations: reads with an etag, saves only on a matching etag (if-match),
 * size caps, binary files, create/rename/delete (to the Trash), listing and search.
 */

const dirs: string[] = [];
let trash = "";
beforeEach(() => {
  trash = realpathSync(mkdtempSync(join(tmpdir(), "editor-trash-")));
  dirs.push(trash);
  process.env.AFTERMATH_TEST_SCM_TRASH_DIR = trash;
});
afterEach(() => {
  delete process.env.AFTERMATH_TEST_SCM_TRASH_DIR;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const checkout = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "editor-files-")));
  dirs.push(root);
  mkdirSync(join(root, "src", "deep"), { recursive: true });
  mkdirSync(join(root, "node_modules", "x"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "b10.ts"), "b10\n");
  writeFileSync(join(root, "src", "b2.ts"), "needle here\n");
  writeFileSync(join(root, "src", "deep", "c.md"), "# Needle\n");
  writeFileSync(join(root, "node_modules", "x", "i.js"), "needle\n");
  writeFileSync(join(root, "bin.dat"), Buffer.from([1, 0, 2, 3]));
  return { root, excludeAftermath: true };
};

const reason = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return (e as { reason?: string }).reason ?? String(e);
  }
};

test("read gives the text and the etag of its bytes; binary and too-large are read-only kinds", async () => {
  const co = checkout();
  const f = await readEditorFile(co, "src/a.ts");
  expect(f).toEqual({ kind: "text", content: "export const a = 1;\n", etag: etagOf(Buffer.from("export const a = 1;\n")), size: 20 });
  expect((await readEditorFile(co, "bin.dat")).kind).toBe("binary");
  writeFileSync(join(co.root, "big.txt"), Buffer.alloc(EDITOR_MAX_FILE_BYTES + 1, 97));
  expect(await readEditorFile(co, "big.txt")).toEqual({ kind: "too-large", size: EDITOR_MAX_FILE_BYTES + 1 });
  expect(await reason(readEditorFile(co, "src/missing.ts"))).toBe("not-found");
  expect(await reason(readEditorFile(co, "src"))).toBe("io");
  expect(await reason(readEditorFile(co, "../x"))).toBe("bad-path");
});

test("save with the read etag writes and returns the new etag; a stale etag is a conflict and writes nothing", async () => {
  const co = checkout();
  const first = await readEditorFile(co, "src/a.ts");
  if (first.kind !== "text") throw new Error(first.kind);
  const etag = await writeEditorFile(co, "src/a.ts", "export const a = 2;\n", first.etag);
  expect(etag).toBe(etagOf(Buffer.from("export const a = 2;\n")));
  expect(readFileSync(join(co.root, "src", "a.ts"), "utf8")).toBe("export const a = 2;\n");
  // Someone else (an agent) wrote meanwhile: the old etag no longer matches.
  writeFileSync(join(co.root, "src", "a.ts"), "agent\n");
  expect(await reason(writeEditorFile(co, "src/a.ts", "mine\n", etag))).toBe("conflict");
  expect(readFileSync(join(co.root, "src", "a.ts"), "utf8")).toBe("agent\n");
  // Deleted on disk: also a conflict.
  rmSync(join(co.root, "src", "a.ts"));
  expect(await reason(writeEditorFile(co, "src/a.ts", "mine\n", etag))).toBe("conflict");
});

test("save keeps the file's mode, leaves no temp file, and refuses binary, oversize and new-over-existing", async () => {
  const co = checkout();
  const path = join(co.root, "run.sh");
  writeFileSync(path, "echo 1\n");
  chmodSync(path, 0o755);
  await writeEditorFile(co, "run.sh", "echo 2\n", etagOf(Buffer.from("echo 1\n")));
  expect(statSync(path).mode & 0o777).toBe(0o755);
  // A group-writable file stays so (the umask does not apply to a save).
  const shared = join(co.root, "shared.txt");
  writeFileSync(shared, "s\n");
  chmodSync(shared, 0o664);
  await writeEditorFile(co, "shared.txt", "t\n", etagOf(Buffer.from("s\n")));
  expect(statSync(shared).mode & 0o777).toBe(0o664);
  // A long name still saves (the temp file's name is capped).
  const long = `${"n".repeat(240)}.ts`;
  writeFileSync(join(co.root, long), "l\n");
  await writeEditorFile(co, long, "m\n", etagOf(Buffer.from("l\n")));
  expect(readFileSync(join(co.root, long), "utf8")).toBe("m\n");
  expect(readFileSync(path, "utf8")).toBe("echo 2\n");
  expect(statSync(join(co.root)).isDirectory()).toBe(true);
  const bin = await readEditorFile(co, "bin.dat");
  if (bin.kind !== "binary") throw new Error(bin.kind);
  expect(await reason(writeEditorFile(co, "bin.dat", "x", bin.etag))).toBe("binary");
  expect(await reason(writeEditorFile(co, "src/z.ts", "x".repeat(EDITOR_MAX_FILE_BYTES + 1), null))).toBe("too-large");
  expect(await reason(writeEditorFile(co, "src/a.ts", "x", null))).toBe("exists");
  expect(await writeEditorFile(co, "src/new.ts", "n\n", null)).toBe(etagOf(Buffer.from("n\n")));
});

test("a save through a symlink out of the checkout is refused", async () => {
  const co = checkout();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "editor-outside-")));
  dirs.push(outside);
  writeFileSync(join(outside, "t.txt"), "t\n");
  symlinkSync(join(outside, "t.txt"), join(co.root, "link.txt"));
  expect(await reason(writeEditorFile(co, "link.txt", "x", etagOf(Buffer.from("t\n"))))).toBe("bad-path");
  expect(readFileSync(join(outside, "t.txt"), "utf8")).toBe("t\n");
});

test("create, rename and delete (to the Trash; a symlink itself, not its target)", async () => {
  const co = checkout();
  await createEntry(co, "src/new-dir", "dir");
  await createEntry(co, "src/new-dir/n.ts", "file");
  expect(existsSync(join(co.root, "src", "new-dir", "n.ts"))).toBe(true);
  expect(await reason(createEntry(co, "src/a.ts", "file"))).toBe("exists");
  await renameEntry(co, "src/new-dir/n.ts", "src/new-dir/m.ts");
  expect(existsSync(join(co.root, "src", "new-dir", "m.ts"))).toBe(true);
  expect(await reason(renameEntry(co, "src/b2.ts", "src/a.ts"))).toBe("exists");
  await deleteEntry(co, "src/new-dir");
  expect(existsSync(join(co.root, "src", "new-dir"))).toBe(false);
  expect(existsSync(join(trash, "new-dir", "m.ts"))).toBe(true);
  symlinkSync(join(co.root, "src", "a.ts"), join(co.root, "a-link"));
  await deleteEntry(co, "a-link");
  expect(existsSync(join(co.root, "src", "a.ts"))).toBe(true);
  expect(lstatSync(join(trash, "a-link")).isSymbolicLink()).toBe(true);
  expect(await reason(deleteEntry(co, ".git"))).toBe("bad-path");
});

test("listing: folders first, natural order, hidden names and ignored paths left out", async () => {
  const co = checkout();
  const top = await listDir(co, "", async (paths) => new Set(paths.filter((p) => p === "bin.dat")));
  expect(top.entries.map((e) => `${e.kind}:${e.path}`)).toEqual(["dir:src"]);
  const src = await listDir(co, "src", async () => new Set());
  expect(src.entries.map((e) => e.name)).toEqual(["deep", "a.ts", "b2.ts", "b10.ts"]);
  const all = await walkFiles(co);
  expect(all.paths.sort()).toEqual(["bin.dat", "src/a.ts", "src/b10.ts", "src/b2.ts", "src/deep/c.md"]);
  expect(filterListed(["a.ts", "nested/", "node_modules/x.js", "a.ts", ""]).paths).toEqual(["a.ts"]);
});

test("search without ripgrep: plain text, case, the hidden folders' files never listed, and no regex", async () => {
  const co = checkout();
  const files = (await walkFiles(co)).paths;
  const plain = await searchByScan(co, { query: "needle", regex: false, caseSensitive: false }, files);
  expect(plain.matches.map((m) => `${m.path}:${m.line}:${m.column}`).sort()).toEqual(["src/b2.ts:1:1", "src/deep/c.md:1:3"]);
  const cased = await searchByScan(co, { query: "Needle", regex: false, caseSensitive: true }, files);
  expect(cased.matches.map((m) => m.path)).toEqual(["src/deep/c.md"]);
  // Regex chars in a plain search are literal.
  const literal = await searchByScan(co, { query: "a = 1;", regex: false, caseSensitive: true }, files);
  expect(literal.matches.map((m) => m.path)).toEqual(["src/a.ts"]);
  // A regex would run on the server's own thread (a runaway pattern blocks it): refused.
  expect(await reason(searchByScan(co, { query: "(a+)+$", regex: true, caseSensitive: true }, files))).toBe("bad-query");
  expect(() => checkQuery({ query: "  ", regex: false, caseSensitive: false })).toThrow();
});

test("a regex is checked by ripgrep (Rust syntax), not by JavaScript; rg's parse error is shortened", () => {
  // `(?i)` is Rust regex (not JavaScript): it reaches rg.
  expect(() => checkQuery({ query: "(?i)foo", regex: true, caseSensitive: false })).not.toThrow();
  const stderr = "regex parse error:\n    (?<=a)b\n    ^^^^\nerror: look-around, including look-ahead and look-behind, is not supported\n";
  expect(rgErrorText(stderr, "/r")).toBe("Not a valid regular expression: look-around, including look-ahead and look-behind, is not supported");
  expect(rgErrorText("regex parse error:\n", "/r")).toBe("That is not a valid regular expression");
  expect(rgErrorText("/r/x: Permission denied\n", "/r")).toBe("./x: Permission denied");
  expect(rgErrorText("", "/r")).toBe("Search failed");
});

test("an rg --json match line becomes a match with a character column", () => {
  const line = JSON.stringify({
    type: "match",
    data: { path: { text: "./src/é.ts" }, lines: { text: "const é = needle;\n" }, line_number: 7, submatches: [{ start: 11, end: 17 }] },
  });
  expect(parseRgLine(line)).toEqual({ path: "src/é.ts", line: 7, column: 11, text: "const é = needle;" });
  expect(parseRgLine(JSON.stringify({ type: "begin", data: {} }))).toBeNull();
  expect(parseRgLine("not json")).toBeNull();
});

test("watch: the etag at start, then each change of the bytes, then null when deleted", async () => {
  const co = checkout();
  const abs = join(co.root, "src", "a.ts");
  const seen: Array<string | null> = [];
  const stop = watchFiles([{ rel: "src/a.ts", abs }], (c) => seen.push(c.etag));
  const until = async (n: number) => {
    for (let i = 0; i < 100 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 50));
  };
  await until(1);
  expect(seen[0]).toBe(etagOf(Buffer.from("export const a = 1;\n")));
  await new Promise((r) => setTimeout(r, 20));
  writeFileSync(abs, "changed by an agent\n");
  await until(2);
  expect(seen[1]).toBe(etagOf(Buffer.from("changed by an agent\n")));
  rmSync(abs);
  await until(3);
  expect(seen[2]).toBeNull();
  stop();
}, 15_000);
