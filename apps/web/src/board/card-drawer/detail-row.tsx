import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "@/components/ui/icon";

/*
 * The Overview's details: rows like Settings' `SettingRow` (one grouped surface, a hairline
 * between rows), each led by an icon and its label, the value at the body size beside it.
 */

export interface DetailListProps {
  readonly children: ReactNode;
  readonly className?: string;
  readonly "data-testid"?: string;
  readonly "data-state"?: string;
}

/** The rows in one bordered surface. */
export function DetailList({ children, className, ...data }: DetailListProps) {
  return (
    <div
      data-slot="detail-list"
      className={cn("flex flex-col divide-y divide-border rounded-xl border border-border bg-surface", className)}
      {...data}
    >
      {children}
    </div>
  );
}

export interface DetailRowProps {
  readonly icon: IconName;
  readonly label: string;
  /** Under the label, quiet ("1 card"). */
  readonly hint?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
  readonly "data-testid"?: string;
}

/** One property: icon and label in a fixed column, then the value (wraps under on a narrow drawer). */
export function DetailRow({ icon, label, hint, children, className, ...data }: DetailRowProps) {
  return (
    <div
      data-slot="detail-row"
      className={cn("flex min-h-11 items-start gap-3 px-3 py-2", className)}
      {...data}
    >
      <div className="flex w-30 min-w-0 shrink-0 flex-col pt-1.5">
        <span className="inline-flex min-w-0 items-center gap-2 text-ui-base text-text-muted">
          <Icon name={icon} size="sm" className="shrink-0" aria-hidden="true" />
          <span className="truncate">{label}</span>
        </span>
        {hint !== undefined ? <span className="pl-6 text-ui-sm text-text-muted">{hint}</span> : null}
      </div>
      <div className="flex min-h-7 min-w-0 flex-1 flex-wrap items-center gap-1.5 text-ui-base text-text">{children}</div>
    </div>
  );
}
