import * as React from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Icon } from "./icon";

/**
 * Nothing here yet, and what to do about it: an icon, one line that says what is missing, a
 * line on how to fill it, and the action that does. Centred in the space it is given.
 */
function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  ...props
}: Omit<React.ComponentProps<"div">, "title"> & {
  readonly icon?: LucideIcon;
  readonly title: React.ReactNode;
  readonly description?: React.ReactNode;
  readonly action?: React.ReactNode;
}) {
  return (
    <div
      data-slot="empty-state"
      className={cn("flex flex-col items-center justify-center gap-3 px-6 py-10 text-center", className)}
      {...props}
    >
      {icon === undefined ? null : (
        <span className="flex size-10 items-center justify-center rounded-lg bg-surface-2 text-text-muted">
          <Icon icon={icon} size="lg" />
        </span>
      )}
      <div className="flex max-w-sm flex-col gap-1">
        <p className="text-ui-md font-medium text-text">{title}</p>
        {description === undefined ? null : <p className="text-ui-sm text-text-muted">{description}</p>}
      </div>
      {action === undefined ? null : <div className="flex items-center gap-2 pt-1">{action}</div>}
    </div>
  );
}

export { EmptyState };
