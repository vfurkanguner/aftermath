import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { IconLabel } from "../ui/icon-label";
import { type IconName } from "@/components/ui/icon";

export interface DrawerSectionProps {
  readonly icon: IconName;
  readonly title: string;
  /** Quiet words after the title ("1 of 8"). */
  readonly hint?: ReactNode;
  /** A control at the heading's right end (Add, Preview | Edit). */
  readonly action?: ReactNode;
  readonly children?: ReactNode;
  readonly className?: string;
  readonly "data-testid"?: string;
  readonly "data-state"?: string;
}

/**
 * One block of the drawer: an icon-led heading with an optional action, then its content. A hairline
 * above every section but the first separates them (the parent's `divide-y`).
 */
export function DrawerSection({ icon, title, hint, action, children, className, ...data }: DrawerSectionProps) {
  return (
    <section className={cn("flex flex-col gap-2 py-4 first:pt-0 last:pb-0", className)} {...data}>
      <div className="flex min-h-6 items-center gap-2">
        <h4 className="text-xs font-medium text-text-muted">
          <IconLabel icon={icon}>{title}</IconLabel>
        </h4>
        {hint !== undefined ? <span className="text-[11px] text-text-muted tabular-nums">{hint}</span> : null}
        {action !== undefined ? <div className="ml-auto flex items-center gap-1">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}
