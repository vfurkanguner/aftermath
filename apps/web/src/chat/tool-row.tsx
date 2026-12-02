import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "@/components/ai-elements/tool";
import type { PartView } from "@/data/thread-view";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { toolSummary } from "./tool-summary";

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
      <Tool open={open} onOpenChange={onOpenChange} grouped={grouped}>
        <ToolHeader
          type={`tool-${part.name}`}
          title={command ?? toolSummary(part.name, part.input, state !== "running")}
          prompt={command !== undefined}
          label={description}
          state={HEADER_STATE[state]}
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
  return (
    <Collapsible defaultOpen data-testid="command-group" className="group/commands not-prose mb-2 w-full">
      <CollapsibleTrigger className="-mx-1 mb-1.5 flex items-center gap-1.5 rounded-sm px-1 text-[13px] text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring">
        <span>{heading}</span>
        {failed > 0 ? <span className="text-danger">· {failed} failed</span> : null}
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 transition-transform duration-[var(--motion-fast)] group-data-[state=open]/commands:rotate-90"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="divide-y divide-border overflow-hidden rounded-md border border-border">
        {parts.map((p) => (
          <ToolRow key={p.toolCallId} part={p} grouped />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}
