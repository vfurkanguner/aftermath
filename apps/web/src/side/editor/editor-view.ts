import { type EditorGitMark, parsePathLine } from "@aftermath/contracts";

/*
 * The Editor's pure parts (unit-tested): quick open's fuzzy ranking, the git dots of the tree
 * (a folder shows a dot when anything under it changed), and the `path:line` references found in
 * test output.
 */

/**
 * A fuzzy score of `query` against `path`, or null when its letters are not all there in order.
 * Higher is better: consecutive letters, letters at the start of a word or the file name, and a
 * match in the file name rather than its folders all count; shorter paths win ties.
 */
export const fuzzyScore = (query: string, path: string): number | null => {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (q === "") return 0;
  const p = path.toLowerCase();
  const nameStart = p.lastIndexOf("/") + 1;
  let score = 0;
  let at = -1;
  let run = 0;
  for (const ch of q) {
    const next = p.indexOf(ch, at + 1);
    if (next < 0) return null;
    run = next === at + 1 ? run + 1 : 0;
    score += 1 + run * 3;
    const before = next === 0 ? "/" : p[next - 1]!;
    if (before === "/" || before === "." || before === "-" || before === "_") score += 4;
    if (next >= nameStart) score += 2;
    at = next;
  }
  if (p.slice(nameStart).startsWith(q)) score += 20;
  return score - path.length / 100;
};

/** The best `limit` paths for `query` (all paths, in order, when the query is empty). */
export const fuzzyRank = (query: string, paths: ReadonlyArray<string>, limit = 50): string[] => {
  if (query.trim() === "") return paths.slice(0, limit);
  const scored: Array<{ path: string; score: number }> = [];
  for (const path of paths) {
    const score = fuzzyScore(query, path);
    if (score !== null) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((s) => s.path);
};

/** Which mark wins on a folder: conflicts first, then additions/untracked, then edits. */
const RANK: Readonly<Record<EditorGitMark, number>> = {
  conflicted: 5,
  deleted: 4,
  added: 3,
  untracked: 3,
  renamed: 2,
  modified: 1,
};

/** Each changed file's mark, and each folder above it with its strongest child mark. */
export const marksByPath = (entries: ReadonlyArray<{ path: string; mark: EditorGitMark }>): Map<string, EditorGitMark> => {
  const out = new Map<string, EditorGitMark>();
  for (const { path, mark } of entries) {
    out.set(path, mark);
    const parts = path.split("/");
    for (let i = parts.length - 1; i > 0; i--) {
      const dir = parts.slice(0, i).join("/");
      const had = out.get(dir);
      if (had === undefined || RANK[mark] > RANK[had]) out.set(dir, mark);
    }
  }
  return out;
};

/** A mark in words (the dot's label). */
export const MARK_LABEL: Readonly<Record<EditorGitMark, string>> = {
  modified: "Modified",
  added: "Added",
  deleted: "Deleted",
  untracked: "Untracked",
  renamed: "Renamed",
  conflicted: "Conflict",
};

const WORKTREE_PART = /(?:^|\/)\.aftermath\/worktrees\/[^/]+\//;

/**
 * The `path:line` references in a test failure's text, first seen first, at most `limit`: relative
 * paths as they stand, and absolute ones that point into a card worktree (`…/.aftermath/worktrees/
 * <name>/src/x.ts:12`) cut down to their path in it. Other absolute paths are not the checkout's.
 */
export const pathLinesIn = (text: string, limit = 3): Array<{ path: string; line: number }> => {
  const out: Array<{ path: string; line: number }> = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/(?:\/[^\s:'"()]+|[\w.@-][^\s:'"()]*):\d+(?::\d+)?/g)) {
    let token = m[0];
    if (token.startsWith("/")) {
      const wt = WORKTREE_PART.exec(token);
      if (wt === null) continue;
      token = token.slice(wt.index + wt[0].length);
    }
    const ref = parsePathLine(token);
    if (ref === null || ref.path.includes("node_modules/")) continue;
    const key = `${ref.path}:${ref.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: ref.path, line: ref.line });
    if (out.length >= limit) break;
  }
  return out;
};

/** The parent folders of `path`, outermost first (`a/b/c.ts` → `a`, `a/b`). */
export const parentsOf = (path: string): string[] => {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
};

/** A name the owner typed for a new or renamed entry: one path part (or a short relative path), no `..`. */
export const validName = (name: string): boolean =>
  name.trim() === name && name !== "" && !name.startsWith("/") && name.split("/").every((p) => p !== "" && p !== "." && p !== ".." && p !== ".git");

const files = (n: number): string => (n === 1 ? "1 file" : `${n} files`);

/** The Trash confirm's text: unsaved open files under the entry close with it, and it says so. */
export const deleteText = (dirty: number, there = false): string => {
  const lost = `unsaved changes in ${files(dirty)} open here are lost.`;
  // Another machine's trash cannot be opened from here.
  if (there) return dirty === 0 ? "You can't bring it back from here." : `You can't bring it back from here, and ${lost}`;
  return dirty === 0 ? "You can get it back from the Trash." : `You can get it back from the Trash, but ${lost}`;
};

/** Closing an Editor side tab that holds unsaved files. */
export const closeTabText = (dirty: number): string => `Unsaved changes in ${files(dirty)} are lost.`;
