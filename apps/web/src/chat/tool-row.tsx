import { memo, type ReactNode, useContext, useRef, useState } from "react";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { useArrival } from "@/motion/arrivals";
import { LiveTime } from "./live-time";
import { batchLine, failurePeek, nestedLine, plainLine, stepLine, stepTitle } from "./step-line";
import { DenseSteps, PlainSteps, STEP_DETAILS_CLASS, type StepMarkState, useStepIndent, StepTrigger, StepWordsLine, WorkGlyph } from "./step-row";
import { type BatchKind, stepState, stepTime, stringField, type ToolPart } from "./steps";
import { ToolDetails } from "./tool-details";

export type { ToolPart } from "./steps";

/** A call without a result once its turn ended was cut off, not running. */
const markOf = (part: ToolPart, turnOpen: boolean): StepMarkState => {
  const state = stepState(part);
  return state === "running" && !turnOpen ? "stopped" : state;
};

const STOPPED = "Stopped";

/**
 * Rows the owner opened or closed, by tool call: a row that moves into a batch, or behind the
 * turn's fold, remounts and keeps the choice. Kept for the session (one id each, never pruned).
 */
const rowChoice = new Map<string, boolean>();

const useRowChoice = (id: string): readonly [boolean | undefined, (next: boolean) => void] => {
  const [chosen, setChosen] = useState(() => rowChoice.get(id));
  return [
    chosen,
    (next) => {
      rowChoice.set(id, next);
      setChosen(next);
    },
  ];
};

/** What went wrong, in its first lines; the whole call is one click further. */
function FailurePeek({ output, onMore }: { output: string; onMore: () => void }) {
  const { lines, more } = failurePeek(output);
  return (
    <div data-testid="step-failure" className="flex min-w-0 flex-col items-start pb-1.5 font-mono text-ui-sm leading-5 text-text-muted">
      {lines.map((line, i) => (
        <span key={i} className={cn("max-w-full truncate whitespace-pre", i === 0 && "text-text")}>
          {line}
        </span>
      ))}
      <button type="button" className="rounded-sm font-sans outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring" onClick={onMore}>
        {more === 0 ? "Show details" : `Show ${more} more ${more === 1 ? "line" : "lines"}`}
      </button>
    </div>
  );
}

