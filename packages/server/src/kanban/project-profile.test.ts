import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { type CheckOutcome } from "./merge-checks.js";
import { prepareDependencies } from "./merge-deps.js";
import {
  AFFECTED_UNIT_TESTS,
  DEFAULT_MERGE_CHECKS,
  defaultMergeChecks,
  PACKAGING_EXTERNALS,
  type ResolvedCheck,
  resolveChecks,
  runnableChecks,
  unitTestSourceAt,
} from "./merge-queue.js";
import {
  cleanProfile,
  detectProfile,
  EMPTY_PROFILE,
  type ProjectProfile,
  unitTestCheck,
  unitTestPackage,
  workspacePatterns,
} from "./project-profile.js";

/*
 * AFT-562 (bug): on a project that is not Aftermath the default merge checks were Aftermath's own
 * (`npx vp …`): no vp there, and npx cannot download in the merge sandbox, so every merge failed.
 * The defaults now come from the project's profile, through its own tools.
 */

let dir = "";
let n = 0;
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-profile-")));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A fixture repo: `files` (relative path → content; objects as JSON). */
const repo = (files: Record<string, unknown>): string => {
  n += 1;
  const root = join(dir, `repo-${n}`);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
};

const profileOf = (root: string) => Effect.runPromise(detectProfile(root));
const checksOf = async (root: string) => defaultMergeChecks(await profileOf(root), (rel) => existsSync(join(root, rel)));

/** A check that could download a package: npx (but the repo's own vp, Aftermath only), or an exec without --no. */
const downloads = (command: string) =>
  /(^|\s)npx\s/.test(command) || /(^|\s)npm exec(?! --no)/.test(command) || /(^|\s)(?:bunx\s|bun x\s(?!--no-install))/.test(command);

