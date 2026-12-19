import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vite-plus/test";
import { nodeMajorSatisfies, nodeMismatchHint, readNodeWant } from "./node-version-hint.js";

/** AFT-598: a failing check names a board Node far from the project's `.nvmrc` / `engines.node`. */

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tree = (files: Record<string, string>) => {
  const d = mkdtempSync(join(tmpdir(), "aftermath-node-hint-"));
  dirs.push(d);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
};

describe("nodeMismatchHint", () => {
  test("Node 26 on the board, .nvmrc 20: the hint names both and the likely cause", async () => {
    const want = await readNodeWant(tree({ ".nvmrc": "20\n", "package.json": '{"engines":{"node":">=26"}}' }));
    expect(want).toEqual({ source: ".nvmrc", spec: "20" });
    const hint = nodeMismatchHint(want, "v26.8.0");
    expect(hint).toContain("the board ran Node 26.8.0, and the project asks for 20 (.nvmrc)");
    expect(hint).toContain("likely cause");
  });

  test("engines.node when there is no .nvmrc; a satisfied range, an alias or nothing: no hint", async () => {
    const want = await readNodeWant(tree({ "package.json": '{"engines":{"node":">=18 <21"}}' }));
    expect(want).toEqual({ source: "engines.node", spec: ">=18 <21" });
    expect(nodeMismatchHint(want, "v26.8.0")).not.toBeNull();
    expect(nodeMismatchHint(want, "v20.11.1")).toBeNull();
    expect(nodeMismatchHint({ source: ".nvmrc", spec: "lts/iron" }, "v26.8.0")).toBeNull();
    expect(await readNodeWant(tree({ "package.json": "{}" }))).toBeNull();
    expect(nodeMismatchHint(null, "v26.8.0")).toBeNull();
  });

  test("majors against common specs", () => {
    expect(nodeMajorSatisfies("v20.11.0", 20)).toBe(true);
    expect(nodeMajorSatisfies("^20 || ^22", 22)).toBe(true);
    expect(nodeMajorSatisfies("^20 || ^22", 24)).toBe(false);
    expect(nodeMajorSatisfies(">= 18", 26)).toBe(true);
    expect(nodeMajorSatisfies("20.x", 26)).toBe(false);
    expect(nodeMajorSatisfies("18 - 20", 26)).toBeNull();
  });
});
