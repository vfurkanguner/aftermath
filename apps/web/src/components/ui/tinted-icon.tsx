import * as React from "react";
import { cn } from "@/lib/utils";
import { HUE_SOLID, HUE_TEXT, HUE_TINT, type Hue } from "./hue";
import { Icon, type IconName, type IconTone } from "./icon";

/** Tile sizes: 24, 32, 40 px, holding the icon at sm, md, lg (14, 16, 20 px). */
const TILE = { sm: "size-6 rounded-md", md: "size-8 rounded-lg", lg: "size-10 rounded-lg" } as const;
export type TintedIconSize = keyof typeof TILE;

/**
 * An icon on a soft tile of its hue: what kind of thing a row or a step is, at a glance (a
 * project's folder, a sidebar section, an activity step). Decorative unless `label` is given;
 * the colour is never the only signal, the row's words say the same.
 */
function TintedIcon({
  name,
  hue,
  size = "md",
  weight = "regular",
  label,
  className,
  ...props
}: Omit<React.ComponentProps<"span">, "children"> & {
  readonly name: IconName;
  readonly hue: Hue;
  readonly size?: TintedIconSize;
  readonly weight?: IconTone;
  readonly label?: string;
}) {
  return (
    <span
      data-slot="tinted-icon"
      data-hue={hue}
      data-size={size}
      role={label === undefined ? undefined : "img"}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      className={cn("inline-flex shrink-0 items-center justify-center", TILE[size], HUE_TINT[hue], HUE_TEXT[hue], className)}
      {...props}
    >
      <Icon name={name} size={size} weight={weight} />
    </span>
  );
}

/**
 * A dot of a hue: which project, label or lane a row belongs to. Like `StatusDot`, give it a
 * `label` or put it beside words that say the same.
 */
function ColorDot({ hue, label, className, ...props }: React.ComponentProps<"span"> & { readonly hue: Hue; readonly label?: string }) {
  return (
    <span
      data-slot="color-dot"
      data-hue={hue}
      role={label === undefined ? undefined : "img"}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      className={cn("inline-block size-2 shrink-0 rounded-full", HUE_SOLID[hue], className)}
      {...props}
    />
  );
}

export { ColorDot, TintedIcon };
