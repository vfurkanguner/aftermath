import { describe, expect, test } from "vite-plus/test";
import {
  DUOTONE_GLYPHS,
  FILL_GLYPHS,
  ICON_WEIGHTS,
  PHOSPHOR_DEFS,
  stripPhosphorWeights,
  stripPhosphorWeightsForGlyph,
  weightsForGlyph,
} from "./icon-weights";

/* The build keeps only the weights each Phosphor glyph actually draws (`icon-weights.ts`). */

type Fs = { readFileSync: (path: URL, encoding: "utf8") => string };
const fs = (globalThis as unknown as { process: { getBuiltinModule: (id: "node:fs") => Fs } }).process.getBuiltinModule("node:fs");
const defs = (name: string) =>
  fs.readFileSync(new URL(`../../../node_modules/@phosphor-icons/react/dist/defs/${name}.es.js`, import.meta.url), "utf8");

const weightsOf = (code: string) => [...code.matchAll(/\n {2}\[\n {4}"(\w+)",/g)].map((m) => m[1]);

const SOURCES = import.meta.glob<string>("../../**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true });

describe("stripPhosphorWeights", () => {
  test("matches the glyph modules only and captures the glyph name", () => {
    expect(PHOSPHOR_DEFS.exec("/x/node_modules/@phosphor-icons/react/dist/defs/GitBranch.es.js")?.[1]).toBe("GitBranch");
    expect(PHOSPHOR_DEFS.test("/x/node_modules/@phosphor-icons/react/dist/csr/GitBranch.es.js")).toBe(false);
  });

  test.each(["Check", "GitBranch", "CircleNotch", "WarningOctagon", "BookmarkSimple"])("%s keeps requested weights and stays valid", (name) => {
    const code = defs(name);
    expect(weightsOf(code)).toEqual(["bold", "duotone", "fill", "light", "regular", "thin"]);
    const out = stripPhosphorWeights(code);
    expect(out).not.toBeNull();
    expect(weightsOf(out!)).toEqual(["duotone", "fill", "regular"]);
    expect(out!.length).toBeLessThan(code.length * 0.7);
    // Still one well-formed Map: the entries evaluate.
    const body = out!.slice(out!.indexOf("new Map(") + "new Map(".length, out!.lastIndexOf(");"));
    const react = /import \* as (\w+) from "react";/.exec(out!)![1]!;
    const fake = { Fragment: "F", createElement: (...a: unknown[]) => a };
    const entries = new Function(react, `return ${body.replace(/\/\* @__PURE__ \*\//g, "")};`)(fake) as [string, unknown][];
    expect(entries.map(([w]) => w).sort()).toEqual([...ICON_WEIGHTS].sort());
  });

  test("per-glyph stripping drops unused fill/duotone weights on regular-only glyphs", () => {
    const checkOut = stripPhosphorWeightsForGlyph(defs("Check"), "Check");
    expect(checkOut).not.toBeNull();
    expect(weightsOf(checkOut!)).toEqual(["regular"]);

    const bookmarkOut = stripPhosphorWeightsForGlyph(defs("BookmarkSimple"), "BookmarkSimple");
    expect(bookmarkOut).not.toBeNull();
    expect(weightsOf(bookmarkOut!)).toEqual(["duotone", "fill", "regular"]);
    expect(weightsForGlyph("Warning").slice().sort()).toEqual(["duotone", "fill", "regular"]);
  });

  test("leaves a module of another shape alone", () => {
    expect(stripPhosphorWeights("export const x = 1;")).toBeNull();
  });

  test("drift guard: every literal fill/duotone icon usage is registered in FILL_GLYPHS / DUOTONE_GLYPHS", () => {
    const iconSrc = SOURCES["./icon.tsx"] ?? SOURCES["../../components/ui/icon.tsx"]!;
    expect(iconSrc, "icon.tsx source").toBeDefined();
    const importMap = new Map<string, string>();
    for (const m of iconSrc.matchAll(/import\s+\{\s*(\w+)\s*\}\s+from\s+"@phosphor-icons\/react\/(\w+)"/g)) {
      importMap.set(m[1]!, m[2]!);
    }
    const glyphBlock = iconSrc.slice(iconSrc.indexOf("export const GLYPHS"), iconSrc.indexOf("};", iconSrc.indexOf("export const GLYPHS")));
    const nameToDef = new Map<string, string>();
    for (const m of glyphBlock.matchAll(/(\w+):\s*(\w+),/g)) {
      const def = importMap.get(m[2]!);
      if (def !== undefined) nameToDef.set(m[1]!, def);
    }
    const missingFill: string[] = [];
    const missingDuotone: string[] = [];

    for (const [path, src] of Object.entries(SOURCES)) {
      if (path.endsWith(".test.ts") || path.endsWith(".test.tsx")) continue;
      // Direct <Icon ... weight="fill" | weight={... ? "fill" : ...} /> or <TintedIcon ... weight="fill" />
      for (const m of src.matchAll(/<(?:Icon|TintedIcon)\b[^>]*>/gs)) {
        const tag = m[0];
        const nameMatch = /name\s*=\s*"(\w+)"/.exec(tag);
        if (nameMatch === null) continue;
        const def = nameToDef.get(nameMatch[1]!);
        if (def === undefined) continue;
        if (tag.includes('"fill"') && !FILL_GLYPHS.has(def)) missingFill.push(`${path}: ${nameMatch[1]} (${def})`);
        if (tag.includes('"duotone"') && !DUOTONE_GLYPHS.has(def)) missingDuotone.push(`${path}: ${nameMatch[1]} (${def})`);
      }
      // Components that always draw their `icon` prop with weight="duotone"
      for (const m of src.matchAll(/<(?:EmptyState|PageHeader|RingArt)\b[^>]*>/gs)) {
        const tag = m[0];
        const iconMatch = /icon\s*=\s*"(\w+)"/.exec(tag);
        if (iconMatch === null) continue;
        const def = nameToDef.get(iconMatch[1]!);
        if (def !== undefined && !DUOTONE_GLYPHS.has(def)) missingDuotone.push(`${path}: ${iconMatch[1]} (${def})`);
      }
    }

    expect(missingFill, "Add missing fill glyphs to FILL_GLYPHS in icon-weights.ts").toEqual([]);
    expect(missingDuotone, "Add missing duotone glyphs to DUOTONE_GLYPHS in icon-weights.ts").toEqual([]);
  });
});
