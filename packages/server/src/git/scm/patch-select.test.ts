import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LineSelection, parsePatch, selectionBetween } from "@aftermath/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { gitTest } from "../../test-support/git-test.js";
import { sandboxSkip } from "../../test-support/sandbox-skip.js";
import { resolveGitBinary } from "../binary.js";
import { patchHash, selectPatch } from "./patch-select.js";

/** Git panel part 2 §S4: the partial-patch builder, alone and round-tripped through real git. */

const PATCH = `diff --git a/f.txt b/f.txt
index 1111111..2222222 100644
--- a/f.txt
+++ b/f.txt
@@ -1,4 +1,4 @@
 a
-b
+B
 c
 d
@@ -8,3 +8,4 @@ fn
 h
 i
 j
+k
`;

describe("selectPatch", () => {
  it("keeps only the selected lines, forward: an unselected - becomes context", () => {
    const r = selectPatch(PATCH, { old: [], new: [2] }, "forward");
    expect(r).toEqual({
      changed: 1,
      patch: "diff --git a/f.txt b/f.txt\nindex 1111111..2222222 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1,4 +1,5 @@\n a\n b\n+B\n c\n d\n",
    });
  });

  it("reverse: an unselected + becomes context, an unselected - is dropped", () => {
    const r = selectPatch(PATCH, { old: [2], new: [] }, "reverse");
    expect("patch" in r && r.patch.split("\n").slice(4, 10)).toEqual(["@@ -1,5 +1,4 @@", " a", "-b", " B", " c", " d"]);
  });

  it("drops hunks with nothing selected and shifts the later hunk's start", () => {
    const r = selectPatch(PATCH, { old: [], new: [2, 11] }, "forward");
    if (!("patch" in r)) throw new Error("expected a patch");
    expect(r.patch).toContain("@@ -8,3 +9,4 @@ fn");
    const only = selectPatch(PATCH, { old: [], new: [11] }, "forward");
    if (!("patch" in only)) throw new Error("expected a patch");
    expect(only.patch).not.toContain("@@ -1,");
    expect(only.patch).toContain("@@ -8,3 +8,4 @@ fn");
  });

  it("refuses an empty selection, a binary patch and garbage", () => {
    expect(selectPatch(PATCH, { old: [], new: [] }, "forward")).toEqual({ error: "empty" });
    expect(selectPatch(PATCH, { old: [99], new: [99] }, "forward")).toEqual({ error: "empty" });
    expect(selectPatch("diff --git a/x b/x\nBinary files a/x and b/x differ\n", { old: [1], new: [] }, "forward")).toEqual({
      error: "unsupported",
    });
    expect(selectPatch("not a patch", { old: [1], new: [] }, "forward")).toEqual({ error: "unsupported" });
  });

  it("refuses a no-newline mark that would end up mid-hunk", () => {
    const p = "--- a/f\n+++ b/f\n@@ -1 +1,2 @@\n-a\n\\ No newline at end of file\n+a\n+b\n\\ No newline at end of file\n";
    // `-a` unselected becomes context with the mark, but `+b` follows it.
    expect(selectPatch(p, { old: [], new: [2] }, "forward")).toEqual({ error: "eol" });
    expect("patch" in selectPatch(p, { old: [1], new: [1, 2] }, "forward")).toBe(true);
  });

  it("refuses part of a creation undone or part of a deletion done", () => {
    const created = "diff --git a/n b/n\nnew file mode 100644\n--- /dev/null\n+++ b/n\n@@ -0,0 +1,2 @@\n+a\n+b\n";
    expect(selectPatch(created, { old: [], new: [1] }, "reverse")).toEqual({ error: "whole-file" });
    expect("patch" in selectPatch(created, { old: [], new: [1, 2] }, "reverse")).toBe(true);
    expect("patch" in selectPatch(created, { old: [], new: [1] }, "forward")).toBe(true);
    const deleted = "diff --git a/n b/n\ndeleted file mode 100644\n--- a/n\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n";
    expect(selectPatch(deleted, { old: [1], new: [] }, "forward")).toEqual({ error: "whole-file" });
  });

  it("hashes the patch text", () => {
    expect(patchHash(PATCH)).toHaveLength(32);
    expect(patchHash(PATCH)).not.toBe(patchHash(`${PATCH} `));
    expect(patchHash(null)).toBe(patchHash(""));
  });
});

