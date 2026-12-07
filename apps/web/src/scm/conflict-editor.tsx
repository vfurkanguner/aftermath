import type { ScmConflictSides, ScmResolution } from "@aftermath/contracts";
import { useEffect, useMemo, useState } from "react";
import { type ConflictChoice, conflictCount, conflictSideLabels, hasMarkers, parseConflicts, resolveSegments } from "./scm-part2-view";

/*
 * Git panel part 2 §S8: the merge editor, loaded only when a conflict is opened. Each conflict
 * region shows ours and theirs with Ours / Theirs / Both; the result below is exactly what will
 * be saved and stays editable. Whole-file Take ours / Take theirs skip the editor.
 * (A CodeMirror merge view can replace the regions later behind the same `onResolve`.)
 */

const BTN =
  "h-6 shrink-0 rounded border border-border px-2 text-[12px] text-text hover:bg-surface-2 disabled:cursor-default disabled:opacity-50";
const PICK = "h-5 rounded px-1.5 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text aria-pressed:bg-surface-2 aria-pressed:text-text";

export default function ConflictEditor({
  sides,
  operation,
  readOnly,
  onResolve,
  onClose,
}: {
  sides: ScmConflictSides;
  /** merge, rebase, cherry-pick, revert: a rebase names its sides the other way round. */
  operation: string | null;
  readOnly: boolean;
  onResolve: (resolution: ScmResolution) => void;
  onClose: () => void;
}) {
  const segments = useMemo(() => parseConflicts(sides.working ?? ""), [sides.working]);
  const regions = conflictCount(segments);
  const [choices, setChoices] = useState<ReadonlyArray<ConflictChoice | null>>(() => Array.from({ length: regions }, () => null));
  const [result, setResult] = useState(() => sides.working ?? "");
  const [edited, setEdited] = useState(false);
  useEffect(() => {
    setChoices(Array.from({ length: regions }, () => null));
    setResult(sides.working ?? "");
    setEdited(false);
  }, [sides, regions]);

  const choose = (i: number, c: ConflictChoice) => {
    const next = choices.map((old, k) => (k === i ? c : old));
    setChoices(next);
    // A hand edit wins: picking a region then starts over from the regions.
    setResult(resolveSegments(segments, next));
    setEdited(false);
  };

  const labels = conflictSideLabels(operation);
  const markers = hasMarkers(result);
  const textual = !sides.binary && !sides.tooLarge && sides.working !== null;
  let k = -1;

  return (
    <div data-testid="scm-conflict-editor" data-path={sides.path} className="flex flex-col gap-2 border-t border-border px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{sides.path}</span>
        <button type="button" data-testid="scm-conflict-ours" className={BTN} disabled={readOnly} onClick={() => onResolve({ kind: "ours" })}>
          {labels.takeOurs}
        </button>
        <button type="button" data-testid="scm-conflict-theirs" className={BTN} disabled={readOnly} onClick={() => onResolve({ kind: "theirs" })}>
          {labels.takeTheirs}
        </button>
        <button type="button" className={BTN} onClick={onClose}>
          Close
        </button>
      </div>
      {!textual ? (
        <div className="text-[12px] text-text-muted">
          {sides.binary ? "Binary file: take one side." : sides.tooLarge ? "Too large to edit here: take one side." : "The file is not on disk: take one side."}
        </div>
      ) : (
        <>
          {segments.map((s, i) => {
            if (s.kind === "text") return null;
            k += 1;
            const index = k;
            const choice = choices[index] ?? null;
            return (
              <div key={i} data-testid="scm-conflict-region" data-index={index} className="flex flex-col gap-1 rounded border border-border">
                <div className="flex items-center gap-1 border-b border-border px-2 py-0.5 text-[11px] text-text-muted">
                  <span className="flex-1">Conflict {index + 1}</span>
                  {(["ours", "theirs", "both"] as const).map((c) => (
                    <button
                      key={c}
                      type="button"
                      data-testid={`scm-region-${c}`}
                      aria-pressed={choice === c}
                      className={PICK}
                      disabled={readOnly}
                      onClick={() => choose(index, c)}
                    >
                      {c === "ours" ? labels.ours : c === "theirs" ? labels.theirs : "Both"}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-px bg-border font-mono text-[11px]">
                  <pre className="overflow-auto whitespace-pre bg-bg px-2 py-1">
                    <span className="text-text-muted">{labels.ours.toLowerCase()} {s.oursLabel}</span>
                    {"\n"}
                    {s.ours.join("\n")}
                  </pre>
                  <pre className="overflow-auto whitespace-pre bg-bg px-2 py-1">
                    <span className="text-text-muted">{labels.theirs.toLowerCase()} {s.theirsLabel}</span>
                    {"\n"}
                    {s.theirs.join("\n")}
                  </pre>
                </div>
              </div>
            );
          })}
          <label className="flex flex-col gap-1 text-[11px] text-text-muted">
            Result{edited ? " (edited)" : ""}
            <textarea
              data-testid="scm-conflict-result"
              aria-label="Merged result"
              value={result}
              spellCheck={false}
              rows={Math.min(24, Math.max(6, result.split("\n").length + 1))}
              disabled={readOnly}
              onChange={(e) => {
                setResult(e.target.value);
                setEdited(true);
              }}
              className="resize-y rounded border border-border bg-surface px-2 py-1 font-mono text-[12px] text-text"
            />
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="scm-conflict-save"
              className={BTN}
              disabled={readOnly || markers}
              title={markers ? "Pick a side for every conflict (or edit the markers out) first" : undefined}
              onClick={() => onResolve({ kind: "content", content: result })}
            >
              Save and mark resolved
            </button>
            {markers ? <span className="text-[11px] text-warn">Conflict markers remain</span> : null}
          </div>
        </>
      )}
    </div>
  );
}
