import * as React from "react";
import { cn } from "@/lib/utils";
import { HUE_TEXT, HUE_TINT, hueOf, type Hue } from "./hue";

/** Up to two initials: the first letters of the first and last words ("Veyis Furkan Güner" → "VG"). */
export const initialsOf = (name: string): string => {
  // Words are runs of letters and digits: "Claude (default)" → "CD", "a.b@c" → "AB".
  const words = name.replace(/@.*$/, "").match(/[\p{L}\p{N}]+/gu) ?? [];
  const first = words[0];
  if (first === undefined) return "?";
  const last = words.length > 1 ? words[words.length - 1]! : "";
  return `${[...first][0] ?? ""}${[...last][0] ?? ""}`.toLocaleUpperCase();
};

/**
 * Sizes from the scale: 20, 24, 28, 32, 40 px, each with the type step its initials take. `row`:
 * a person's row in a list (UI v2 Share and Create org dialogs).
 */
const SIZE = {
  xs: "size-5 text-ui-xs",
  sm: "size-6 text-ui-xs",
  row: "size-7 text-ui-xs",
  md: "size-8 text-ui-sm",
  lg: "size-10 text-ui-md",
} as const;
export type AvatarSize = keyof typeof SIZE;

/**
 * A person, an account or a machine: its picture, or its initials on a soft tint of its hue. The
 * hue is fixed by `seed` (`hueOf`: pass the id, so a rename keeps it; the name when there is
 * none), or given as `hue`. A picture that fails to load falls back to the initials. Decorative
 * by default (the name is beside it); `label` makes it an image with that name.
 */
function Avatar({
  name,
  seed,
  hue,
  src,
  size = "sm",
  label,
  className,
  ...props
}: Omit<React.ComponentProps<"span">, "children"> & {
  readonly name: string;
  readonly seed?: string;
  readonly hue?: Hue;
  readonly src?: string | null;
  readonly size?: AvatarSize;
  readonly label?: string;
}) {
  const [failed, setFailed] = React.useState<string | null>(null);
  const tone = hue ?? hueOf(seed ?? name);
  const picture = src !== undefined && src !== null && src !== "" && failed !== src ? src : null;
  return (
    <span
      data-slot="avatar"
      data-hue={tone}
      data-size={size}
      role={label === undefined ? undefined : "img"}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full font-semibold tracking-wide select-none",
        SIZE[size],
        HUE_TINT[tone],
        HUE_TEXT[tone],
        className,
      )}
      {...props}
    >
      {picture === null ? (
        initialsOf(name)
      ) : (
        <img src={picture} alt="" draggable={false} className="size-full object-cover" onError={() => setFailed(picture)} />
      )}
    </span>
  );
}

export { Avatar };
