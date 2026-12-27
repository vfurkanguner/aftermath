/*
 * What the Properties panel shows of an element and writes on it: one field a CSS property. Pure.
 */

type Styles = Readonly<Record<string, string>>;
export interface Field {
  readonly name: string;
  readonly label: string;
  /** `length`: a number is pixels; `number`: it is a number. */
  readonly kind: "length" | "number" | "color" | "choice" | "text";
  readonly options?: readonly (readonly [value: string, label: string])[];
  /** What one arrow press adds. */
  readonly step?: number;
  readonly min?: number;
}
export interface FieldGroup {
  readonly title: string;
  readonly fields: readonly Field[];
  /** Shown only when it says something about the element. */
  readonly when?: (shown: Styles) => boolean;
}

const length = (name: string, label: string, min?: number): Field => ({ name, label, kind: "length", ...(min === undefined ? {} : { min }) });
const choice = (name: string, label: string, options: Field["options"]): Field => ({ name, label, kind: "choice", options: options! });
const SIDES = ["top", "right", "bottom", "left"] as const;
const sides = (of: string, min?: number): Field[] => SIDES.map((s) => length(`${of}-${s}`, s.replace(/^./, (c) => c.toUpperCase()), min));
const flexed = (s: Styles): boolean => /flex|grid/.test(s["display"] ?? "");

export const FIELD_GROUPS: readonly FieldGroup[] = [
  {
    title: "Text",
    fields: [
      { name: "font-family", label: "Typeface", kind: "text" },
      length("font-size", "Size", 1),
      choice("font-weight", "Weight", [["300", "Light"], ["400", "Regular"], ["500", "Medium"], ["600", "Semibold"], ["700", "Bold"], ["800", "Extra bold"]]),
      length("line-height", "Line height", 0),
      { ...length("letter-spacing", "Letter spacing"), step: 0.1 },
      choice("text-align", "Align", [["left", "Left"], ["center", "Centre"], ["right", "Right"], ["justify", "Justify"]]),
      { name: "color", label: "Colour", kind: "color" },
    ],
  },
  { title: "Fill", fields: [{ name: "background-color", label: "Colour", kind: "color" }, { name: "opacity", label: "Opacity", kind: "number", step: 0.05, min: 0 }] },
  {
    title: "Layout",
    fields: [
      length("width", "Width", 0),
      length("height", "Height", 0),
      choice("display", "Display", [["block", "Block"], ["flex", "Flex"], ["grid", "Grid"], ["inline-block", "Inline block"], ["inline", "Inline"], ["inline-flex", "Inline flex"]]),
    ],
  },
  {
    title: "Children",
    when: flexed,
    fields: [
      choice("flex-direction", "Direction", [["row", "Row"], ["column", "Column"], ["row-reverse", "Row, reversed"], ["column-reverse", "Column, reversed"]]),
      choice("align-items", "Align", [["normal", "Normal"], ["flex-start", "Start"], ["center", "Centre"], ["flex-end", "End"], ["stretch", "Stretch"], ["baseline", "Baseline"]]),
      choice("justify-content", "Distribute", [["normal", "Normal"], ["flex-start", "Start"], ["center", "Centre"], ["flex-end", "End"], ["space-between", "Between"], ["space-around", "Around"], ["space-evenly", "Evenly"]]),
      length("gap", "Gap", 0),
    ],
  },
  { title: "Padding", fields: sides("padding", 0) },
  { title: "Margin", fields: sides("margin") },
  {
    title: "Border",
    fields: [
      length("border-width", "Width", 0),
      choice("border-style", "Style", [["none", "None"], ["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"]]),
      { name: "border-color", label: "Colour", kind: "color" },
      length("border-radius", "Corners", 0),
    ],
  },
  {
    title: "Effects",
    fields: [
      { name: "box-shadow", label: "Shadow", kind: "choice", options: [["none", "None"], ["rgba(0, 0, 0, 0.12) 0px 1px 2px", "Small"], ["rgba(0, 0, 0, 0.14) 0px 4px 12px", "Medium"], ["rgba(0, 0, 0, 0.18) 0px 12px 32px", "Large"]] },
      { name: "rotate", label: "Rotate", kind: "text" },
      choice("scale", "Flip", [["none", "None"], ["-1 1", "Across"], ["1 -1", "Upside down"], ["-1", "Both"]]),
    ],
  },
];
export const FIELDS: readonly Field[] = FIELD_GROUPS.flatMap((g) => g.fields);

