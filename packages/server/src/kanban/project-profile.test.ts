import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { type CheckOutcome } from "./merge-checks.js";
import { prepareDependencies } from "./merge-deps.js";
import { AFFECTED_UNIT_TESTS, DEFAULT_MERGE_CHECKS, defaultMergeChecks, PACKAGING_EXTERNALS } from "./merge-queue.js";
import { cleanProfile, detectProfile, EMPTY_PROFILE, type ProjectProfile, workspacePatterns } from "./project-profile.js";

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
const downloads = (command: string) => /(^|\s)npx\s/.test(command) || /npm exec(?! --no)/.test(command) || /bunx?\s(x\s)?(?!--no-install)/.test(command);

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
    expect(checks).toEqual(["npm exec --no -- turbo run typecheck", "npm exec --no -- turbo run test"]);
    for (const c of checks) expect(downloads(c), c).toBe(false);

    const pnpmTurbo = repo({
      "pnpm-lock.yaml": "",
      "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
      "turbo.json": { tasks: {} },
      "package.json": { name: "x", scripts: { typecheck: "turbo run typecheck" } },
      "packages/a/package.json": { name: "a", scripts: { test: "vitest run" } },
    });
    expect(await checksOf(pnpmTurbo)).toEqual(["pnpm exec turbo run typecheck", "pnpm exec turbo run test"]);
  });

  test("yarn, bun and nx go through their own exec", async () => {
    const base = { typecheck: "tsc", test: "vitest" };
    expect(await checksOf(repo({ "yarn.lock": "", "package.json": { scripts: base } }))).toEqual(["yarn run typecheck", "yarn run test"]);
    expect(await checksOf(repo({ "bun.lock": "", "nx.json": {}, "package.json": { scripts: base } }))).toEqual([
      "bun x --no-install nx run-many -t typecheck",
      "bun x --no-install nx run-many -t test",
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
