import * as React from "react";
import { cn } from "@/lib/utils";
import { Icon } from "./icon";

/*
 * A section of a page (Settings, a panel): a header, then its rows in one grouped surface.
 * Sections stack with `gap-8` (32 px) in Settings; a section's header sits `gap-3` (12 px) above its group (roomier, 2026-12-19).
 */

/** A titled region. `title` names it for assistive tech too. */
function Section({
  title,
  icon,
  description,
  actions,
  grouped = true,
  level = 3,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"section">, "title"> & {
  readonly title: string;
  /** What kind of rows these are, before the title (a `TintedIcon`). */
  readonly icon?: React.ReactNode;
  readonly description?: React.ReactNode;
  readonly actions?: React.ReactNode;
  /** Rows in one bordered surface with hairlines between them (default), or free content. */
  readonly grouped?: boolean;
  /** The title's heading level: 3 (default, under a page's h2), or 2 straight under a page's h1. */
  readonly level?: 2 | 3;
}) {
  return (
    <section data-slot="section" aria-label={title} className={cn("flex flex-col gap-3", className)} {...props}>
      <SectionHeader title={title} icon={icon} description={description} actions={actions} level={level} />
      {grouped ? <SectionGroup>{children}</SectionGroup> : children}
    </section>
  );
}

/** A section's title line: optional icon, title, optional description, optional trailing actions. */
function SectionHeader({
  title,
  icon,
  description,
  actions,
  level = 3,
  className,
  ...props
}: Omit<React.ComponentProps<"div">, "title"> & {
  readonly title: React.ReactNode;
  readonly icon?: React.ReactNode;
  readonly description?: React.ReactNode;
  readonly actions?: React.ReactNode;
  readonly level?: 2 | 3;
}) {
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <div data-slot="section-header" className={cn("flex gap-3", icon === undefined ? "items-end" : "items-center", className)} {...props}>
      {icon === undefined ? null : <span className="flex shrink-0 items-center">{icon}</span>}
      <div className="flex min-w-0 flex-1 flex-col gap-0.75">
        <Heading className="text-ui-base font-semibold text-text">{title}</Heading>
        {description === undefined ? null : <p className="text-ui-sm text-text-muted">{description}</p>}
      </div>
      {actions === undefined ? null : <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/**
 * Rows of a section in one surface (UI v3 `.s3-group`): a 12 px card face with a quiet hairline,
 * and a hairline between rows that starts at their inset (styles.css, `section-group`).
 */
function SectionGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="section-group"
      className={cn("flex flex-col rounded-card border border-sidebar-line bg-surface", className)}
      {...props}
    />
  );
}

/**
 * A `Section` whose rows fold away: its title is the toggle (a button with `aria-expanded`, as a
 * WAI-ARIA accordion header), and a closed section keeps only its header line. Controlled.
 */
function CollapsibleSection({
  title,
  leading,
  count,
  description,
  actions,
  open,
  onOpenChange,
  grouped = true,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"section">, "title"> & {
  readonly title: string;
  /** Before the title, inside the toggle (a project's letter tile). */
  readonly leading?: React.ReactNode;
  /** After the title, inside the toggle: how many rows it holds. */
  readonly count?: number;
  readonly description?: React.ReactNode;
  readonly actions?: React.ReactNode;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly grouped?: boolean;
}) {
  const bodyId = React.useId();
  return (
    <section
      data-slot="section"
      data-state={open ? "open" : "closed"}
      aria-label={title}
      className={cn("flex flex-col gap-3", className)}
      {...props}
    >
      <SectionHeader
        title={
          <button
            type="button"
            data-slot="section-toggle"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={() => onOpenChange(!open)}
            className={cn(
              "flex max-w-full min-w-0 items-center rounded-sm text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              leading === undefined && count === undefined ? "gap-1.5" : "gap-2",
            )}
          >
            <Icon
              name="chevronRight"
              size="sm"
              className={cn("text-text-muted transition-transform duration-(--motion-fast) ease-(--motion-easing)", open && "rotate-90")}
            />
            {leading}
            <span className="truncate">{title}</span>
            {count === undefined ? null : (
              <span data-slot="section-count" className="font-mono text-ui-xs font-normal text-text-muted tabular-nums">
                {count}
              </span>
            )}
          </button>
        }
        description={description}
        actions={actions}
      />
      <div id={bodyId} hidden={!open}>
        {grouped ? <SectionGroup>{children}</SectionGroup> : children}
      </div>
    </section>
  );
}

export { CollapsibleSection, Section, SectionGroup, SectionHeader };
