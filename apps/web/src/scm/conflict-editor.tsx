import type { ScmConflictSides, ScmResolution } from "@aftermath/contracts";
import { useEffect, useMemo, useState } from "react";
import { XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { fileIconOf } from "./file-icon";
import { type ConflictChoice, conflictCount, conflictSideLabels, hasMarkers, parseConflicts, resolveSegments } from "./scm-part2-view";

/*
 * Git panel part 2 §S8: the merge editor, loaded only when a conflict is opened. Each conflict
 * region shows ours and theirs with Ours / Theirs / Both; the result below is exactly what will
 * be saved and stays editable. Whole-file Take ours / Take theirs skip the editor.
 * (A CodeMirror merge view can replace the regions later behind the same `onResolve`.)
 */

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
    <div data-testid="scm-conflict-editor" data-path={sides.path} className="flex flex-col gap-3 p-3">
      <div className="flex items-center gap-2">
        <Icon icon={fileIconOf(sides.path)} className="text-text-muted" />
        <span className="min-w-0 flex-1 truncate font-mono text-ui-base text-text">{sides.path}</span>
        <Button type="button" size="xs" variant="secondary" data-testid="scm-conflict-ours" disabled={readOnly} onClick={() => onResolve({ kind: "ours" })}>
          {labels.takeOurs}
        </Button>
        <Button type="button" size="xs" variant="secondary" data-testid="scm-conflict-theirs" disabled={readOnly} onClick={() => onResolve({ kind: "theirs" })}>
          {labels.takeTheirs}
        </Button>
        <Button type="button" size="icon-xs" variant="ghost" aria-label="Close the merge editor" onClick={onClose}>
          <Icon icon={XIcon} size="sm" />
        </Button>
      </div>
      {!textual ? (
        <div className="text-ui-sm text-text-muted">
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
              <Card key={i} data-testid="scm-conflict-region" data-index={index} className="overflow-hidden">
                <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-ui-sm text-text-muted">
                  <span className="flex-1 font-medium text-text">Conflict {index + 1}</span>
                  <SegmentedControl
                    aria-label={`Conflict ${index + 1}: keep`}
                    value={choice ?? ""}
                    onValueChange={(v) => choose(index, v as ConflictChoice)}
                  >
                    {(["ours", "theirs", "both"] as const).map((c) => (
                      <SegmentedControlItem
                        key={c}
                        value={c}
                        data-testid={`scm-region-${c}`}
                        disabled={readOnly}
                        // Nothing picked yet: the first option is the group's tab stop.
                        {...(choice === null && c === "ours" ? { tabIndex: 0 } : {})}
                      >
                        {c === "ours" ? labels.ours : c === "theirs" ? labels.theirs : "Both"}
                      </SegmentedControlItem>
                    ))}
                  </SegmentedControl>
                </div>
                <div className="grid grid-cols-2 gap-px bg-border font-mono text-ui-xs">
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
              </Card>
            );
          })}
          <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-text">
            Result{edited ? " (edited)" : ""}
            <Textarea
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
              className="field-sizing-fixed resize-y bg-surface font-mono text-ui-sm text-text"
            />
          </label>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              data-testid="scm-conflict-save"
              disabled={readOnly || markers}
              title={markers ? "Pick a side for every conflict (or edit the markers out) first" : undefined}
              onClick={() => onResolve({ kind: "content", content: result })}
            >
              Save and mark resolved
            </Button>
            {markers ? <span className="text-ui-sm text-status-warning">Conflict markers remain</span> : null}
          </div>
        </>
      )}
    </div>
  );
}