describe("selectionBetween", () => {
  it("collects the changed lines between two rendered ends", () => {
    const parsed = parsePatch(PATCH);
    if (parsed === null) throw new Error("parse");
    expect(selectionBetween(parsed, { line: 2, side: "deletions" }, { line: 2, side: "additions" })).toEqual({ old: [2], new: [2] });
    expect(selectionBetween(parsed, { line: 11, side: "additions" }, { line: 1, side: "deletions" })).toEqual({ old: [2], new: [2, 11] });
    expect(selectionBetween(parsed, { line: 50, side: "additions" }, { line: 1, side: "deletions" })).toEqual({ old: [], new: [] });
  });
});

// ---------------------------------------------------------------------------------------------
// Property tests: random edits, random selections, applied by real git.
// ---------------------------------------------------------------------------------------------

let dir = "";
/**
 * The git the server runs (`resolveGitBinary`), not the `/usr/bin/git` shim on PATH: the property
 * test makes ~900 git calls, and through the shim each is three execs, which on a loaded Mac took
 * it past its timeout (2026-12-09: 230–282 s in a merge check).
 */
let gitPath = "git";
beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-patch-select-")));
  const resolved = await resolveGitBinary();
  if (existsSync(resolved)) gitPath = resolved;
});
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, args: string[], input?: string) =>
  execFileSync(gitPath, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
    cwd,
    input,
    stdio: ["pipe", "pipe", "pipe"],
  }).toString();

/** A small deterministic PRNG (mulberry32), so a failure can be replayed by its seed. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const text = (lines: string[], eol: boolean) => (lines.length === 0 ? "" : `${lines.join("\n")}${eol ? "\n" : ""}`);

/** A random edit of `old`: lines deleted, changed and inserted. */
const mutate = (next: () => number, old: string[]): string[] => {
  const out: string[] = [];
  let id = 0;
  for (const line of old) {
    const r = next();
    if (r < 0.12) continue;
    if (r < 0.24) out.push(`${line}*`);
    else out.push(line);
    if (next() < 0.12) out.push(`new${id++}`);
  }
  if (next() < 0.3) out.push(`tail${id++}`);
  return out;
};

/**
 * What a selection should leave, computed from the full patch: outside hunks the base is copied;
 * inside, `keepSide` lines stay, the other side's lines appear only when selected.
 */
const expected = (patch: string, base: string[], sel: LineSelection, mode: "forward" | "reverse"): string[] => {
  const parsed = parsePatch(patch);
  if (parsed === null) throw new Error("unparsable");
  const oldSel = new Set(sel.old);
  const newSel = new Set(sel.new);
  const out: string[] = [];
  let pos = 1; // 1-based position in `base` (the old side forward, the new side reverse)
  for (const h of parsed.hunks) {
    const start = mode === "forward" ? (h.oldCount === 0 ? h.oldStart + 1 : h.oldStart) : h.newCount === 0 ? h.newStart + 1 : h.newStart;
    while (pos < start) out.push(base[pos++ - 1] ?? "");
    for (const l of h.lines) {
      if (l.op === " ") {
        out.push(l.text);
        pos += 1;
      } else if (mode === "forward") {
        if (l.op === "-") {
          pos += 1;
          if (!oldSel.has(l.old ?? -1)) out.push(l.text);
        } else if (newSel.has(l.new ?? -1)) out.push(l.text);
      } else if (l.op === "+") {
        pos += 1;
        if (!newSel.has(l.new ?? -1)) out.push(l.text);
      } else if (oldSel.has(l.old ?? -1)) out.push(l.text);
    }
  }
  while (pos <= base.length) out.push(base[pos++ - 1] ?? "");
  return out;
};

const linesOf = (s: string) => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));

const randomSelection = (next: () => number, patch: string): LineSelection => {
  const parsed = parsePatch(patch);
  const old: number[] = [];
  const nw: number[] = [];
  for (const h of parsed?.hunks ?? [])
    for (const l of h.lines) {
      if (l.op === "-" && l.old !== null && next() < 0.5) old.push(l.old);
      if (l.op === "+" && l.new !== null && next() < 0.5) nw.push(l.new);
    }
  return { old, new: nw };
};

