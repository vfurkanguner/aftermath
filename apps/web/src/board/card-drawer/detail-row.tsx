import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "@/components/ui/icon";

/*
 * The drawer's details (UI v2 `CardDrawer` Overview): a quiet label column (120 px) and the value
 * beside it, rows 10 px apart, no box and no row icons. A row is one 18 px line (design). A value
 * that can be changed is a picker drawn like the value itself (`DETAIL_TRIGGER`), its border showing
 * on hover and focus only; it keeps its 28 px target and overhangs the line by 5 px each way.
 */

/**
 * A Select trigger inside a detail row: reads as the value, a ghost control on hover/focus. Locked
 * (disabled), it is the plain value: full colour, no chevron.
 *
 * It sits in `DETAIL_TRIGGER_BOX`, which overhangs 8 px to the left so the value lines up with
 * the plain rows. The overhang is the box's, not the trigger's: with `-ml-2` on the trigger, the
 * box around it was only as wide as its margin box, 8 px narrower than the trigger, and
 * `max-w-full` cut every value short ("Cla…", "Hig", 2026-12-15). The box is sized by its content,
 * so `max-w-full` is exact and a genuinely long value still truncates.
 */
export const DETAIL_TRIGGER =
  "-my-1.25 h-7 w-auto max-w-full min-w-0 gap-2 border-transparent bg-transparent px-2 text-ui-base text-text shadow-none hover:bg-surface-2 data-[size=sm]:h-7 dark:bg-transparent dark:hover:bg-surface-2 disabled:cursor-default disabled:opacity-100 disabled:hover:bg-transparent disabled:[&>svg:last-child]:hidden";

/** Around a `DETAIL_TRIGGER`: the 8 px overhang, so the trigger's text lines up with plain values. */
export const DETAIL_TRIGGER_BOX = "-ml-2 flex min-w-0";

/** A picker's tooltip: its value in full (a long one is cut), and why it is locked. */
export const pickerTitle = (text: string, lockedWhy: string | null): string =>
  lockedWhy === null ? text : `${text} · ${lockedWhy}`;

export interface DetailListProps {
  readonly children: ReactNode;
  readonly className?: string;
  readonly "data-testid"?: string;
  readonly "data-state"?: string;
}

/** The rows, stacked 10 px apart. */
export function DetailList({ children, className, ...data }: DetailListProps) {
  return (
    <div data-slot="detail-list" className={cn("flex flex-col gap-2.5", className)} {...data}>
      {children}
    </div>
  );
}

export interface DetailRowProps {
  /** Only where the label needs one; the Overview's rows have none. */
  readonly icon?: IconName;
  readonly label: string;
  /** Under the label, quiet ("1 card"). */
  readonly hint?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
  readonly "data-testid"?: string;
}

/** One property: the label in a fixed column, then the value (wraps under on a narrow drawer). */
export function DetailRow({ icon, label, hint, children, className, ...data }: DetailRowProps) {
  return (
    <div data-slot="detail-row" className={cn("flex min-h-4.5 items-start gap-3", className)} {...data}>
      <div className="flex w-30 min-w-0 shrink-0 flex-col">
        <span className="inline-flex min-w-0 items-center gap-2 text-ui-base text-text-muted">
          {icon !== undefined ? <Icon name={icon} size="sm" className="shrink-0" aria-hidden="true" /> : null}
          <span className="truncate">{label}</span>
        </span>
        {hint !== undefined ? <span className="text-ui-sm text-text-muted">{hint}</span> : null}
      </div>
      <div className="flex min-h-4.5 min-w-0 flex-1 flex-wrap items-center gap-2 text-ui-base text-text">{children}</div>
    </div>
  );
}
