import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vite-plus/test";
import { HUES } from "../components/ui/hue";
import { ILLUSTRATION_NAMES, illustrationHue, illustrationNeutral } from "../components/ui/illustration";
import { THEMES } from "../settings/theme-list";
import { DesignGallery } from "./gallery";
import { contrast, declarationsOf, over, parseColor, resolveColor, substitute, themeVars, type Rgba, type Vars } from "./token-check";

/*
 * The design gallery (`gallery.tsx`), rendered as the app renders it, measured in every theme of
 * `THEMES` (the theme source, not a copy). Each element's classes are mapped to the tokens they
 * draw with (`@theme inline`'s `--color-*`, the `@utility` bodies of styles.css) and resolved per
 * theme with the same resolver as `token-check.test.ts`. This is what the e2e specs
 * ui-8-color-foundation ("ds-color-every-theme"), ui-v2-polish-every-theme ("ui-v2-polish-every-
 * theme", "ui-v2-no-undefined-token") and ui-9-illustrations (the "no layout shift between themes"
 * loops) measured by launching the app once per spec and switching through the ten themes; those
 * specs now keep one smoke check each on the real app.
 */

// The gallery opens in a Radix dialog, which portals and so renders nothing on the server: the
// dialog's frame is not what is measured here, its contents are rendered in place.
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: ReactNode }) => children,
  DialogContent: ({ children, ...p }: ComponentProps<"div">) => <div {...p}>{children}</div>,
  DialogTitle: ({ children, ...p }: ComponentProps<"h2">) => <h2 {...p}>{children}</h2>,
  DialogDescription: ({ children, ...p }: ComponentProps<"p">) => <p {...p}>{children}</p>,
}));

type Fs = { readFileSync: (path: URL, encoding: "utf8") => string };
const fs = (globalThis as unknown as { process: { getBuiltinModule: (id: "node:fs") => Fs } }).process.getBuiltinModule("node:fs");
const css = fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const themeBlock = declarationsOf(css, "@theme inline");

// ---------------------------------------------------------------- a small markup reader

type El = { readonly tag: string; readonly attrs: Readonly<Record<string, string>>; readonly start: number; end: number; readonly children: El[] };

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** React's static markup as a tree of elements (attributes decoded; text is not kept). */
const parse = (html: string): El => {
  const root: El = { tag: "#root", attrs: {}, start: 0, end: html.length, children: [] };
  const stack: El[] = [root];
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>/g)) {
    const [, closing, tag, rawAttrs, selfClosing] = m;
    if (closing) {
      const el = stack.pop()!;
      expect(el.tag, `markup nesting at ${m.index}`).toBe(tag);
      el.end = m.index! + m[0].length;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of rawAttrs!.matchAll(/([^\s=>/]+)(?:="([^"]*)")?/g)) attrs[a[1]!] = decode(a[2] ?? "");
    const el: El = { tag: tag!, attrs, start: m.index!, end: m.index! + m[0].length, children: [] };
    stack.at(-1)!.children.push(el);
    if (!selfClosing && !VOID.has(tag!)) stack.push(el);
  }
  expect(stack.length, "every element closed").toBe(1);
  return root;
};

const all = (el: El): El[] => el.children.flatMap((c) => [c, ...all(c)]);
const find = (el: El, pred: (e: El) => boolean): El[] => all(el).filter(pred);
const byTestId = (el: El, id: string): El => {
  const hits = find(el, (e) => e.attrs["data-testid"] === id);
  expect(hits.length, `one [data-testid=${id}]`).toBe(1);
  return hits[0]!;
};
const classes = (el: El): string[] => (el.attrs.class ?? "").split(/\s+/).filter(Boolean);

const html = renderToStaticMarkup(<DesignGallery onClose={() => undefined} />);
const gallery = parse(html);

// ---------------------------------------------------------------- classes → tokens

/** A theme's variables with Tailwind's `@theme inline` names (`--color-*`, `--spacing`) on top. */
const varsOf = (theme: (typeof THEMES)[number]): Vars => new Map([...themeVars(css, theme.id, theme.scheme), ...themeBlock]);

