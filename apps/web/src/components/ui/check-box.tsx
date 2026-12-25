import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import { Icon } from "./icon";

/** A tick box: a quiet square, filled with the text colour and a check once ticked. A native input, so labels, keys and forms work. */
export function CheckBox({ className, ...props }: Omit<ComponentProps<"input">, "type">) {
  return (
    <span className={cn("relative inline-flex size-4.25 shrink-0", className)}>
      <input
        type="checkbox"
        className="peer size-full cursor-pointer appearance-none rounded-sm border border-(--control-ring) outline-none checked:border-text checked:bg-text focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-default disabled:opacity-60"
        {...props}
      />
      <Icon name="check" size="sm" aria-hidden="true" className="pointer-events-none absolute inset-0 m-auto size-3 text-bg opacity-0 peer-checked:opacity-100" />
    </span>
  );
}
