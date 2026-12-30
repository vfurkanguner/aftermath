import { type ComponentProps, type ReactNode, useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { TextOnlyImage } from "@/media/agent-media";
import { announceReaderJump } from "./reveal";
import type { PartSegment } from "./segments";
import { type DiffCount, failurePeek, nestedLine, plainStep, stepTitle } from "./step-line";
import { type BatchKind, stepState, stepTime, stringField, type ToolPart } from "./steps";
import { ToolDetails } from "./tool-details";
import { type CallRow, rowWords, type WorkRow, workRows } from "./work";

/*
 * What a turn's one line of work opens to: a box with a quiet row for each kind of work. A row opens
 * to its calls, and a call to all of it (`tool-details.tsx`).
 */

/** What the owner opened or closed, by id: a virtualised turn, or a call that joins its row, remounts and keeps the choice. */
const choices = new Map<string, boolean>();
export const useChoice = (id: string): readonly [boolean | undefined, (next: boolean) => void] => {
  const [chosen, setChosen] = useState(() => choices.get(id));
  return [
    chosen,
    (next) => {
      choices.set(id, next);
      setChosen(next);
    },
  ];
};

export const WORK_BOX = "not-prose flex w-full min-w-0 flex-col overflow-hidden rounded-xl border border-sidebar-line [&>*+*]:border-t [&>*+*]:border-sidebar-line";
export const WORK_ROW = "flex min-h-10 w-full min-w-0 items-center gap-2 px-3.5 text-left text-ui-base text-text-muted";
const BUTTON = "outline-none transition-colors duration-(--motion-fast) hover:text-text focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset data-[state=open]:text-text";

/** A row that opens. */
export function RowTrigger({ children, end, className, ...props }: { end?: ReactNode } & ComponentProps<typeof CollapsibleTrigger>) {
  return (
    <CollapsibleTrigger className={cn(WORK_ROW, BUTTON, "group/row", className)} onClick={(e) => announceReaderJump(e.currentTarget)} {...props}>
      {children}
      <Icon name="chevronRight" size="auto" aria-hidden className="size-3 shrink-0 opacity-75 transition-[rotate] duration-(--motion-fast) group-data-[state=open]/row:rotate-90" />
      {end}
    </CollapsibleTrigger>
  );
}

const END = "ml-auto shrink-0 pl-3 text-ui-sm text-text-muted tabular-nums";

export function RowEnd({ children, bad = false }: { children: ReactNode; bad?: boolean | undefined }) {
  return <span className={cn(END, bad && "text-danger-text")}>{children}</span>;
}

function Lines({ diff }: { diff: DiffCount }) {
  return (
    <RowEnd>
      {diff.added === 0 ? null : <span className="text-ok">{`+${diff.added}`}</span>} {diff.removed === 0 ? null : `−${diff.removed}`}
    </RowEnd>
  );
}

/** The last lines a command printed: they say how it went. */
const LAST_LINES = 2;
const tail = (output: string): readonly string[] =>
  output
    .split("\n")
    .filter((l) => l.trim() !== "")
    .slice(-LAST_LINES);

/** One command of several: itself and how it ended, as in a terminal; it opens to all of it. */
function Command({ part }: { part: ToolPart }) {
  const [open, setOpen] = useChoice(part.toolCallId);
  const said = part.output === null ? [] : part.isError ? failurePeek(part.output).lines : tail(part.output);
  const command = stringField(part, "command") ?? "";
  return (
    <Collapsible open={open ?? false} onOpenChange={setOpen} data-testid="tool-row" data-state={stepState(part)} className="min-w-0">
      <CollapsibleTrigger
        title={command}
        onClick={(e) => announceReaderJump(e.currentTarget)}
        className="block w-full min-w-0 rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span data-slot="step-detail" className="block truncate text-text">
          {command.trim().split("\n")[0]}
        </span>
        {open === true
          ? null
          : said.map((line, i) => (
              <span key={i} className="block truncate whitespace-pre">
                {line}
              </span>
            ))}
      </CollapsibleTrigger>
      <CollapsibleContent className="py-1.5">
        <ToolDetails part={part} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/** One call of several that is no command: what it was about. */
function Call({ part, within, running }: { part: ToolPart; within: BatchKind | null; running: boolean }) {
  const [open, setOpen] = useChoice(part.toolCallId);
  const { label, detail, diff } = within === null ? { label: plainStep(part), detail: undefined, diff: undefined } : nestedLine(within, part);
  const end = part.output === null ? (running ? null : "Stopped") : part.isError ? "Did not work" : stepTime([part]);
  return (
    <Collapsible open={open ?? false} onOpenChange={setOpen} data-testid="tool-row" data-state={stepState(part)} className="min-w-0">
      <RowTrigger
        title={stepTitle(part, part.output !== null)}
        className="min-h-8 px-0"
        end={diff !== undefined && !part.isError ? <Lines diff={diff} /> : end === null ? null : <RowEnd>{end}</RowEnd>}
      >
        <span className="min-w-0 truncate">{label}</span>
        {detail === undefined ? null : (
          <span data-slot="step-detail" className="min-w-0 shrink-[999] truncate text-ui-sm opacity-75">
            {detail}
          </span>
        )}
      </RowTrigger>
      <CollapsibleContent className="pb-2">
        <ToolDetails part={part} />
      </CollapsibleContent>
    </Collapsible>
  );
}

const WITHIN: Partial<Record<CallRow["calls"], BatchKind>> = { read: "read", edit: "edit", search: "search" };

function Calls({ id, row, running }: { id: string; row: CallRow; running: boolean }) {
  const [open, setOpen] = useChoice(id);
  const { label, diff, end, bad } = rowWords(row, !running);
  const one = row.parts.length === 1 ? row.parts[0]! : null;
  const commands = row.calls === "command" || row.calls === "checks";
  return (
    <Collapsible
      open={open ?? false}
      onOpenChange={setOpen}
      data-testid={one !== null ? "tool-row" : commands ? "command-group" : "step-batch"}
      data-kind={row.calls}
      data-state={one === null ? undefined : stepState(one)}
      className="min-w-0"
    >
      <RowTrigger
        title={one === null ? undefined : stepTitle(one, one.output !== null)}
        className={row.live ? "text-text" : undefined}
        end={diff !== undefined ? <Lines diff={diff} /> : end === undefined ? null : <RowEnd bad={bad}>{end}</RowEnd>}
      >
        <span data-slot="step-label" className={cn("min-w-0 truncate", row.live && "am-shimmer")}>
          {label}
        </span>
      </RowTrigger>
      <CollapsibleContent className="px-3.5 pb-3">
        {one !== null ? (
          <ToolDetails part={one} />
        ) : commands ? (
          <div className="flex min-w-0 flex-col gap-1 rounded-lg bg-surface px-3 py-2.5 font-mono text-ui-sm leading-5 text-text-muted">
            {row.parts.map((p) => (
              <Command key={p.toolCallId} part={p} />
            ))}
          </div>
        ) : (
          row.parts.map((p) => <Call key={p.toolCallId} part={p} within={WITHIN[row.calls] ?? null} running={running} />)
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** One call on its own, outside a box: what an app's view belongs to. */
export function LoneCall({ part, running }: { part: ToolPart; running: boolean }) {
  return (
    <div className="not-prose">
      <Call part={part} within={null} running={running} />
    </div>
  );
}

/** What it thought, or said on the way: kept for who wants to read it. */
function Words({ id, row, scopeId, running, children }: { id: string; row: Exclude<WorkRow, CallRow>; scopeId: string; running: boolean; children: (list: readonly PartSegment[]) => ReactNode }) {
  const [open, setOpen] = useChoice(id);
  const n = row.segments.length;
  const thoughts = row.kind === "thoughts";
  return (
    <Collapsible open={open ?? false} onOpenChange={setOpen} data-testid={thoughts ? "reasoning" : "turn-said"} className="min-w-0">
      <RowTrigger>{thoughts ? (n === 1 ? "Thought about it" : `Thought about it ${n} times`) : n === 1 ? "Said one more thing" : `Said ${n} more things`}</RowTrigger>
      <CollapsibleContent className="flex flex-col gap-3 px-3.5 pb-3 text-ui-base text-text-muted">
        {thoughts
          ? row.segments.map((s) => (s.kind !== "part" || s.part.kind !== "reasoning" ? null : <RichMarkdown key={s.index} text={s.part.text} scopeId={`${scopeId}-${s.part.partId}`} streaming={running} holdDiagrams={running} variant="reasoning" components={textOnly} />))
          : children(row.segments)}
      </CollapsibleContent>
    </Collapsible>
  );
}
const textOnly = { img: TextOnlyImage };

/** The rows of a box. `children` draws what has a look of its own. */
export function WorkRows({ id, segments, running, children }: { id: string; segments: readonly PartSegment[]; running: boolean; children: (list: readonly PartSegment[]) => ReactNode }) {
  return workRows(segments, running).map((row) => {
    const at = `${id}:${row.key}`;
    if (row.kind === "calls") return <Calls key={row.key} id={at} row={row} running={running} />;
    if (row.kind === "own") {
      return (
        <div key={row.key} className="min-w-0 px-3.5 py-1">
          {children(row.segments)}
        </div>
      );
    }
    return (
      <Words key={row.key} id={at} row={row} scopeId={id} running={running}>
        {children}
      </Words>
    );
  });
}
