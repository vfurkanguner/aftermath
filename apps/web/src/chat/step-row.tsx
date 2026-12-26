import type { ComponentProps, ReactNode } from "react";
import { CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import type { IconName } from "@/components/ui/icon-names";
import { SwapIcon } from "@/components/ui/swap-icon";
import { cn } from "@/lib/utils";

/*
 * One step of a turn's work, as a line: how it went, what it was in plain words, how long it took.
 * A step with details is a button that opens them under it (`StepDetails`).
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

/** Its mark changes in place as the step ends (`SwapIcon`). */
export function StepGlyph({ state }: { state: StepMarkState }) {
  return (
    <span data-slot="step-glyph" data-state={state} className="flex size-4 shrink-0 items-center justify-center">
      <SwapIcon {...MARK_ICON[state]} size="sm" aria-hidden />
      <span className="sr-only">{MARK_LABEL[state]}</span>
    </span>
  );
}

const ROW = "flex min-h-8 w-full min-w-0 items-center gap-3 text-left text-ui-md";
const TIME = "shrink-0 text-ui-sm text-text-muted tabular-nums";

/** A step that opens; its `Collapsible` parent holds `group/step`. */
export function StepTrigger({ state, words, time, className, children, ...props }: { state: StepMarkState; words: ReactNode; time?: string | null; children?: ReactNode } & Omit<ComponentProps<typeof CollapsibleTrigger>, "children">) {
  const lit = state === "running" || state === "error";
  return (
    <CollapsibleTrigger
      className={cn(
        ROW,
        "rounded-md outline-none hover:text-text focus-visible:text-text focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:text-text",
        lit ? "text-text" : "text-text-muted",
        "group/trigger",
        className,
      )}
      {...props}
    >
      <StepGlyph state={state} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        {words}
        {children}
        <Icon
          name="chevronRight"
          size="sm"
          aria-hidden
          className="shrink-0 text-text-muted opacity-0 transition-[rotate,opacity] duration-(--motion-fast) group-hover/trigger:opacity-100 group-focus-visible/trigger:opacity-100 group-data-[state=open]/trigger:rotate-90 group-data-[state=open]/trigger:opacity-100"
        />
      </span>
      {time === undefined || time === null ? null : <span className={TIME}>{time}</span>}
    </CollapsibleTrigger>
  );
}

/** A step with nothing to open (a task of the agent's list). */
export function StepLine({ state, words }: { state: StepMarkState; words: string }) {
  return (
    <div className={cn(ROW, state === "running" ? "text-text" : "text-text-muted")}>
      <StepGlyph state={state} />
      <span className="min-w-0 truncate" title={words}>
        {words}
      </span>
    </div>
  );
}

/** Under a step's words, past its mark. */
export const STEP_DETAILS_CLASS = "ml-7 pt-1 pb-3 flex min-w-0 flex-col gap-2";