describe("selectPatch through git", () => {
  // ~900 git execs: even with the shim skipped, 105+ s on the loaded merge-check Mac (load ~500),
  // close to the limit; it skips there (with the marker), Review and Test still run it.
  const PROPERTY = "stage, unstage and discard of random selections match the model";
  sandboxSkip(gitTest, PROPERTY, "~900 git execs, near its 180 s limit on the loaded merge-check Mac")(PROPERTY, () => {
    let applied = 0;
    let refusedEol = 0;
    for (let seed = 1; seed <= 60; seed += 1) {
      const next = rng(seed);
      const repo = join(dir, `r${seed}`);
      git(dir, ["init", "-q", "-b", "main", repo]);
      const oldLines = Array.from({ length: 4 + Math.floor(next() * 30) }, (_, i) => `line${i}`);
      const newLines = mutate(next, oldLines);
      const oldEol = next() < 0.85;
      const newEol = next() < 0.85;
      const oldText = text(oldLines, oldEol);
      const newText = text(newLines, newEol);
      writeFileSync(join(repo, "f.txt"), oldText);
      git(repo, ["add", "f.txt"]);
      git(repo, ["commit", "-q", "-m", "base"]);
      writeFileSync(join(repo, "f.txt"), newText);
      const patch = git(repo, ["diff", "--no-color", "--", "f.txt"]);
      if (patch === "") continue;

      // Stage a random selection.
      const sel = randomSelection(next, patch);
      const staged = selectPatch(patch, sel, "forward");
      if ("error" in staged) {
        if (staged.error === "eol") refusedEol += 1;
        else expect(staged.error, `seed ${seed}`).toBe("empty");
      } else {
        git(repo, ["apply", "--cached", "--recount", "--whitespace=nowarn", "-"], staged.patch);
        const index = git(repo, ["show", ":f.txt"]);
        expect(linesOf(index), `seed ${seed} stage`).toEqual(expected(patch, linesOf(oldText), sel, "forward"));
        applied += 1;
        // Staging the rest makes the index the worktree.
        const rest = git(repo, ["diff", "--no-color", "--", "f.txt"]);
        if (rest !== "") {
          const all = parsePatch(rest);
          const everything: LineSelection = {
            old: all?.hunks.flatMap((h) => h.lines.filter((l) => l.op === "-").map((l) => l.old ?? 0)) ?? [],
            new: all?.hunks.flatMap((h) => h.lines.filter((l) => l.op === "+").map((l) => l.new ?? 0)) ?? [],
          };
          const full = selectPatch(rest, everything, "forward");
          if ("patch" in full) {
            git(repo, ["apply", "--cached", "--recount", "--whitespace=nowarn", "-"], full.patch);
            expect(git(repo, ["show", ":f.txt"]), `seed ${seed} stage rest`).toBe(newText);
          }
        }
      }

      // Unstage a random selection from a fully staged file.
      git(repo, ["add", "f.txt"]);
      const cached = git(repo, ["diff", "--cached", "--no-color", "--", "f.txt"]);
      const usel = randomSelection(next, cached);
      const unstaged = selectPatch(cached, usel, "reverse");
      if ("patch" in unstaged) {
        git(repo, ["apply", "--cached", "-R", "--recount", "--whitespace=nowarn", "-"], unstaged.patch);
        expect(linesOf(git(repo, ["show", ":f.txt"])), `seed ${seed} unstage`).toEqual(expected(cached, linesOf(newText), usel, "reverse"));
        applied += 1;
      } else if (unstaged.error === "eol") refusedEol += 1;

      // Discard a random selection from the worktree (against a clean index = HEAD).
      git(repo, ["reset", "-q"]);
      const work = git(repo, ["diff", "--no-color", "--", "f.txt"]);
      const dsel = randomSelection(next, work);
      const discarded = selectPatch(work, dsel, "reverse");
      if ("patch" in discarded) {
        git(repo, ["apply", "-R", "--recount", "--whitespace=nowarn", "-"], discarded.patch);
        expect(linesOf(readFileSync(join(repo, "f.txt"), "utf8")), `seed ${seed} discard`).toEqual(
          expected(work, linesOf(newText), dsel, "reverse"),
        );
        applied += 1;
      } else if (discarded.error === "eol") refusedEol += 1;
    }
    // The property ran on real selections, not only on refusals.
    expect(applied).toBeGreaterThan(100);
    expect(refusedEol).toBeLessThan(applied / 4);
  }, 180_000);

  gitTest("a new (untracked) file stages partially from its /dev/null patch", () => {
    const repo = join(dir, "untracked");
    git(dir, ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "seed"), "x\n");
    git(repo, ["add", "seed"]);
    git(repo, ["commit", "-q", "-m", "seed"]);
    writeFileSync(join(repo, "n.txt"), "one\ntwo\nthree\n");
    let patch = "";
    try {
      git(repo, ["diff", "--no-index", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--", "/dev/null", "n.txt"]);
    } catch (e) {
      patch = String((e as { stdout?: Buffer }).stdout ?? "");
    }
    const r = selectPatch(patch, { old: [], new: [1, 3] }, "forward");
    if (!("patch" in r)) throw new Error(`expected a patch: ${JSON.stringify(r)}`);
    git(repo, ["apply", "--cached", "--recount", "-"], r.patch);
    expect(git(repo, ["show", ":n.txt"])).toBe("one\nthree\n");
  }, 30_000);
});