describe("AFT-562: default merge checks from the project's own tools", () => {
  test("a pnpm workspace without vp: pnpm -r typecheck and the root test script, no npx", async () => {
    const root = repo({
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n  - apps/web\n",
      "package.json": { name: "x", private: true, scripts: { test: "vitest run", dev: "vite" } },
      "packages/a/package.json": { name: "a", scripts: { typecheck: "tsc --noEmit", build: "tsc" } },
      "apps/web/package.json": { name: "web", scripts: { typecheck: "tsc -b", lint: "eslint ." } },
    });
    expect(await profileOf(root)).toEqual({
      packageManager: "pnpm",
      taskRunner: "none",
      workspaces: true,
      scripts: ["test"],
      workspaceScripts: ["build", "lint", "typecheck"],
    });
    const checks = await checksOf(root);
    expect(checks).toEqual(["pnpm -r --if-present run typecheck", "pnpm run test"]);
    for (const c of checks) expect(downloads(c), c).toBe(false);
  });

  test("an npm project: npm run typecheck, npm run test; npm's placeholder test is no test", async () => {
    const root = repo({
      "package-lock.json": { lockfileVersion: 3 },
      "package.json": { name: "x", scripts: { typecheck: "tsc --noEmit", test: "jest", start: "node ." } },
    });
    expect((await profileOf(root)).packageManager).toBe("npm");
    const checks = await checksOf(root);
    expect(checks).toEqual(["npm run typecheck", "npm run test"]);
    for (const c of checks) expect(downloads(c), c).toBe(false);

    const placeholder = repo({
      "package.json": { name: "y", scripts: { test: 'echo "Error: no test specified" && exit 1' } },
    });
    expect(await checksOf(placeholder)).toEqual([]);
  });

  test("a turbo monorepo: the installed turbo through the package manager, never npx", async () => {
    const root = repo({
      "package-lock.json": { lockfileVersion: 3 },
      "turbo.json": { tasks: { typecheck: {}, test: {} } },
      "package.json": { name: "x", workspaces: ["packages/*"], devDependencies: { turbo: "^2" }, scripts: { build: "turbo run build" } },
      "packages/a/package.json": { name: "a", scripts: { typecheck: "tsc", test: "vitest run" } },
    });
    const profile = await profileOf(root);
    expect(profile.taskRunner).toBe("turbo");
    expect(profile.workspaces).toBe(true);
    const checks = await checksOf(root);
    expect(checks).toEqual(["npm exec --no -- turbo run typecheck --force", "npm exec --no -- turbo run test --force"]);
    for (const c of checks) expect(downloads(c), c).toBe(false);

    const pnpmTurbo = repo({
      "pnpm-lock.yaml": "",
      "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
      "turbo.json": { tasks: {} },
      "package.json": { name: "x", scripts: { typecheck: "turbo run typecheck" } },
      "packages/a/package.json": { name: "a", scripts: { test: "vitest run" } },
    });
    expect(await checksOf(pnpmTurbo)).toEqual(["pnpm exec turbo run typecheck --force", "pnpm exec turbo run test --force"]);
  });

  test("yarn, bun and nx go through their own exec (and yarn classic avoids berry-only foreach)", async () => {
    const base = { typecheck: "tsc", test: "vitest" };
    expect(await checksOf(repo({ "yarn.lock": "", "package.json": { scripts: base } }))).toEqual(["yarn run typecheck", "yarn run test"]);
    // AFT-569: yarn classic (no .yarnrc.yml) uses `yarn workspaces run`; berry (.yarnrc.yml) uses `foreach -A`.
    expect(
      await checksOf(
        repo({
          "yarn.lock": "",
          "package.json": { name: "x", workspaces: ["packages/*"] },
          "packages/a/package.json": { name: "a", scripts: { typecheck: "tsc" } },
        }),
      ),
    ).toEqual(["yarn workspaces run typecheck"]);
    expect(
      await checksOf(
        repo({
          "yarn.lock": "",
          ".yarnrc.yml": "nodeLinker: node-modules\n",
          "package.json": { name: "x", workspaces: ["packages/*"] },
          "packages/a/package.json": { name: "a", scripts: { typecheck: "tsc" } },
        }),
      ),
    ).toEqual(["yarn workspaces foreach -A run typecheck"]);
    expect(await checksOf(repo({ "bun.lock": "", "nx.json": {}, "package.json": { scripts: base } }))).toEqual([
      "bun x --no-install nx run-many -t typecheck --skip-nx-cache",
      "bun x --no-install nx run-many -t test --skip-nx-cache",
    ]);
  });

  test("Aftermath's own repository keeps its checks (Vite+ is its profile's task runner)", async () => {
    const aftermath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
    const profile = await profileOf(aftermath);
    expect(profile.packageManager).toBe("pnpm");
    expect(profile.taskRunner).toBe("vp");
    expect(await checksOf(aftermath)).toEqual(DEFAULT_MERGE_CHECKS);
    expect(DEFAULT_MERGE_CHECKS).toEqual(["npx vp run --no-cache -r typecheck", AFFECTED_UNIT_TESTS, PACKAGING_EXTERNALS]);
  });

  test("packaging-externals joins the defaults only where its script is", async () => {
    const vp: ProjectProfile = { packageManager: "pnpm", taskRunner: "vp", workspaces: true, scripts: ["typecheck"], workspaceScripts: [] };
    expect(defaultMergeChecks(vp, () => false)).toEqual(["npx vp run --no-cache -r typecheck", AFFECTED_UNIT_TESTS]);
    expect(defaultMergeChecks(vp, (rel) => rel === "scripts/check-packaging-externals.mjs")).toContain(PACKAGING_EXTERNALS);
  });

  test("a checkout with no package.json: npm, nothing to check", async () => {
    expect(await profileOf(repo({ "README.md": "hi" }))).toEqual(EMPTY_PROFILE);
    expect(defaultMergeChecks(EMPTY_PROFILE, () => false)).toEqual([]);
  });
});

/*
 * AFT-580 (bug): `affected-unit-tests` ran Aftermath's `npx vp test --run --passWithNoTests` in every
 * touched package of every project: on a project without vp, npx tried to download vp in the
 * network-less merge sandbox (`npm error ENOTFOUND`). It now runs each package's own test script
 * through the project's tools.
 */