/** One call. `within`: a row of its batch, which already shows the kind of work. Memoised: a turn draws again on every streamed word. */
export const ToolRow = memo(function ToolRow({ part, turnOpen = true, within }: { part: ToolPart; turnOpen?: boolean; within?: BatchKind }) {
  const [chosen, setChosen] = useRowChoice(part.toolCallId);
  const plain = useContext(PlainSteps);
  const mark = markOf(part, turnOpen);
  // A failure shows itself, until the owner opens all of it or puts it away.
  const peek = !plain && chosen === undefined && mark === "error" && part.output !== null && part.output.trim() !== "";
  const state = mark === "stopped" ? "running" : stepState(part);
  const row = useRef<HTMLDivElement>(null);
  const glyph = useRef<HTMLSpanElement>(null);
  useArrival(part.toolCallId, row, glyph);
  const indent = useStepIndent();
  const { icon, ...words } = plain ? { ...plainLine(part, state), ...(mark === "stopped" ? { detail: "stopped" } : {}), icon: "minus" as const } : within === undefined ? stepLine(part, state) : { ...nestedLine(within, part, state), icon: "close" as const };
  return (
    <Collapsible ref={row} open={chosen ?? peek} onOpenChange={setChosen} data-rail="step" data-testid="tool-row" data-state={stepState(part)} className="not-prose flex w-full min-w-0 flex-col">
      <StepTrigger
        // In a batch only what is not simply done has a mark.
        glyph={within !== undefined && mark === "done" ? undefined : <WorkGlyph ref={glyph} icon={within !== undefined ? "minus" : icon} state={mark} bare={within !== undefined} />}
        className={within === undefined ? undefined : "h-8 text-ui-base"}
        words={<StepWordsLine {...words} small={within === "read" || within === "edit"} />}
        time={mark === "stopped" ? STOPPED : mark === "running" ? <LiveTime id={`step:${part.toolCallId}`} from={part.at} /> : stepTime([part])}
        // The exact command (or the whole path) is one hover away, and the first line of the details.
        title={stepTitle(part, mark === "done")}
      />
      <CollapsibleContent className={plain ? "px-4 pt-1.5" : within === undefined ? indent : undefined}>
        {peek ? (
          <FailurePeek
            output={part.output!}
            onMore={() => {
              setChosen(true);
              // The button goes with the peek: the keyboard stays on this row.
              row.current?.querySelector("button")?.focus();
            }}
          />
        ) : (
          <div className={STEP_DETAILS_CLASS}>
            <ToolDetails part={part} />
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
});

/** Calls of one kind in a row, as one step that opens to each of them ("Read 4 files", "Ran 3 commands"). */
export function BatchRow({ kind, parts, turnOpen }: { kind: BatchKind; parts: readonly ToolPart[]; turnOpen: boolean }) {
  const id = parts[0]!.toolCallId;
  const [chosen, setChosen] = useRowChoice(`batch:${id}`);
  const plain = useContext(PlainSteps);
  const running = parts.some((p) => p.output === null);
  const failed = parts.filter((p) => p.output !== null && p.isError).length;
  const mark: StepMarkState = running ? (turnOpen ? "running" : "stopped") : failed > 0 ? "error" : "done";
  const row = useRef<HTMLDivElement>(null);
  const glyph = useRef<HTMLSpanElement>(null);
  useArrival(id, row, glyph);
  const indent = useStepIndent();
  const { icon, ...line } = batchLine(kind, parts);
  // A call the owner is reading stays in view when the next one joins it.
  const open = chosen ?? ((!plain && failed > 0) || parts.some((p) => rowChoice.get(p.toolCallId) === true));
  // Open, its rows name what it is about.
  const words =
    plain && mark === "stopped" ? { ...line, detail: "stopped" } : failed > 0 ? { ...line, detail: `${failed} failed` } : open || plain ? { ...line, detail: undefined } : line;
  return (
    <Collapsible
      ref={row}
      open={open}
      onOpenChange={setChosen}
      data-testid={kind === "command" ? "command-group" : "step-batch"}
      data-kind={kind}
      data-rail="step"
      className="not-prose flex w-full min-w-0 flex-col"
    >
      <StepTrigger
        glyph={<WorkGlyph ref={glyph} icon={icon} state={mark} />}
        words={<StepWordsLine {...words} />}
        time={mark === "stopped" ? STOPPED : stepTime(parts)}
      />
      <CollapsibleContent className={cn(plain ? "px-4" : indent, "pb-1.5")}>
        <PlainSteps.Provider value={false}>
          {parts.map((p) => (
            <ToolRow key={p.toolCallId} part={p} turnOpen={turnOpen} within={kind} />
          ))}
        </PlainSteps.Provider>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Subagent groups the owner opened or closed, by tool call (a remount keeps the choice). */
const subagentOpen = new Map<string, boolean>();

/**
 * One subagent (Claude's `Agent` call): what it was asked to do, its own steps (`children`, drawn
 * by the turn) and, once done, its report (`report`). Open while it runs, so its progress shows;
 * a finished one starts closed unless the owner opened it.
 */
export function SubagentGroup({
  part,
  steps,
  turnOpen,
  children,
  report,
}: {
  part: ToolPart;
  steps: number;
  /** The turn still runs: a call with no result yet is working; after the turn, it was stopped. */
  turnOpen: boolean;
  children: ReactNode;
  report: ReactNode;
}) {
  const state = markOf(part, turnOpen);
  const indent = useStepIndent();
  // Until the owner toggles it: open while it runs, closed once it is done. Their choice wins.
  const plain = useContext(PlainSteps);
  const [chosen, setChosen] = useState<boolean | undefined>(() => subagentOpen.get(part.toolCallId));
  const open = chosen ?? (state === "running" && !plain);
  const onOpenChange = (next: boolean): void => {
    subagentOpen.set(part.toolCallId, next);
    setChosen(next);
  };
  const description = stringField(part, "description") ?? "Subagent";
  const prompt = stringField(part, "prompt");
  const stepsLabel = `${steps} ${steps === 1 ? "step" : "steps"}`;
  const status =
    state === "running" ? (steps === 0 ? "Starting…" : `Working · ${stepsLabel}`) : state === "error" ? `Failed · ${stepsLabel}` : state === "stopped" ? `Stopped · ${stepsLabel}` : `Done · ${stepsLabel}`;
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} data-rail="step" data-testid="subagent-group" data-run-state={state} className="not-prose flex w-full min-w-0 flex-col">
      <StepTrigger
        data-testid="subagent-toggle"
        glyph={<WorkGlyph icon="agent" state={state} />}
        words={
          <>
            <span data-testid="subagent-title" className="min-w-0 truncate" title={description}>
              {description}
            </span>
            <span data-testid="subagent-status" className="shrink-0 text-ui-sm text-text-muted">
              {status}
            </span>
          </>
        }
      />
      <CollapsibleContent>
        <PlainSteps.Provider value={false}>
        <div className={cn(plain ? "px-4" : indent, "flex flex-col gap-1 pb-3")}>
          {prompt === undefined ? null : (
            <details data-testid="subagent-prompt" className="text-ui-sm text-text-muted">
              <summary className="flex min-h-6 w-fit cursor-pointer items-center outline-none select-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring">Instructions</summary>
              <p className="mt-1.5 whitespace-pre-wrap break-words">{prompt}</p>
            </details>
          )}
          <DenseSteps.Provider value={true}>
            <div data-dense="" className="am-rail flex min-w-0 flex-col">{children}</div>
          </DenseSteps.Provider>
          {state === "running" || state === "stopped" || report === null ? null : (
            <div data-testid="subagent-report" className="flex flex-col gap-1 pt-1">
              <span className="text-ui-xs font-semibold text-text-muted">{state === "error" ? "Error" : "Report"}</span>
              {report}
            </div>
          )}
        </div>
        </PlainSteps.Provider>
      </CollapsibleContent>
    </Collapsible>
  );
}
