"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";
import { useOverlayRoot } from "./overlay-root";
import { Icon } from "./icon";
import { MENU_LABEL, MENU_ROW, MENU_SURFACE, MenuRowBody, MenuRowCheck, MenuRowChildren, MenuShortcutKeys, hasRowSlots, type MenuRowSlots } from "./menu-row";

/*
 * Not modal by default: a modal menu marks everything behind it `aria-hidden` while that content
 * stays focusable, which axe reports as `aria-hidden-focus` (the audit's G07 and G08). A
 * non-modal menu still closes on Escape, on an outside press and on selection. Its outside press
 * is not swallowed: it also activates what is under the pointer (a click on "New chat" with the
 * menu open closes the menu and starts a chat). So a menu must not open over a destructive
 * control; none does (the sidebar, move and worktree menus sit over cards, rows and a composer).
 * Such a menu would pass `modal` explicitly.
 */
function DropdownMenu({ modal = false, ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  return <DropdownMenuPrimitive.Root data-slot="dropdown-menu" modal={modal} {...props} />;
}

function DropdownMenuPortal({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Portal>) {
  return <DropdownMenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />;
}

function DropdownMenuTrigger({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  return <DropdownMenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />;
}

function DropdownMenuContent({
  className,
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  const container = useOverlayRoot();
  return (
    <DropdownMenuPrimitive.Portal container={container}>
      <DropdownMenuPrimitive.Content
        data-slot="dropdown-menu-content"
        sideOffset={sideOffset}
        className={cn(
          MENU_SURFACE,
          "max-h-(--radix-dropdown-menu-content-available-height) min-w-48 origin-(--radix-dropdown-menu-content-transform-origin)",
          className,
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

function DropdownMenuGroup({ ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Group>) {
  return <DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
}

/**
 * A row. Plain children render as before; the slots (`icon`, `description`, `meta`, `shortcut`)
 * lay it out as icon + label (+ a muted line) + a right-side hint or keycaps.
 */
function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  icon,
  description,
  meta,
  shortcut,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> &
  MenuRowSlots & {
    inset?: boolean;
    variant?: "default" | "destructive";
  }) {
  const slots = { icon, description, meta, shortcut };
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        MENU_ROW,
        "data-[inset]:pl-8 data-[variant=destructive]:text-danger-text [&_svg:not([class*='text-'])]:text-text-muted data-[variant=destructive]:*:[svg]:text-danger-text! data-[variant=destructive]:[&_[data-slot=menu-row-icon]]:text-danger-text",
        className,
      )}
      {...props}
    >
      {hasRowSlots(slots) ? <MenuRowBody {...slots}>{children}</MenuRowBody> : children}
    </DropdownMenuPrimitive.Item>
  );
}

/** A toggle row: the check sits at the row's right end when it is on. */
function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  icon,
  description,
  meta,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem> & Omit<MenuRowSlots, "shortcut">) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      className={cn(MENU_ROW, "[&_svg:not([class*='text-'])]:text-text-muted", className)}
      checked={checked}
      {...props}
    >
      <MenuRowChildren icon={icon} description={description} meta={meta}>
        {children}
      </MenuRowChildren>
      <MenuRowCheck>
        <DropdownMenuPrimitive.ItemIndicator className="flex">
          <Icon name="check" size="sm" className="text-text" />
        </DropdownMenuPrimitive.ItemIndicator>
      </MenuRowCheck>
    </DropdownMenuPrimitive.CheckboxItem>
  );
}

function DropdownMenuRadioGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return <DropdownMenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />;
}

/** One choice of a radio group: the chosen row carries a check at its right end. */
function DropdownMenuRadioItem({
  className,
  children,
  icon,
  description,
  meta,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem> & Omit<MenuRowSlots, "shortcut">) {
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      className={cn(MENU_ROW, "[&_svg:not([class*='text-'])]:text-text-muted", className)}
      {...props}
    >
      <MenuRowChildren icon={icon} description={description} meta={meta}>
        {children}
      </MenuRowChildren>
      <MenuRowCheck>
        <DropdownMenuPrimitive.ItemIndicator className="flex">
          <Icon name="check" size="sm" className="text-text" />
        </DropdownMenuPrimitive.ItemIndicator>
      </MenuRowCheck>
    </DropdownMenuPrimitive.RadioItem>
  );
}

/** A section label above a group of rows. */
function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label> & {
  inset?: boolean;
}) {
  return (
    <DropdownMenuPrimitive.Label
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(MENU_LABEL, "data-[inset]:pl-8", className)}
      {...props}
    />
  );
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("mx-1.5 my-1 h-px bg-sidebar-line", className)}
      {...props}
    />
  );
}

/**
 * The right-side shortcut of a row. A string ("⌘N") is drawn as keycaps; other children (a
 * `KbdGroup`) are placed as given.
 */
function DropdownMenuShortcut({ className, children, ...props }: React.ComponentProps<"span">) {
  if (typeof children === "string") return <MenuShortcutKeys keys={children} className={className} />;
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn("ml-auto pl-3 text-ui-sm text-text-muted", className)}
      {...props}
    >
      {children}
    </span>
  );
}

function DropdownMenuSub({ ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Sub>) {
  return <DropdownMenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  icon,
  description,
  meta,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger> &
  Omit<MenuRowSlots, "shortcut"> & {
    inset?: boolean;
  }) {
  const slots = { icon, description, meta };
  return (
    <DropdownMenuPrimitive.SubTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        MENU_ROW,
        "data-[inset]:pl-8 data-[state=open]:bg-s3-fill-2 [&_svg:not([class*='text-'])]:text-text-muted",
        className,
      )}
      {...props}
    >
      {hasRowSlots(slots) ? <MenuRowBody {...slots}>{children}</MenuRowBody> : children}
      <Icon name="chevronRight" size="sm" className={hasRowSlots(slots) ? "ml-1" : "ml-auto"} />
    </DropdownMenuPrimitive.SubTrigger>
  );
}

function DropdownMenuSubContent({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  return (
    // Beside its menu, not in it: a menu clips what is inside.
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.SubContent
        data-slot="dropdown-menu-sub-content"
        className={cn(MENU_SURFACE, "min-w-44 origin-(--radix-dropdown-menu-content-transform-origin)", className)}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
};