describe("AFT-580: affected unit tests follow the project profile", () => {
  /** The affected unit tests of a merge touching `paths` in the checkout at `root`. */
  const unitChecksOf = async (root: string, paths: ReadonlyArray<string>) =>
    resolveChecks([AFFECTED_UNIT_TESTS], paths, (rel) => existsSync(join(root, rel)), null, unitTestSourceAt(await profileOf(root), root));
  const commandsOf = (checks: ReadonlyArray<ResolvedCheck>) => runnableChecks(checks).map(({ dir, command }) => ({ dir, command }));

  test("a pnpm workspace: each touched package's own test script through pnpm, --run only for a watching vitest; no download", async () => {
    const root = repo({
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n  - 'libs/*'\n",
      "package.json": { name: "x", private: true },
      "packages/a/package.json": { name: "@x/a", scripts: { test: "vitest" } },
      "packages/b/package.json": { name: "@x/b", scripts: { test: "jest" } },
      "libs/c/package.json": { name: "c", scripts: { test: "vitest run" } },
      "packages/untouched/package.json": { name: "u", scripts: { test: "vitest" } },
    });
    const checks = await unitChecksOf(root, ["packages/a/src/x.ts", "packages/b/index.js", "libs/c/y.ts", "README.md"]);
    expect(commandsOf(checks)).toEqual([
      { dir: "", command: "pnpm -C libs/c run test" },
      { dir: "", command: "pnpm -C packages/a run test --run" },
      { dir: "", command: "pnpm -C packages/b run test" },
    ]);
    expect(checks.map((c) => c.label)).toEqual(["unit tests: libs/c", "unit tests: packages/a", "unit tests: packages/b"]);
    for (const c of checks) expect(downloads(c.command), c.command).toBe(false);
  });

  test("AFT-582: walks up to the nearest package.json for 1-level (web/) and 3-level (packages/scope/name/) layouts", async () => {
    const root = repo({
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "pnpm-workspace.yaml": "packages:\n  - 'web'\n  - 'packages/*/*'\n",
      "package.json": { name: "x", private: true },
      "web/package.json": { name: "@x/web", scripts: { test: "vitest" } },
      "packages/scope/name/package.json": { name: "@scope/name", scripts: { test: "jest" } },
    });
    const checks = await unitChecksOf(root, ["web/src/components/App.tsx", "packages/scope/name/src/lib/util.ts"]);
    expect(commandsOf(checks)).toEqual([
      { dir: "", command: "pnpm -C packages/scope/name run test" },
      { dir: "", command: "pnpm -C web run test --run" },
    ]);
    expect(checks.map((c) => c.label)).toEqual(["unit tests: packages/scope/name", "unit tests: web"]);
  });

  test("an npm workspace: npm run test -w <dir>; a package without a test script is skipped with a note", async () => {
    const root = repo({
      "package-lock.json": { lockfileVersion: 3 },
      "package.json": { name: "x", workspaces: ["packages/*"] },
      "packages/a/package.json": { name: "a", scripts: { test: "vitest --coverage" } },
      "packages/none/package.json": { name: "none", scripts: { build: "tsc" } },
      "packages/placeholder/package.json": { name: "p", scripts: { test: 'echo "Error: no test specified" && exit 1' } },
    });
    const checks = await unitChecksOf(root, ["packages/a/a.ts", "packages/none/n.ts", "packages/placeholder/p.ts"]);
    expect(commandsOf(checks)).toEqual([{ dir: "", command: "npm run test -w packages/a -- --run" }]);
    expect(checks.flatMap((c) => c.skip ?? [])).toEqual([
      "Merge check skipped: unit tests: packages/none (packages/none/package.json has no test script)",
      "Merge check skipped: unit tests: packages/placeholder (packages/placeholder/package.json has no test script)",
    ]);
    for (const c of checks) expect(downloads(c.command), c.command).toBe(false);
  });

  test("turbo: the installed turbo filtered to the package; yarn: its workspace by name", async () => {
    const turbo = repo({
      "pnpm-lock.yaml": "",
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
      "turbo.json": { tasks: { test: {} } },
      "package.json": { name: "x", devDependencies: { turbo: "^2" } },
      "apps/web/package.json": { name: "@x/web", scripts: { test: "vitest" } },
      "apps/api/package.json": { name: "api", scripts: { test: "node --test" } },
    });
    const turboChecks = await unitChecksOf(turbo, ["apps/web/page.tsx", "apps/api/server.ts"]);
    expect(commandsOf(turboChecks)).toEqual([
      { dir: "", command: "pnpm exec turbo run test --filter=api" },
      { dir: "", command: "pnpm exec turbo run test --filter=@x/web -- --run" },
    ]);
    const npmTurbo = repo({
      "package-lock.json": { lockfileVersion: 3 },
      "turbo.json": { tasks: {} },
      "package.json": { name: "x", workspaces: ["packages/*"], devDependencies: { turbo: "^2" } },
      "packages/a/package.json": { name: "a", scripts: { test: "jest" } },
    });
    expect(commandsOf(await unitChecksOf(npmTurbo, ["packages/a/x.ts"]))).toEqual([{ dir: "", command: "npm exec --no -- turbo run test --filter=a" }]);
    const yarn = repo({
      "yarn.lock": "",
      "package.json": { name: "x", workspaces: ["packages/*"] },
      "packages/a/package.json": { name: "a", scripts: { test: "vitest" } },
    });
    expect(commandsOf(await unitChecksOf(yarn, ["packages/a/x.ts"]))).toEqual([{ dir: "", command: "yarn workspace a run test --run" }]);
    for (const c of [...turboChecks, ...(await unitChecksOf(npmTurbo, ["packages/a/x.ts"]))]) expect(downloads(c.command), c.command).toBe(false);
  });

  test("Aftermath's own repository: vp test --run in each touched package, through the vp installed at the root (never npx)", async () => {
    const aftermath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
    const checks = await unitChecksOf(aftermath, ["packages/server/src/a.ts", "apps/web/src/b.tsx"]);
    expect(commandsOf(checks)).toEqual([
      { dir: "apps/web", command: "../../node_modules/.bin/vp test --run --passWithNoTests" },
      { dir: "packages/server", command: "../../node_modules/.bin/vp test --run --passWithNoTests" },
    ]);
    // The same with no profile given (Aftermath's default).
    expect(commandsOf(resolveChecks([AFFECTED_UNIT_TESTS], ["packages/server/src/a.ts"], (rel) => existsSync(join(aftermath, rel))))).toEqual([
      { dir: "packages/server", command: "../../node_modules/.bin/vp test --run --passWithNoTests" },
    ]);
    for (const c of checks) {
      expect(downloads(c.command), c.command).toBe(false);
      expect(existsSync(join(aftermath, c.dir, c.command.split(" ")[0]!)), c.command).toBe(true);
    }
  });

  test("unitTestCheck quotes a folder the shell would split", () => {
    const pnpm: ProjectProfile = { packageManager: "pnpm", taskRunner: "none", workspaces: true, scripts: [], workspaceScripts: [] };
    expect(unitTestCheck(pnpm, "packages/my pkg", unitTestPackage({ scripts: { test: "jest" } }))).toEqual({
      kind: "run",
      dir: "",
      command: "pnpm -C 'packages/my pkg' run test",
    });
  });
});

