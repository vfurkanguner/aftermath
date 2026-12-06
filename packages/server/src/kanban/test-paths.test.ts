import { describe, expect, it } from "vite-plus/test";
import type { SavedApproval } from "../db/card-runs.js";
import type { ChangedFile } from "../git/worktree.js";
import { isE2eArtifactPath, isTestPath, productChangesSince } from "./test-paths.js";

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

describe("isE2eArtifactPath", () => {
  it.each(["e2e/artifacts/phase-1/creates-data-dir.png", "e2e/artifacts/x.json", "./e2e/artifacts/a/b/c.png"])("%s is an artifact", (p) =>
    expect(isE2eArtifactPath(p)).toBe(true),
  );
  it.each(["e2e/artifacts", "e2e/x.spec.ts", "e2e/artifactsx/a.png", "packages/x/e2e/artifacts/a.png", "src/e2e/artifacts/a.ts", "artifacts/a.png"])(
    "%s is not an artifact",
    (p) => expect(isE2eArtifactPath(p)).toBe(false),
  );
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

  it("returns nothing for e2e artifacts the suite rewrote, deleted or put back to their base", () => {
    const withArtifacts = approval([
      ...base.files,
      file("e2e/artifacts/phase-1/creates-data-dir.png", "p1", true),
      file("e2e/artifacts/phase-1/rejects-bad-token.json", "j1", true),
    ]);
    expect(
      productChangesSince(withArtifacts, [
        ...base.files,
        // Rewritten.
        file("e2e/artifacts/phase-1/creates-data-dir.png", "p2", true),
        // rejects-bad-token.json written back to its base: gone from the list.
        // Deleted base artifact, and a new one.
        file("e2e/artifacts/phase-1/navigation-locked.png", null),
        file("e2e/artifacts/phase-2/new.json", "n1", true),
      ]),
    ).toEqual([]);
    expect(productChangesSince({ files: [] }, [file("e2e/artifacts/x.png", null), file("e2e/artifacts/y.json", "y1")])).toEqual([]);
  });

  it("still returns product changes next to rewritten artifacts", () => {
    expect(productChangesSince(base, [...base.files, file("e2e/artifacts/a.png", "p1"), file("src/b.ts", "b1")])).toEqual(["src/b.ts"]);
  });

  it("ignores a test already deleted at approval", () => {
    const deleted = approval([file("src/a.ts", "a1"), file("e2e/x.spec.ts", null)]);
    expect(productChangesSince(deleted, deleted.files)).toEqual([]);
  });

  describe("generated e2e output (e2e/artifacts)", () => {
    // What the e2e runner leaves after a partial run: other phases' artifacts deleted or rewritten,
    // its own rewritten, new ones added, and artifacts the approval had changed put back.
    const withArtifacts = approval([...base.files, file("e2e/artifacts/phase-2/old.json", "o1"), file("e2e/artifacts/phase-3/gone.png", null)]);
    const churn = [
      ...base.files,
      file("e2e/artifacts/phase-1/creates-data-dir.png", null),
      file("e2e/artifacts/phase-1/rejects-bad-token.json", "r2"),
      file("e2e/artifacts/phase-9/new.png", "n1", true),
    ];

    it("an artifacts-only delta after approval is no product change", () => {
      expect(productChangesSince(base, churn)).toEqual([]);
      // Artifacts the approval had changed, now deleted or gone from the list (restored).
      expect(productChangesSince(withArtifacts, [...churn, file("e2e/artifacts/phase-2/old.json", null)])).toEqual([]);
      expect(productChangesSince(withArtifacts, base.files)).toEqual([]);
    });

    it("against the base: artifacts are no product change either", () => {
      expect(productChangesSince({ files: [] }, churn.filter((f) => f.path.startsWith("e2e/artifacts/")))).toEqual([]);
    });

    it("a real test file deleted beside the churn still counts", () => {
      expect(productChangesSince(base, [...churn.filter((f) => f.path !== "e2e/x.spec.ts"), file("e2e/old.spec.ts", null)])).toEqual([
        "e2e/old.spec.ts",
        "e2e/x.spec.ts",
      ]);
    });

    it("a product file changed beside the churn still counts", () => {
      expect(productChangesSince(base, [...churn.filter((f) => f.path !== "src/a.ts"), file("src/a.ts", "a2"), file("e2e.config.ts", "c1")])).toEqual([
        "e2e.config.ts",
        "src/a.ts",
      ]);
    });

    it("only the repo-root e2e/artifacts folder is generated", () => {
      const now = [...base.files, file("packages/x/e2e/artifacts/a.ts", "p1"), file("e2e/artifacts.ts", "p2"), file("e2e/artifacts-old/a.spec.ts", null)];
      expect(productChangesSince(base, now)).toEqual(["e2e/artifacts-old/a.spec.ts", "packages/x/e2e/artifacts/a.ts"]);
    });
  });
});
