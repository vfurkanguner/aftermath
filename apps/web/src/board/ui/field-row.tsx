import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { IconLabel } from "./icon-label";
import { type IconName } from "@/components/ui/icon";

export interface FieldRowProps {
  readonly icon: IconName;
  readonly label: string;
  readonly children: ReactNode;
  readonly className?: string;
  readonly "data-testid"?: string;
}

/**
 * One property: icon and label on the left, the value on the right. Rows are `display: contents`,
 * so a parent `FieldList` grid lines every label column up.
 */
export function FieldRow({ icon, label, children, className, ...data }: FieldRowProps) {
  return (
    <div className={cn("contents", className)} {...data}>
      <dt className="flex h-6 items-center text-[12px] text-text-muted">
        <IconLabel icon={icon}>{label}</IconLabel>
      </dt>
      <dd className="flex min-h-6 min-w-0 items-center">{children}</dd>
    </div>
  );
}

export interface FieldListProps {
  readonly children: ReactNode;
  readonly className?: string;
  readonly "data-testid"?: string;
}

/** The grid `FieldRow`s sit in: a fixed label column, a fluid value column. */
export function FieldList({ children, className, ...data }: FieldListProps) {
  return (
    <dl className={cn("grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-0.5", className)} {...data}>
      {children}
    </dl>
  );
}
