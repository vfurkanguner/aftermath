"use client";

import * as React from "react";
import { ContextMenu as ContextMenuPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { useOverlayRoot } from "./overlay-root";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";
import { Icon } from "./icon";

/*
 * A right-click menu with the same look as `dropdown-menu` (the macOS layer in styles.css styles
 * both by `data-slot`). Opens on a right click, a long press, and from the keyboard on the focused
 * trigger with Shift+F10 or the Menu key, at the trigger. The trigger must be focusable for that
 * (a button, a row with `tabIndex`); it should also offer its actions some other way (a "More"
 * button), since a context menu is hidden by nature.
 */

/** Shift+F10 or the ContextMenu key: the keyboard's right click. */
export const isContextMenuKey = (e: Pick<KeyboardEvent, "key" | "shiftKey">): boolean =>
  e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");

/**
 * Whether a keyboard open is still pending once the trigger's `contextmenu` handler has run (Radix
 * opens after it). A real right click or long press (a trusted event) is a pointer open. A disabled
 * trigger, or a consumer that prevented the event, opens no menu at all: a flag left set would make
 * a later long press (which opens without a `contextmenu` event) start on the first item.
 */
export const keyboardOpenPending = (
  pending: boolean,
  e: { trusted: boolean; disabled: boolean; defaultPrevented: boolean },
): boolean => pending && !e.trusted && !e.disabled && !e.defaultPrevented;

/*
 * Whether the trigger opened the menu from the keyboard. Radix decides between "focus the menu"
 * and "focus its first item" from a document-wide flag that any pointer event clears, so a stray
 * pointer event between the key and the open moved the starting point (and every arrow press after
 * it) by one item. A keyboard open always starts on the first item, as the WAI-ARIA menu pattern says.
 */
const KeyboardOpenContext = React.createContext<React.MutableRefObject<boolean> | null>(null);

function ContextMenu({ onOpenChange, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Root>) {
  const keyboardOpen = React.useRef(false);
  return (
    <KeyboardOpenContext.Provider value={keyboardOpen}>
      <ContextMenuPrimitive.Root
        data-slot="context-menu"
        onOpenChange={(open) => {
          // A closed menu leaves no keyboard open pending, whatever happened in between.
          if (!open) keyboardOpen.current = false;
          onOpenChange?.(open);
        }}
        {...props}
      />
    </KeyboardOpenContext.Provider>
  );
}

function ContextMenuTrigger({ onKeyDown, onContextMenu, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
  const keyboardOpen = React.useContext(KeyboardOpenContext);
  return (
    <ContextMenuPrimitive.Trigger
      data-slot="context-menu-trigger"
      onContextMenu={(e) => {
        onContextMenu?.(e);
        if (keyboardOpen) {
          keyboardOpen.current = keyboardOpenPending(keyboardOpen.current, {
            trusted: e.nativeEvent.isTrusted,
            disabled: props.disabled === true,
            defaultPrevented: e.defaultPrevented,
          });
        }
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.defaultPrevented || !isContextMenuKey(e)) return;
        e.preventDefault();
        // Radix opens on `contextmenu` at the event's point: send one at the trigger's centre.
        const el = e.currentTarget;
        const r = el.getBoundingClientRect();
        if (keyboardOpen && props.disabled !== true) keyboardOpen.current = true;
        el.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }),
        );
      }}
      {...props}
    />
  );
}

function ContextMenuContent({ className, onFocus, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Content>) {
  const container = useOverlayRoot();
  const keyboardOpen = React.useContext(KeyboardOpenContext);
  return (
    <ContextMenuPrimitive.Portal container={container}>
      <ContextMenuPrimitive.Content
        data-slot="context-menu-content"
        onFocus={(e) => {
          onFocus?.(e);
          // Radix focuses the menu itself when it opens; after a keyboard open, move on to the first item.
          if (e.target !== e.currentTarget || !keyboardOpen?.current) return;
          keyboardOpen.current = false;
          e.currentTarget.querySelector<HTMLElement>('[role^="menuitem"]:not([data-disabled])')?.focus({ preventScroll: true });
        }}
        className={cn(
          "z-50 max-h-(--radix-context-menu-content-available-height) min-w-48 origin-(--radix-context-menu-content-transform-origin) overflow-x-hidden overflow-y-auto text-popover-foreground",
          className,
        )}
        {...props}
      />
    </ContextMenuPrimitive.Portal>
  );
}

const ITEM =
  "relative flex cursor-default items-center gap-2 px-2 py-1.5 outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-icon-md";

/**
 * `disabledReason` (with `disabled`): why the item cannot run, as a tooltip on hover and in its
 * accessible description, so a greyed-out item never leaves the owner guessing.
 */
function ContextMenuItem({
  className,
  inset,
  variant = "default",
  disabledReason,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
  inset?: boolean;
  variant?: "default" | "destructive";
  disabledReason?: string;
}) {
  const reasonId = React.useId();
  const explained = props.disabled === true && disabledReason !== undefined;
  const item = (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      data-inset={inset}
      data-variant={variant}
      data-disabled-reason={explained ? disabledReason : undefined}
      aria-describedby={explained ? reasonId : undefined}
      className={cn(
        ITEM,
        "data-[inset]:pl-8 data-[variant=destructive]:text-danger-text [&_svg:not([class*='text-'])]:text-text-muted",
        // The tooltip needs the pointer: the item still does nothing (Radix ignores a disabled select).
        explained && "data-[disabled]:pointer-events-auto",
        className,
      )}
      {...props}
    >
      {children}
      {explained ? (
        <span id={reasonId} hidden>
          {disabledReason}
        </span>
      ) : null}
    </ContextMenuPrimitive.Item>
  );
  if (!explained) return item;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{item}</TooltipTrigger>
      <TooltipContent side="right">{disabledReason}</TooltipContent>
    </Tooltip>
  );
}

