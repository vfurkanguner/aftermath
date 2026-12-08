import * as React from "react";
import { cn } from "@/lib/utils";

/** One key of a shortcut ("⌘", "K"). Several in a row: wrap them in `KbdGroup`. */
function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-border bg-surface-2 px-1 font-sans text-ui-xs font-medium text-text-muted",
        className,
      )}
      {...props}
    />
  );
}

/** A shortcut of several keys, side by side. Its keys are read in order (no `aria-label`: a span has no role to name). */
function KbdGroup({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="kbd-group" className={cn("inline-flex items-center gap-0.5", className)} {...props} />;
}

export { Kbd, KbdGroup };
