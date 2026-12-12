/*
 * The categorical palette (UI 8, `--hue-*` in styles.css): eight hues that tell things apart
 * (a project, a person, a kind of step) without judging them. Status colours are aliases of these
 * hues (`status.tsx`); use a hue where the colour says "which one", a status where it says "how".
 */

export const HUES = ["blue", "teal", "green", "amber", "orange", "red", "pink", "violet"] as const;
export type Hue = (typeof HUES)[number];

export const isHue = (value: string): value is Hue => (HUES as readonly string[]).includes(value);

/** Text and icons in the hue (`fg`, ≥ 4.5:1 on its tint and on --surface in every theme). */
export const HUE_TEXT: Readonly<Record<Hue, string>> = {
  blue: "text-hue-blue",
  teal: "text-hue-teal",
  green: "text-hue-green",
  amber: "text-hue-amber",
  orange: "text-hue-orange",
  red: "text-hue-red",
  pink: "text-hue-pink",
  violet: "text-hue-violet",
};

/** The hue's soft tint, as a fill (a tile, an avatar, a badge). */
export const HUE_TINT: Readonly<Record<Hue, string>> = {
  blue: "bg-hue-blue-bg",
  teal: "bg-hue-teal-bg",
  green: "bg-hue-green-bg",
  amber: "bg-hue-amber-bg",
  orange: "bg-hue-orange-bg",
  red: "bg-hue-red-bg",
  pink: "bg-hue-pink-bg",
  violet: "bg-hue-violet-bg",
};

/** The hue itself as a fill (a dot). */
export const HUE_SOLID: Readonly<Record<Hue, string>> = {
  blue: "bg-hue-blue",
  teal: "bg-hue-teal",
  green: "bg-hue-green",
  amber: "bg-hue-amber",
  orange: "bg-hue-orange",
  red: "bg-hue-red",
  pink: "bg-hue-pink",
  violet: "bg-hue-violet",
};

/**
 * A hue fixed by `seed` (an id, or a name when there is no id): the same seed always gets the
 * same hue, in every session and on every machine. FNV-1a over the UTF-16 code units, so it is
 * cheap and spreads short, similar ids ("card-1", "card-2") across the palette. Pass the id
 * rather than a display name where one exists, so a rename keeps the colour.
 */
export const hueOf = (seed: string): Hue => {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return HUES[h % HUES.length]!;
};
