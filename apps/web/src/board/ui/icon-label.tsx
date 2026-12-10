import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "@/components/ui/icon";

export interface IconLabelProps {
  /** An icon (`Icon` name): drawn at 14 px in the muted tone, hidden from assistive tech (the words carry it). */
  readonly icon: IconName;
  readonly children: ReactNode;
  readonly className?: string;
  readonly iconClassName?: string;
}

/** An icon beside its words: the board's small heading and label unit. */
export function IconLabel({ icon, children, className, iconClassName }: IconLabelProps) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      <Icon name={icon} size="sm" className={cn("shrink-0 text-text-muted", iconClassName)} aria-hidden="true" />
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}
