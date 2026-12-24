import type * as React from "react";
import { Avatar } from "@/components/ui/avatar";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { PrTone } from "./git-pr-view";
import { initialOf } from "./scm-view";

/*
 * UI v3 Git page (GitSlack.dc.html): the pieces its tabs share. A tab's bar of filters under the
 * tabs (`.s3-*` 16/24/12 padding, roomier), a full-width list of 52 px rows on hairlines (`.s3-list` /
 * `.s3-li`), a quiet label (`.s3-lbl`), a search field (`.s3-field`) and who made something:
 * the agent's mark or the person's initial.
 */

/** The drawing's second button: filled, no ring (with `variant="ghost"`). */
export const FILLED = "bg-s3-fill enabled:hover:bg-s3-fill-2 disabled:text-s3-muted disabled:opacity-100";

/** The Code tab's two columns (one over the other when the page is narrow) and its left one. */
export const SPLIT = "flex min-h-0 flex-1 flex-col overflow-auto @2xl:flex-row @2xl:overflow-hidden";
export const ASIDE = "flex shrink-0 flex-col border-sidebar-line max-@2xl:border-b @2xl:min-h-0 @2xl:w-72.25 @2xl:border-r";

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

const INITIAL = { xs: "size-3.75 text-[8px]", sm: "size-4 text-[8px]", md: "size-6 text-[9px]", lg: "size-7 text-ui-xs" } as const;

/** A person's initial on a quiet disc (the Code tab, a pull request's page). Their name is beside it. */
export function Initial({ name, size, className, ...props }: React.ComponentProps<"span"> & { readonly name: string; readonly size: keyof typeof INITIAL }) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-flex shrink-0 items-center justify-center rounded-full bg-s3-fill leading-none font-semibold text-text select-none", INITIAL[size], className)}
      {...props}
    >
      {initialOf(name)}
    </span>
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

/** One word of the toolbar: pressed on a soft fill. */
export function BarButton({ className, ...props }: React.ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-7 shrink-0 items-center rounded-md px-2.75 text-ui-base font-medium whitespace-nowrap text-s3-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring/60 aria-pressed:bg-s3-fill aria-pressed:text-text aria-selected:bg-s3-fill aria-selected:text-text",
        className,
      )}
      {...props}
    />
  );
}

const MARK = {
  good: { name: "check", className: "text-status-success" },
  bad: { name: "close", className: "text-status-danger" },
  warn: { name: "warning", className: "text-status-warning" },
  wait: { name: "clock", className: "text-status-warning" },
  none: { name: "clock", className: "text-s3-muted" },
} as const satisfies Record<PrTone, { readonly name: string; readonly className: string }>;

/** A check's or a review's mark. */
export const ToneMark = ({ tone }: { readonly tone: PrTone }) => <Icon name={MARK[tone].name} size="sm" className={MARK[tone].className} />;
