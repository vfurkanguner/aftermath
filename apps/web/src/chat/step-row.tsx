import "./steps.css";
import type { ComponentProps, ReactNode } from "react";
import { CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import type { IconName } from "@/components/ui/icon-names";
import { SwapIcon } from "@/components/ui/swap-icon";
import { cn } from "@/lib/utils";

/*
 * The mark of a task to get through, and the row a question to another agent is: its two logos, the
 * words, how long it took. It opens to the rest under it.
 */

export type StepMarkState = "running" | "done" | "error" | "stopped" | "pending";

/** The words a mark stands for, for screen readers (never colour or shape alone). */
const MARK_LABEL: Readonly<Record<StepMarkState, string>> = {
  running: "Running",
  done: "Done",
  error: "Failed",
  stopped: "Stopped",
  pending: "Not started",
};

const MARK_ICON: Readonly<Record<StepMarkState, { readonly name: IconName; readonly className: string }>> = {
  running: { name: "spinner", className: "text-text motion-safe:animate-spin" },
  done: { name: "check", className: "text-ok" },
  error: { name: "close", className: "text-danger" },
  stopped: { name: "minus", className: "text-text-muted" },
  pending: { name: "todo", className: "text-text-muted" },
};

/** The mark of a task in a list to get through (done or not is the point). It changes in place (`SwapIcon`). */
export function StepGlyph({ state }: { state: StepMarkState }) {
  return (
    <span data-slot="step-glyph" data-state={state} className="flex size-4 shrink-0 items-center justify-center">
      <SwapIcon {...MARK_ICON[state]} size="sm" aria-hidden />
      <span className="sr-only">{MARK_LABEL[state]}</span>
    </span>
  );
}

/** A row of the work list, its hover fill 8 px past the text on both sides (its parent is a flex column, which stretches it). */
const WORK_ROW = "-mx-2 flex min-w-0 shrink-0 items-center rounded-lg px-2 text-left text-ui-md";
/** A row that is a button. */
const WORK_ROW_BUTTON = cn(WORK_ROW, "outline-none transition-colors duration-(--motion-fast) hover:bg-s3-fill focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset");

/** How tall such a row is, and how far apart what is on it. */
export const ROW_SIZE = "h-11.5 gap-3.5";

/** A step that opens. */
export function StepTrigger({ glyph, words, time, className, ...props }: { glyph: ReactNode; words: ReactNode; time?: ReactNode } & Omit<ComponentProps<typeof CollapsibleTrigger>, "children">) {
  return (
    <CollapsibleTrigger className={cn(WORK_ROW_BUTTON, ROW_SIZE, "group/trigger text-text", className)} {...props}>
      {glyph}
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        {words}
        <Icon
          name="chevronRight"
          size="auto"
          aria-hidden
          className="size-3 shrink-0 text-text-muted opacity-0 transition-[rotate,opacity] duration-(--motion-fast) group-hover/trigger:opacity-100 group-focus-visible/trigger:opacity-100 group-data-[state=open]/trigger:rotate-90 group-data-[state=open]/trigger:opacity-100"
        />
      </span>
      {time === undefined || time === null ? null : <span className="shrink-0 pl-1.5 text-ui-sm text-text-muted tabular-nums">{time}</span>}
    </CollapsibleTrigger>
  );
}
