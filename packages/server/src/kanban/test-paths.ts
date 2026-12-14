import type { SavedApproval } from "../db/card-runs.js";
import { isGeneratedPath } from "../git/generated-paths.js";
import type { ChangedFile } from "../git/worktree.js";

/*
 * C0 §4: the test turn may change tests only. Pure: no I/O.
 */

/** `e2e.config.*` and `e2e.env` drive the suite, so they are product, never test files. */
const SUITE_CONFIG = /^e2e\.config\.[^/]+$|^e2e\.env$/i;
/**
 * `*.test.*` / `*.spec.*` / `*.e2e.*` (a base name with something before and after the marker).
 * `*.e2e.*` is the e2e runner's own spec naming (`tests/**\/*.e2e.ts`), what a test turn writes.
 */
const TEST_FILE = /^[^/]+\.(test|spec|e2e)\.[^/]+$/i;
/** Swift/XCTest file naming: `FooTests.swift`, `FooTest.swift` (something before the suffix). */
const SWIFT_TEST_FILE = /^.+Tests?\.swift$/;
/**
 * Swift/Xcode test target folders: `Tests`, `UITests`, or a name ending in either
 * (`AftermathKitTests`, `PhoneUITests`). Case-sensitive, Xcode's spelling: a lowercase `tests/`
 * folder is not a test folder by itself (its files count by their own names, `*.e2e.ts`).
 */
const SWIFT_TEST_DIR = /^.*Tests$/;
/**
 * The files a Swift/Xcode test folder holds that count as tests: Swift sources, test plans and the
 * resources XCTest bundles load (plists, fixtures, images, string tables, asset catalogs). Any
 * other kind under such a folder (a `.ts` file under `LoadTests/`, a `run.sh` CI executes) is
 * product: the folder rule is Xcode's convention, not every language's.
 */
const SWIFT_TEST_DIR_FILE = /\.(swift|xctestplan|plist|json|strings|stringsdict|txt|png|jpe?g|pdf|heic)$/;
/** Swift package manifests decide what is built and resolved: always product, like `*.pbxproj`. */
const SWIFT_PACKAGE_FILE = /^Package\.(swift|resolved)$/;
/** Xcode project and workspace bundles, and the project file itself: always product. */
const XCODE_PROJECT_DIR = /\.(xcodeproj|xcworkspace)$/;
const XCODE_PROJECT_FILE = /\.pbxproj$/;
/**
 * 2026-12-11 (board steward): JS/TS-style test folders at any depth (`packages/x/test/helpers.ts`,
 * `apps/web/tests/fixtures/a.json`). Lowercase, exact names: `__tests__` was already one.
 */
const TEST_DIR = /^(test|tests|__tests__|__mocks__|__fixtures__)$/;
/**
 * Files under such a folder that still count as product: scripts a CI or a hook may execute,
 * package manifests, and tool configs (`vitest.config.ts`): they decide what runs, not what is
 * tested.
 */
const TEST_DIR_PRODUCT_FILE = /\.(sh|bash|zsh|fish|ps1|cmd|bat)$|^package\.json$|\.config\.[^/]+$|^\.[^/]+rc(\.[^/]+)?$/i;

/**
 * Whether a worktree-relative path (git's spelling, `/`-separated) is a test file: `*.test.*`,
 * `*.spec.*`, `*.e2e.*`, anything under the repo-root `e2e/` folder, or under a `test/`, `tests/`,
 * `__tests__/`, `__mocks__/` or `__fixtures__/` folder at any depth (2026-12-11: a Test-stage edit
 * to a test helper is not product code), except scripts, package manifests and tool configs there
 * (`TEST_DIR_PRODUCT_FILE`). An `e2e/` folder deeper in the tree is not a test folder by itself (it may
 * be product code, `packages/x/src/e2e/runtime.ts`). `e2e.config.*` and `e2e.env` are never test
 * files, wherever they sit.
 *
 * Swift/Xcode conventions count too: `*Tests.swift` / `*Test.swift`, and the Swift sources and
 * test resources (`SWIFT_TEST_DIR_FILE`) under a folder named `Tests` or `UITests` or ending in
 * `Tests` (`apps/ios/UITests/…`, `apps/ios/AftermathKit/Tests/AftermathKitTests/…`). Other files
 * under such a folder are product (`packages/x/src/LoadTests/runner.ts`, `Tests/run.sh`).
 * Known trade-off: `*Test.swift` counts anywhere, so a product file named that way
 * (`Sources/SpeedTest.swift`) passes as a test; XCTest's naming asks for it, and a renamed product
 * file still needs a new reviewed run.
 *
 * An Xcode project or a Swift package manifest is still product, even when it sits under such a
 * folder or its change only adds a test target: anything in a `*.xcodeproj/` or `*.xcworkspace/`
 * bundle, any `*.pbxproj`, and `Package.swift` / `Package.resolved`. They decide what is built and
 * run, so a test turn must not change them unreviewed.
 */
