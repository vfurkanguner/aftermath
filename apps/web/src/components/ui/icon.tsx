import type { LucideIcon, LucideProps } from "lucide-react";
import { cn } from "@/lib/utils";

/** The three icon sizes (`--icon-sm|md|lg`: 14, 16, 20 px). */
export type IconSize = "sm" | "md" | "lg";

const SIZE: Record<IconSize, string> = {
  sm: "size-icon-sm",
  md: "size-icon-md",
  lg: "size-icon-lg",
};

/**
 * A Lucide icon at one of the theme's sizes, with the theme's one stroke width (`.am-icon`).
 * Decorative unless it gets a `label`: then it is an image with that name.
 */
function Icon({
  icon: Glyph,
  size = "md",
  label,
  className,
  ...props
}: Omit<LucideProps, "size" | "strokeWidth"> & {
  readonly icon: LucideIcon;
  readonly size?: IconSize;
  readonly label?: string;
}) {
  return (
    <Glyph
      data-slot="icon"
      data-size={size}
      aria-hidden={label === undefined ? true : undefined}
      aria-label={label}
      role={label === undefined ? undefined : "img"}
      className={cn("am-icon shrink-0", SIZE[size], className)}
      {...props}
    />
  );
}

export { Icon };
