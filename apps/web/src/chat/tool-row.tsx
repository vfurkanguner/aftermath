import { type ReactNode, useState } from "react";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { STEP_DETAILS_CLASS, type StepMarkState, StepTrigger } from "./step-row";
import { type BatchKind, batchText, stepState, stepText, stepTime, stringField, type ToolPart } from "./steps";
import { ToolDetails } from "./tool-details";
import { toolSummary } from "./tool-summary";

export type { ToolPart } from "./steps";

/** A call without a result once its turn ended was cut off, not running. */
const markOf = (part: ToolPart, turnOpen: boolean): StepMarkState => {
  const state = stepState(part);
  return state === "running" && !turnOpen ? "stopped" : state;
};

const STOPPED = "Stopped";

/**
 * Rows the owner opened, by tool call: a row that moves into a batch, or behind the turn's fold,
 * remounts and stays open. Closing a row forgets it; rows left open stay for the session (one id
 * each, never pruned).
 */
const openRows = new Set<string>();

const useOpenRow = (id: string, byDefault = false): readonly [boolean, (next: boolean) => void] => {
  const [open, setOpen] = useState(() => openRows.has(id) || byDefault);
  return [
    open,
    (next) => {
      if (next) openRows.add(id);
      else openRows.delete(id);
      setOpen(next);
    },
  ];
};

export function ToolRow({ part, turnOpen = true }: { part: ToolPart; turnOpen?: boolean }) {
  const [open, setOpen] = useOpenRow(part.toolCallId);
  const mark = markOf(part, turnOpen);
  // The exact command (or the whole path) is one hover away, and the first line of the details.
  const raw = part.name === "Bash" ? stringField(part, "command") : undefined;
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid="tool-row" data-state={stepState(part)} className="not-prose w-full min-w-0">
      <StepTrigger
        state={mark}
        words={<span className="min-w-0 truncate">{stepText(part, mark === "stopped" ? "running" : stepState(part))}</span>}
        time={mark === "stopped" ? STOPPED : stepTime([part])}
        title={raw ?? toolSummary(part.name, part.input, mark === "done")}
      />
      <CollapsibleContent>
        <div className={STEP_DETAILS_CLASS}>
          <ToolDetails part={part} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A short run stays open: folding three lines into one hides more than it saves. */
const OPEN_BATCH_MAX = 3;

/** Calls of one kind in a row, as one step that opens to each of them ("Read 4 files", "Ran 3 commands"). */
export function BatchRow({ kind, parts, turnOpen }: { kind: BatchKind; parts: readonly ToolPart[]; turnOpen: boolean }) {
  const [open, setOpen] = useOpenRow(`batch:${parts[0]!.toolCallId}`, kind === "command" && parts.length <= OPEN_BATCH_MAX);
  const running = parts.some((p) => p.output === null);
  const failed = parts.filter((p) => p.output !== null && p.isError).length;
  const mark: StepMarkState = running ? (turnOpen ? "running" : "stopped") : failed > 0 ? "error" : "done";
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid={kind === "command" ? "command-group" : "step-batch"} data-kind={kind} className="not-prose w-full min-w-0">
      <StepTrigger state={mark} words={<span className="min-w-0 truncate">{batchText(kind, parts)}</span>} time={mark === "stopped" ? STOPPED : stepTime(parts)}>
        {failed > 0 ? <span className="shrink-0 text-danger">· {failed} failed</span> : null}
      </StepTrigger>
      <CollapsibleContent className="ml-7">
        {parts.map((p) => (
          <ToolRow key={p.toolCallId} part={p} turnOpen={turnOpen} />
        ))}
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
  // Until the owner toggles it: open while it runs, closed once it is done. Their choice wins.
  const [chosen, setChosen] = useState<boolean | undefined>(() => subagentOpen.get(part.toolCallId));
  const open = chosen ?? state === "running";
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
    <Collapsible open={open} onOpenChange={onOpenChange} data-testid="subagent-group" data-run-state={state} className="not-prose w-full min-w-0">
      <StepTrigger
        data-testid="subagent-toggle"
        state={state}
        words={
          <span data-testid="subagent-title" className="min-w-0 truncate" title={description}>
            {description}
          </span>
        }
      >
        <span data-testid="subagent-status" className="shrink-0 text-ui-sm text-text-muted">
          {status}
        </span>
      </StepTrigger>
      <CollapsibleContent>
        <div className="ml-7 flex flex-col gap-1 pb-3">
          {prompt === undefined ? null : (
            <details data-testid="subagent-prompt" className="text-ui-sm text-text-muted">
              <summary className="flex min-h-6 w-fit cursor-pointer items-center outline-none select-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring">Instructions</summary>
              <p className="mt-1.5 whitespace-pre-wrap break-words">{prompt}</p>
            </details>
          )}
          {children}
          {state === "running" || state === "stopped" || report === null ? null : (
            <div data-testid="subagent-report" className="flex flex-col gap-1 pt-1">
              <span className="text-ui-xs font-semibold text-text-muted">{state === "error" ? "Error" : "Report"}</span>
              {report}
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
