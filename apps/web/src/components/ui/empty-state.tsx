import * as React from "react";
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "./icon";
import { Illustration, type IllustrationName, type IllustrationSize } from "./illustration";

/**
 * Nothing here yet, and what to do about it: an illustration (UI 9) or an icon, one line that says
 * what is missing, a line on how to fill it, and the action that does. Centred in the space it is
 * given. An illustration is for the moments people start, wait or find nothing (onboarding,
 * sign-in, pairing, an empty board, no chats, no results, a clean tree, offline); dense lists and
 * small panels keep the icon or plain text. The illustration is decorative: the title says it.
 */
function EmptyState({
  icon,
  mark,
  illustration,
  illustrationSize = "sm",
  tile = false,
  title,
  description,
  action,
  className,
  ...props
}: Omit<React.ComponentProps<"div">, "title"> & {
  readonly icon?: IconName;
  /** A brand's own mark in place of the icon. */
  readonly mark?: React.ReactNode;
  /** A UI 8 drawing in place of the icon (a clean tree, a first run, an error): wins over `icon`. */
  readonly illustration?: IllustrationName;
  /** `sm` (default: columns, side panels) or larger where the empty state is the whole screen. */
  readonly illustrationSize?: IllustrationSize;
  /** The icon in the larger bordered tile (a board with no card). */
  readonly tile?: boolean;
  readonly title: React.ReactNode;
  readonly description?: React.ReactNode;
  readonly action?: React.ReactNode;
}) {
  return (
    <div
      data-slot="empty-state"
      data-illustration={illustration}
      className={cn("flex flex-col items-center justify-center gap-4 px-8 py-12 text-center", className)}
      {...props}
    >
      {illustration !== undefined ? (
        <Illustration name={illustration} size={illustrationSize} />
      ) : mark !== undefined ? (
        mark
      ) : icon === undefined ? null : (
        <span
          data-slot="empty-tile"
          className={cn(
            "flex shrink-0 items-center justify-center",
            tile ? "size-12 rounded-card border border-sidebar-line bg-s3-fill text-text" : "size-10 rounded-lg bg-surface-2 text-text-muted",
          )}
        >
          {tile ? <Icon name={icon} size="lg" /> : <Icon name={icon} size="lg" weight="duotone" />}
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
