/*
 * The design-system guardrail (UI 0): pure
 * helpers for `token-check.test.ts`. Two scans of a `.tsx` source, and a small resolver for the
 * tokens of `styles.css`, so each theme's colours can be measured without a browser.
 */

// ---------------------------------------------------------------- source scans

/** Drops `//` and block comments (strings are left alone: a URL's `//` inside quotes stays). */
export const stripComments = (src: string): string =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (_m, pre: string) => pre);

export type Hit = { readonly line: number; readonly text: string };

const lineOf = (src: string, index: number): number => src.slice(0, index).split("\n").length;

const hits = (src: string, re: RegExp): Hit[] => {
  const code = stripComments(src);
  const out: Hit[] = [];
  for (const m of code.matchAll(re)) out.push({ line: lineOf(code, m.index ?? 0), text: m[0] });
  return out;
};

/**
 * Colours that are not tokens: a hex literal (`#d97757`, `"#000"`), a colour function with
 * literal channels (`rgb(0 0 0 / .3)`, `hsl(…)`, `oklch(…)`), or an arbitrary utility holding a
 * colour (`bg-[color-mix(…)]`, `text-[var(--link)]` when `text-link` exists). Never allowed.
 */
export const RAW_COLOR = new RegExp(
  [
    // Not a fragment or an id selector that happens to read as hex: `href="#add"`, `querySelector("#bed")`.
    String.raw`(?<![\w&/-])(?<!(?:href|to)=\{?["'\x60]|querySelector(?:All)?\(["'\x60])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])`,
    String.raw`(?<![a-zA-Z-])(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(\s*[\d.]`,
    String.raw`\b(?:bg|text|border(?:-[trblxy])?|fill|stroke|ring|outline|from|via|to|decoration|caret|accent|divide|placeholder|shadow)-\[(?:#|rgb|hsl|oklch|color-mix|var\(--(?:[\w-]*(?:color|bg|fg|link|text|surface|border|tint|danger|warn|ok)))[^\]]*\]`,
  ].join("|"),
  "g",
);

export const rawColors = (src: string): Hit[] => hits(src, RAW_COLOR);

/**
 * An arbitrary length in a utility: `text-[13px]`, `ring-[3px]`, `max-w-[calc(100%-2rem)]`,
 * `shadow-[0_1px_2px_…]`. Each should become a token (`text-ui-base`, `ring-3`, a named size).
 * Existing ones are counted per file in `arbitrary-baseline.ts` and may only go down. A
 * breakpoint variant (`max-[480px]:hidden`) is a layout rule, not a value, and is not counted.
 */
export const ARBITRARY_LENGTH = /\b[a-z][\w-]*-\[[^\]\s"'`]*\d(?:px|rem|em)\b[^\]\s"'`]*\](?!:)/g;

export const arbitraryLengths = (src: string): Hit[] => hits(src, ARBITRARY_LENGTH);

/**
 * The custom properties a source reads with no fallback: `var(--x)` in CSS or a class, and
 * Tailwind's `-(--x)` shorthand (`duration-(--motion-fast)`). Each must be set in every theme.
 */
export const tokenRefs = (src: string): string[] => {
  const code = stripComments(src);
  const out = new Set<string>();
  for (const m of code.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)) out.add(m[1]!);
  for (const m of code.matchAll(/-\(\s*(--[\w-]+)\s*\)/g)) out.add(m[1]!);
  return [...out];
};

/**
 * The custom properties a stylesheet sets on its own components (any rule but `:root` and
 * `@theme`): `.board-parent-card[data-hue="blue"] { --goal-fg: … }`. They are scoped to that
 * component, not theme tokens, so a theme need not set them.
 */
