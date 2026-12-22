import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * Antigravity-style 2×2 cycling dot grid loader. Uses `currentColor` and respects
 * `prefers-reduced-motion` via `.am-dot-grid` in `styles.css`.
 */
function Spinner({ className, ...props }: Omit<ComponentProps<"svg">, "children">) {
  return (
    <svg
      viewBox="0 0 14 14"
      fill="currentColor"
      role="status"
      aria-label="Loading"
      className={cn("am-dot-grid size-3.5 shrink-0", className)}
      {...props}
    >
      <circle cx="4" cy="4" r="2" />
      <circle cx="10" cy="4" r="2" />
      <circle cx="10" cy="10" r="2" />
      <circle cx="4" cy="10" r="2" />
    </svg>
  );
}

export { Spinner };
