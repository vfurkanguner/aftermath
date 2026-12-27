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
  /** Nothing changes it until it is unlocked. */
  locked: Schema.optionalKey(Schema.Boolean),
  /** Screens with the same one are taken and moved together. */
  group: Schema.optionalKey(Schema.String),
});
export type DesignScreen = typeof DesignScreen.Type;

export const DesignPage = Schema.Struct({ id: Schema.String, name: Schema.String });
export type DesignPage = typeof DesignPage.Type;

/** A line across a page that screens fall in with: `x`: upright at `at`; `y`: level. */
export const DesignGuide = Schema.Struct({ id: Schema.String, page: Schema.String, axis: Schema.Literals(["x", "y"]), at: Schema.Number });
export type DesignGuide = typeof DesignGuide.Type;
/** Columns drawn over every screen while the owner lays it out; in CSS pixels. */
export const DesignGrid = Schema.Struct({ columns: Schema.Number, margin: Schema.Number, gutter: Schema.Number });
export type DesignGrid = typeof DesignGrid.Type;
export const DESIGN_GRID_LIMITS = { columns: 24, margin: 400, gutter: 200 } as const;
export const DESIGN_MAX_GUIDES = 100;
export const GUIDE_ID = /^[a-z0-9-]{1,40}$/;
/** The columns of a screen this wide: left edge and width of each. */
export const gridColumns = (grid: DesignGrid, width: number): { readonly x: number; readonly width: number }[] => {
  const each = (width - 2 * grid.margin - (grid.columns - 1) * grid.gutter) / grid.columns;
  return each <= 0 ? [] : Array.from({ length: grid.columns }, (_, i) => ({ x: grid.margin + i * (each + grid.gutter), width: each }));
};

/** The design system a design uses, as it was when it was put on: its values are the screens' `--<id>`. */
export const DesignSystemUse = Schema.Struct({ id: Schema.String, version: Schema.Number, title: Schema.String, tokens: Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.String })) });
export type DesignSystemUse = typeof DesignSystemUse.Type;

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

/** Everything a design's screens read: the design system's values, then its own tweaks, which win. */
export const designValues = (d: { readonly tweaks: ReadonlyArray<DesignTweak>; readonly system?: DesignSystemUse }): ReadonlyArray<DesignTweak> =>
  d.system === undefined
    ? d.tweaks
    : [...d.system.tokens.filter((t) => !d.tweaks.some((own) => own.id === t.id)).map(({ id, value }): DesignTweak => ({ id, label: id, kind: "choice", value, initial: value })), ...d.tweaks];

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
/** How long pasted HTML may be. */
export const DESIGN_INSERT_MAX = 500_000;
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
    locked: Schema.optionalKey(Schema.Boolean),
    /** Empty takes it out of its group. */
    group: Schema.optionalKey(Schema.String),
  }),
  /** A copy, beside the last screen of its page or of `page`, or at a place. */
  Schema.Struct({ do: Schema.Literal("duplicate"), screen: Schema.String, page: Schema.optionalKey(Schema.String), x: Schema.optionalKey(Num), y: Schema.optionalKey(Num) }),
  Schema.Struct({ do: Schema.Literal("remove"), screen: Schema.String }),
  /** Every screen of a page side by side again. */
  Schema.Struct({ do: Schema.Literal("arrange"), page: Schema.String }),
  /** A new page, or another name for one. */
  Schema.Struct({ do: Schema.Literal("page"), page: Schema.optionalKey(Schema.String), name: Schema.String }),
  /** Takes a page away with its screens. */
  Schema.Struct({ do: Schema.Literal("remove-page"), page: Schema.String }),
  Schema.Struct({ do: Schema.Literal("set-tweak"), tweak: Schema.String, value: Schema.String }),
  /** Other words in a drawn screen, for words that are there once: in it, or in the element at `selector`. */
  Schema.Struct({ do: Schema.Literal("words"), screen: Schema.String, from: Schema.String, to: Schema.String, selector: Schema.optionalKey(Schema.String) }),
  /** Sets elements' own CSS (`style`); an empty value takes the property off. */
  Schema.Struct({ do: Schema.Literal("style"), screen: Schema.String, selectors: Schema.Array(Schema.String), set: Schema.Record(Schema.String, Schema.String) }),
  Schema.Struct({ do: Schema.Literal("remove-element"), screen: Schema.String, selector: Schema.String }),
  Schema.Struct({ do: Schema.Literal("duplicate-element"), screen: Schema.String, selector: Schema.String }),
  /** This many places on (or back) among its siblings, at most to either end. */
  Schema.Struct({ do: Schema.Literal("move-element"), screen: Schema.String, selector: Schema.String, by: Num }),
  /** Puts siblings together in one element of their own, with these styles, where the first of them is. */
  Schema.Struct({ do: Schema.Literal("group-elements"), screen: Schema.String, selectors: Schema.Array(Schema.String), set: Schema.Record(Schema.String, Schema.String) }),
  /** Leaves what is in an element in its place. */
  Schema.Struct({ do: Schema.Literal("ungroup-element"), screen: Schema.String, selector: Schema.String }),
  /** Puts HTML after the element at `after`, or at the end of the screen. Scripts are left out. */
  Schema.Struct({ do: Schema.Literal("insert-element"), screen: Schema.String, html: Schema.String.check(Schema.isMaxLength(DESIGN_INSERT_MAX)), after: Schema.optionalKey(Schema.String) }),
  /** Other words wherever they stand, in every drawn screen or in these. */
  Schema.Struct({ do: Schema.Literal("replace"), from: Schema.String, to: Schema.String, matchCase: Schema.optionalKey(Schema.Boolean), screens: Schema.optionalKey(Schema.Array(Schema.String)) }),
  /** Puts a guide on a page, or moves the one of this id. */
  Schema.Struct({ do: Schema.Literal("guide"), guide: Schema.String, page: Schema.String, axis: Schema.Literals(["x", "y"]), at: Num }),
  Schema.Struct({ do: Schema.Literal("remove-guide"), guide: Schema.String }),
  Schema.Struct({ do: Schema.Literal("grid"), grid: Schema.NullOr(DesignGrid) }),
  /** The design system the screens read, by its artifact's id; the version it has now. Null: none. */
  Schema.Struct({ do: Schema.Literal("system"), system: Schema.NullOr(Schema.String) }),
]);
export type DesignEdit = typeof DesignEdit.Type;
export const DESIGN_EDITS_MAX = 60;
/** Changes whose way back is the version before them: each makes one of its own. */
export const DESIGN_APART: ReadonlySet<DesignEdit["do"]> = new Set<DesignEdit["do"]>(["duplicate", "remove", "remove-page", "remove-element", "duplicate-element", "move-element", "group-elements", "ungroup-element", "insert-element", "replace", "system"]);

