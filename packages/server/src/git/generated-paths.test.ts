import { describe, expect, it } from "vite-plus/test";
import {
  GENERATED_ONLY_PATHSPECS,
  isGeneratedPath,
  onlyGenerated,
  WITHOUT_GENERATED_PATHSPECS,
} from "./generated-paths.js";

describe("isGeneratedPath", () => {
  it.each([
    "e2e/artifacts/phase-1/creates-data-dir.png",
    "e2e/artifacts/phase-8/index.json",
    "./e2e/artifacts/a.json",
  ])("%s is generated", (p) => expect(isGeneratedPath(p)).toBe(true));
  it.each([
    "e2e/artifacts",
    "e2e/artifacts.ts",
    "e2e/artifacts-old/a.png",
    "e2e/phase-1.spec.ts",
    "packages/x/e2e/artifacts/a.png",
    "artifacts/a.png",
    "src/a.ts",
  ])("%s is not generated", (p) => expect(isGeneratedPath(p)).toBe(false));
});

describe("WITHOUT_GENERATED_PATHSPECS", () => {
  it("is the whole worktree minus each generated folder", () => {
    expect(WITHOUT_GENERATED_PATHSPECS).toEqual([":/", ":(top,exclude)e2e/artifacts"]);
    expect(GENERATED_ONLY_PATHSPECS).toEqual([":(top)e2e/artifacts"]);
  });
});

describe("onlyGenerated", () => {
  it("holds for generated output only", () => {
    expect(onlyGenerated(["e2e/artifacts/phase-1/a.png", "e2e/artifacts/phase-2/b.json"])).toBe(
      true,
    );
  });
  it("fails for nothing, or anything else beside it", () => {
    expect(onlyGenerated([])).toBe(false);
    expect(onlyGenerated(["e2e/artifacts/phase-1/a.png", "src/a.ts"])).toBe(false);
    expect(onlyGenerated(["e2e/phase-1.spec.ts"])).toBe(false);
  });
});
