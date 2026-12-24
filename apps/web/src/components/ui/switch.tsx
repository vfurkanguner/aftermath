import * as React from "react";
import { Switch as SwitchPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

/**
 * An on/off setting that applies at once, drawn like a macOS switch. On, it is neutral (UI v3):
 * the text colour's track and a knob in the background colour, so light on dark themes and dark
 * on light ones; no accent. A button with `role="switch"`: Space and Enter toggle it. Needs a
 * name: a `SettingRow` label, or `aria-label`.
 */
function Switch({ className, size = "default", ...props }: React.ComponentProps<typeof SwitchPrimitive.Root> & { readonly size?: "default" | "sm" }) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        size === "sm" ? "h-4 w-7" : "h-6 w-10",
        "peer relative inline-flex shrink-0 items-center rounded-full bg-switch-off outline-none transition-colors duration-(--motion-fast) ease-(--motion-easing) focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-default disabled:opacity-50 data-[state=checked]:bg-text",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none block translate-x-0.5 rounded-full bg-knob shadow-knob transition-transform duration-(--motion-fast) ease-(--motion-easing) data-[state=checked]:bg-bg",
          size === "sm" ? "size-3 data-[state=checked]:translate-x-3.5" : "size-5 data-[state=checked]:translate-x-4.5",
        )}
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
