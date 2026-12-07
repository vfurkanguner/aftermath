import { createHash } from "node:crypto";
import { type LineSelection, type ParsedPatch, type PatchLine, parsePatch } from "@aftermath/contracts";

/*
 * Git panel part 2 §S4: a patch that changes only the selected lines of one file's patch, for
 * `git apply --cached` (stage), `git apply --cached -R` (unstage) and `git apply -R` (discard).
 * Pure. `forward`: the patch is applied as is (stage from the index→worktree patch): an unselected
 * `-` line stays (context), an unselected `+` line is not added. `reverse`: the patch is applied
 * with `-R` (unstage from HEAD→index, discard from index→worktree): the target holds the patch's
 * new side, so an unselected `+` line stays (context) and an unselected `-` line is not restored.
 */

export type Direction = "forward" | "reverse";

export type SelectError =
  /** Nothing selected that the patch changes. */
  | "empty"
  /** Not a single text patch with hunks (binary, rename or mode only, unparsable). */
  | "unsupported"
  /** The selection splits a "no newline at end of file" line from the end of its hunk. */
  | "eol"
  /**
   * Part of a file's creation undone, or part of its deletion done: git can only apply those
   * patches whole.
   */
  | "whole-file";

/** The hash the panel sends back with a selection: the patch it rendered, exactly. */
export const patchHash = (patch: string | null): string =>
  createHash("sha256")
    .update(patch ?? "")
    .digest("hex")
    .slice(0, 32);

const serialize = (l: { readonly op: string; readonly text: string; readonly noEol: boolean }): string[] =>
  l.noEol ? [`${l.op}${l.text}`, "\\ No newline at end of file"] : [`${l.op}${l.text}`];

const range = (start: number, count: number): string => (count === 1 ? `${start}` : `${start},${count}`);

export const selectPatch = (
  text: string,
  selection: LineSelection,
  direction: Direction,
): { readonly patch: string; readonly changed: number } | { readonly error: SelectError } => {
  const parsed: ParsedPatch | null = parsePatch(text);
  if (parsed === null || parsed.hunks.length === 0) return { error: "unsupported" };
  if (parsed.header.some((h) => /^(?:GIT binary patch|Binary files )/.test(h))) return { error: "unsupported" };
  const oldSel = new Set(selection.old);
  const newSel = new Set(selection.new);
  const picked = (l: PatchLine): boolean =>
    (l.op === "-" && l.old !== null && oldSel.has(l.old)) || (l.op === "+" && l.new !== null && newSel.has(l.new));

  const out: string[] = [];
  let changed = 0;
  // How far the built patch's new side has drifted from the original's, before each hunk.
  let drift = 0;
  for (const hunk of parsed.hunks) {
    const lines: { op: " " | "-" | "+"; text: string; noEol: boolean }[] = [];
    let any = false;
    for (const l of hunk.lines) {
      if (l.op === " ") lines.push({ op: " ", text: l.text, noEol: l.noEol });
      else if (picked(l)) {
        any = true;
        lines.push({ op: l.op, text: l.text, noEol: l.noEol });
      } else if ((direction === "forward" && l.op === "-") || (direction === "reverse" && l.op === "+")) {
        lines.push({ op: " ", text: l.text, noEol: l.noEol });
      }
      // Otherwise dropped: the line is on neither side of the target.
    }
    const oldCount = lines.filter((l) => l.op !== "+").length;
    const newCount = lines.filter((l) => l.op !== "-").length;
    if (!any) continue;
    // A "\ No newline" mark on a context line, or on a `-` (`+`) line followed by more old (new)
    // lines, would describe a file git never wrote: refused rather than guessed.
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i];
      if (l === undefined || !l.noEol) continue;
      const rest = lines.slice(i + 1);
      const oldAfter = rest.some((r) => r.op !== "+");
      const newAfter = rest.some((r) => r.op !== "-");
      if ((l.op !== "+" && oldAfter) || (l.op !== "-" && newAfter)) return { error: "eol" };
    }
    changed += lines.filter((l) => l.op !== " ").length;
    // `forward` keeps the original's old side, `reverse` its new side; the other side's start is
    // shifted by what the earlier built hunks changed. A side with no line names the line before
    // its position (git's own convention: `-0,0` for a new file).
    const firstOf = (start: number, count: number) => (count === 0 ? start + 1 : start);
    const startOf = (first: number, count: number) => (count === 0 ? first - 1 : first);
    let oldStart: number;
    let newStart: number;
    if (direction === "forward") {
      oldStart = hunk.oldStart;
      newStart = startOf(firstOf(oldStart, oldCount) + drift, newCount);
    } else {
      newStart = hunk.newStart;
      oldStart = startOf(firstOf(newStart, newCount) - drift, oldCount);
    }
    out.push(`@@ -${range(oldStart, oldCount)} +${range(newStart, newCount)} @@${hunk.section}`);
    for (const l of lines) out.push(...serialize(l));
    drift += newCount - oldCount;
  }
  if (changed === 0) return { error: "empty" };
  const total = parsed.hunks.reduce((n, h) => n + h.lines.filter((l) => l.op !== " ").length, 0);
  const created = parsed.header.some((h) => h.startsWith("new file mode "));
  const deleted = parsed.header.some((h) => h.startsWith("deleted file mode "));
  if (changed < total && ((direction === "forward" && deleted) || (direction === "reverse" && created))) return { error: "whole-file" };
  return { patch: `${[...parsed.header, ...out].join("\n")}\n`, changed };
};
