import { describe, expect, test } from "vite-plus/test";
import { ICON_WEIGHTS, PHOSPHOR_DEFS, stripPhosphorWeights } from "./icon-weights";

/* The build keeps only the weights `Icon` draws (regular, fill, duotone) in each Phosphor glyph. */

type Fs = { readFileSync: (path: URL, encoding: "utf8") => string };
const fs = (globalThis as unknown as { process: { getBuiltinModule: (id: "node:fs") => Fs } }).process.getBuiltinModule("node:fs");
const defs = (name: string) =>
  fs.readFileSync(new URL(`../../../node_modules/@phosphor-icons/react/dist/defs/${name}.es.js`, import.meta.url), "utf8");

const weightsOf = (code: string) => [...code.matchAll(/\n {2}\[\n {4}"(\w+)",/g)].map((m) => m[1]);

describe("stripPhosphorWeights", () => {
  test("matches the glyph modules only", () => {
    expect(PHOSPHOR_DEFS.test("/x/node_modules/@phosphor-icons/react/dist/defs/GitBranch.es.js")).toBe(true);
    expect(PHOSPHOR_DEFS.test("/x/node_modules/@phosphor-icons/react/dist/csr/GitBranch.es.js")).toBe(false);
  });

  test.each(["Check", "GitBranch", "CircleNotch", "WarningOctagon", "BookmarkSimple"])("%s keeps regular, fill and duotone", (name) => {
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

  test("leaves a module of another shape alone", () => {
    expect(stripPhosphorWeights("export const x = 1;")).toBeNull();
  });
});
