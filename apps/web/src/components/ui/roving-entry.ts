import type * as React from "react";

/**
 * Keeps keyboard focus off a Radix roving-focus container (a tab list, a toolbar): when the
 * container itself takes focus from the keyboard (`:focus-visible`), the focus goes on to its tab
 * stop (the item with `tabindex="0"`, else the first enabled item), as WAI-ARIA asks.
 *
 * Radix does this itself, but skips it while it believes the last focus came from a click: a
 * mouse-down inside the group whose focus never landed on an item (the chosen tab re-rendering the
 * panel under the pointer, a synthetic event) leaves that flag set, and the next Tab into the group
 * stopped on the bare container, with no ring (UI audit `focus-invisible`, AFT-577). A click on the
 * container's empty space is not `:focus-visible` and is left alone.
 */
export function enterRovingGroup(e: React.FocusEvent<HTMLElement>): void {
  const group = e.currentTarget;
  if (e.target !== group || !group.matches(":focus-visible")) return;
  const stop =
    group.querySelector<HTMLElement>('[tabindex="0"]:not(:disabled)') ??
    group.querySelector<HTMLElement>('[tabindex="-1"]:not(:disabled):not([data-disabled])');
  stop?.focus();
}
