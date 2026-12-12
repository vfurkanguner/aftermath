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
 * How far a task has come (`role="progressbar"`). `value` null: under way, amount unknown (the
 * bar shows no fill, and says so to assistive tech). Needs an accessible name (`aria-label`).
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
        className={cn("h-full rounded-full transition-transform duration-(--motion-base) ease-(--motion-easing)", FILL[tone])}
        style={{ transform: `translateX(-${100 - percent(value ?? 0, max)}%)` }}
      />
    </ProgressPrimitive.Root>
  );
}

/**
 * A measured amount within a known range (`role="meter"`): usage, quota, disk. Not a task's
 * progress (use `Progress`). The tone turns warning/danger past the thresholds, when given;
 * `tone` sets it outright (a share LEFT, where low is bad).
 */
function Meter({
  value,
  min = 0,
  max = 100,
  warnAt,
  dangerAt,
  tone: toneProp,
  valueText,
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
}) {
  const tone: StatusTone =
    toneProp ??
    (dangerAt !== undefined && value >= dangerAt ? "danger" : warnAt !== undefined && value >= warnAt ? "warning" : "info");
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