export const isTestPath = (path: string): boolean => {
  const parts = path.split("/").filter((p) => p !== "" && p !== ".");
  const base = parts.at(-1);
  if (base === undefined || SUITE_CONFIG.test(base)) return false;
  const dirs = parts.slice(0, -1);
  if (XCODE_PROJECT_FILE.test(base) || SWIFT_PACKAGE_FILE.test(base) || parts.some((p) => XCODE_PROJECT_DIR.test(p))) return false;
  if (TEST_FILE.test(base) || SWIFT_TEST_FILE.test(base)) return true;
  if (dirs[0] === "e2e") return true;
  if (dirs.some((d) => TEST_DIR.test(d)) && !TEST_DIR_PRODUCT_FILE.test(base)) return true;
  return SWIFT_TEST_DIR_FILE.test(base) && dirs.some((d) => SWIFT_TEST_DIR.test(d));
};

/**
 * Whether a worktree-relative path lies under the repo-root `e2e/artifacts/` folder: the e2e
 * suite's tracked output (screenshots, evidence JSON), rewritten by every run. Never a product
 * change, not even when a run deletes one or writes it back to its base content (which drops it
 * from the change list, like a deleted test). The C0 diff gates still scan these paths: a secret
 * or a rule file in an artifact still stops the card. The folder list is `GENERATED_DIRS`
 * (`git/generated-paths.ts`), which the fingerprint, the Done commit and the merge queue share.
 */
export const isE2eArtifactPath = (path: string): boolean => isGeneratedPath(path);

/**
 * The paths the turn since `approval` changed that are product changes, sorted: any non-test path
 * whose content (or presence) differs from what was approved, and a test file deleted since the
 * approval. E2e artifacts (`isE2eArtifactPath`) never count. Both lists are changes since the
 * card's base, so a path in only one of them changed too (newly changed, or put back to its base).
 * A test path the approval had and `now` lacks counts as deleted (fail closed: it may be a test
 * the card added, now gone). `{ files: [] }` is the card's base: every product change since it.
 */
export const productChangesSince = (
  approval: Pick<SavedApproval, "files">,
  now: ReadonlyArray<ChangedFile>,
): ReadonlyArray<string> => {
  const approved = new Map(approval.files.map((f) => [f.path, f.sha256]));
  const current = new Map(now.map((f) => [f.path, f.sha256]));
  const out = new Set<string>();
  for (const path of new Set([...approved.keys(), ...current.keys()])) {
    // `undefined`: not in that list (unchanged from the base then); `null`: deleted.
    const before = approved.get(path);
    const after = current.get(path);
    // Generated e2e output (`e2e/artifacts/**`): the runner rewrites and removes it on every run,
    // so it is neither product code nor a deleted test.
    if (before === after || isE2eArtifactPath(path)) continue;
    if (!isTestPath(path)) {
      out.add(path);
      continue;
    }
    // A test file: only its deletion counts. Deleted now (`null`) while it existed at approval
    // (approved content, or unchanged from the base it is deleted from); or gone from the change
    // list while the approval had it.
    const deletedNow = after === null && before !== null;
    const vanished = after === undefined && before !== undefined && before !== null;
    if (deletedNow || vanished) out.add(path);
  }
  return [...out].sort();
};
