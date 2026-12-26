import { type ComponentProps, type ReactNode, type RefObject, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import type { IconName } from "@/components/ui/icon-names";
import { Spinner } from "@/components/ui/spinner";
import { SwapIcon } from "@/components/ui/swap-icon";
import { cn } from "@/lib/utils";
import { swapIn } from "@/motion/small-motion";
import type { DiffCount } from "./step-line";

/*
 * One step of a turn's work, as a line: the kind of work, what it was in plain words, to what, and
 * how long it took. Colour is only for what needs the owner: a step that failed. A step with
 * details is a button that opens them under it.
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

/** The mark of work done: its kind. The live line's dots while it runs, a cross once it failed. */
export function WorkGlyph({ icon, state, ref }: { icon: IconName; /** Left out where the words say it all (a thought). */ state?: StepMarkState; ref?: RefObject<HTMLSpanElement | null> }) {
  const own = useRef<HTMLSpanElement>(null);
  useImperativeHandle<HTMLSpanElement | null, HTMLSpanElement | null>(ref, () => own.current);
  const shows = state === "running" ? "dots" : state === "error" ? "close" : icon;
  const shown = useRef(shows);
  useLayoutEffect(() => {
    if (shown.current === shows) return;
    shown.current = shows;
    swapIn(own.current);
  }, [shows]);
  return (
    <span data-slot="step-glyph" data-state={state} className="flex size-4 shrink-0 items-center justify-center">
      <span ref={own} className="flex">
        {shows === "dots" ? <Spinner aria-hidden="true" role={undefined} aria-label={undefined} className="text-text" /> : <Icon name={shows} size="md" aria-hidden className={state === "error" ? "text-danger-text" : "text-text-muted"} />}
      </span>
      {state === undefined ? null : <span className="sr-only">{MARK_LABEL[state]}</span>}
    </span>
  );
}

const ROW = "flex min-h-8 w-full min-w-0 items-center gap-3 text-left text-ui-md";

/** A row of the work list: 28 px, its hover fill 8 px past the text on both sides (its parent is a flex column, which stretches it). */
const WORK_ROW = "-mx-2 flex h-7 min-w-0 shrink-0 items-center gap-2.5 rounded-md px-2 text-left text-ui-md";
/** A row that is a button. */
export const WORK_ROW_BUTTON = cn(WORK_ROW, "outline-none transition-colors duration-(--motion-fast) hover:bg-s3-fill focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset");

/** What a row says after its mark. The spaces are for whoever reads or copies it as text. */
export function StepWordsLine({ label, detail, diff, small = false }: { label: string; detail?: string | undefined; diff?: DiffCount | undefined; small?: boolean }) {
  return (
    <>
      <span data-slot="step-label" className="min-w-0 truncate">
        {label}
      </span>
      {detail === undefined || detail === "" ? null : (
        <>
          {" "}
          <span data-slot="step-detail" className={cn("ml-0.5 min-w-0 shrink-[999] truncate text-text-muted", small && "text-ui-sm")}>
            {detail}
          </span>
        </>
      )}
      {diff === undefined ? null : (
        <>
          {" "}
          <span data-slot="step-diff" className="ml-0.5 flex shrink-0 gap-1 tabular-nums">
            {diff.added === 0 ? null : <span className="text-ok">{`+${diff.added}`}</span>}{" "}
            {diff.removed === 0 ? null : <span className="text-danger-text">{`−${diff.removed}`}</span>}
          </span>
        </>
      )}
    </>
  );
}

/** A step that opens. `glyph` is left out where the row above already says the kind of work. */
export function StepTrigger({
  glyph,
  words,
  time,
  quiet = false,
  className,
  ...props
}: { glyph?: ReactNode; words: ReactNode; time?: string | null; /** Said in passing (a thought). */ quiet?: boolean } & Omit<ComponentProps<typeof CollapsibleTrigger>, "children">) {
  return (
    <CollapsibleTrigger className={cn(WORK_ROW_BUTTON, "group/trigger", quiet ? "text-text-muted" : "text-text", className)} {...props}>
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

/** A task of the agent's list: nothing to open. */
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

/** Under a row's words, past its mark. */
export const STEP_INDENT = "ml-6.5";
export const STEP_DETAILS_CLASS = "pt-0.5 pb-2 flex min-w-0 flex-col gap-2";
