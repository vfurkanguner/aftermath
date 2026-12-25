import { type EditorState, type Extension, RangeSet, StateEffect, StateField } from "@codemirror/state";
import { gutter, GutterMarker } from "@codemirror/view";

/*
 * The bar beside the lines that are not in the last commit: green for a new line, amber for a
 * rewritten one, a red notch where lines were taken out. The lines come from the file's diff
 * (`changedLinesOf`), and move with the text as it is typed; a line typed on gets its bar at once.
 */

export type LineChange = "added" | "modified" | "deleted";
export interface ChangedLine {
  /** 1-based, in the file as it is on disk now. */
  readonly line: number;
  readonly change: LineChange;
}

/** The lines a one-file unified diff changed. A removal alone marks the line that took its place. */
export const changedLinesOf = (patch: string): ChangedLine[] => {
  const out = new Map<number, LineChange>();
  let line = 0;
  let left = 0;
  let removed = 0;
  let added = 0;
  const endOfRun = () => {
    for (let i = 0; i < added; i++) out.set(line - added + i, i < removed ? "modified" : "added");
    if (added === 0 && removed > 0) out.set(Math.max(1, line), "deleted");
    removed = 0;
    added = 0;
  };
  for (const text of patch.split("\n")) {
    const head = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (head !== null) {
      endOfRun();
      const count = Number(head[3] ?? 1);
      // An empty side names the line before it.
      line = Number(head[2]) + (count === 0 ? 1 : 0);
      left = count + Number(head[1] ?? 1);
    } else if (left > 0) {
      if (text.startsWith("+")) {
        line += 1;
        added += 1;
        left -= 1;
      } else if (text.startsWith("-")) {
        removed += 1;
        left -= 1;
      } else if (!text.startsWith("\\")) {
        endOfRun();
        line += 1;
        left -= 2;
      }
    }
  }
  endOfRun();
  return [...out].map(([l, change]) => ({ line: l, change })).sort((a, b) => a.line - b.line);
};

class Bar extends GutterMarker {
  constructor(readonly change: LineChange) {
    super();
  }
  override eq(other: Bar): boolean {
    return other.change === this.change;
  }
  override toDOM(): Node {
    const el = document.createElement("span");
    el.className = "cm-changedLine";
    el.dataset["change"] = this.change;
    return el;
  }
}
const BARS: Readonly<Record<LineChange, Bar>> = { added: new Bar("added"), modified: new Bar("modified"), deleted: new Bar("deleted") };

export const setChangedLines = StateEffect.define<ReadonlyArray<ChangedLine>>();

const barsOf = (state: EditorState, lines: ReadonlyArray<ChangedLine>): RangeSet<Bar> =>
  RangeSet.of(
    lines.filter((l) => l.line <= state.doc.lines).map((l) => BARS[l.change].range(state.doc.line(l.line).from)),
    true,
  );

const field = StateField.define<RangeSet<Bar>>({
  create: () => RangeSet.empty,
  update: (bars, tr) => {
    let next = bars;
    if (tr.docChanged) {
      // What was typed on since: those lines differ from the commit whatever the diff said.
      const typed = new Map<number, Bar>();
      tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
        const last = tr.newDoc.lineAt(toB).number;
        for (let n = tr.newDoc.lineAt(fromB).number; n <= last; n++) typed.set(tr.newDoc.line(n).from, BARS.modified);
      });
      const kept: Array<{ at: number; bar: Bar }> = [];
      bars.between(0, tr.startState.doc.length, (at, _to, bar) => {
        const moved = tr.newDoc.lineAt(tr.changes.mapPos(at)).from;
        if (!typed.has(moved)) kept.push({ at: moved, bar });
        else if (bar.change === "added") typed.set(moved, bar);
      });
      const all = new Map([...kept.map((k) => [k.at, k.bar] as const), ...typed]);
      next = RangeSet.of([...all].map(([at, bar]) => bar.range(at)), true);
    }
    for (const e of tr.effects) if (e.is(setChangedLines)) next = barsOf(tr.state, e.value);
    return next;
  },
});

export const changedLines = (): Extension => [field, gutter({ class: "cm-changedLines", markers: (view) => view.state.field(field) })];
