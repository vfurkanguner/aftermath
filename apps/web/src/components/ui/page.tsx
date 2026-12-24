import * as React from "react";
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "./icon";

/*
 * A global page of the content panel (UI v3, design `ScheduledSlack`, `SkillsSlack`, `UsageSlack`):
 *  - `PageHeader`: the 56 px head (`.s3-head`, roomier): a muted glyph and the 16 px bold title on the left,
 *    the page's controls on the right, a hairline under it.
 *  - `PageBody`: the scrolling column under it, centred at 760 px.
 *  - `PageEmpty`: nothing here yet, centred in the page: the neutral drawing (a soft ring, two faint
 *    cards and the page's duotone glyph on a raised tile), one title and one button.
 */

function PageHeader({
  icon,
  title,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"header">, "title"> & {
  /** Left out where the title is a switch between pages. */
  readonly icon?: IconName;
  readonly title: React.ReactNode;
}) {
  return (
    <header
      data-slot="page-header"
      className={cn("flex h-14 shrink-0 items-center gap-3 border-b border-sidebar-line pr-4 pl-6", className)}
      {...props}
    >
      <h2 className="mr-auto flex min-w-0 items-center gap-1.5 text-ui-dialog font-bold whitespace-nowrap text-text">
        {icon === undefined ? null : <Icon name={icon} size="md" className="shrink-0 text-s3-muted" />}
        <span className={cn(typeof title === "string" && "truncate")}>{title}</span>
      </h2>
      {children}
    </header>
  );
}

/** `className` styles the centred column (a wider page passes its own `max-w-*`). */
function PageBody({ className, children, ...props }: React.ComponentProps<"div">) {
  return (
    <div data-slot="page-body" className="min-h-0 flex-1 overflow-y-auto" {...props}>
      <div className={cn("mx-auto flex w-full max-w-190 flex-col gap-6 px-8 pt-7 pb-10", className)}>{children}</div>
    </div>
  );
}

/** The theme's text at `pct` % over nothing: the drawing's washes and hairlines. */
const tone = (pct: number) => `color-mix(in srgb, var(--text) ${pct}%, transparent)`;

/** The neutral empty drawing (200 × 140), its glyph in the duotone weight on the raised tile; decorative (the title says it). */
function EmptyArt({ icon }: { readonly icon: IconName }) {
  return (
    <span data-slot="empty-art" aria-hidden="true" className="relative block h-35 w-50 shrink-0">
      <svg viewBox="0 0 200 140" width="200" height="140" fill="none" aria-hidden="true" className="absolute inset-0">
        <circle cx="100" cy="70" r="64" fill={tone(3)} />
        <circle cx="100" cy="70" r="46" fill={tone(4)} />
        <rect x="62" y="40" width="60" height="60" rx="16" transform="rotate(-10 92 70)" fill="var(--surface)" stroke={tone(10)} />
        <rect x="78" y="40" width="60" height="60" rx="16" transform="rotate(8 108 70)" fill="var(--surface)" stroke={tone(10)} />
        <rect x="68" y="36" width="64" height="64" rx="18" fill="var(--surface-2)" stroke={tone(16)} />
        <circle cx="150" cy="34" r="2.5" fill={tone(25)} />
        <circle cx="46" cy="96" r="2" fill={tone(20)} />
        <circle cx="160" cy="104" r="1.5" fill={tone(20)} />
      </svg>
      <Icon name={icon} size="auto" weight="duotone" className="absolute top-12.5 left-20.5 size-9 text-text" />
    </span>
  );
}

function PageEmpty({
  icon,
  title,
  action,
  className,
  ...props
}: Omit<React.ComponentProps<"div">, "title"> & {
  readonly icon: IconName;
  readonly title: string;
  readonly action?: React.ReactNode;
}) {
  return (
    <div
      data-slot="page-empty"
      className={cn("flex min-h-0 flex-1 flex-col items-center justify-center gap-3.5 px-6 pb-15", className)}
      {...props}
    >
      <EmptyArt icon={icon} />
      <h2 className="text-ui-headline font-bold text-text">{title}</h2>
      {action}
    </div>
  );
}

export { EmptyArt, PageBody, PageEmpty, PageHeader };