const WORDS = /^(?:auto|normal|none|inherit|initial|unset|fit-content|min-content|max-content)$/;
/** What a field's box holds of a value: a length in pixels as its number. */
export const boxText = (field: Field, value: string): string => {
  const text = value.trim();
  if (field.kind !== "length" && field.kind !== "number") return text;
  const px = /^(-?[\d.]+)(px)?$/.exec(text);
  return px === null ? text : String(Number(Number(px[1]).toFixed(2)));
};
/** What is written for what was typed, or null when it cannot be this property. */
export const written = (field: Field, typed: string): string | null => {
  const text = typed.trim();
  if (text === "") return "";
  if (/[;{}<>\\]/.test(text)) return null;
  if (field.kind === "choice" || field.kind === "text" || field.kind === "color") return text;
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(text)) {
    const n = Math.max(field.min ?? Number.NEGATIVE_INFINITY, Number(text));
    return field.kind === "length" ? `${n}px` : String(n);
  }
  return WORDS.test(text) || /^(?:var|calc|min|max|clamp)\(.+\)$/.test(text) || /^-?[\d.]+(?:px|em|rem|%|vw|vh|ch|fr)?(?: -?[\d.]+(?:px|em|rem|%|vw|vh)?){0,3}$/.test(text) ? text : null;
};
/** One arrow press up or down; null when there is no number to step. */
export const stepped = (field: Field, typed: string, by: number): string | null => {
  const m = /^(-?[\d.]+)([a-z%]*)$/.exec(typed.trim());
  if (m === null || (field.kind !== "length" && field.kind !== "number")) return null;
  const n = Math.max(field.min ?? Number.NEGATIVE_INFINITY, Number(m[1]) + by * (field.step ?? 1));
  return `${Number(n.toFixed(3))}${m[2]}`;
};

/** A colour as a colour box takes it: six digits, or null when it is not a plain one. */
export const hexOf = (value: string): string | null => {
  const hex = /^#([0-9a-f]{3,8})$/i.exec(value.trim())?.[1];
  if (hex !== undefined) return hex.length < 6 ? `#${[...hex.slice(0, 3)].map((c) => c + c).join("")}`.toLowerCase() : `#${hex.slice(0, 6)}`.toLowerCase();
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+))?\s*\)$/.exec(value.trim());
  if (rgb === null || rgb[4] === "0") return null;
  return `#${rgb.slice(1, 4).map((c) => Math.min(255, Number(c)).toString(16).padStart(2, "0")).join("")}`;
};

/** What a colour box shows: white while the value is no plain colour. */
export const pickedHex = (value: string): string => hexOf(value) ?? "#ffffff";

/** What Copy styles takes: how an element looks, not where it is or how large. */
const LOOK = ["font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-transform", "color", "background-color", "background-image", "opacity", ...sides("padding").map((f) => f.name), "border-width", "border-style", "border-color", "border-radius", "box-shadow"] as const;
/** Every property that is asked for. */
export const ASKED: readonly string[] = [...new Set([...FIELDS.map((f) => f.name), ...LOOK])];
/** What the canvas asks for: those, and what its own hand on an element needs. */
export const INSPECTED: readonly string[] = [...new Set([...ASKED, "display", "position", "translate", "scale", "box-sizing", "text-decoration-line"])];
export const lookOf = (shown: Styles): Record<string, string> => Object.fromEntries(LOOK.flatMap((name) => (shown[name] === undefined || shown[name] === "" ? [] : [[name, shown[name]]])));
const PLAIN: ReadonlySet<string> = new Set(["", "none", "normal", "auto", "0px", "rgba(0, 0, 0, 0)", "transparent"]);
/** An element's CSS as text to paste elsewhere, without what says nothing. */
export const cssText = (shown: Styles): string => {
  const border = shown["border-style"] !== "none" && shown["border-width"] !== "0px";
  return ASKED.filter((name) => {
    const value = shown[name] ?? "";
    if (PLAIN.has(value) || (name === "opacity" && value === "1")) return false;
    if (!border && /^border-(?:width|style|color)$/.test(name)) return false;
    return flexed(shown) || !["flex-direction", "align-items", "justify-content", "gap"].includes(name);
  })
    .map((name) => `${name}: ${shown[name]};`)
    .join("\n");
};
/** The value all of them have, or null when they differ. */
export const shared = (all: readonly Styles[], name: string): string | null => (all.every((s) => s[name] === all[0]?.[name]) ? (all[0]?.[name] ?? "") : null);
