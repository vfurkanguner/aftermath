import * as React from "react";
import { cn } from "@/lib/utils";
import { Icon } from "./icon";

/*
 * A section of a page (Settings, a panel): a header, then its rows in one grouped surface.
 * Sections stack with `gap-6` (24 px); a section's header sits `gap-3` (12 px) above its group.
 */

/** A titled region. `title` names it for assistive tech too. */
function Section({
  title,
  icon,
  description,
  actions,
  grouped = true,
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
}) {
  return (
    <section data-slot="section" aria-label={title} className={cn("flex flex-col gap-3", className)} {...props}>
      <SectionHeader title={title} icon={icon} description={description} actions={actions} />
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
  className,
  ...props
}: Omit<React.ComponentProps<"div">, "title"> & {
  readonly title: React.ReactNode;
  readonly icon?: React.ReactNode;
  readonly description?: React.ReactNode;
  readonly actions?: React.ReactNode;
}) {
  return (
    <div data-slot="section-header" className={cn("flex gap-3", icon === undefined ? "items-end" : "items-center", className)} {...props}>
      {icon === undefined ? null : <span className="flex shrink-0 items-center">{icon}</span>}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h3 className="text-ui-base font-semibold text-text">{title}</h3>
        {description === undefined ? null : <p className="text-ui-sm text-text-muted">{description}</p>}
      </div>
      {actions === undefined ? null : <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Rows of a section in one surface, a hairline between each. */
function SectionGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="section-group"
      className={cn("flex flex-col divide-y divide-border rounded-xl border border-border bg-surface", className)}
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
            className="flex max-w-full min-w-0 items-center gap-1.5 rounded-sm text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <Icon
              name="chevronRight"
              size="sm"
              className={cn("text-text-muted transition-transform duration-(--motion-fast) ease-(--motion-easing)", open && "rotate-90")}
            />
            <span className="truncate">{title}</span>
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
