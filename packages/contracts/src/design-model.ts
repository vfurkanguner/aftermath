import { Schema } from "effect";

/*
 * A design: pages of screens on a canvas, and its tweaks: values the owner sets with a control and
 * every screen reads as CSS (`var(--accent)`, `[data-density="compact"]`), so a change of one needs
 * no agent. Screens link to each other (`href="payment.html"`, `data-go="payment"`), which Play
 * follows. Browser-safe and pure.
 */

/** A design's screens, their places and sizes, beside its `<screen id>.html` files. */
export const DESIGN_CANVAS_FILE = "canvas.json";
export const DESIGN_MAX_SCREENS = 40;
export const DESIGN_MAX_PAGES = 20;
export const DESIGN_MAX_TWEAKS = 24;
export const DESIGN_NAME_MAX = 60;
/** A screen's size in CSS pixels: a phone's unless the agent says otherwise. */
export const DESIGN_SIZE = { min: 100, max: 4000, width: 390, height: 844 } as const;

export const DesignScreen = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** Its place on its page and its size, in CSS pixels. */
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  /** Names what is drawn (the same drawing, the same text); null until it is drawn. */
  rev: Schema.NullOr(Schema.String),
  /** Its page; absent: the first. */
  page: Schema.optionalKey(Schema.String),
  /** Kept, but not on the canvas, in Play, in a build or in a share. */
  hidden: Schema.optionalKey(Schema.Boolean),
});
export type DesignScreen = typeof DesignScreen.Type;

export const DesignPage = Schema.Struct({ id: Schema.String, name: Schema.String });
export type DesignPage = typeof DesignPage.Type;

export const DESIGN_TWEAK_KINDS = ["color", "number", "choice", "toggle"] as const;
export const DesignTweak = Schema.Struct({
  /** Its CSS name: `--<id>` and `data-<id>` on the root element. */
  id: Schema.String,
  label: Schema.String,
  kind: Schema.Literals(DESIGN_TWEAK_KINDS),
  value: Schema.String,
  /** What Reset goes back to. */
  initial: Schema.String,
  /** A choice's values, or a colour's swatches. */
  options: Schema.optionalKey(Schema.Array(Schema.String)),
  min: Schema.optionalKey(Schema.Number),
  max: Schema.optionalKey(Schema.Number),
  step: Schema.optionalKey(Schema.Number),
  /** Follows a number in CSS: `px`, `%`. */
  unit: Schema.optionalKey(Schema.String),
});
export type DesignTweak = typeof DesignTweak.Type;

/** A design without pages of its own has one, not named anywhere. */
export const FIRST_PAGE: DesignPage = { id: "page-1", name: "Page 1" };
export const pagesOf = (d: { readonly pages: ReadonlyArray<DesignPage> }): ReadonlyArray<DesignPage> => (d.pages.length === 0 ? [FIRST_PAGE] : d.pages);
export const pageOf = (d: { readonly pages: ReadonlyArray<DesignPage> }, screen: Pick<DesignScreen, "page">): string => {
  const pages = pagesOf(d);
  return pages.some((p) => p.id === screen.page) ? screen.page! : pages[0]!.id;
};

export const TWEAK_ID = /^[a-z][a-z0-9-]{0,30}$/;
const COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
export const TWEAK_OPTION = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;
export const TWEAK_UNIT = /^(?:px|rem|em|%|deg|ms|s|vh|vw)?$/;

/** `raw` as this tweak's value, or null when it is not one. Nothing in it can end a CSS value or an attribute. */
export const tweakValue = (t: Pick<DesignTweak, "kind" | "options" | "min" | "max">, raw: string): string | null => {
  const text = raw.trim();
  if (t.kind === "color") return COLOR.test(text) ? text.toLowerCase() : null;
  if (t.kind === "toggle") return text === "on" || text === "true" ? "on" : text === "off" || text === "false" ? "off" : null;
  if (t.kind === "choice") return t.options?.includes(text) === true && TWEAK_OPTION.test(text) ? text : null;
  const n = text === "" ? Number.NaN : Number(text);
  if (!Number.isFinite(n)) return null;
  return String(Number(Math.min(t.max ?? Number.POSITIVE_INFINITY, Math.max(t.min ?? Number.NEGATIVE_INFINITY, n)).toFixed(4)));
};
/** What `--<id>` holds: a number with its unit, a toggle as 1 or 0, anything else as it is. */
export const tweakCss = (t: Pick<DesignTweak, "kind" | "value" | "unit">): string =>
  t.kind === "number" ? `${t.value}${t.unit ?? ""}` : t.kind === "toggle" ? (t.value === "on" ? "1" : "0") : t.value;

/** Written after a screen's HTML where no canvas is around to set them (a share). */
export const tweaksTail = (tweaks: ReadonlyArray<DesignTweak>): string =>
  tweaks.length === 0
    ? ""
    : `\n<style>:root{${tweaks.map((t) => `--${t.id}:${tweakCss(t)}`).join(";")}}</style><script>Object.entries(${JSON.stringify(Object.fromEntries(tweaks.map((t) => [t.id, t.value])))}).forEach(([k,v])=>document.documentElement.setAttribute("data-"+k,v))</script>\n`;

/** The screens a page's HTML links to, by what it wrote (`back` and `restart` are Play's own). */
export const linksIn = (html: string): string[] => {
  const found = new Set<string>();
  for (const m of html.matchAll(/\bdata-go\s*=\s*["']?([\w-]+)/gi)) found.add(m[1]!);
  for (const m of html.matchAll(/\bhref\s*=\s*["']?(?:\.\/)?([\w-]+)\.html\b/gi)) found.add(m[1]!);
  found.delete("back");
  found.delete("restart");
  return [...found];
};

const Num = Schema.Finite;
/** What the owner changes on the canvas themselves. */
export const DesignEdit = Schema.Union([
  Schema.Struct({
    do: Schema.Literal("screen"),
    screen: Schema.String,
    name: Schema.optionalKey(Schema.String),
    x: Schema.optionalKey(Num),
    y: Schema.optionalKey(Num),
    width: Schema.optionalKey(Num),
    height: Schema.optionalKey(Num),
    page: Schema.optionalKey(Schema.String),
    hidden: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ do: Schema.Literal("duplicate"), screen: Schema.String }),
  Schema.Struct({ do: Schema.Literal("remove"), screen: Schema.String }),
  /** Every screen of a page side by side again. */
  Schema.Struct({ do: Schema.Literal("arrange"), page: Schema.String }),
  /** A new page, or another name for one. */
  Schema.Struct({ do: Schema.Literal("page"), page: Schema.optionalKey(Schema.String), name: Schema.String }),
  /** Takes a page away with its screens. */
  Schema.Struct({ do: Schema.Literal("remove-page"), page: Schema.String }),
  Schema.Struct({ do: Schema.Literal("set-tweak"), tweak: Schema.String, value: Schema.String }),
  /** Other words in a drawn screen, for words that are there once. */
  Schema.Struct({ do: Schema.Literal("words"), screen: Schema.String, from: Schema.String, to: Schema.String }),
]);
export type DesignEdit = typeof DesignEdit.Type;
export const DESIGN_EDITS_MAX = 60;
