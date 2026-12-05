import { describe, expect, it } from "vite-plus/test";
import type { SavedApproval } from "../db/card-runs.js";
import type { ChangedFile } from "../git/worktree.js";
import { isTestPath, productChangesSince } from "./test-paths.js";

const file = (path: string, sha256: string | null, untracked = false): ChangedFile => ({ path, sha256, untracked });
const approval = (files: ReadonlyArray<ChangedFile>): SavedApproval => ({ head: "h", treeSha256: "t", files });

describe("isTestPath", () => {
  it.each([
    "a/b.test.ts",
    "x.spec.tsx",
    "e2e/phase-1.spec.ts",
    "e2e/helpers/board.ts",
    "src/__tests__/a.ts",
    "tests/card.e2e.ts",
    "apps/web/tests/login.e2e.tsx",
  ])("%s is a test file", (p) => expect(isTestPath(p)).toBe(true));
  it.each([
    "src/a.ts",
    "test-utils.ts",
    "e2e.config.ts",
    "e2e.env",
    "e2e/e2e.config.ts",
    "apps/web/e2e.env",
    ".test.ts",
    // Only the repo-root e2e/ folder is a test folder: a deeper one may hold product code.
    "packages/x/src/e2e/runtime.ts",
    "apps/web/e2e/helpers/x.ts",
  ])("%s is not a test file", (p) => expect(isTestPath(p)).toBe(false));

  it("a spec-named file in a deeper e2e/ folder is still a test (by its name)", () => {
    expect(isTestPath("apps/web/e2e/flows/login.spec.ts")).toBe(true);
  });
});

describe("productChangesSince", () => {
  const base = approval([file("src/a.ts", "a1"), file("e2e/x.spec.ts", "x1", true), file("a.test.ts", "t1")]);

  it("returns an edited product file", () => {
    expect(productChangesSince(base, [file("src/a.ts", "a2"), file("e2e/x.spec.ts", "x1", true), file("a.test.ts", "t1")])).toEqual([
      "src/a.ts",
    ]);
  });

  it("returns a deleted product file", () => {
    expect(productChangesSince(base, [file("src/a.ts", null), file("e2e/x.spec.ts", "x1", true), file("a.test.ts", "t1")])).toEqual([
      "src/a.ts",
    ]);
  });

  it("returns a product file the turn first touched", () => {
    expect(productChangesSince(base, [...base.files, file("src/b.ts", "b1")])).toEqual(["src/b.ts"]);
  });

  it("returns a product file put back to its base", () => {
    expect(productChangesSince(base, [file("e2e/x.spec.ts", "x1", true), file("a.test.ts", "t1")])).toEqual(["src/a.ts"]);
  });

  it("returns a deleted test that existed at approval (added by the card, now gone)", () => {
    expect(productChangesSince(base, [file("src/a.ts", "a1"), file("a.test.ts", "t1")])).toEqual(["e2e/x.spec.ts"]);
  });

  it("returns a deleted base test the approval left unchanged", () => {
    expect(productChangesSince(base, [...base.files, file("e2e/old.spec.ts", null)])).toEqual(["e2e/old.spec.ts"]);
  });

  it("returns an edited e2e.config.ts and e2e.env", () => {
    expect(productChangesSince(base, [...base.files, file("e2e.config.ts", "c1"), file("e2e.env", "v1")])).toEqual([
      "e2e.config.ts",
      "e2e.env",
    ]);
  });

  it("returns nothing for an edited or added test", () => {
    expect(
      productChangesSince(base, [file("src/a.ts", "a1"), file("e2e/x.spec.ts", "x2", true), file("a.test.ts", "t2"), file("b.test.ts", "n1")]),
    ).toEqual([]);
  });

  it("returns nothing when nothing changed", () => {
    expect(productChangesSince(base, base.files)).toEqual([]);
  });

  it("against the base ({ files: [] }): every product change, no test-only change", () => {
    const now = [file("tests/card.e2e.ts", "t1", true), file("e2e/x.spec.ts", "x1", true), file("src/a.ts", "a1"), file("e2e/old.spec.ts", null)];
    expect(productChangesSince({ files: [] }, now)).toEqual(["e2e/old.spec.ts", "src/a.ts"]);
    expect(productChangesSince({ files: [] }, [file("tests/card.e2e.ts", "t1", true)])).toEqual([]);
  });

  it("ignores a test already deleted at approval", () => {
    const deleted = approval([file("src/a.ts", "a1"), file("e2e/x.spec.ts", null)]);
    expect(productChangesSince(deleted, deleted.files)).toEqual([]);
  });
});
