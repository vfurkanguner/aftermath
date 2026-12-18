import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "@/components/ui/icon";

/**
 * The drawer's frame (UI v3): a rounded sheet on the panel's background at the board's right, a
 * hairline ring, no shadow. The card and goal drawers share it.
 */
export const DRAWER_FRAME =
  "absolute inset-y-0 right-0 z-20 flex w-155 max-w-full flex-col overflow-hidden rounded-panel bg-bg ring-1 ring-sidebar-line";

export interface DrawerSectionProps {
  /** Only where a heading needs one; UI v2 headings are words alone. */
  readonly icon?: IconName;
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
 * One block of a drawer tab (UI v2 `CardDrawer`): a small quiet heading, an optional action at its
 * end, then its content. Blocks stack with the tab's own gap.
 */
export function DrawerSection({ icon, title, hint, action, children, className, ...data }: DrawerSectionProps) {
  return (
    <section aria-label={title} className={cn("flex min-w-0 flex-col gap-2.5", className)} {...data}>
      <div className="flex min-h-6 items-center gap-2">
        <h3 className="ml-0.5 inline-flex min-w-0 items-center gap-2 text-ui-base font-bold text-text">
          {icon !== undefined ? <Icon name={icon} size="sm" className="shrink-0" aria-hidden="true" /> : null}
          <span className="truncate">{title}</span>
        </h3>
        {hint !== undefined ? (
          <span className={cn("text-ui-sm text-text-muted tabular-nums", action === undefined && "ml-auto")}>{hint}</span>
        ) : null}
        {action !== undefined ? <div className="ml-auto flex items-center gap-1">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}
