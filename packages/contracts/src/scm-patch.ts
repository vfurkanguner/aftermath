/*
 * Git panel part 2 §S4: a single-file unified patch, parsed the same way on the server (which
 * builds the partial patch) and in the panel (which maps a selection to lines). Pure, browser-safe.
 * A changed line is named by its own side's number: a `-` line by its old-side number, a `+` line
 * by its new-side number.
 */

export type PatchLineOp = " " | "-" | "+";

export type PatchLine = {
  readonly op: PatchLineOp;
  /** The line's text without its op character. */
  readonly text: string;
  /** Old-side number (context and `-` lines). */
  readonly old: number | null;
  /** New-side number (context and `+` lines). */
  readonly new: number | null;
  /** Followed by "\ No newline at end of file". */
  readonly noEol: boolean;
};

export type PatchHunk = {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  /** What follows the second `@@` (a function name), kept as is. */
  readonly section: string;
  readonly lines: ReadonlyArray<PatchLine>;
};

export type ParsedPatch = {
  /** Every line before the first hunk (`diff --git`, `index`, `---`, `+++`, modes). */
  readonly header: ReadonlyArray<string>;
  readonly hunks: ReadonlyArray<PatchHunk>;
};

/** Changed lines picked for a partial stage / unstage / discard. */
export type LineSelection = {
  readonly old: ReadonlyArray<number>;
  readonly new: ReadonlyArray<number>;
};

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Parses one file's patch; null when it is not a single well-formed text patch. */
export const parsePatch = (text: string): ParsedPatch | null => {
  const raw = text.split("\n");
  if (raw.at(-1) === "") raw.pop();
  const header: string[] = [];
  const hunks: PatchHunk[] = [];
  let i = 0;
  while (i < raw.length && !(raw[i] ?? "").startsWith("@@")) {
    const line = raw[i] ?? "";
    if (line.startsWith("diff --git ") && header.some((h) => h.startsWith("diff --git "))) return null;
    header.push(line);
    i += 1;
  }
  while (i < raw.length) {
    const m = HUNK.exec(raw[i] ?? "");
    if (m === null) return null;
    const oldStart = Number(m[1]);
    const oldCount = m[2] === undefined ? 1 : Number(m[2]);
    const newStart = Number(m[3]);
    const newCount = m[4] === undefined ? 1 : Number(m[4]);
    i += 1;
    const lines: PatchLine[] = [];
    let o = oldStart;
    let n = newStart;
    let seenOld = 0;
    let seenNew = 0;
    while (i < raw.length && (seenOld < oldCount || seenNew < newCount || (raw[i] ?? "").startsWith("\\"))) {
      const line = raw[i] ?? "";
      if (line.startsWith("\\")) {
        const last = lines.pop();
        if (last === undefined) return null;
        lines.push({ ...last, noEol: true });
        i += 1;
        continue;
      }
      const op = line[0];
      const body = line.slice(1);
      if (op === " " || (op === undefined && line === "")) {
        lines.push({ op: " ", text: body, old: o, new: n, noEol: false });
        o += 1;
        n += 1;
        seenOld += 1;
        seenNew += 1;
      } else if (op === "-") {
        lines.push({ op: "-", text: body, old: o, new: null, noEol: false });
        o += 1;
        seenOld += 1;
      } else if (op === "+") {
        lines.push({ op: "+", text: body, old: null, new: n, noEol: false });
        n += 1;
        seenNew += 1;
      } else return null;
      i += 1;
    }
    if (seenOld !== oldCount || seenNew !== newCount) return null;
    hunks.push({ oldStart, oldCount, newStart, newCount, section: m[5] ?? "", lines });
  }
  return { header, hunks };
};

/** Every changed line of hunk `index` as a selection. */
export const hunkSelection = (patch: ParsedPatch, index: number): LineSelection => {
  const hunk = patch.hunks[index];
  const old: number[] = [];
  const nw: number[] = [];
  for (const l of hunk?.lines ?? []) {
    if (l.op === "-" && l.old !== null) old.push(l.old);
    else if (l.op === "+" && l.new !== null) nw.push(l.new);
  }
  return { old, new: nw };
};

/** How many changed lines a selection names. */
export const selectionSize = (s: LineSelection): number => s.old.length + s.new.length;

/** One side of a rendered line, as `@pierre/diffs` names it. */
export type RenderedSide = "deletions" | "additions";

/**
 * The changed lines between two ends of a rendered (unified) selection, both ends included. An
 * end is a line number on its side: `deletions` → old-side number, `additions` → new-side number.
 * A context line matches either side.
 */
export const selectionBetween = (
  patch: ParsedPatch,
  start: { readonly line: number; readonly side: RenderedSide },
  end: { readonly line: number; readonly side: RenderedSide },
): LineSelection => {
  const rows = patch.hunks.flatMap((h) => h.lines);
  const at = (p: { readonly line: number; readonly side: RenderedSide }) =>
    rows.findIndex((r) => (p.side === "deletions" ? r.old === p.line && r.op !== "+" : r.new === p.line && r.op !== "-"));
  let a = at(start);
  let b = at(end);
  if (a === -1 || b === -1) return { old: [], new: [] };
  if (a > b) [a, b] = [b, a];
  const old: number[] = [];
  const nw: number[] = [];
  for (const r of rows.slice(a, b + 1)) {
    if (r.op === "-" && r.old !== null) old.push(r.old);
    else if (r.op === "+" && r.new !== null) nw.push(r.new);
  }
  return { old, new: nw };
};
