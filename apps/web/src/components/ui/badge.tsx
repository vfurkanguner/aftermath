import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot } from "radix-ui"
import { HUE_TEXT, HUE_TINT, type Hue } from "./hue"

/*
 * A chip (UI v3 `.s3-lbl`): 6 px corners, not a pill; `secondary` is the design's soft fill.
 */
const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-sm border border-transparent px-1.5 py-0.5 text-xs font-medium whitespace-nowrap transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&>svg]:pointer-events-none [&>svg]:size-3",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground [a&]:hover:bg-primary/90",
        secondary: "bg-s3-fill text-text [a&]:hover:bg-s3-fill-2",
        destructive:
          "bg-destructive text-white focus-visible:ring-destructive/20 dark:bg-destructive/60 dark:focus-visible:ring-destructive/40 [a&]:hover:bg-destructive/90",
        outline:
          "border-sidebar-line text-foreground [a&]:hover:bg-accent [a&]:hover:text-accent-foreground",
        ghost: "[a&]:hover:bg-accent [a&]:hover:text-accent-foreground",
        link: "text-primary underline-offset-4 [a&]:hover:underline",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

/**
 * A small label. `hue` (UI 8) draws it in a categorical colour instead of a variant: the hue's
 * text on its soft tint (a project, a label, a kind of thing; for a state use `StatusBadge`).
 */
function Badge({
  className,
  variant = "default",
  hue,
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean; hue?: Hue }) {
  const Comp = asChild ? Slot.Root : "span"

  return (
    <Comp
      data-slot="badge"
      data-variant={hue === undefined ? variant : undefined}
      data-hue={hue}
      className={cn(
        hue === undefined ? badgeVariants({ variant }) : cn(badgeVariants({ variant: "ghost" }), HUE_TINT[hue], HUE_TEXT[hue]),
        className
      )}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
