import * as React from "react";
import { cn } from "@/lib/utils";

/*
 * A section of a page (Settings, a panel): a header, then its rows in one grouped surface.
 * Sections stack with `gap-6` (24 px); a section's header sits `gap-3` (12 px) above its group.
 */

/** A titled region. `title` names it for assistive tech too. */
function Section({
  title,
  description,
  actions,
  grouped = true,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"section">, "title"> & {
  readonly title: string;
  readonly description?: React.ReactNode;
  readonly actions?: React.ReactNode;
  /** Rows in one bordered surface with hairlines between them (default), or free content. */
  readonly grouped?: boolean;
}) {
  return (
    <section data-slot="section" aria-label={title} className={cn("flex flex-col gap-3", className)} {...props}>
      <SectionHeader title={title} description={description} actions={actions} />
      {grouped ? <SectionGroup>{children}</SectionGroup> : children}
    </section>
  );
}

/** A section's title line: title, optional description, optional trailing actions. */
function SectionHeader({
  title,
  description,
  actions,
  className,
  ...props
}: Omit<React.ComponentProps<"div">, "title"> & {
  readonly title: React.ReactNode;
  readonly description?: React.ReactNode;
  readonly actions?: React.ReactNode;
}) {
  return (
    <div data-slot="section-header" className={cn("flex items-end gap-3", className)} {...props}>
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

export { Section, SectionGroup, SectionHeader };
