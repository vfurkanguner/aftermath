import { type DiffFile, hunkSelection, type LineSelection, parsePatch, selectionSize } from "@aftermath/contracts";
import { useEffect, useMemo, useState } from "react";
import { FileDiffBody, rendersDiff } from "@/review/file-diff";
import { linesLabel, linesOfRange, type RenderedRange } from "./scm-part2-view";

/*
 * Git panel part 2 §S4: the selected file's diff with hunk and line actions. Drag in the diff to
 * pick lines (`@pierre/diffs`' selection); the bar above it acts on the picked lines, and each
 * hunk has its own Stage / Unstage / Discard. Every action carries the patch's hash, so a file
 * that changed on disk meanwhile is refused instead of half-applied.
 */

export type SelectionAction = "stage" | "unstage" | "discard";

const ROW_BTN = "h-5 rounded px-1.5 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text disabled:opacity-50";

export function ScmDiffView({
  file,
  side,
  untracked,
  readOnly,
  onAction,
}: {
  file: DiffFile;
  side: "staged" | "unstaged";
  untracked: boolean;
  readOnly: boolean;
  onAction: (action: SelectionAction, selection: LineSelection, what: string) => void;
}) {
  const parsed = useMemo(() => (file.kind === "text" && file.patch !== null ? parsePatch(file.patch) : null), [file]);
  const [range, setRange] = useState<RenderedRange | null>(null);
  // A new patch (refresh, another file) drops the old selection: its line numbers may mean other lines now.
  useEffect(() => setRange(null), [file.patch]);
  const picked = parsed !== null && range !== null ? linesOfRange(parsed, range) : null;
  const pickedCount = picked === null ? 0 : selectionSize(picked);
  const selectable = parsed !== null && parsed.hunks.length > 0 && rendersDiff(file);
  const actions: ReadonlyArray<SelectionAction> = side === "staged" ? ["unstage"] : untracked ? ["stage"] : ["stage", "discard"];
  const label = (a: SelectionAction) => (a === "stage" ? "Stage" : a === "unstage" ? "Unstage" : "Discard");
  const selection = useMemo(
    () => (selectable ? { selected: range, onSelect: (r: RenderedRange | null) => setRange(r) } : undefined),
    [selectable, range],
  );

  return (
    <div data-testid="scm-diff-view">
      {selectable ? (
        <div className="flex flex-col gap-0.5 border-b border-border px-3 py-1">
          <div data-testid="scm-lines-bar" className="flex items-center gap-1 text-[11px] text-text-muted">
            {pickedCount > 0 && picked !== null ? (
              <>
                <span data-testid="scm-lines-count">{linesLabel(picked)} selected</span>
                {actions.map((a) => (
                  <button
                    key={a}
                    type="button"
                    data-testid={`scm-lines-${a}`}
                    className={ROW_BTN}
                    disabled={readOnly}
                    onClick={() => {
                      onAction(a, picked, linesLabel(picked));
                      setRange(null);
                    }}
                  >
                    {label(a)} lines
                  </button>
                ))}
                <button type="button" className={ROW_BTN} onClick={() => setRange(null)}>
                  Clear
                </button>
              </>
            ) : (
              <span>Drag across lines in the diff to pick them.</span>
            )}
          </div>
          {parsed.hunks.map((h, i) => (
            <div key={`${h.oldStart}:${h.newStart}`} data-testid="scm-hunk" data-index={i} className="flex items-center gap-1 text-[11px]">
              <span className="min-w-0 truncate font-mono text-text-muted">
                @@ -{h.oldStart},{h.oldCount} +{h.newStart},{h.newCount} @@{h.section}
              </span>
              <span className="ml-auto flex shrink-0 gap-0.5">
                {actions.map((a) => (
                  <button
                    key={a}
                    type="button"
                    data-testid={`scm-hunk-${a}`}
                    className={ROW_BTN}
                    disabled={readOnly}
                    onClick={() => onAction(a, hunkSelection(parsed, i), "hunk")}
                  >
                    {label(a)} hunk
                  </button>
                ))}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      <FileDiffBody file={file} diffStyle="unified" {...(selection === undefined ? {} : { selection })} />
    </div>
  );
}
