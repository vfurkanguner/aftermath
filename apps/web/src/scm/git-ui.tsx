import type * as React from "react";
import { Avatar } from "@/components/ui/avatar";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/*
 * UI v3 Git page (GitSlack.dc.html): the pieces its tabs share. A tab's bar of filters under the
 * tabs (`.s3-*` 16/24/12 padding, roomier), a full-width list of 52 px rows on hairlines (`.s3-list` /
 * `.s3-li`), a quiet label (`.s3-lbl`), a search field (`.s3-field`) and who made something:
 * the agent's mark or the person's initial.
 */

/** The filter bar under the tabs. */
export function GitBar({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("flex shrink-0 items-center gap-2 px-6 pt-4 pb-3", className)} {...props} />;
}

/** A full-width list on hairlines. */
export function GitList({ className, ...props }: React.ComponentProps<"ul">) {
  return <ul className={cn("flex flex-col", className)} {...props} />;
}

/** One 52 px row of a `GitList`. */
export function GitRow({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      className={cn("flex min-h-13 items-center gap-3 border-b border-sidebar-line px-6 py-3 text-ui-base text-text hover:bg-s3-fill", className)}
      {...props}
    />
  );
}

/** A row's title over its quiet second line. */
export function GitRowText({ title, sub, className }: { readonly title: React.ReactNode; readonly sub?: React.ReactNode; readonly className?: string }) {
  return (
    <span className={cn("flex min-w-0 flex-1 flex-col gap-0.5", className)}>
      <span className="flex min-w-0 items-center gap-2">{title}</span>
      {sub === undefined ? null : <span className="flex min-w-0 items-center gap-1.25 text-ui-sm text-s3-muted">{sub}</span>}
    </span>
  );
}

/** A quiet column at a row's end (checks, PR, size…), `className` sets its width. */
export function GitCell({ className, ...props }: React.ComponentProps<"span">) {
  return <span className={cn("flex shrink-0 items-center gap-1.25 text-ui-sm text-s3-muted", className)} {...props} />;
}

/** `.s3-lbl`: a label, ref or state on a soft fill. */
export function GitLabel({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      className={cn("inline-flex h-5 shrink-0 items-center gap-1 rounded-md bg-s3-fill px-1.75 text-ui-xs font-medium whitespace-nowrap text-s3-muted", className)}
      {...props}
    />
  );
}

/** `.s3-field`: a filter box with its magnifier. */
export function GitSearch({
  value,
  onChange,
  placeholder,
  className,
  ...props
}: Omit<React.ComponentProps<"input">, "onChange" | "value"> & { readonly value: string; readonly onChange: (v: string) => void }) {
  return (
    <label className={cn("flex h-8 min-w-0 items-center gap-2 rounded-lg bg-surface px-3 shadow-hairline", className)}>
      <Icon name="search" size="sm" className="text-s3-muted" />
      <input
        type="search"
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-0 flex-1 bg-transparent text-ui-sm text-text outline-none placeholder:text-s3-muted"
        {...props}
      />
    </label>
  );
}

/** Who made it: an agent's mark, else the person's initial and name. */
export function GitWho({ name, agent }: { readonly name: string; readonly agent?: boolean }) {
  return (
    <>
      {agent === true ? <Icon name="claude" size="sm" label="An agent" className="text-brand-claude" /> : name === "" ? null : <Avatar name={name} size="xs" />}
      {name === "" ? null : <span className="truncate">{name}</span>}
    </>
  );
}

/** A tab's centred note: loading, nothing found, or why it could not be read. */
export function GitNote({ children, className, ...props }: React.ComponentProps<"div">) {
  return (
    <div className={cn("flex flex-1 items-center justify-center px-6 py-12 text-center text-ui-sm text-s3-muted", className)} {...props}>
      {children}
    </div>
  );
}
