import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "@/components/ui/icon";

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
 * One block of a drawer tab: an icon-led heading in the body's colour (never grey on grey), an
 * optional action at its end, then its content. Blocks stack with the tab's own gap.
 */
export function DrawerSection({ icon, title, hint, action, children, className, ...data }: DrawerSectionProps) {
  return (
    <section aria-label={title} className={cn("flex min-w-0 flex-col gap-2.5", className)} {...data}>
      <div className="flex min-h-7 items-center gap-2">
        <h3 className="inline-flex min-w-0 items-center gap-2 text-ui-base font-semibold text-text">
          <Icon name={icon} size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
          <span className="truncate">{title}</span>
        </h3>
        {hint !== undefined ? <span className="text-ui-sm text-text-muted tabular-nums">{hint}</span> : null}
        {action !== undefined ? <div className="ml-auto flex items-center gap-1">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}
