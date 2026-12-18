import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { Slot } from "radix-ui";

/*
 * UI v3 (the Slack-style redesign, design `slack.css`): flat controls. No gradients, no lift.
 *  - `default` / `primary`: the inverse fill (`.s3-btn-primary`): off-white on dark themes,
 *    near-black on light ones.
 *  - `outline` / `secondary`: transparent with an inset ring of the text at 16 % (`.s3-btn`).
 *  - `quiet`: muted words that brighten on a soft wash (`.s3-quiet`); with an `icon-*` size, the
 *    quiet icon button (`.s3-icon`).
 *  - `chip`: a soft filled pill for a choice in a row (`.s3-chip`: the composer's chips).
 *  - `ghost`: as quiet, in the text colour.
 */
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap transition-[color,background-color,border-color,opacity] duration-(--motion-fast) ease-(--motion-easing) outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary-lit text-primary-lit-foreground hover:opacity-90",
        primary: "bg-primary-lit text-primary-lit-foreground hover:opacity-90",
        destructive:
          "bg-destructive text-white hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:bg-destructive/60 dark:hover:bg-destructive/70 dark:focus-visible:ring-destructive/40",
        outline: "bg-transparent text-text shadow-outline hover:bg-s3-fill",
        secondary: "bg-transparent text-text shadow-outline hover:bg-s3-fill",
        // A button whose action destroys or ends something (Remove, Revoke, Reset).
        danger: "bg-transparent text-status-danger shadow-outline hover:bg-status-danger-bg",
        quiet: "bg-transparent text-s3-muted hover:bg-s3-fill hover:text-text",
        chip: "bg-s3-fill text-text hover:bg-s3-fill-2 [&_svg]:text-s3-muted",
        ghost: "hover:bg-s3-fill hover:text-text",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 rounded-lg px-4 py-2 has-[>svg]:px-3",
        xs: "h-6 gap-1 rounded-md px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1.5 rounded-md px-3 text-ui-base has-[>svg]:px-2.5",
        // UI v2: a 28 px action on a list row (Machines Open/Diagnose/Connect, the drawer's Open thread).
        row: "h-7 gap-1.5 rounded-md px-2 text-ui-sm has-[>svg]:px-1.5",
        // UI v2's small line button (`.btn-line` at 30 px: Settings rows, filters, banners): 12 px words, 8 px corners.
        compact: "h-7.5 gap-1.5 rounded-md px-2.5 text-ui-sm has-[>svg]:px-2 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-10 rounded-md px-6 has-[>svg]:px-4",
        icon: "size-9",
        "icon-xs": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8",
        // UI v3's quiet icon button (`.s3-icon`: 30 px, 8 px corners), as `compact` is to a line button.
        "icon-compact": "size-7.5 rounded-md",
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
