import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "@/components/ai-elements/tool";
import type { PartView } from "@/data/thread-view";
import { Spinner } from "@/components/ui/spinner";
import { type ReactNode, useState } from "react";
import { toolSummary } from "./tool-summary";
import { Icon } from "@/components/ui/icon";
import { StepMark } from "@/components/ui/step-mark";
import { STEP_STATE_TONE, type StepState, toolIcon } from "./tool-step";

export type ToolPart = Extract<PartView, { kind: "tool" }>;
type RowState = "running" | "done" | "error";

const rowState = (part: ToolPart): RowState => {
  if (part.output === null) return "running";
  return part.isError ? "error" : "done";
};

const stringField = (part: ToolPart, key: string): string | undefined => {
  if (typeof part.input !== "object" || part.input === null) return undefined;
  const value = (part.input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

/** A Bash call's command line, drawn after a `$` prompt; undefined for any other tool. */
const shellCommand = (part: ToolPart): string | undefined =>
  part.name === "Bash" ? stringField(part, "command") : undefined;

/** Whether a part is a shell command: consecutive ones fold into one command group. */
export const isShellPart = (part: PartView): part is ToolPart => part.kind === "tool" && part.name === "Bash";

const HEADER_STATE = {
  running: "input-available",
  done: "output-available",
  error: "output-error",
} as const;

/**
 * Rows the owner opened, by tool call. A lone shell command becomes the first row of a command
 * group when a second one arrives, which remounts it; this keeps it open through that. Closing a
 * row forgets it; rows left open stay for the session (one id each, never pruned).
 */
const openRows = new Set<string>();

export function ToolRow({ part, grouped = false }: { part: ToolPart; grouped?: boolean }) {
  const [open, setOpen] = useState(() => openRows.has(part.toolCallId));
  const onOpenChange = (next: boolean): void => {
    if (next) openRows.add(part.toolCallId);
    else openRows.delete(part.toolCallId);
    setOpen(next);
  };
  const state = rowState(part);
  const command = shellCommand(part);
  // Claude Code writes what each command is for ("Count files in each folder"): the line reads
  // that, the exact command stays the hover text and the first line of the expanded transcript.
  const description = command === undefined ? undefined : stringField(part, "description");
  return (
    <div data-testid="tool-row" data-state={state}>
      {/* UI v3 (ChatSlack `.s3-tool`): a compact 32 px row on the sidebar hairline, no fill. */}
      <Tool
        open={open}
        onOpenChange={onOpenChange}
        grouped={grouped}
        className={grouped ? "bg-transparent" : "mb-1 border-sidebar-line bg-transparent"}
      >
        <ToolHeader
          className="min-h-8 gap-2.5 py-1.5 hover:bg-s3-fill focus-visible:bg-s3-fill"
          type={`tool-${part.name}`}
          title={command ?? toolSummary(part.name, part.input, state !== "running")}
          prompt={command !== undefined}
          label={description}
          state={HEADER_STATE[state]}
          mark={<StepMark name={toolIcon(part.name)} tone={STEP_STATE_TONE[state]} size="xs" pulse={state === "running"} />}
        />
        <ToolContent>
          <ToolInput input={part.input as never} command={command} />
          <ToolOutput
            output={state === "error" ? undefined : (part.output ?? undefined)}
            errorText={state === "error" ? (part.output ?? "Error") : undefined}
          />
        </ToolContent>
      </Tool>
    </div>
  );
}

/**
 * Two or more shell commands in a row read as one step: "Ran 3 commands", folded open by default
 * so each line stays one click from its transcript, and closable to keep a long turn short.
 */
export function CommandGroup({ parts }: { parts: ToolPart[] }) {
  const running = parts.some((p) => p.output === null);
  const failed = parts.filter((p) => p.output !== null && p.isError).length;
  const n = parts.length;
  const heading = `${running ? "Running" : "Ran"} ${n} commands`;
  const groupState: StepState = running ? "running" : failed > 0 ? "error" : "done";
  return (
    <Collapsible defaultOpen data-testid="command-group" className="group/commands not-prose mb-2 w-full">
      <CollapsibleTrigger className="-mx-1 mb-1.5 flex items-center gap-1.5 rounded-sm px-1 text-[13px] text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring">
        <StepMark name="terminal" tone={STEP_STATE_TONE[groupState]} size="xs" pulse={running} />
        <span>{heading}</span>
        {failed > 0 ? <span className="text-danger">· {failed} failed</span> : null}
        <Icon
          name="chevronRight"
          size="sm"
          aria-hidden
          className="transition-transform duration-[var(--motion-fast)] group-data-[state=open]/commands:rotate-90"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="divide-y divide-sidebar-line overflow-hidden rounded-md border border-sidebar-line">
        {parts.map((p) => (
          <ToolRow key={p.toolCallId} part={p} grouped />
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
  const row = rowState(part);
  const state = row === "running" && !turnOpen ? "stopped" : row;
  // Until the owner toggles it: open while it runs, closed once it is done. Their choice wins.
  const [chosen, setChosen] = useState<boolean | undefined>(() => subagentOpen.get(part.toolCallId));
  const open = chosen ?? state === "running";
  const onOpenChange = (next: boolean): void => {
    subagentOpen.set(part.toolCallId, next);
    setChosen(next);
  };
  const description = stringField(part, "description") ?? "Subagent";
  const kind = stringField(part, "subagent_type");
  const prompt = stringField(part, "prompt");
  const stepsLabel = `${steps} ${steps === 1 ? "step" : "steps"}`;
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      data-testid="subagent-group"
      data-run-state={state}
      className="group/subagent not-prose mb-2 w-full overflow-hidden rounded-lg border border-sidebar-line"
    >
      <CollapsibleTrigger
        data-testid="subagent-toggle"
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-[13px] outline-none hover:bg-s3-fill focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <StepMark name="agent" tone={STEP_STATE_TONE[state]} size="xs" pulse={state === "running"} />
        <span data-testid="subagent-title" className="min-w-0 truncate text-text" title={description}>
          {description}
        </span>
        {kind === undefined ? null : (
          <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-muted">{kind}</span>
        )}
        <span data-testid="subagent-status" className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-text-muted">
          {state === "running" ? (
            <>
              <Spinner className="size-3" />
              {steps === 0 ? "Starting…" : `Working · ${stepsLabel}`}
            </>
          ) : state === "error" ? (
            <span className="text-danger">Failed · {stepsLabel}</span>
          ) : state === "stopped" ? (
            `Stopped · ${stepsLabel}`
          ) : (
            `Done · ${stepsLabel}`
          )}
        </span>
        <Icon
          name="chevronRight"
          size="sm"
          aria-hidden
          className="shrink-0 text-text-muted transition-transform duration-[var(--motion-fast)] group-data-[state=open]/subagent:rotate-90"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-3 border-t border-sidebar-line px-3 py-3">
        {prompt === undefined ? null : (
          <details data-testid="subagent-prompt" className="text-xs text-text-muted">
            <summary className="cursor-pointer select-none outline-none hover:text-text">Instructions</summary>
            <p className="mt-1.5 whitespace-pre-wrap break-words">{prompt}</p>
          </details>
        )}
        {children}
        {state === "running" || state === "stopped" || report === null ? null : (
          <div data-testid="subagent-report" className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold text-text-muted">{state === "error" ? "Error" : "Report"}</span>
            {report}
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