export const localTokens = (css: string): string[] => {
  const clean = css.replace(/(^|\s)\/\*[\s\S]*?\*\//g, "$1");
  const out = new Set<string>();
  for (const m of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const head = m[1]!.split(/[;\n]/).map((x) => x.trim()).filter(Boolean).at(-1) ?? "";
    if (head.startsWith(":root") || head.startsWith("@theme")) continue;
    for (const d of m[2]!.matchAll(/(--[\w-]+)\s*:/g)) out.add(d[1]!);
  }
  return [...out];
};

/**
 * Properties set outside the theme: Radix's positioning variables, Tailwind's internals, Shiki's
 * per-token colours the diff library's computed colours and the ones the app sets inline at run time (`style={{ "--spread": … }}`).
 */
export const RUNTIME_TOKEN = /^--(?:radix-|tw-|shiki-|spread$|side-dock-inset$|effort-|diffs-computed-)/;

// ---------------------------------------------------------------- css token resolver

export type Vars = ReadonlyMap<string, string>;

/** The declarations of every rule whose selector is exactly `selector` (later ones win). */
export const declarationsOf = (css: string, selector: string): Map<string, string> => {
  const out = new Map<string, string>();
  // A comment opens after whitespace only: `@source "…/dist/*.js"` is not one.
  const clean = css.replace(/(^|\s)\/\*[\s\S]*?\*\//g, "$1");
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of clean.matchAll(re)) {
    // The text before a block runs back to the previous one: an at-rule statement may lead it.
    const head = m[1]!.split(/[;\n]/).map((x) => x.trim()).filter(Boolean);
    if (head.at(-1) !== selector) continue;
    for (const decl of m[2]!.split(";")) {
      const i = decl.indexOf(":");
      if (i < 0) continue;
      const name = decl.slice(0, i).trim();
      if (name.startsWith("--")) out.set(name, decl.slice(i + 1).trim());
    }
  }
  return out;
};

/** A theme's variables as the cascade sees them on `html`: `:root`, the light scheme, the theme. */
export const themeVars = (css: string, theme: string, scheme: "dark" | "light"): Vars =>
  new Map([
    ...declarationsOf(css, ":root"),
    ...(scheme === "light" ? declarationsOf(css, ':root[data-scheme="light"]') : []),
    ...declarationsOf(css, `:root[data-theme="${theme}"]`),
  ]);

export type Rgba = readonly [number, number, number, number];

/** Splits on top-level commas (not those inside parentheses). */
const splitTop = (s: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
};

/** Replaces every `var(--x[, fallback])` with its value, recursively. */
export const substitute = (value: string, vars: Vars, depth = 0): string => {
  if (depth > 20) throw new Error(`var() cycle in ${value}`);
  const start = value.indexOf("var(");
  if (start < 0) return value;
  let depthP = 0;
  let end = start + 4;
  for (; end < value.length; end++) {
    if (value[end] === "(") depthP++;
    if (value[end] === ")") {
      if (depthP === 0) break;
      depthP--;
    }
  }
  const [name, fallback] = splitTop(value.slice(start + 4, end));
  const found = vars.get(name!.trim()) ?? fallback;
  if (found === undefined) throw new Error(`undefined token ${name}`);
  const inner = substitute(found, vars, depth + 1);
  return substitute(value.slice(0, start) + inner + value.slice(end + 1), vars, depth + 1);
};

const parseHex = (hex: string): Rgba => {
  const h = hex.slice(1);
  const full = h.length <= 4 ? [...h].map((c) => c + c).join("") : h;
  const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), full.length === 8 ? n(6) / 255 : 1];
};

/** A colour as sRGB 0–255 with alpha: hex, `rgb()`/`rgba()`, `transparent`, `color-mix(in srgb|oklab …)`. */
export const parseColor = (raw: string): Rgba => {
  const v = raw.trim();
  if (v === "transparent") return [0, 0, 0, 0];
  if (v.startsWith("#")) return parseHex(v);
  const rgb = /^rgba?\(([^)]*)\)$/.exec(v);
  if (rgb !== null) {
    const parts = rgb[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
    return [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1];
  }
  const mix = /^color-mix\(\s*in\s+(srgb|oklab)\s*,([\s\S]*)\)$/.exec(v);
  if (mix !== null) {
    const [a, b] = splitTop(mix[2]!);
    const part = (s: string): { color: Rgba; pct: number | null } => {
      const pm = /\s(\d+(?:\.\d+)?)%\s*$/.exec(s) ?? /^(\d+(?:\.\d+)?)%\s/.exec(s);
      return { color: parseColor(pm === null ? s : s.replace(pm[0], " ").trim()), pct: pm === null ? null : Number(pm[1]) / 100 };
    };
    const pa = part(a!);
    const pb = part(b!);
    const wa = pa.pct ?? (pb.pct === null ? 0.5 : 1 - pb.pct);
    const wb = 1 - wa;
    // Premultiplied mixing; oklab is approximated in sRGB (close enough for a contrast floor).
    const alpha = pa.color[3] * wa + pb.color[3] * wb;
    const ch = (i: 0 | 1 | 2) => (alpha === 0 ? 0 : (pa.color[i] * pa.color[3] * wa + pb.color[i] * pb.color[3] * wb) / alpha);
    return [ch(0), ch(1), ch(2), alpha];
  }
  throw new Error(`unparsed colour ${v}`);
};

export const resolveColor = (token: string, vars: Vars): Rgba => parseColor(substitute(`var(${token})`, vars));

/** `top` composited over the opaque `under`. */
export const over = (top: Rgba, under: Rgba): Rgba => {
  const a = top[3];
  return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1];
};

/** WCAG 2 contrast ratio of two opaque colours. */
export const contrast = (x: Rgba, y: Rgba): number => {
  const lum = (c: Rgba) => {
    const [r, g, b] = [c[0], c[1], c[2]].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [hi, lo] = [lum(x), lum(y)].sort((p, q) => q - p);
  return (hi! + 0.05) / (lo! + 0.05);
};
