import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

/**
 * The seven statuses (`--status-*`, styles.css: aliases of the categorical palette). `running` is
 * work in progress, `waiting` work held for someone; `neutral` is a fact with no judgement.
 */
export const STATUS_TONES = ["info", "success", "warning", "danger", "neutral", "running", "waiting"] as const;
export type StatusTone = (typeof STATUS_TONES)[number];

const dotVariants = cva("inline-block size-2 shrink-0 rounded-full", {
  variants: {
    tone: {
      info: "bg-status-info",
      success: "bg-status-success",
      warning: "bg-status-warning",
      danger: "bg-status-danger",
      neutral: "bg-status-neutral",
      running: "bg-status-running",
      waiting: "bg-status-waiting",
    },
  },
  defaultVariants: { tone: "neutral" },
});

/**
 * A status lamp. A colour is never the only signal: give it a `label` (read by screen readers)
 * or put it beside text that says the same.
 */
function StatusDot({
  tone,
  label,
  className,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof dotVariants> & { readonly label?: string }) {
  return (
    <span
      data-slot="status-dot"
      data-tone={tone ?? "neutral"}
      role={label === undefined ? undefined : "img"}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      className={cn(dotVariants({ tone }), className)}
      {...props}
    />
  );
}

const badgeVariants = cva(
  "inline-flex h-5 w-fit shrink-0 items-center gap-1 rounded-full border px-2 text-ui-xs font-medium whitespace-nowrap [&_svg]:pointer-events-none [&_svg]:size-3 [&_svg]:shrink-0",
  {
    variants: {
      tone: {
        info: "border-status-info-border bg-status-info-bg text-status-info",
        success: "border-status-success-border bg-status-success-bg text-status-success",
        warning: "border-status-warning-border bg-status-warning-bg text-status-warning",
        danger: "border-status-danger-border bg-status-danger-bg text-status-danger",
        neutral: "border-status-neutral-border bg-status-neutral-bg text-status-neutral",
        running: "border-status-running-border bg-status-running-bg text-status-running",
        waiting: "border-status-waiting-border bg-status-waiting-bg text-status-waiting",
      },
    },
    defaultVariants: { tone: "neutral" },
  },
);

/** A status in words, on its quiet fill ("Running", "Failed"). `dot` adds the lamp before it. */
function StatusBadge({
  tone,
  dot = false,
  className,
  children,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants> & { readonly dot?: boolean }) {
  return (
    <span data-slot="status-badge" data-tone={tone ?? "neutral"} className={cn(badgeVariants({ tone }), className)} {...props}>
      {dot ? <StatusDot tone={tone} className="size-1.5" /> : null}
      {children}
    </span>
  );
}

export { StatusBadge, StatusDot };
