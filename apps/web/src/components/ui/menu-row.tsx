import * as React from "react";
import { IS_MAC, joinKeys, orderedKeys } from "@/lib/os";
import { cn } from "@/lib/utils";
import { Icon, isIconName, type IconName } from "./icon";

/*
 * The parts of one menu row, shared by `dropdown-menu`, `context-menu`, `select` and `combobox`
 * (UI v3 menus: SidebarSlack's board picker, ComposerSlack's pickers, GitSlack's branch menu).
 * A row is a leading icon, a label with an optional muted line under it, and an optional
 * right-side hint (a count, a time) or shortcut drawn as keycaps.
 */

/** The row's slots. Any of them turns the row into icon + label (+ description) + meta. */
export type MenuRowSlots = {
  /** A semantic icon name, or any node (an agent logo, an avatar), in an 18 px box. */
  icon?: IconName | React.ReactElement;
  /** A second, muted line under the label (an email, a path, "3 open · 1 running"). */
  description?: React.ReactNode;
  /** A right-aligned hint: a count, a time, a state. */
  meta?: React.ReactNode;
  /** A keyboard shortcut, drawn as keycaps on the right ("⌘K", or ["⌘", "⇧", "K"]). */
  shortcut?: string | ReadonlyArray<string>;
};

export const hasRowSlots = (s: MenuRowSlots): boolean =>
  s.icon !== undefined || s.description !== undefined || s.meta !== undefined || s.shortcut !== undefined;

/** The 18 px leading icon box; a name draws the semantic icon, any other node is placed as is. */
export function MenuRowIcon({ icon, className }: { icon: IconName | React.ReactElement; className?: string }) {
  return (
    <span data-slot="menu-row-icon" aria-hidden="true" className={cn("flex size-4.5 shrink-0 items-center justify-center text-text-muted", className)}>
      {typeof icon === "string" && isIconName(icon) ? <Icon name={icon} size="md" /> : icon}
    </span>
  );
}

/** Splits "⌘⇧K" (or "Ctrl+Shift+K") into keys; an array is taken as given. */
export const shortcutKeys = (s: string | ReadonlyArray<string>): ReadonlyArray<string> => {
  if (typeof s !== "string") return orderedKeys(s);
  if (!IS_MAC) return s.split(/(?<=.)\+(?=.)/u);
  const mods = /^[⌘⇧⌥⌃]*/u.exec(s)?.[0] ?? "";
  const rest = s.slice(mods.length);
  return [...mods, ...(rest === "" ? [] : [rest])];
};

/** A shortcut as small keycaps, read as one string. */
export function MenuShortcutKeys({ keys, className }: { keys: string | ReadonlyArray<string>; className?: string }) {
  const list = shortcutKeys(keys);
  return (
    <span data-slot="menu-shortcut" aria-label={joinKeys(list)} className={cn("ml-auto inline-flex shrink-0 items-center gap-0.5 pl-3", className)}>
      {list.map((k, i) => (
        <kbd
          key={`${k}-${i}`}
          aria-hidden="true"
          className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-sm bg-s3-fill px-1 font-sans text-ui-xs leading-none font-medium text-text-muted"
        >
          {k}
        </kbd>
      ))}
    </span>
  );
}

/**
 * The row's body: icon, label (and description), then meta or shortcut. Rendered only when a slot
 * is given; a row without slots keeps its children as they are (every existing menu).
 */
export function MenuRowBody({
  icon,
  description,
  meta,
  shortcut,
  children,
}: MenuRowSlots & { children?: React.ReactNode }) {
  return (
    <>
      {icon !== undefined && icon !== null ? <MenuRowIcon icon={icon} /> : null}
      <span data-slot="menu-row-label" className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="truncate">{children}</span>
        {description !== undefined && description !== null ? (
          <span data-slot="menu-row-description" className="truncate text-ui-xs leading-snug text-text-muted">
            {description}
          </span>
        ) : null}
      </span>
      {meta !== undefined && meta !== null ? (
        <span data-slot="menu-row-meta" className="ml-auto shrink-0 pl-3 text-ui-sm text-text-muted tabular-nums">
          {meta}
        </span>
      ) : null}
      {shortcut !== undefined ? <MenuShortcutKeys keys={shortcut} /> : null}
    </>
  );
}

/** The selected item's check, right-aligned (UI v3: SidebarSlack's board picker). */
export function MenuRowCheck({ children }: { children?: React.ReactNode }) {
  return (
    <span data-slot="menu-row-check" className="ml-auto flex size-4 shrink-0 items-center justify-center pl-0 text-text">
      {children ?? <Icon name="check" size="sm" />}
    </span>
  );
}

/** One class for every menu row: 32 px, 8 px sides, 8 px gap, a soft wash when highlighted. */
export const MENU_ROW_BASE =
  "relative flex min-h-8 w-full cursor-default items-center gap-2 rounded-md px-2 py-1 text-ui-base text-text outline-hidden select-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-icon-md";
/** Radix marks a disabled row with a bare `data-disabled`. (cmdk writes `data-disabled="false"` too: the combobox uses the base.) */
export const MENU_ROW = `${MENU_ROW_BASE} data-[disabled]:pointer-events-none data-[disabled]:opacity-50`;

/** The section label above a group of rows. */
export const MENU_LABEL = "px-2 pt-2 pb-1 text-ui-xs font-semibold text-text-muted";

/** The surface every menu, select list and combobox shares (styles.css finishes it by `data-slot`). */
export const MENU_SURFACE = "z-50 overflow-x-hidden overflow-y-auto rounded-xl border border-menu-border bg-menu-bg p-1.5 text-text shadow-menu outline-hidden";

/**
 * A checkable row's content (the check comes after it): the slots' layout when one is given,
 * otherwise the children in a flexible box that leaves the check its place at the right.
 */
export function MenuRowChildren({ children, ...slots }: MenuRowSlots & { children?: React.ReactNode }) {
  if (hasRowSlots(slots)) return <MenuRowBody {...slots}>{children}</MenuRowBody>;
  return <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>;
}