/** What `FindInDesign` found in one screen. */
export const DesignFound = Schema.Struct({ screen: Schema.String, name: Schema.String, count: Schema.Number, /** The words around the first. */ around: Schema.String, locked: Schema.Boolean });
export type DesignFound = typeof DesignFound.Type;

export const DESIGN_ALIGNS = ["left", "center", "right", "top", "middle", "bottom", "spread-x", "spread-y"] as const;
export type DesignAlign = (typeof DESIGN_ALIGNS)[number];
/** Moves these screens into line with each other, or apart by the same gap. Locked ones stay. */
export const alignScreens = (screens: ReadonlyArray<DesignScreen>, how: DesignAlign): DesignEdit[] => {
  if (screens.length < 2) return [];
  const across = how === "left" || how === "center" || how === "right" || how === "spread-x";
  const from = (s: DesignScreen): number => (across ? s.x : s.y);
  const size = (s: DesignScreen): number => (across ? s.width : s.height);
  const low = Math.min(...screens.map(from));
  const high = Math.max(...screens.map((s) => from(s) + size(s)));
  const to = new Map<string, number>();
  if (how === "spread-x" || how === "spread-y") {
    const line = [...screens].sort((a, b) => from(a) - from(b));
    const gap = (high - low - line.reduce((sum, s) => sum + size(s), 0)) / (line.length - 1);
    let at = low;
    for (const s of line) {
      to.set(s.id, at);
      at += size(s) + gap;
    }
  } else for (const s of screens) to.set(s.id, how === "left" || how === "top" ? low : how === "right" || how === "bottom" ? high - size(s) : (low + high - size(s)) / 2);
  return screens
    .filter((s) => s.locked !== true && Math.round(to.get(s.id)!) !== from(s))
    .map((s) => ({ do: "screen", screen: s.id, [across ? "x" : "y"]: Math.round(to.get(s.id)!) }));
};
/** The screens taken with these: every one of their groups. */
export const withGroups = (screens: ReadonlyArray<DesignScreen>, ids: ReadonlyArray<string>): string[] => {
  const groups = new Set(screens.flatMap((s) => (ids.includes(s.id) && s.group ? [s.group] : [])));
  return screens.filter((s) => ids.includes(s.id) || (s.group && groups.has(s.group))).map((s) => s.id);
};
/** A group's name no screen has yet. */
export const newGroup = (screens: ReadonlyArray<DesignScreen>): string => {
  for (let n = 1; ; n++) if (!screens.some((s) => s.group === `Group ${n}`)) return `Group ${n}`;
};
