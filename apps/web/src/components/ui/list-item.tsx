import * as React from "react";
import { Slot } from "radix-ui";
import { cn } from "@/lib/utils";

/**
 * One row of a list: a leading icon (at least 20 px; an avatar may be larger), a title, a line of meta under it, trailing content (a badge,
 * a time, an action). 12 px between parts, 12 px inset (roomier, 2026-12-19). `asChild` renders it as the given
 * element (a button, a link), so a whole row can be one target; `selected` marks the current row.
 */
function ListItem({
  icon,
  title,
  meta,
  trailing,
  selected = false,
  asChild = false,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "title"> & {
  readonly icon?: React.ReactNode;
  readonly title: React.ReactNode;
  readonly meta?: React.ReactNode;
  readonly trailing?: React.ReactNode;
  readonly selected?: boolean;
  readonly asChild?: boolean;
}) {
  const Comp = asChild ? Slot.Root : "div";
  const body = (
    <>
      {icon === undefined ? null : (
        <span data-slot="list-item-icon" className="flex min-h-5 min-w-5 shrink-0 items-center justify-center text-text-muted">
          {icon}
        </span>
      )}
      <span data-slot="list-item-text" className="flex min-w-0 flex-1 flex-col">
        <span data-slot="list-item-title" className="truncate text-ui-base text-text">
          {title}
        </span>
        {meta === undefined ? null : (
          <span data-slot="list-item-meta" className="truncate text-ui-sm text-text-muted">
            {meta}
          </span>
        )}
      </span>
      {trailing === undefined ? null : (
        <span data-slot="list-item-trailing" className="flex shrink-0 items-center gap-2 text-ui-sm text-text-muted">
          {trailing}
        </span>
      )}
    </>
  );
  return (
    <Comp
      data-slot="list-item"
      data-selected={selected ? true : undefined}
      className={cn(
        "flex w-full items-center gap-3 rounded-md px-3 py-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 data-selected:bg-selected-row [button&]:enabled:hover:bg-surface-2 [a&]:hover:bg-surface-2",
        className,
      )}
      {...props}
    >
      {asChild && React.isValidElement<{ children?: React.ReactNode }>(children)
        ? React.cloneElement(children, undefined, body)
        : body}
    </Comp>
  );
}

export { ListItem };
