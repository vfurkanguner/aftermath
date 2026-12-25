import { pathsOf, type ToolPart } from "./steps";

/*
 * The lines an edit call changed, from the call's own input (`Edit`, `MultiEdit`, `Write`): what the
 * step's details draw. No file is read, so it says what the agent changed even after later edits.
 */

export interface DiffLine {
  readonly sign: "-" | "+" | " ";
  readonly text: string;
}
export interface EditDiff {
  readonly path: string;
  readonly lines: readonly DiffLine[];
  readonly added: number;
  readonly removed: number;
  /** Changed lines past `MAX_LINES`, not drawn. */
  readonly hidden: number;
}

const MAX_LINES = 80;
/** Unchanged lines kept around a change. */
const CONTEXT = 2;
/** Past this many cells the longest common subsequence is skipped: old lines, then new ones. */
const LCS_MAX_CELLS = 250_000;

const linesOf = (text: string): string[] => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** The two texts' line diff, in order. */
export const lineDiff = (before: string, after: string): DiffLine[] => {
  const a = linesOf(before);
  const b = linesOf(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const same = (text: string): DiffLine => ({ sign: " ", text });
  const middle: DiffLine[] = [];
  if (x.length * y.length > LCS_MAX_CELLS) {
    middle.push(...x.map((text): DiffLine => ({ sign: "-", text })), ...y.map((text): DiffLine => ({ sign: "+", text })));
  } else {
    const w = y.length + 1;
    const lcs = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i -= 1) {
      for (let j = y.length - 1; j >= 0; j -= 1) {
        lcs[i * w + j] = x[i] === y[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        middle.push(same(x[i]!));
        i += 1;
        j += 1;
      } else if (i < x.length && (j === y.length || lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!)) {
        middle.push({ sign: "-", text: x[i]! });
        i += 1;
      } else {
        middle.push({ sign: "+", text: y[j]! });
        j += 1;
      }
    }
  }
  const all = [...a.slice(0, head).map(same), ...middle, ...a.slice(a.length - tail).map(same)];
  // Only the lines near a change.
  const near = new Uint8Array(all.length);
  all.forEach((line, i) => {
    if (line.sign !== " ") near.fill(1, Math.max(0, i - CONTEXT), i + CONTEXT + 1);
  });
  return all.filter((_, i) => near[i] === 1);
};

const record = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null);
const string = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The call's diff; null when its input carries none (Codex names the files only). */
export const editDiff = (part: ToolPart): EditDiff | null => {
  const input = record(part.input);
  const path = pathsOf(part)[0];
  if (input === null || path === undefined) return null;
  const edits = part.name === "Write" ? [{ old_string: "", new_string: input["content"] }] : part.name === "Edit" ? [input] : part.name === "MultiEdit" && Array.isArray(input["edits"]) ? (input["edits"] as unknown[]) : [];
  const lines = edits.flatMap((edit) => {
    const e = record(edit);
    const before = string(e?.["old_string"]);
    const after = string(e?.["new_string"]);
    return before === null || after === null ? [] : lineDiff(before, after);
  });
  if (lines.length === 0) return null;
  const count = (sign: DiffLine["sign"]): number => lines.reduce((n, l) => (l.sign === sign ? n + 1 : n), 0);
  return { path, lines: lines.slice(0, MAX_LINES), added: count("+"), removed: count("-"), hidden: Math.max(0, lines.length - MAX_LINES) };
};

/** "1 line changed", "3 lines added". */
export const diffWords = (d: Pick<EditDiff, "added" | "removed">): string => {
  const n = Math.max(d.added, d.removed);
  const verb = d.removed === 0 ? "added" : d.added === 0 ? "removed" : "changed";
  return `${n} ${n === 1 ? "line" : "lines"} ${verb}`;
};
