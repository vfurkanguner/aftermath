import * as React from "react";
import { Progress as ProgressPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import type { StatusTone } from "./status";

const FILL: Record<StatusTone, string> = {
  info: "bg-status-info",
  success: "bg-status-success",
  warning: "bg-status-warning",
  danger: "bg-status-danger",
  neutral: "bg-status-neutral",
  running: "bg-status-running",
  waiting: "bg-status-waiting",
};

/** Share of `max`, clamped to 0–100. */
const percent = (value: number, max: number): number => (max <= 0 ? 0 : Math.min(100, Math.max(0, (value / max) * 100)));

/**
 * How far a task has come (`role="progressbar"`). `value` null: under way, amount unknown (a short
 * fill travels along the bar; under Reduce Motion the whole bar is faintly filled, and assistive
 * tech is told no amount). Needs an accessible name (`aria-label`).
 */
function Progress({
  value,
  max = 100,
  tone = "running",
  className,
  ...props
}: Omit<React.ComponentProps<typeof ProgressPrimitive.Root>, "value" | "max"> & {
  readonly value: number | null;
  readonly max?: number;
  readonly tone?: StatusTone;
}) {
  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={value}
      max={max}
      className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-surface-2", className)}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className={cn(
          "h-full rounded-full",
          value === null ? "am-progress-unknown" : "transition-transform duration-(--motion-base) ease-(--motion-easing)",
          FILL[tone],
        )}
        style={value === null ? undefined : { transform: `translateX(-${100 - percent(value, max)}%)` }}
      />
    </ProgressPrimitive.Root>
  );
}

/**
 * A measured amount within a known range (`role="meter"`): usage, quota, disk. Not a task's
 * progress (use `Progress`). The tone turns warning/danger past the thresholds, when given;
 * `tone` sets it outright (a share LEFT, where low is bad). `segments`: a count out of a few
 * (rounds 2 of 5) drawn as that many short bars, `value` of them filled.
 */
function Meter({
  value,
  min = 0,
  max = 100,
  warnAt,
  dangerAt,
  tone: toneProp,
  valueText,
  segments,
  className,
  ...props
}: React.ComponentProps<"div"> & {
  readonly value: number;
  readonly min?: number;
  readonly max?: number;
  readonly warnAt?: number;
  readonly dangerAt?: number;
  readonly tone?: StatusTone;
  readonly valueText?: string;
  readonly segments?: number;
}) {
  const tone: StatusTone =
    toneProp ??
    (dangerAt !== undefined && value >= dangerAt ? "danger" : warnAt !== undefined && value >= warnAt ? "warning" : "info");
  if (segments !== undefined && segments > 0) {
    const filled = Math.round(Math.min(Math.max(value - min, 0), segments));
    return (
      <div
        role="meter"
        data-slot="meter"
        data-tone={tone}
        aria-valuenow={value}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuetext={valueText}
        className={cn("inline-flex gap-0.75", className)}
        {...props}
      >
        {Array.from({ length: segments }, (_, i) => (
          <span key={i} aria-hidden="true" className={cn("h-1.25 w-4.5 rounded-full", i < filled ? FILL[tone] : "bg-border")} />
        ))}
      </div>
    );
  }
  return (
    <div
      role="meter"
      data-slot="meter"
      data-tone={tone}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuetext={valueText}
      className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-surface-2", className)}
      {...props}
    >
      <div className={cn("h-full rounded-full", FILL[tone])} style={{ width: `${percent(value - min, max - min)}%` }} />
    </div>
  );
}

export { Meter, Progress };
