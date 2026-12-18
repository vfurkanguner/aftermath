import type { ComponentProps, ReactNode } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/*
 * The small pieces onboarding, sign-in and Create org share (UI v3, OnboardingSlack.dc.html):
 * a grouped card of rows with hairlines between them, a quiet label chip, the step bars, and the
 * soft-ring illustration with a duotone icon on its tile.
 */

/** Rows in one card: a 12 px surface with a hairline ring, a hairline between rows (`.s3-group`). */
export function Group({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="onboarding-group"
      className={cn("flex flex-col divide-y divide-sidebar-line overflow-hidden rounded-card bg-surface ring-1 ring-sidebar-line ring-inset", className)}
      {...props}
    />
  );
}

/** A row of a `Group` (`.s3-grow`): 44 px and up, 14 px in, 12 between its parts. */
export const GROUP_ROW = "min-h-11 gap-3 rounded-none px-3.5 py-2";

/** A quiet label chip (`.s3-lbl`): "Ready", "Local board", "Waiting for the link". */
export function Chip({ icon, className, children, ...props }: ComponentProps<"span"> & { readonly icon?: ReactNode }) {
  return (
    <span
      data-slot="onboarding-chip"
      className={cn("inline-flex h-5 shrink-0 items-center gap-1 rounded-sm bg-s3-fill px-1.75 text-ui-xs font-medium whitespace-nowrap text-text-muted", className)}
      {...props}
    >
      {icon}
      {children}
    </span>
  );
}

/** "Ready" with its check, as a chip. */
export function ReadyChip(props: ComponentProps<"span">) {
  return (
    <Chip icon={<Icon name="check" size="auto" className="size-3" />} {...props}>
      Ready
    </Chip>
  );
}

/**
 * Where a flow stands (`.s3-steps`): a short bar per step, the ones reached filled. The words
 * ("Step 2 of 6") are for screen readers and the specs.
 */
export function StepBars({ at, of, label, ...props }: { readonly at: number; readonly of: number; readonly label: string } & ComponentProps<"span">) {
  return (
    <span className="flex items-center gap-1.5" {...props}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: of }, (_, i) => (
        <span key={i} aria-hidden="true" data-on={i <= at ? "true" : "false"} className={cn("h-1 w-4.5 rounded-xs", i <= at ? "bg-text" : "bg-s3-fill-2")} />
      ))}
    </span>
  );
}

/**
 * The soft-ring illustration: two faint discs, a stack of three rounded tiles, the icon in duotone
 * on the top one, and three specks. Decorative (the heading beside it says what it is).
 */
export function RingArt({ icon, className }: { readonly icon: IconName; readonly className?: string }) {
  return (
    <span aria-hidden="true" data-slot="onboarding-ring-art" className={cn("relative flex h-42 w-60 shrink-0 items-center justify-center", className)}>
      <svg viewBox="0 0 200 140" className="absolute inset-0 size-full" fill="none">
        <circle cx="100" cy="70" r="64" className="fill-text/3" />
        <circle cx="100" cy="70" r="46" className="fill-text/4" />
        <rect x="62" y="40" width="60" height="60" rx="16" transform="rotate(-10 92 70)" className="fill-surface stroke-text/10" strokeWidth="1" />
        <rect x="78" y="40" width="60" height="60" rx="16" transform="rotate(8 108 70)" className="fill-surface stroke-text/10" strokeWidth="1" />
        <rect x="68" y="36" width="64" height="64" rx="18" className="fill-surface-2 stroke-text/16" strokeWidth="1" />
        <circle cx="150" cy="34" r="2.5" className="fill-text/25" />
        <circle cx="46" cy="96" r="2" className="fill-text/20" />
        <circle cx="160" cy="104" r="1.5" className="fill-text/20" />
      </svg>
      <Icon name={icon} size="auto" weight="duotone" className="relative -mt-0.5 size-11 text-text" />
    </span>
  );
}
