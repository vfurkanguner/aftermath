import "./steps.css";
import { type ComponentProps, createContext, type ReactNode, type RefObject, useContext, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { CollapsibleTrigger } from "@/components/ui/collapsible";
import { type Hue, HUE_TEXT, HUE_TINT } from "@/components/ui/hue";
import { Icon } from "@/components/ui/icon";
import type { IconName } from "@/components/ui/icon-names";
import { Spinner } from "@/components/ui/spinner";
import { SwapIcon } from "@/components/ui/swap-icon";
import { cn } from "@/lib/utils";
import { swapIn } from "@/motion/small-motion";
import type { DiffCount } from "./step-line";

/*
 * One step of a turn's work, as a line: the kind of work, what it was in plain words, to what, and
 * how long it took. Its tile's hue says the kind of work; red is only for a step that failed. A
 * step with details is a button that opens them under it.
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

/** What each kind of work is coloured by; a kind not named here stays grey. */
export const WORK_HUE: Partial<Record<IconName, Hue>> = {
  terminal: "teal",
  fileText: "blue",
  edit: "violet",
  search: "amber",
  web: "pink",
  mcp: "orange",
  skills: "teal",
};

/** Steps inside a task or another step: the same rows, smaller. */
export const DenseSteps = createContext(false);

/** The rows of a turn's opened work (`StepsBox`): what was done in plain words, no marks and no times. What a row opens to is not. */
export const PlainSteps = createContext(false);

/** The mark of work done: its kind, on a tile. The live line's dots while it runs, a cross once it failed. `bare`: no tile (a row of a batch). */
export function WorkGlyph({ icon, state, bare = false, ref }: { icon: IconName; /** Left out where the words say it all (a thought). */ state?: StepMarkState; bare?: boolean; ref?: RefObject<HTMLSpanElement | null> }) {
  const own = useRef<HTMLSpanElement>(null);
  useImperativeHandle<HTMLSpanElement | null, HTMLSpanElement | null>(ref, () => own.current);
  const dense = useContext(DenseSteps);
  const plain = useContext(PlainSteps);
  const shows = state === "running" ? "dots" : state === "error" ? "close" : icon;
  const hue = state === "error" ? "red" : WORK_HUE[icon];
  const shown = useRef(shows);
  useLayoutEffect(() => {
    if (shown.current === shows) return;
    shown.current = shows;
    swapIn(own.current);
  }, [shows]);
  if (plain) return state === undefined || state === "done" ? null : <span className="sr-only">{MARK_LABEL[state]}</span>;
  return (
    <span
      data-slot="step-glyph"
      data-state={state}
      className={cn(
        "flex shrink-0 items-center justify-center",
        bare ? "size-4" : dense ? "size-6 rounded-md" : "size-7 rounded-lg",
        hue === undefined ? "text-text-muted" : HUE_TEXT[hue],
        !bare && state === "running" && "am-live-tile",
        !bare && icon !== "thought" && (hue === undefined ? "bg-s3-fill" : HUE_TINT[hue]),
      )}
    >
      <span ref={own} className="flex">
        {shows === "dots" ? (
          <Spinner aria-hidden="true" role={undefined} aria-label={undefined} className="size-3" />
        ) : icon === "thought" ? (
          <span className="size-1.25 rounded-full bg-current opacity-70" />
        ) : (
          <Icon name={shows} size="sm" aria-hidden />
        )}
      </span>
      {state === undefined ? null : <span className="sr-only">{MARK_LABEL[state]}</span>}
    </span>
  );
}

/** A row of the work list, its hover fill 8 px past the text on both sides (its parent is a flex column, which stretches it). */
const WORK_ROW = "-mx-2 flex min-w-0 shrink-0 items-center rounded-lg px-2 text-left text-ui-md";
/** A row that is a button. */
export const WORK_ROW_BUTTON = cn(WORK_ROW, "outline-none transition-colors duration-(--motion-fast) hover:bg-s3-fill focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset");

/** How tall a row is: a step (its tile and room around it), one inside a task or another step, or a thought. */
export const useRowSize = (quiet = false): string => {
  const dense = useContext(DenseSteps);
  return cn(quiet ? "h-8.5 text-ui-sm" : dense ? "h-9 text-ui-base" : "h-11.5", dense ? "gap-3" : "gap-3.5");
};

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

const PLAIN_ROW =
  "flex h-10.5 w-full min-w-0 items-center gap-3 px-4 text-left text-ui-base text-text-muted outline-none transition-colors duration-(--motion-fast) hover:bg-s3-fill hover:text-text focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset data-[state=open]:text-text";

/** A step that opens. `glyph` is left out where the row above already says the kind of work. */
export function StepTrigger({
  glyph,
  words,
  time,
  quiet = false,
  className,
  ...props
}: { glyph?: ReactNode; words: ReactNode; time?: ReactNode; /** Said in passing (a thought). */ quiet?: boolean } & Omit<ComponentProps<typeof CollapsibleTrigger>, "children">) {
  const size = useRowSize(quiet);
  const plain = useContext(PlainSteps);
  return (
    <CollapsibleTrigger className={cn(plain ? PLAIN_ROW : cn(WORK_ROW_BUTTON, size, quiet ? "text-text-muted" : "text-text"), "group/trigger", className)} {...props}>
      {glyph}
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        {words}
        <Icon
          name="chevronRight"
          size="auto"
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-text-muted transition-[rotate,opacity] duration-(--motion-fast) group-data-[state=open]/trigger:rotate-90",
            !plain && "opacity-0 group-hover/trigger:opacity-100 group-focus-visible/trigger:opacity-100 group-data-[state=open]/trigger:opacity-100",
          )}
        />
      </span>
      {plain || time === undefined || time === null ? null : <span className="shrink-0 pl-1.5 text-ui-sm text-text-muted tabular-nums">{time}</span>}
    </CollapsibleTrigger>
  );
}

/** Under a row's words, past its mark. */
export const useStepIndent = (): string => (useContext(DenseSteps) ? "ml-9" : "ml-10.5");
export const STEP_DETAILS_CLASS = "pt-0.5 pb-2 flex min-w-0 flex-col gap-2";
