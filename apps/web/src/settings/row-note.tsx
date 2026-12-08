import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * A line of text in a section's group, on the same inset as a `SettingRow`: a failure
 * (`tone="danger"`, announced), a passing state, or a note under the rows. Never a control.
 */
export function RowNote({
  tone = "muted",
  className,
  ...props
}: ComponentProps<"p"> & { readonly tone?: "muted" | "danger" | "warning" }) {
  return (
    <p
      role={tone === "danger" ? "alert" : undefined}
      className={cn(
        "px-4 py-2.5 text-ui-sm",
        tone === "danger" ? "text-status-danger" : tone === "warning" ? "text-status-warning" : "text-text-muted",
        className,
      )}
      {...props}
    />
  );
}
