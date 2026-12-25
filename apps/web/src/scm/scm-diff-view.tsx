import { type DiffFile, hunkSelection, type LineSelection, parsePatch, selectionSize } from "@aftermath/contracts";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { type DiffStyle, FileDiffBody, rendersDiff } from "@/review/file-diff";
import { linesLabel, linesOfRange, type RenderedRange } from "./scm-part2-view";

/*
 * Git panel part 2 §S4: the selected file's diff with hunk and line actions. Drag in the diff to
 * pick lines (`@pierre/diffs`' selection); the bar above it acts on the picked lines, and each
 * hunk has its own Stage / Unstage / Discard. Every action carries the patch's hash, so a file
 * that changed on disk meanwhile is refused instead of half-applied.
 */

export type SelectionAction = "stage" | "unstage" | "discard";

export function ScmDiffView({
  file,
  side,
  untracked,
  readOnly,
  onAction,
  diffStyle = "unified",
  parts = false,
}: {
  /** Shows each hunk with its own actions ("Pick parts of the file"). */
  parts?: boolean;
  /** UI v3: the Git page's Unified / Split switch. */
  diffStyle?: DiffStyle;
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
  /** The same icons as the file rows' actions. */
  const icon = (a: SelectionAction): IconName => (a === "stage" ? "add" : a === "unstage" ? "minus" : "discard");
  const selection = useMemo(
    () => (selectable ? { selected: range, onSelect: (r: RenderedRange | null) => setRange(r) } : undefined),
    [selectable, range],
  );

  return (
    // The diff's scroller takes keyboard focus: a ring on it, as in the Changes tab and the review pane.
    <div
      data-testid="scm-diff-view"
      className="[&_diffs-container:focus-within]:outline-2 [&_diffs-container:focus-within]:-outline-offset-2 [&_diffs-container:focus-within]:outline-text"
    >
      {selectable && (parts || pickedCount > 0) ? (
        // UI 11: the lines bar and each hunk on even 28 px rows, 12 px from the edges, actions at the end.
        <div className="flex flex-col gap-1 border-b border-sidebar-line px-3 py-2">
          {/* Shown once lines are picked (drag across the diff); the hunks' own actions are below. */}
          {pickedCount > 0 && picked !== null ? (
          <div data-testid="scm-lines-bar" className="flex h-7 items-center gap-1 text-ui-sm text-text-muted">
              <>
                <span data-testid="scm-lines-count" className="mr-auto">
                  {linesLabel(picked)} selected
                </span>
                {actions.map((a) => (
                  <Button
                    key={a}
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid={`scm-lines-${a}`}
                    disabled={readOnly}
                    onClick={() => {
                      onAction(a, picked, linesLabel(picked));
                      setRange(null);
                    }}
                  >
                    <Icon name={icon(a)} size="sm" />
                    {label(a)} lines
                  </Button>
                ))}
                <Button type="button" variant="ghost" size="xs" onClick={() => setRange(null)}>
                  Clear
                </Button>
              </>
          </div>
          ) : null}
          {(parts ? parsed.hunks : []).map((h, i) => (
            <div key={`${h.oldStart}:${h.newStart}`} data-testid="scm-hunk" data-index={i} className="flex h-7 items-center gap-2 text-ui-sm">
              <span
                className="min-w-0 flex-1 truncate font-mono text-text-muted"
                title={`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@${h.section}`}
              >
                <span className="text-hue-blue">
                  @@ -{h.oldStart},{h.oldCount} +{h.newStart},{h.newCount} @@
                </span>
                {h.section}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {actions.map((a) => (
                  <Button
                    key={a}
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid={`scm-hunk-${a}`}
                    disabled={readOnly}
                    onClick={() => onAction(a, hunkSelection(parsed, i), "hunk")}
                  >
                    <Icon name={icon(a)} size="sm" />
                    {label(a)} hunk
                  </Button>
                ))}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      <FileDiffBody file={file} diffStyle={diffStyle} signs {...(selection === undefined ? {} : { selection })} />
    </div>
  );
}