/** The one colour utility of `kind` (`bg-x`, `text-x`, no variant) an element draws with, resolved. */
const colourOf = (el: El, kind: "bg" | "text", vars: Vars): Rgba => {
  const names = classes(el)
    .filter((c) => c.startsWith(`${kind}-`))
    .map((c) => c.slice(kind.length + 1))
    .filter((n) => themeBlock.has(`--color-${n}`));
  expect(names.length, `${el.attrs["data-testid"] ?? el.attrs["data-slot"]}: one ${kind} colour in ${el.attrs.class}`).toBe(1);
  return resolveColor(`--color-${names[0]}`, vars);
};

/** A `@utility` of styles.css: its declarations by property. */
const utility = (name: string): Map<string, string> => {
  const m = new RegExp(String.raw`@utility ${name} \{([^}]*)\}`).exec(css.replace(/\/\*[\s\S]*?\*\//g, ""));
  expect(m, `@utility ${name}`).not.toBeNull();
  const out = new Map<string, string>();
  for (const decl of m![1]!.split(";")) {
    const i = decl.indexOf(":");
    if (i > 0) out.set(decl.slice(0, i).trim(), decl.slice(i + 1).trim().replace(/\s+/g, " "));
  }
  return out;
};

/** Tailwind's `w-N`/`h-N`: N steps of `--spacing`, in px. */
const spacingPx = (vars: Vars): number => Number(/^([\d.]+)px$/.exec(substitute("var(--spacing)", vars))![1]);
const sizeOf = (el: El, vars: Vars): [number, number] => {
  const step = (axis: "w" | "h") => {
    const c = classes(el).find((x) => new RegExp(String.raw`^${axis}-\d+(?:\.\d+)?$`).test(x));
    expect(c, `${el.attrs["data-testid"]}: a ${axis}- size`).toBeDefined();
    return Number(c!.slice(2)) * spacingPx(vars);
  };
  return [step("w"), step("h")];
};

const rgbKey = (c: Rgba) => c.slice(0, 3).map((x) => Math.round(x)).join(",");

// ---------------------------------------------------------------- the checks

describe("the gallery renders the primitives the theme checks measure", () => {
  test("the colour section: a tile and a badge per hue, the tinted icons, the avatars, the illustrations", () => {
    const palette = find(byTestId(gallery, "ds-palette"), (e) => (e.attrs["data-testid"] ?? "").startsWith("ds-hue-"));
    expect(palette.map((e) => e.attrs["data-hue"])).toEqual([...HUES]);
    const badges = find(byTestId(gallery, "ds-badges"), (e) => e.attrs["data-slot"] === "badge");
    expect(badges.map((e) => e.attrs["data-hue"])).toEqual([...HUES]);
    expect(find(byTestId(gallery, "ds-tinted-icons"), (e) => e.attrs["data-slot"] === "tinted-icon").length).toBe(HUES.length + 4);
    expect(find(byTestId(gallery, "ds-avatars"), (e) => e.attrs["data-slot"] === "avatar").length).toBe(8 + 4);
    const illos = find(byTestId(gallery, "ds-illustrations"), (e) => e.tag === "svg" && e.attrs["data-slot"] === "illustration");
    expect(illos.map((e) => e.attrs["data-illustration"])).toEqual([...ILLUSTRATION_NAMES]);
  });
});

describe("ds-color in every theme (was e2e ui-8-color-foundation › ds-color-every-theme)", () => {
  const backdrops: Record<string, string> = {};
  for (const theme of THEMES) {
    test(`${theme.id}: hues apart, text 4.5:1 and icons 3:1 on their tint, illustrations in their hue`, () => {
      const vars = varsOf(theme);
      const surface = resolveColor("--surface", vars);
      const pair = (el: El) => {
        const bg = over(colourOf(el, "bg", vars), surface);
        return { id: `${el.attrs["data-slot"] ?? "hue"}:${el.attrs["data-hue"]}`, fg: over(colourOf(el, "text", vars), bg), bg };
      };
      const hues = find(byTestId(gallery, "ds-palette"), (e) => (e.attrs["data-testid"] ?? "").startsWith("ds-hue-")).map(pair);
      const badges = find(byTestId(gallery, "ds-badges"), (e) => e.attrs["data-slot"] === "badge").map(pair);
      const tiles = find(byTestId(gallery, "ds-tinted-icons"), (e) => e.attrs["data-slot"] === "tinted-icon").map(pair);
      const avatars = find(byTestId(gallery, "ds-avatars"), (e) => e.attrs["data-slot"] === "avatar").map(pair);

      expect(new Set(hues.map((p) => rgbKey(p.fg))).size, `${theme.id}: eight distinct hues`).toBe(HUES.length);
      for (const p of [...hues, ...badges, ...avatars]) expect(contrast(p.fg, p.bg), `${theme.id} ${p.id} text`).toBeGreaterThanOrEqual(4.5);
      for (const p of tiles) expect(contrast(p.fg, p.bg), `${theme.id} ${p.id} icon`).toBeGreaterThanOrEqual(3);

      // Each illustration's backdrop disc is its own hue's tint in this theme (the palette tile of
      // that hue has the same background); each draws at md (128×96), hidden from assistive tech.
      const tintOf = new Map(hues.map((p) => [p.id.split(":")[1]!, rgbKey(p.bg)]));
      const illos = find(byTestId(gallery, "ds-illustrations"), (e) => e.tag === "svg" && e.attrs["data-slot"] === "illustration");
      for (const svg of illos) {
        const name = svg.attrs["data-illustration"] as (typeof ILLUSTRATION_NAMES)[number];
        const disc = svg.children.find((c) => c.tag === "circle");
        expect(disc, `${name}: a backdrop disc`).toBeDefined();
        expect(svg.attrs["aria-hidden"], `${theme.id} ${name} decorative`).toBe("true");
        expect(sizeOf(svg, vars), `${theme.id} ${name} size`).toEqual([128, 96]);
        // UI v3's neutral drawings (the empty board) wear no hue: their disc is a wash of the text.
        if (illustrationNeutral(name)) continue;
        const fill = rgbKey(over(parseColor(substitute(disc!.attrs.fill!, vars)), surface));
        expect(fill, `${theme.id} ${name} backdrop is the ${illustrationHue(name)} tint`).toBe(tintOf.get(illustrationHue(name)));
        expect(svg.attrs["aria-hidden"], `${theme.id} ${name} decorative`).toBe("true");
        expect(sizeOf(svg, vars), `${theme.id} ${name} size`).toEqual([128, 96]);
      }
      backdrops[theme.id] = rgbKey(over(parseColor(substitute(illos[0]!.children[0]!.attrs.fill!, vars)), surface));
    });
  }
  test("a dark and a light theme draw the same illustration in different colours", () => {
    expect(Object.keys(backdrops), "every theme measured first").toEqual(THEMES.map((t) => t.id));
    expect(backdrops.graphite).not.toBe(backdrops.daylight);
  });
});

describe("the UI v2 polish in every theme (was e2e ui-v2-polish-every-theme › ui-v2-polish-every-theme)", () => {
  for (const theme of THEMES) {
    test(`${theme.id}: flat primary, selected row, the content surface's top light, running wears the signal`, () => {
      const vars = varsOf(theme);
      const surface = resolveColor("--surface", vars);
      // The primary (UI v3): a flat inverse fill, the theme's text (off-white on a dark scheme,
      // near-black on a light one), its words in the background colour at 4.5:1. No gradient.
      const lit = byTestId(gallery, "ds-primary-lit");
      const litBg = over(colourOf(lit, "bg", vars), surface);
      const litFg = over(colourOf(lit, "text", vars), litBg);
      expect(rgbKey(litBg), `${theme.id}: the primary is the text colour`).toBe(rgbKey(resolveColor("--text", vars)));
      if (theme.scheme === "dark") expect(Math.min(litBg[0], litBg[1], litBg[2]), `${theme.id}: the primary is off-white`).toBeGreaterThan(200);
      else expect(Math.max(litBg[0], litBg[1], litBg[2]), `${theme.id}: the primary is near-black`).toBeLessThan(50);
      expect(classes(lit).some((c) => c.includes("gradient") || c.includes("-fill")), `${theme.id}: the primary is flat`).toBe(false);
      expect(contrast(litFg, litBg), `${theme.id}: the primary's words read`).toBeGreaterThanOrEqual(4.5);

      // The selected row draws the gradient and its hairline.
      const rows = find(byTestId(gallery, "ds-list"), (e) => e.attrs["data-selected"] !== undefined);
      expect(rows.length, "one selected row").toBe(1);
      expect(classes(rows[0]!)).toContain("data-selected:bg-selected-row");
      const selected = utility("bg-selected-row");
      expect(substitute(selected.get("background-image")!, vars), `${theme.id}: the selected row draws the gradient`).toContain("linear-gradient");
      expect(selected.get("box-shadow"), "the hairline takes the inset slot").toContain("var(--tw-inset-shadow)");
      expect(substitute(selected.get("--tw-inset-shadow")!, vars), `${theme.id}: the selected row's hairline`).toMatch(/^inset /);

      // The content surface (the content card, dock.css) has its top light.
      expect(substitute("var(--content-top-light)", vars),`${theme.id}: the content surface has its top light`).toContain("linear-gradient");

      // Running wears the signal (the theme's tint toward its text), apart from info.
      const running = colourOf(byTestId(gallery, "ds-status-running"), "text", vars);
      expect(running, `${theme.id}: running wears the signal`).toEqual(parseColor(substitute("color-mix(in srgb, var(--tint) 64%, var(--text))", vars)));
      expect(rgbKey(running), `${theme.id}: running is apart from info`).not.toBe(rgbKey(resolveColor("--status-info-fg", vars)));
    });
  }

  test("the content card (the dock's panels, dock.css) has the content surface's top light", () => {
    const dock = fs.readFileSync(new URL("../dock/dock.css", import.meta.url), "utf8");
    const card = /\.dv-content-container,[^{]*\{([^}]*)\}/.exec(dock);
    expect(card, "dock.css styles the content card").not.toBeNull();
    expect(card![1]).toContain("background: var(--content-top-light)");
  });
});

describe("the polish tokens are set in every theme (was e2e ui-v2-polish-every-theme › ui-v2-no-undefined-token)", () => {
  // The rest of that test (no token a stylesheet reads is undefined) is token-check.test.ts'
  // "every token a source reads, and every token's value, resolves", per theme.
  const POLISH = ["--danger", "--selected-row", "--content-top-light", "--primary-lit", "--primary-lit-foreground", "--status-running-fg"];
  for (const theme of THEMES) {
    test(`${theme.id}: ${POLISH.join(", ")}`, () => {
      const vars = varsOf(theme);
      for (const token of POLISH) expect(substitute(`var(${token})`, vars).trim(), `${theme.id} ${token}`).not.toBe("");
    });
  }
});

describe("a theme changes colours, never the layout (was e2e ui-9-illustrations' per-theme 'no layout shift' loops)", () => {
  const SCHEME_BLOCKS = [':root[data-scheme="light"]', ...THEMES.map((t) => `:root[data-theme="${t.id}"]`)];
  test("every theme and scheme block sets colours, shadows and the tint mix only", () => {
    const clean = css.replace(/(^|\s)\/\*[\s\S]*?\*\//g, "$1");
    const bad: string[] = [];
    for (const selector of SCHEME_BLOCKS) {
      const body = [...clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1]!.trim().split("\n").at(-1)!.trim() === selector).map((m) => m[2]!);
      if (selector !== ':root[data-theme="graphite"]') expect(body.length, selector).toBeGreaterThan(0);
      for (const decl of body.join(";").split(";")) {
        const i = decl.indexOf(":");
        if (i < 0) continue;
        const name = decl.slice(0, i).trim();
        const value = decl.slice(i + 1).trim();
        if (name === "color-scheme" || name.endsWith("-shadow") || name === "--status-mix") continue;
        const theme = THEMES.find((t) => selector.includes(`"${t.id}"`)) ?? THEMES.find((t) => t.scheme === "light")!;
        try {
          parseColor(substitute(value, varsOf(theme)));
        } catch {
          bad.push(`${selector} ${name}: ${value}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  test("the `dark:` variant only recolours (no size, space or display utility behind it)", () => {
    const SOURCES = import.meta.glob<string>("../**/*.tsx", { query: "?raw", import: "default", eager: true });
    const bad: string[] = [];
    for (const [path, src] of Object.entries(SOURCES)) {
      for (const m of src.matchAll(/dark:([^\s"'`]+)/g)) {
        // The utility after any further variants (`dark:aria-invalid:ring-…`, `dark:has-[…]:bg-…`).
        let depth = 0;
        let last = 0;
        [...m[1]!].forEach((ch, i) => {
          if (ch === "[") depth++;
          else if (ch === "]") depth--;
          else if (ch === ":" && depth === 0) last = i + 1;
        });
        const util = m[1]!.slice(last);
        if (!/^(?:bg|text|border|ring|shadow|fill|stroke|from|via|to|outline|divide|placeholder|decoration|opacity)-/.test(util)) bad.push(`${path}: dark:${m[1]}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
