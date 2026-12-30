import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** One line of news about Aftermath Cloud, with what to do about it: a warning, a failure, or plain. */
export function CloudNotice({
  tone = "neutral",
  icon,
  title,
  note,
  className,
  children,
  ...props
}: {
  readonly tone?: "neutral" | "warning" | "danger";
  readonly icon?: IconName | ReactNode;
  readonly title: string;
  readonly note?: string | undefined;
  readonly className?: string;
  readonly children?: ReactNode;
  readonly "data-testid"?: string;
  readonly "data-box"?: string;
}) {
  const mark = icon ?? "warning";
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      {...props}
      className={cn("flex items-center gap-3 rounded-lg px-3.5 py-2.5", tone === "warning" ? "bg-status-warning-bg" : tone === "danger" ? "bg-status-danger-bg" : "bg-surface-2", className)}
    >
      {typeof mark === "string" ? <Icon name={mark as IconName} className={tone === "warning" ? "text-status-warning" : tone === "danger" ? "text-status-danger" : "text-text"} /> : mark}
      <span className="flex min-w-0 flex-1 flex-col text-ui-base text-text">
        {title}
        {note === undefined ? null : <span className="text-ui-sm text-text-muted">{note}</span>}
      </span>
      {children}
    </div>
  );
}
