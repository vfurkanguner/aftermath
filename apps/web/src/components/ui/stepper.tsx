import * as React from "react";
import { cn } from "@/lib/utils";
import { Icon } from "./icon";

/*
 * Where a short sequence of steps stands (a setup, a wizard): one numbered marker per step,
 * equally spaced on one line, its label under it. The current step is the accent and named as
 * such for assistive tech (`aria-current="step"`); a step gone through shows a check; the rest
 * are muted. Steps are not buttons: the sequence's own Back and Continue move through it.
 */

export interface StepperStep {
  readonly id: string;
  readonly label: string;
}

function Stepper({
  steps,
  current,
  done,
  className,
  ...props
}: Omit<React.ComponentProps<"ol">, "children"> & {
  readonly steps: ReadonlyArray<StepperStep>;
  /** The current step's id. */
  readonly current: string;
  /** Ids of the steps gone through (shown with a check). */
  readonly done?: ReadonlyArray<string>;
}) {
  return (
    <ol data-slot="stepper" className={cn("flex w-full items-start", className)} {...props}>
      {steps.map((step, index) => {
        const state = step.id === current ? "current" : done?.includes(step.id) === true ? "done" : "upcoming";
        return (
          <li
            key={step.id}
            data-slot="stepper-step"
            data-step={step.id}
            data-state={state}
            aria-current={state === "current" ? "step" : undefined}
            className="flex min-w-0 flex-1 flex-col items-center gap-2"
          >
            <span
              aria-hidden="true"
              className={cn(
                "flex size-6 shrink-0 items-center justify-center rounded-full text-ui-xs font-semibold tabular-nums",
                state === "current"
                  ? "bg-tint-fill text-tint-foreground"
                  : state === "done"
                    ? "bg-status-success-bg text-status-success"
                    : "bg-surface-2 text-text-muted",
              )}
            >
              {state === "done" ? <Icon name="check" size="sm" /> : index + 1}
            </span>
            <span className={cn("max-w-full truncate text-ui-sm", state === "current" ? "font-medium text-text" : "text-text-muted")}>
              {step.label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export { Stepper };
