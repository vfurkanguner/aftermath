import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { Slot } from "radix-ui";

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap transition-[color,background-color,border-color,opacity] duration-(--motion-fast) ease-(--motion-easing) outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        // macOS: the default action is the accent; secondary actions are push buttons.
        default: "bg-tint-fill text-tint-foreground shadow-control hover:bg-tint-fill/90",
        // UI v2's lit primary: white on dark themes, near-black on light ones, lit from the top.
        primary: "bg-primary-lit primary-lit-fill text-primary-lit-foreground shadow-primary-lit hover:opacity-90",
        destructive:
          "bg-destructive text-white hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:bg-destructive/60 dark:hover:bg-destructive/70 dark:focus-visible:ring-destructive/40",
        outline: "bg-control text-text shadow-control hover:bg-control-hover",
        secondary: "bg-control text-text shadow-control hover:bg-control-hover",
        // A push button whose action destroys or ends something (Remove, Revoke, Reset).
        danger: "bg-control text-status-danger shadow-control hover:bg-status-danger-bg",
        ghost: "hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 rounded-lg px-4 py-2 has-[>svg]:px-3",
        xs: "h-6 gap-1 rounded-md px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1.5 rounded-[7px] px-3 text-[13px] has-[>svg]:px-2.5",
        // UI v2: a 28 px action on a list row (Machines Open/Diagnose/Connect, the drawer's Open thread).
        row: "h-7 gap-1.5 rounded-md px-2 text-ui-sm has-[>svg]:px-1.5",
        // UI v2's small line button (`.btn-line` at 30 px: Settings rows, filters, banners): 12 px words, 8 px corners.
        compact: "h-7.5 gap-1.5 rounded-md px-2.5 text-ui-sm has-[>svg]:px-2 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-10 rounded-md px-6 has-[>svg]:px-4",
        icon: "size-9",
        "icon-xs": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot.Root : "button";

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
