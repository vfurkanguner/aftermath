import { describe, expect, test } from "vite-plus/test";
import { THEMES } from "../settings/theme";
import { ARBITRARY_BASELINE } from "./arbitrary-baseline";
import { STATUS_TONES } from "../components/ui/status";
import { HUES, type Hue } from "../components/ui/hue";
import { ILLUSTRATION_NAMES, illustrationHue } from "../components/ui/illustration";
import {
  arbitraryLengths,
  contrast,
  declarationsOf,
  over,
  parseColor,
  rawColors,
  resolveColor,
  localTokens,
  RUNTIME_TOKEN,
  stripComments,
  substitute,
  themeVars,
  tokenRefs,
} from "./token-check";

/*
 * The design-system guardrail (UI 0). Every `.tsx` under `src/` takes its colours from the theme's
 * tokens (`styles.css` is the one place colours are written, with `settings/theme.ts`' swatches);
 * arbitrary lengths may only go down; every theme defines every token and its status colours read.
 */

/*
 * Vitest hands CSS imports back empty (even `?raw`), so the stylesheet is read from disk. The web
 * package has no Node types: the one builtin is typed here.
 */
type Fs = {
  readFileSync: (path: URL, encoding: "utf8") => string;
  readdirSync: (path: URL, options: { withFileTypes: true }) => { name: string; isDirectory: () => boolean; isFile: () => boolean }[];
};
const LUCIDE = /(?:from|import)\s*\(?\s*["']lucide-react(?:\/[^"']*)?["']/;
const fs = (globalThis as unknown as { process: { getBuiltinModule: (id: "node:fs") => Fs } }).process.getBuiltinModule("node:fs");
const css = fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");

const SOURCES = import.meta.glob<string>("../**/*.tsx", { query: "?raw", import: "default", eager: true });
const files = Object.entries(SOURCES).map(([path, src]) => [path.replace(/^\.\.\//, ""), src] as const);

describe("token-check: the scanners", () => {
  test("raw colours are caught; tokens, ids and comments are not", () => {
    const bad = [
      `<span className="bg-[#d97757]/15" />`,
      `const C = ["#60a5fa"];`,
      `<path fill="#000" />`,
      `shadow-[0_1px_2px_rgb(0_0_0/0.3)]`,
      `selectionBackground: "rgba(236,236,236,0.2)"`,
      `bg-[color-mix(in_oklab,var(--surface)_96%,var(--warn))]`,
      `text-[var(--link)]`,
    ];
    for (const src of bad) expect(rawColors(src).length, src).toBeGreaterThan(0);
    const good = [
      `<span className="bg-brand-claude-bg text-status-danger" />`,
      `// a comment about #ff0000`,
      `/* rgb(0 0 0) */ const x = 1;`,
      `h-[var(--tabs-strip-height)]`,
      `<a href="#footnote-1" />`,
      `<a href="#add" />`,
      `document.querySelector("#bed")`,
      `style={{ fill: \`var(--lane-\${n})\` }}`,
    ];
    for (const src of good) expect(rawColors(src), src).toEqual([]);
  });

  test("arbitrary lengths are caught; breakpoint variants and token utilities are not", () => {
    expect(arbitraryLengths(`text-[13px] ring-[3px] max-w-[calc(100%-2rem)] size-[18px]`).map((h) => h.text)).toEqual([
      "text-[13px]",
      "ring-[3px]",
      "max-w-[calc(100%-2rem)]",
      "size-[18px]",
    ]);
    expect(arbitraryLengths(`max-[480px]:hidden text-ui-base size-icon-md ring-3 [&_svg]:size-4`)).toEqual([]);
  });
});

describe("token-check: no values outside the theme", () => {
  test("the scan sees the app's sources", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.some(([p]) => p === "components/ui/status.tsx")).toBe(true);
  });

  test("no raw colours in .tsx (hex, rgb/hsl/oklch, arbitrary colour utilities)", () => {
    const found = files.flatMap(([path, src]) => rawColors(src).map((h) => `${path}:${h.line} ${h.text}`));
    expect(found, "use a token (styles.css) instead of a raw colour").toEqual([]);
  });

  test("arbitrary lengths ([13px], [3px], [calc(…rem)]) never grow, and the baseline follows when they shrink", () => {
    const counts: Record<string, number> = {};
    for (const [path, src] of files) {
      const n = arbitraryLengths(src).length;
      if (n > 0) counts[path] = n;
    }
    const grew = Object.entries(counts)
      .filter(([p, n]) => n > (ARBITRARY_BASELINE[p] ?? 0))
      .map(([p, n]) => `${p}: ${n} (baseline ${ARBITRARY_BASELINE[p] ?? 0}): ${arbitraryLengths(SOURCES[`../${p}`]!).map((h) => h.text).join(" ")}`);
    expect(grew, "a new arbitrary value: use a token (text-ui-*, size-icon-*, the spacing scale)").toEqual([]);
    const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
    expect(sorted, "fewer arbitrary values than the baseline: lower `design/arbitrary-baseline.ts` to these counts").toEqual(ARBITRARY_BASELINE);
  });

  test("the new primitives use no arbitrary lengths at all", () => {
    const PRIMITIVES = ["card", "section", "field", "switch", "segmented-control", "list-item", "empty-state", "context-menu", "kbd", "status", "toolbar", "icon", "progress", "popover", "tinted-icon", "avatar", "illustration"];
    for (const name of PRIMITIVES) {
      const src = SOURCES[`../components/ui/${name}.tsx`];
      expect(src, `components/ui/${name}.tsx`).toBeDefined();
      expect(arbitraryLengths(src!).map((h) => h.text), name).toEqual([]);
    }
  });
});

describe("token-check: icons are Phosphor, through the one Icon module", () => {
  // Every module, .ts too (`spotlight/commands.ts`, `scm/file-icon.ts` name icons).
  const MODULES = import.meta.glob<string>(["../**/*.ts", "../**/*.tsx"], { query: "?raw", import: "default", eager: true });
  const ICON_MODULE = "components/ui/icon.tsx";
  // This file names both packages in its own scanner cases: it is the one module left out.
  const all = Object.entries(MODULES)
    .map(([path, src]) => [path.replace(/^\.\.\//, ""), stripComments(src)] as const)
    .filter(([p]) => p !== "design/token-check.test.ts");
  const importsOf = (pkg: string) =>
    all.filter(([, src]) => new RegExp(String.raw`(?:from|import)\s*\(?\s*["']${pkg}(?:/[^"']*)?["']`).test(src)).map(([p]) => p);

  test("the scan sees .ts and .tsx modules", () => {
    expect(all.some(([p]) => p === ICON_MODULE)).toBe(true);
    expect(all.some(([p]) => p === "spotlight/commands.ts")).toBe(true);
  });

  test("no lucide-react import anywhere, and no lucide-react dependency", () => {
    expect(importsOf("lucide-react")).toEqual([]);
    const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as Record<string, Record<string, string> | undefined>;
    expect(pkg.dependencies?.["lucide-react"]).toBeUndefined();
    expect(pkg.devDependencies?.["lucide-react"]).toBeUndefined();
  });

  test("no lucide-react import or dependency anywhere in the workspace, not only apps/web/src", () => {
    // Every app and package, e2e, scripts and the root configs (`vite.config.ts`, …): a hoisted or
    // transitive copy would let a stray import build. Build output and installs are left out.
    const root = new URL("../../../../", import.meta.url);
    const SKIP = new Set(["node_modules", "dist", "out", "build", "release", "test-results", "coverage", ".git", ".vite", ".aftermath", "DerivedData", "Pods"]);
    const CODE = /\.(?:[cm]?[jt]sx?)$/;
    const hits: string[] = [];
    const manifests: string[] = [];
    const walk = (rel: string): void => {
      for (const entry of fs.readdirSync(new URL(rel, root), { withFileTypes: true })) {
        const path = `${rel}${entry.name}`;
        if (entry.isDirectory()) {
          if (!SKIP.has(entry.name)) walk(`${path}/`);
        } else if (entry.name === "package.json") {
          manifests.push(path);
        } else if (CODE.test(entry.name) && path !== "apps/web/src/design/token-check.test.ts") {
          if (LUCIDE.test(stripComments(fs.readFileSync(new URL(path, root), "utf8")))) hits.push(path);
        }
      }
    };
    for (const top of ["apps/", "packages/", "e2e/", "scripts/"]) walk(top);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && CODE.test(entry.name) && LUCIDE.test(stripComments(fs.readFileSync(new URL(entry.name, root), "utf8")))) hits.push(entry.name);
    }
    manifests.push("package.json");
    expect(hits).toEqual([]);
    expect(manifests).toContain("apps/desktop/package.json");
    for (const path of manifests) {
      const pkg = JSON.parse(fs.readFileSync(new URL(path, root), "utf8")) as Record<string, Record<string, string> | undefined>;
      for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        expect(pkg[field]?.["lucide-react"], `${path} ${field}`).toBeUndefined();
      }
    }
  });

  test("@phosphor-icons/react is imported only by components/ui/icon.tsx, and pinned", () => {
    expect(importsOf("@phosphor-icons/react")).toEqual([ICON_MODULE]);
    const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["@phosphor-icons/react"]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("the scanner catches both packages in every import form", () => {
    const hit = (src: string, pkg: string) => new RegExp(String.raw`(?:from|import)\s*\(?\s*["']${pkg}(?:/[^"']*)?["']`).test(stripComments(src));
    expect(hit(`import { X } from "lucide-react";`, "lucide-react")).toBe(true);
    expect(hit(`import type { LucideIcon } from 'lucide-react'`, "lucide-react")).toBe(true);
    expect(hit(`const m = import("lucide-react/dynamic")`, "lucide-react")).toBe(true);
    expect(hit(`import { XIcon } from "@phosphor-icons/react/X";`, "@phosphor-icons/react")).toBe(true);
    expect(hit(`// import { X } from "lucide-react"`, "lucide-react")).toBe(false);
  });
});

describe("token-check: the board's toolbar, columns and cards are built on tokens (UI 7)", () => {
  const UI7 = [
    "board/board-toolbar.tsx",
    "board/board-column.tsx",
    "board/board-card.tsx",
    "board/card-badges.tsx",
    "board/needs-you-strip.tsx",
    "board/merge-column-tools.tsx",
    "board/new-card.tsx",
  ];

  test("they have no arbitrary lengths", () => {
    for (const path of UI7) {
      const src = SOURCES[`../${path}`];
      expect(src, path).toBeDefined();
      expect(arbitraryLengths(src!).map((h) => h.text), path).toEqual([]);
    }
  });
});

describe("token-check: Settings is built on the primitives (UI 4)", () => {
  const SETTINGS = files.filter(([p]) => p.startsWith("settings/"));

  test("settings/* has no arbitrary lengths", () => {
    expect(SETTINGS.length).toBeGreaterThan(10);
    const found = SETTINGS.flatMap(([path, src]) => arbitraryLengths(src).map((h) => `${path}:${h.line} ${h.text}`));
    expect(found).toEqual([]);
  });

  test("settings/* draws no switch of its own and no longer has controls.tsx", () => {
    expect(SOURCES["../settings/controls.tsx"]).toBeUndefined();
    const handRolled = SETTINGS.filter(([, src]) => /role="switch"/.test(src)).map(([p]) => p);
    expect(handRolled, "use components/ui/switch").toEqual([]);
  });
});

describe("token-check: Source Control is built on the primitives (UI 2)", () => {
  const SCM = files.filter(([p]) => p.startsWith("scm/") || p === "shell/project-git-line.tsx");

  test("scm/* and the sidebar's git line have no arbitrary lengths", () => {
    expect(SCM.length).toBeGreaterThan(8);
    const found = SCM.flatMap(([path, src]) => arbitraryLengths(src).map((h) => `${path}:${h.line} ${h.text}`));
    expect(found).toEqual([]);
  });

  test("scm/* draws no button of its own: the shared Button, ToolbarButton or ListItem rows", () => {
    // A raw <button> only as a ListItem's asChild target (its look is the ListItem's).
    const raw = SCM.flatMap(([path, src]) =>
      [...src.matchAll(/<button\b[^>]*className=/g)].map((m) => `${path}: ${m[0].slice(0, 60)}`),
    ).filter((hit) => !hit.startsWith("scm/scm-history.tsx") && !hit.startsWith("shell/project-git-line.tsx"));
    expect(raw).toEqual([]);
  });

  test("the board header no longer has a git line", () => {
    expect(SOURCES["../board/git-status-line.tsx"]).toBeUndefined();
  });
});

describe("token-check: every theme defines the tokens", () => {
  test("the e2e audit's DS_THEMES lists every theme (e2e cannot import theme.ts)", () => {
    const helper = fs.readFileSync(new URL("../../../../e2e/helpers/design-system.ts", import.meta.url), "utf8");
    const listed = [...helper.matchAll(/\{ id: "([\w-]+)", scheme: "(dark|light)" \}/g)].map((m) => `${m[1]}:${m[2]}`);
    expect(listed).toEqual(THEMES.map((t) => `${t.id}:${t.scheme}`));
  });

  test("the e2e helper mirrors the status tones, the hues and the illustrations (UI 8)", () => {
    const helper = fs.readFileSync(new URL("../../../../e2e/helpers/design-system.ts", import.meta.url), "utf8");
    const list = (name: string): string[] => {
      const m = new RegExp(String.raw`export const ${name} = \[([^\]]*)\] as const;`).exec(helper);
      expect(m, name).not.toBeNull();
      return [...m![1]!.matchAll(/"([\w-]+)"/g)].map((x) => x[1]!);
    };
    expect(list("DS_TONES")).toEqual([...STATUS_TONES]);
    expect(list("DS_HUES")).toEqual([...HUES]);
    expect(list("DS_ILLUSTRATIONS")).toEqual([...ILLUSTRATION_NAMES]);
    // The UI 8 spec checks each illustration's backdrop against its own hue's tint.
    const spec = fs.readFileSync(new URL("../../../../e2e/ui-8-color-foundation.spec.ts", import.meta.url), "utf8");
    for (const name of ILLUSTRATION_NAMES) expect(spec, name).toMatch(new RegExp(String.raw`\n  ${name}: "${illustrationHue(name)}",`));
  });

  const SIZE_TOKENS = ["--space-1", "--space-2", "--space-4", "--space-6", "--icon-sm", "--icon-md", "--icon-lg", "--font-size-ui-base", "--line-height-ui-base", "--font-size-ui-title"];
  for (const theme of THEMES) {
    test(`${theme.id}: status colours resolve and read (4.5:1 on their fill and on --surface)`, () => {
      const vars = themeVars(css, theme.id, theme.scheme);
      for (const token of SIZE_TOKENS) expect(vars.has(token), token).toBe(true);
      const surface = resolveColor("--surface", vars);
      for (const tone of STATUS_TONES) {
        const fg = resolveColor(`--status-${tone}-fg`, vars);
        const bg = over(resolveColor(`--status-${tone}-bg`, vars), surface);
        resolveColor(`--status-${tone}-border`, vars);
        expect(contrast(over(fg, bg), bg), `${theme.id} ${tone} on its fill`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(over(fg, surface), surface), `${theme.id} ${tone} on --surface`).toBeGreaterThanOrEqual(4.5);
      }
      // Status tones are aliases of the categorical palette (UI 8): the same colour, not a copy.
      const ALIAS: Readonly<Partial<Record<(typeof STATUS_TONES)[number], Hue>>> = {
        info: "blue",
        success: "green",
        warning: "amber",
        danger: "red",
        waiting: "orange",
      };
      // Running wears UI v2's signal (the theme's tint), not a palette hue.
      for (const [tone, hue] of Object.entries(ALIAS)) {
        expect(resolveColor(`--status-${tone}-fg`, vars), `${theme.id} ${tone} is --hue-${hue}-fg`).toEqual(resolveColor(`--hue-${hue}-fg`, vars));
      }
      // The danger push button (`Button variant="danger"`): its words on the control fill.
      const control = over(resolveColor("--control", vars), surface);
      const danger = resolveColor("--status-danger-fg", vars);
      expect(contrast(over(danger, control), control), `${theme.id} danger on --control`).toBeGreaterThanOrEqual(4.5);
    });

    test(`${theme.id}: the categorical palette reads (text 4.5:1 and icons 3:1 on its tint, 4.5:1 on --surface), hues apart`, () => {
      const vars = themeVars(css, theme.id, theme.scheme);
      const surface = resolveColor("--surface", vars);
      const fgs: string[] = [];
      for (const hue of HUES) {
        const fg = over(resolveColor(`--hue-${hue}-fg`, vars), surface);
        const tint = over(resolveColor(`--hue-${hue}-bg`, vars), surface);
        const onTint = contrast(fg, tint);
        // Text (a badge, an avatar's initials) on the tint; an icon (TintedIcon) needs 3:1, text more.
        // 4.6, not 4.5: this resolver rounds differently from the browser (mist's orange measured
        // 4.50 here and 4.4996 in Chromium), so the floor keeps a margin.
        expect(onTint, `${theme.id} ${hue} text on its tint`).toBeGreaterThanOrEqual(4.6);
        expect(onTint, `${theme.id} ${hue} icon on its tint`).toBeGreaterThanOrEqual(3);
        expect(contrast(fg, surface), `${theme.id} ${hue} on --surface`).toBeGreaterThanOrEqual(4.5);
        // The tint is a tint: visibly apart from the surface, yet quiet.
        expect(contrast(tint, surface), `${theme.id} ${hue} tint stays quiet`).toBeLessThan(1.6);
        // A ColorDot (the solid hue) on --surface and on --bg: a graphical object, 3:1.
        const bg = resolveColor("--bg", vars);
        expect(contrast(over(resolveColor(`--hue-${hue}-fg`, vars), bg), bg), `${theme.id} ${hue} dot on --bg`).toBeGreaterThanOrEqual(3);
        fgs.push(fg.map((c) => Math.round(c)).join(","));
      }
      expect(new Set(fgs).size, `${theme.id}: eight distinct hues`).toBe(HUES.length);
      // Illustrations: the line reads on the tint behind it (3:1, a graphical object).
      for (const hue of HUES) {
        const tint = over(resolveColor(`--hue-${hue}-bg`, vars), surface);
        expect(contrast(over(resolveColor("--illo-line", vars), tint), tint), `${theme.id} illustration line on ${hue}`).toBeGreaterThanOrEqual(3);
      }
    });
  }
});

/*
 * UI v2 polish works in every theme (spec 2026-12-13-ui-v2-board-cards.md, Goal 1): no token a
 * source reads may be undefined in any theme (`--fail` once was), and the polish itself (selected
 * row, running status, the content surface's top light, the lit primary button) resolves in each.
 */
describe("token-check: no token is undefined in any theme (UI v2 polish)", () => {
  const walk = (dir: URL): URL[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(new URL(`${e.name}/`, dir)) : e.isFile() ? [new URL(e.name, dir)] : [],
    );
  const SRC = new URL("../", import.meta.url);
  const sources = walk(SRC)
    .filter((u) => /\.(?:tsx?|css)$/.test(u.pathname) && !/\.test\.tsx?$/.test(u.pathname))
    .map((u) => [u.pathname.slice(SRC.pathname.length), fs.readFileSync(u, "utf8")] as const);
  // Tailwind's `@theme inline` names (`--spacing`, `--color-*`) are read by utilities, and resolve too.
  const themeBlock = declarationsOf(css, "@theme inline");
  // Component-scoped properties (`--goal-fg` on a parent card) are set by their own stylesheet.
  const local = new Set(sources.filter(([path]) => path.endsWith(".css")).flatMap(([, src]) => localTokens(src)));

  test("the scan sees the stylesheets and the sources", () => {
    const names = sources.map(([path]) => path);
    expect(names).toContain("styles.css");
    expect(names).toContain("app.tsx");
    expect(themeBlock.get("--color-bg")).toBe("var(--bg)");
  });

  test("the reference scanner reads var() and Tailwind's -(--x), not fallbacks or comments", () => {
    expect(tokenRefs("a { color: var(--fail); b: var(--x, red) } /* var(--gone) */ <i className='duration-(--motion-fast)'/>")).toEqual([
      "--fail",
      "--motion-fast",
    ]);
    // A component's own properties are local; the root's and a theme's are not (they must resolve).
    expect(localTokens(':root { --a: 1 } :root[data-theme="x"] { --b: 2 } @theme inline { --c: 3 } .card[data-hue="blue"] { --goal-fg: red }')).toEqual([
      "--goal-fg",
    ]);
  });

  for (const theme of THEMES) {
    test(`${theme.id}: every token a source reads, and every token's value, resolves`, () => {
      const vars = new Map([...themeVars(css, theme.id, theme.scheme), ...themeBlock]);
      const missing: string[] = [];
      for (const [path, src] of sources)
        for (const token of tokenRefs(src)) if (!RUNTIME_TOKEN.test(token) && !vars.has(token) && !local.has(token)) missing.push(`${path}: ${token}`);
      expect(missing).toEqual([]);
      const broken: string[] = [];
      for (const [name, value] of vars) {
        try {
          substitute(value, new Map([...vars, ...[...value.matchAll(/var\(\s*(--[\w-]+)/g)].filter((m) => RUNTIME_TOKEN.test(m[1]!)).map((m) => [m[1]!, "0"] as const)]));
        } catch (e) {
          broken.push(`${name}: ${(e as Error).message}`);
        }
      }
      expect(broken).toEqual([]);
    });

    test(`${theme.id}: the UI v2 polish resolves and reads`, () => {
      const vars = themeVars(css, theme.id, theme.scheme);
      for (const token of ["--selected-row", "--selected-row-edge", "--content-top-light", "--primary-lit-fill", "--primary-lit-shadow"]) {
        expect(() => substitute(`var(${token})`, vars), token).not.toThrow();
      }
      // The selected row (ui.css `.sb-sel`): the signal at its start, over the sidebar: visible, yet quiet.
      const sidebar = resolveColor("--sidebar", vars);
      // The gradient's first stop, as the theme defines it (a scheme may override --selected-row).
      const firstStop = /linear-gradient\(\s*[^,]+,\s*(color-mix\((?:[^()]|\([^()]*\))*\))/.exec(vars.get("--selected-row") ?? "")?.[1];
      expect(firstStop, `${theme.id} --selected-row starts with a color-mix stop`).toBeDefined();
      const row = over(parseColor(substitute(firstStop!, vars)), sidebar);
      expect(contrast(row, sidebar), `${theme.id} selected row`).toBeGreaterThan(1.05);
      expect(contrast(row, sidebar), `${theme.id} selected row stays quiet`).toBeLessThan(2);
      // Running wears the signal: the theme's tint, toward the text (it reads at 4.5:1 above).
      const running = resolveColor("--status-running-fg", vars);
      expect(running).toEqual(parseColor(substitute("color-mix(in srgb, var(--tint) 64%, var(--text))", vars)));
      expect(running, `${theme.id} running is apart from info`).not.toEqual(resolveColor("--status-info-fg", vars));
      // The top light: a touch of the text over --bg at the top, --bg itself by 320 px.
      const bg = resolveColor("--bg", vars);
      const top = parseColor(substitute("color-mix(in srgb, var(--text) 3%, var(--bg))", vars));
      expect(top, `${theme.id} top light`).not.toEqual(bg);
      expect(contrast(top, bg), `${theme.id} top light stays quiet`).toBeLessThan(1.2);
      // The lit primary (ui.css `.btn-solid`): white on a dark scheme, near-black on a light one,
      // lit from the top; its words read (4.5:1) on both ends of the gradient.
      const lit = resolveColor("--primary-lit", vars);
      const end = resolveColor("--primary-lit-end", vars);
      const words = resolveColor("--primary-lit-foreground", vars);
      if (theme.scheme === "dark") expect(lit).toEqual([255, 255, 255, 1]);
      else expect(Math.max(end[0], end[1], end[2]), `${theme.id} near-black`).toBeLessThan(40);
      expect(contrast(words, lit), `${theme.id} primary words (top)`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(words, end), `${theme.id} primary words (bottom)`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(lit, bg), `${theme.id} primary stands out`).toBeGreaterThanOrEqual(3);
    });
  }
});
