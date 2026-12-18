"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { Select as SelectPrimitive } from "radix-ui";
import { useOverlayRoot } from "./overlay-root";
import { Icon, type IconName } from "./icon";
import { MENU_LABEL, MENU_ROW, MenuRowIcon } from "./menu-row";

function Select({ ...props }: React.ComponentProps<typeof SelectPrimitive.Root>) {
  return <SelectPrimitive.Root data-slot="select" {...props} />;
}

function SelectGroup({ ...props }: React.ComponentProps<typeof SelectPrimitive.Group>) {
  return <SelectPrimitive.Group data-slot="select-group" {...props} />;
}

function SelectValue({ ...props }: React.ComponentProps<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value data-slot="select-value" {...props} />;
}

/** The field-like trigger's classes, shared with the combobox trigger so both read as one control. */
export const FIELD_TRIGGER =
  "flex w-fit min-w-0 items-center gap-2 rounded-lg border border-sidebar-line bg-transparent px-3 text-ui-base whitespace-nowrap text-text transition-[color,background-color,box-shadow] outline-none hover:bg-s3-fill focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[placeholder]:text-text-muted data-[state=open]:bg-s3-fill data-[size=default]:h-9 data-[size=sm]:h-8 data-[size=xs]:h-7.5 data-[size=xs]:px-2.5 data-[size=xs]:text-ui-sm dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-icon-md [&_svg:not([class*='text-'])]:text-text-muted";

/**
 * A field-like button: an optional leading `icon` (an agent logo, a folder, a branch), the value
 * (or the placeholder, muted), and the up-down caret at the right end.
 */
function SelectTrigger({
  className,
  size = "default",
  icon,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> & {
  /** `xs`: the 30 px, 12 px toolbar select of the v2 design (Usage account, Appearance fonts). */
  size?: "xs" | "sm" | "default";
  /** A leading icon: a semantic name or any node. */
  icon?: IconName | React.ReactElement;
}) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-size={size}
      className={cn(
        FIELD_TRIGGER,
        "justify-between *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:flex-1 *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 *:data-[slot=select-value]:text-left",
        className,
      )}
      {...props}
    >
      {icon !== undefined && icon !== null ? <MenuRowIcon icon={icon} className="size-4" /> : null}
      {children}
      <SelectPrimitive.Icon asChild>
        <Icon name="chevronUpDown" size="sm" className="ml-auto text-text-muted" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

function SelectContent({
  className,
  children,
  position = "item-aligned",
  align = "center",
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content>) {
  const container = useOverlayRoot();
  return (
    <SelectPrimitive.Portal container={container}>
      <SelectPrimitive.Content
        data-slot="select-content"
        className={cn(
          "relative z-50 max-h-(--radix-select-content-available-height) min-w-44 origin-(--radix-select-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-xl border border-menu-border bg-menu-bg text-text shadow-menu",
          position === "popper" &&
            "data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1",
          className,
        )}
        position={position}
        align={align}
        {...props}
      >
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport
          className={cn(
            "p-1.5",
            position === "popper" &&
              "h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)] scroll-my-1",
          )}
        >
          {children}
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

function SelectLabel({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.Label>) {
  return (
    <SelectPrimitive.Label
      data-slot="select-label"
      className={cn(MENU_LABEL, className)}
      {...props}
    />
  );
}

/**
 * One option. `icon` and the label are its text (the trigger shows both once it is chosen);
 * `description` is a muted line under it in the list only. The chosen option carries a check.
 */
function SelectItem({
  className,
  children,
  icon,
  description,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Item> & {
  icon?: IconName | React.ReactElement;
  description?: React.ReactNode;
}) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        MENU_ROW,
        "pr-8 [&_svg:not([class*='text-'])]:text-text-muted *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        description !== undefined && "*:[span]:last:flex-col *:[span]:last:items-start *:[span]:last:gap-px",
        className,
      )}
      {...props}
    >
      <span
        data-slot="select-item-indicator"
        className="absolute right-2 flex size-4 items-center justify-center"
      >
        <SelectPrimitive.ItemIndicator>
          <Icon name="check" size="sm" className="text-text" />
        </SelectPrimitive.ItemIndicator>
      </span>
      {description === undefined ? (
        <SelectPrimitive.ItemText>
          {icon !== undefined && icon !== null ? <MenuRowIcon icon={icon} className="size-4" /> : null}
          {children}
        </SelectPrimitive.ItemText>
      ) : (
        <span className="min-w-0">
          <span className="flex items-center gap-2">
            <SelectPrimitive.ItemText>
              {icon !== undefined && icon !== null ? <MenuRowIcon icon={icon} className="size-4" /> : null}
              {children}
            </SelectPrimitive.ItemText>
          </span>
          <span data-slot="menu-row-description" className="truncate text-ui-xs text-text-muted">
            {description}
          </span>
        </span>
      )}
    </SelectPrimitive.Item>
  );
}

function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Separator>) {
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn("pointer-events-none mx-1.5 my-1 h-px bg-sidebar-line", className)}
      {...props}
    />
  );
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return (
    <SelectPrimitive.ScrollUpButton
      data-slot="select-scroll-up-button"
      className={cn("flex cursor-default items-center justify-center py-1", className)}
      {...props}
    >
      <Icon name="chevronUp" />
    </SelectPrimitive.ScrollUpButton>
  );
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return (
    <SelectPrimitive.ScrollDownButton
      data-slot="select-scroll-down-button"
      className={cn("flex cursor-default items-center justify-center py-1", className)}
      {...props}
    >
      <Icon name="chevronDown" />
    </SelectPrimitive.ScrollDownButton>
  );
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
};
