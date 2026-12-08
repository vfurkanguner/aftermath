import { describe, expect, test } from "vite-plus/test";
import { THEMES } from "../settings/theme";
import { ARBITRARY_BASELINE } from "./arbitrary-baseline";
import { STATUS_TONES } from "../components/ui/status";
import { arbitraryLengths, contrast, over, rawColors, resolveColor, themeVars } from "./token-check";

/*
 * The design-system guardrail (UI 0). Every `.tsx` under `src/` takes its colours from the theme's
 * tokens (`styles.css` is the one place colours are written, with `settings/theme.ts`' swatches);
 * arbitrary lengths may only go down; every theme defines every token and its status colours read.
 */

/*
 * Vitest hands CSS imports back empty (even `?raw`), so the stylesheet is read from disk. The web
 * package has no Node types: the one builtin is typed here.
 */
type Fs = { readFileSync: (path: URL, encoding: "utf8") => string };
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
    const PRIMITIVES = ["card", "section", "field", "switch", "segmented-control", "list-item", "empty-state", "context-menu", "kbd", "status", "toolbar", "icon", "progress"];
    for (const name of PRIMITIVES) {
      const src = SOURCES[`../components/ui/${name}.tsx`];
      expect(src, `components/ui/${name}.tsx`).toBeDefined();
      expect(arbitraryLengths(src!).map((h) => h.text), name).toEqual([]);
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
  const SIZE_TOKENS = ["--space-1", "--space-2", "--space-4", "--space-6", "--icon-sm", "--icon-md", "--icon-lg", "--icon-stroke", "--font-size-ui-base", "--line-height-ui-base", "--font-size-ui-title"];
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
      // The danger push button (`Button variant="danger"`): its words on the control fill.
      const control = over(resolveColor("--control", vars), surface);
      const danger = resolveColor("--status-danger-fg", vars);
      expect(contrast(over(danger, control), control), `${theme.id} danger on --control`).toBeGreaterThanOrEqual(4.5);
    });
  }
});