describe("AFT-562: the profile as stored", () => {
  test("workspace globs from pnpm-workspace.yaml or package.json", () => {
    expect(workspacePatterns("packages:\n  - 'a/*'\n  - \"b\"\nother: 1\n  - c\n", null)).toEqual(["a/*", "b"]);
    expect(workspacePatterns(null, { workspaces: ["x/*"] })).toEqual(["x/*"]);
    expect(workspacePatterns(null, { workspaces: { packages: ["y"] } })).toEqual(["y"]);
    expect(workspacePatterns(null, {})).toEqual([]);
  });
  test("an edit is trimmed; too many, too long or spaced names are refused", () => {
    const p: ProjectProfile = { packageManager: "npm", taskRunner: "none", workspaces: false, scripts: [" test ", "", "test"], workspaceScripts: [] };
    expect(cleanProfile(p)).toEqual({ ...p, scripts: ["test"] });
    expect(cleanProfile({ ...p, scripts: ["a b"] })).toBeNull();
    expect(cleanProfile({ ...p, scripts: ["x".repeat(101)] })).toBeNull();
    expect(cleanProfile({ ...p, workspaceScripts: Array.from({ length: 51 }, (_, i) => `s${i}`) })).toBeNull();
  });
});

describe("AFT-562: the dependency step follows the package manager", () => {
  const ok: CheckOutcome = { kind: "passed" } as CheckOutcome;
  const prepare = (root: string, mergePath: string, packageManager: ProjectProfile["packageManager"] | undefined) => {
    const commands: string[] = [];
    return Effect.runPromise(
      prepareDependencies({
        root,
        mergePath,
        mergedPackages: ["package.json"],
        mergedSymlinks: [],
        rootPackages: ["package.json"],
        ...(packageManager === undefined ? {} : { packageManager }),
        // The pinned path (AFT-576) is package-manager-pin.test.ts's: here, the profile's commands.
        resolveManager: async () => ({ kind: "unpinned" }),
        install: (_cwd, command) => {
          commands.push(command);
          return Effect.succeed(ok);
        },
      }),
    ).then((outcome) => ({ outcome, commands }));
  };

  test("npm installs with npm ci, no scripts; a tree with only package-lock.json is no longer skipped", async () => {
    const files = { "package-lock.json": "{}", "package.json": { name: "x", packageManager: "npm@11.0.0" } };
    const root = repo(files);
    const merge = repo(files);
    expect(await prepare(root, merge, "npm")).toEqual({ outcome: { kind: "installed" }, commands: ["npm ci --ignore-scripts --no-audit --no-fund"] });
    // Before AFT-562 (pnpm only): nothing installed for an npm project.
    expect((await prepare(root, merge, undefined)).outcome).toEqual({ kind: "none" });
  });

  test("yarn berry, bun; a changed config or packageManager field is the owner's", async () => {
    const yarn = { "yarn.lock": "", ".yarnrc.yml": "nodeLinker: node-modules\n", "package.json": { name: "x" } };
    expect((await prepare(repo(yarn), repo(yarn), "yarn")).commands).toEqual(["yarn install --immutable --mode=skip-build"]);
    const bun = { "bun.lock": "", "package.json": { name: "x" } };
    expect((await prepare(repo(bun), repo(bun), "bun")).commands).toEqual(["bun install --frozen-lockfile --ignore-scripts"]);

    const changed = await prepare(repo(yarn), repo({ ...yarn, ".yarnrc.yml": "yarnPath: .yarn/releases/evil.cjs\n" }), "yarn");
    expect(changed.outcome).toMatchObject({ kind: "failed", blame: "owner" });
    expect(changed.commands).toEqual([]);
    const release = await prepare(repo(yarn), repo({ ...yarn, ".yarn/releases/yarn.cjs": "evil" }), "yarn");
    expect(release.outcome).toMatchObject({ kind: "failed", blame: "owner" });
    const field = await prepare(repo(bun), repo({ ...bun, "package.json": { name: "x", packageManager: "bun@0.0.1" } }), "bun");
    expect(field.outcome).toMatchObject({ kind: "failed", blame: "owner" });
  });

  test("an out-of-date npm lockfile is the card's", async () => {
    const files = { "package-lock.json": "{}", "package.json": { name: "x" } };
    const outcome = await Effect.runPromise(
      prepareDependencies({
        root: repo(files),
        mergePath: repo(files),
        mergedPackages: ["package.json"],
        mergedSymlinks: [],
        rootPackages: ["package.json"],
        packageManager: "npm",
        install: () =>
          Effect.succeed({
            kind: "failed",
            exitCode: 1,
            timedOut: false,
            tail: "npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.",
          } as CheckOutcome),
      }),
    );
    expect(outcome).toMatchObject({ kind: "failed", blame: "card" });
  });
});