function ContextMenuCheckboxItem({ className, children, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.CheckboxItem>) {
  return (
    <ContextMenuPrimitive.CheckboxItem data-slot="context-menu-checkbox-item" className={cn(ITEM, "pl-8", className)} {...props}>
      <span className="pointer-events-none absolute left-2 flex size-icon-sm items-center justify-center">
        <ContextMenuPrimitive.ItemIndicator>
          <Icon name="check" className="size-icon-md" />
        </ContextMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.CheckboxItem>
  );
}

function ContextMenuRadioGroup(props: React.ComponentProps<typeof ContextMenuPrimitive.RadioGroup>) {
  return <ContextMenuPrimitive.RadioGroup data-slot="context-menu-radio-group" {...props} />;
}

function ContextMenuRadioItem({ className, children, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.RadioItem>) {
  return (
    <ContextMenuPrimitive.RadioItem data-slot="context-menu-radio-item" className={cn(ITEM, "pl-8", className)} {...props}>
      <span className="pointer-events-none absolute left-2 flex size-icon-sm items-center justify-center">
        <ContextMenuPrimitive.ItemIndicator>
          <Icon name="dot" weight="fill" className="size-2" />
        </ContextMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.RadioItem>
  );
}

function ContextMenuLabel({ className, inset, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Label> & { inset?: boolean }) {
  return (
    <ContextMenuPrimitive.Label
      data-slot="context-menu-label"
      data-inset={inset}
      className={cn("px-2 py-1.5 data-[inset]:pl-8", className)}
      {...props}
    />
  );
}

function ContextMenuSeparator({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Separator>) {
  return <ContextMenuPrimitive.Separator data-slot="context-menu-separator" className={cn("h-px bg-border", className)} {...props} />;
}

function ContextMenuShortcut({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="context-menu-shortcut" className={cn("ml-auto text-ui-sm text-text-muted", className)} {...props} />;
}

function ContextMenuGroup(props: React.ComponentProps<typeof ContextMenuPrimitive.Group>) {
  return <ContextMenuPrimitive.Group data-slot="context-menu-group" {...props} />;
}

function ContextMenuSub(props: React.ComponentProps<typeof ContextMenuPrimitive.Sub>) {
  return <ContextMenuPrimitive.Sub data-slot="context-menu-sub" {...props} />;
}

/** `disabledReason` (with `disabled`): as on `ContextMenuItem`, why the submenu cannot open. */
function ContextMenuSubTrigger({
  className,
  inset,
  children,
  disabledReason,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubTrigger> & { inset?: boolean; disabledReason?: string }) {
  const reasonId = React.useId();
  const explained = props.disabled === true && disabledReason !== undefined;
  const trigger = (
    <ContextMenuPrimitive.SubTrigger
      data-slot="context-menu-sub-trigger"
      data-inset={inset}
      data-disabled-reason={explained ? disabledReason : undefined}
      aria-describedby={explained ? reasonId : undefined}
      className={cn(ITEM, "data-[inset]:pl-8", explained && "data-[disabled]:pointer-events-auto", className)}
      {...props}
    >
      {children}
      <Icon name="chevronRight" className="ml-auto size-icon-md" />
      {explained ? (
        <span id={reasonId} hidden>
          {disabledReason}
        </span>
      ) : null}
    </ContextMenuPrimitive.SubTrigger>
  );
  if (!explained) return trigger;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent side="right">{disabledReason}</TooltipContent>
    </Tooltip>
  );
}

function ContextMenuSubContent({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.SubContent>) {
  return (
    <ContextMenuPrimitive.SubContent
      data-slot="context-menu-sub-content"
      className={cn("z-50 min-w-48 origin-(--radix-context-menu-content-transform-origin) overflow-hidden text-popover-foreground", className)}
      {...props}
    />
  );
}

export {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
};
