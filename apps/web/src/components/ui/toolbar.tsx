import * as React from "react";
import { Toolbar as ToolbarPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./dropdown-menu";
import { Icon } from "./icon";
import { enterRovingGroup } from "./roving-entry";

/*
 * A row of actions over a panel or list: a start group and an end group, 8 px between items.
 * One tab stop for the whole bar; the arrows move between its controls (WAI-ARIA toolbar).
 * Actions that do not fit go in `ToolbarOverflow` (a "More" menu at the end), not in a second row.
 */

function Toolbar({ className, onFocus, ...props }: React.ComponentProps<typeof ToolbarPrimitive.Root>) {
  return (
    <ToolbarPrimitive.Root
      data-slot="toolbar"
      className={cn("flex h-10 min-w-0 shrink-0 items-center gap-2 px-2", className)}
      onFocus={(e) => {
        onFocus?.(e);
        enterRovingGroup(e);
      }}
      {...props}
    />
  );
}

/** A group of related controls. `align="end"` pushes it (and what follows) to the far side. */
function ToolbarGroup({ align = "start", className, ...props }: React.ComponentProps<"div"> & { readonly align?: "start" | "end" }) {
  return (
    <div
      data-slot="toolbar-group"
      data-align={align}
      className={cn("flex min-w-0 items-center gap-1", align === "end" && "ml-auto", className)}
      {...props}
    />
  );
}

const TOOL =
  "inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-ui-base text-text-muted outline-none transition-colors duration-(--motion-fast) ease-(--motion-easing) hover:bg-surface-2 hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 data-[state=on]:bg-surface-2 data-[state=on]:text-text [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-icon-md";

/** A toolbar action. Icon-only: give it `aria-label` (and a tooltip). */
function ToolbarButton({ className, ...props }: React.ComponentProps<typeof ToolbarPrimitive.Button>) {
  return <ToolbarPrimitive.Button data-slot="toolbar-button" className={cn(TOOL, className)} {...props} />;
}

function ToolbarSeparator({ className, ...props }: React.ComponentProps<typeof ToolbarPrimitive.Separator>) {
  return <ToolbarPrimitive.Separator data-slot="toolbar-separator" className={cn("mx-1 h-4 w-px bg-border", className)} {...props} />;
}

/**
 * The overflow menu: its children are `DropdownMenuItem`s. `contentProps` reach the menu's content
 * (a test id, `onCloseAutoFocus` for an item that opens a dialog and keeps the focus there).
 */
function ToolbarOverflow({
  label = "More actions",
  children,
  contentProps,
  ...triggerProps
}: {
  readonly label?: string;
  readonly children: React.ReactNode;
  readonly contentProps?: Omit<React.ComponentProps<typeof DropdownMenuContent>, "children">;
} & Omit<React.ComponentProps<typeof DropdownMenuTrigger>, "children" | "aria-label">) {
  return (
    <DropdownMenu>
      <ToolbarPrimitive.Button asChild>
        <DropdownMenuTrigger data-slot="toolbar-overflow" aria-label={label} className={cn(TOOL, "w-7 px-0")} {...triggerProps}>
          <Icon name="more" />
        </DropdownMenuTrigger>
      </ToolbarPrimitive.Button>
      <DropdownMenuContent align="end" {...contentProps}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export { Toolbar, ToolbarButton, ToolbarGroup, ToolbarOverflow, ToolbarSeparator };
