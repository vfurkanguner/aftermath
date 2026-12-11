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
    // The quarantine list (scripts/board-e2e/quarantine.mjs): a change to it is a test-file change.
    "e2e/quarantine.json",
    "src/__tests__/a.ts",
    "tests/card.e2e.ts",
    "apps/web/tests/login.e2e.tsx",
    // 2026-12-11: test folders at any depth (a Test-stage edit to a test helper is not product).
    "apps/web/tests/helpers.ts",
    "packages/server/test/helpers/db.ts",
    "packages/x/src/__mocks__/fs.ts",
    "packages/x/tests/fixtures/card.json",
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
    // A test folder's scripts, manifests and tool configs decide what runs: product.
    "packages/x/test/run.sh",
    "packages/x/tests/package.json",
    "packages/x/test/vitest.config.ts",
    "packages/x/test/.eslintrc.json",
    // Only exact folder names.
    "packages/x/src/testing/a.ts",
    "packages/x/src/contest/a.ts",
  ])("%s is not a test file", (p) => expect(isTestPath(p)).toBe(false));

  it("a spec-named file in a deeper e2e/ folder is still a test (by its name)", () => {
    expect(isTestPath("apps/web/e2e/flows/login.spec.ts")).toBe(true);
  });

  describe("Swift / Xcode tests", () => {
    it.each([
      // Under a UITests folder (the 2026-12-08 false positive), any file type.
      "apps/ios/UITests/PhoneFlows.swift",
      "apps/ios/UITests/Info.plist",
      // Under a Tests folder, and a folder ending in Tests.
      "apps/ios/AftermathKit/Tests/AftermathKitTests/NoiseTests.swift",
      "apps/ios/AftermathKit/Tests/helpers.swift",
      "apps/ios/AftermathKitTests/Fixtures/hello.json",
      "apps/ios/PhoneUITests/Helpers.swift",
      // By the file name, anywhere.
      "apps/ios/Sources/NoiseTests.swift",
      "apps/ios/Sources/NoiseTest.swift",
    ])("%s is a test file", (p) => expect(isTestPath(p)).toBe(true));

    it.each([
      "apps/ios/Sources/Noise.swift",
      "apps/ios/AftermathKit/Package.swift",
      // Only the exact suffix counts, case-sensitive.
      "apps/ios/Sources/Testsuite.swift",
      "apps/ios/Sources/Tests.swift",
      "apps/ios/Sources/NoiseTests.swift.orig",
      "apps/ios/TestsSupport/a.swift",
      // Xcode projects are product, even when they only add a test target or sit under Tests.
      "apps/ios/Aftermath.xcodeproj/project.pbxproj",
      "apps/ios/AftermathTests.xcodeproj/project.pbxproj",
      "apps/ios/Aftermath.xcodeproj/xcshareddata/xcschemes/AftermathUITests.xcscheme",
      "apps/ios/UITests/Fixture.xcodeproj/project.pbxproj",
      "apps/ios/Aftermath.xcworkspace/contents.xcworkspacedata",
      "apps/ios/Tests/project.pbxproj",
      // Swift package manifests are product wherever they sit, like the Xcode project.
      "apps/ios/Tests/Package.swift",
      "apps/ios/AftermathKit/Tests/Package.resolved",
      "apps/ios/AftermathKitTests/Package.swift",
      // The Tests folder rule is Xcode's: other languages' files under such a folder are product.
      "packages/server/src/LoadTests/runner.ts",
      "packages/server/src/integrationTests/index.ts",
      "packages/web/src/ABTests/Banner.tsx",
      "apps/ios/Tests/run.sh",
    ])("%s is not a test file", (p) => expect(isTestPath(p)).toBe(false));

    it("a test-named file keeps counting by its name under any folder", () => {
      expect(isTestPath("packages/server/src/LoadTests/runner.test.ts")).toBe(true);
      expect(isTestPath("apps/ios/UITests/Fixture.xctestplan")).toBe(true);
    });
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

  describe("Swift / Xcode tests", () => {
    const ios = approval([file("apps/ios/Sources/Noise.swift", "n1"), file("apps/ios/UITests/PhoneFlows.swift", "f1")]);

    it("a UITests flow edited or added by the test turn is no product change", () => {
      expect(
        productChangesSince(ios, [
          file("apps/ios/Sources/Noise.swift", "n1"),
          file("apps/ios/UITests/PhoneFlows.swift", "f2"),
          file("apps/ios/AftermathKit/Tests/AftermathKitTests/NoiseTests.swift", "t1", true),
        ]),
      ).toEqual([]);
    });

    it("a deleted Swift test still counts", () => {
      expect(productChangesSince(ios, [file("apps/ios/Sources/Noise.swift", "n1"), file("apps/ios/UITests/PhoneFlows.swift", null)])).toEqual([
        "apps/ios/UITests/PhoneFlows.swift",
      ]);
      expect(productChangesSince(ios, [file("apps/ios/Sources/Noise.swift", "n1")])).toEqual(["apps/ios/UITests/PhoneFlows.swift"]);
    });

    it("Swift product code and an Xcode project that only adds a test target still count", () => {
      expect(
        productChangesSince(ios, [
          file("apps/ios/Sources/Noise.swift", "n2"),
          file("apps/ios/UITests/PhoneFlows.swift", "f1"),
          file("apps/ios/Aftermath.xcodeproj/project.pbxproj", "p1"),
        ]),
      ).toEqual(["apps/ios/Aftermath.xcodeproj/project.pbxproj", "apps/ios/Sources/Noise.swift"]);
    });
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
