import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import { Icon } from "./icon";

/** A 17 px tick box: a quiet outline, filled with the text colour once ticked. Put it in a `<label>` with its words. */
export function Checkbox({ className, ...props }: Omit<ComponentProps<"input">, "type">) {
  return (
    <span className={cn("relative inline-flex size-4.25 shrink-0", className)}>
      <input
        type="checkbox"
        className="peer size-full appearance-none rounded-check shadow-check outline-none checked:bg-text checked:shadow-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50"
        {...props}
      />
      <Icon name="check" size="auto" aria-hidden="true" className="pointer-events-none absolute inset-0 m-auto hidden size-2.75 text-bg peer-checked:block" />
    </span>
  );
}
