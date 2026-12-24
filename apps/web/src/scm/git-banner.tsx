import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/ui/icon";

/** What stands in the way of the branch, under the header: one title, one line, its buttons at the end. */
export function GitBanner({
  icon,
  title,
  text,
  detail,
  children,
  ...props
}: {
  readonly icon: IconName;
  readonly title: string;
  readonly text: string;
  /** git's own words, shown under the line once asked for. */
  readonly detail?: string | null;
  readonly children: ReactNode;
  readonly "data-testid"?: string;
}) {
  return (
    <div role="alert" className="flex shrink-0 flex-col gap-2.5 border-b border-sidebar-line bg-s3-fill py-3 pr-3.5 pl-4" {...props}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Icon name={icon} size="md" className={icon === "warning" ? "text-status-warning" : "text-s3-muted"} />
        <div className="flex min-w-48 flex-1 flex-col gap-0.5">
          <span className="text-ui-row font-semibold text-text">{title}</span>
          <span className="text-ui-sm text-s3-muted">{text}</span>
        </div>
        <div className="flex items-center gap-1.5">{children}</div>
      </div>
      {detail == null ? null : (
        <pre data-testid="scm-banner-detail" className="max-h-40 overflow-auto rounded-lg bg-surface p-3 font-mono text-ui-sm whitespace-pre-wrap text-s3-muted shadow-hairline">
          {detail}
        </pre>
      )}
    </div>
  );
}

/** The banners' buttons: 32 px tall. */
export const BANNER_BUTTON = "h-8 rounded-md px-3.5 text-ui-sm";
