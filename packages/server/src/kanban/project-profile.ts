import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  PROJECT_PACKAGE_MANAGERS,
  PROJECT_PROFILE_SCRIPT_MAX_CHARS,
  PROJECT_PROFILE_SCRIPTS_MAX,
  PROJECT_TASK_RUNNERS,
  ProjectProfile,
  type ProjectPackageManager,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { detectPackageManager } from "./e2e-config.js";

/*
 * AFT-562: the project profile. The merge queue's default checks and its dependency step were
 * Aftermath's own (`npx vp …`, pnpm only), so on any other project every merge failed (no vp, and
 * npx cannot download in the check sandbox). The profile says what the project itself uses: its
 * package manager (lockfile), its package.json scripts and its task runner (turbo, nx, or Vite+ for
 * Aftermath's own repo). The default checks are derived from it (`defaultChecksFor`), only ever
 * through the project's package manager and the binaries installed in the repo: never an `npx` that
 * could download.
 */

export type { ProjectProfile } from "@aftermath/contracts";

/** The scripts a profile keeps (what a check could run): typecheck, test, lint, build, e2e*. */
export const PROFILE_SCRIPT = /^(?:typecheck|test|lint|build|e2e(?::[\w:-]+)?)$/;

/** npm init's placeholder test script: not a test suite. */
const PLACEHOLDER_TEST = /no test specified/;

type PackageJson = {
  readonly scripts?: unknown;
  readonly workspaces?: unknown;
  readonly dependencies?: unknown;
  readonly devDependencies?: unknown;
};

const readJson = async (path: string): Promise<PackageJson | null> => {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as PackageJson) : null;
  } catch {
    return null;
  }
};

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The profile scripts of a package.json, sorted (the npm placeholder test left out). */
export const profileScripts = (pkg: PackageJson | null): ReadonlyArray<string> => {
  if (pkg === null || !isRecord(pkg.scripts)) return [];
  return Object.entries(pkg.scripts)
    .filter(([name, body]) => PROFILE_SCRIPT.test(name) && typeof body === "string" && !(name === "test" && PLACEHOLDER_TEST.test(body)))
    .map(([name]) => name)
    .sort();
};

/** The workspace globs: `pnpm-workspace.yaml`'s `packages:` list, else package.json `workspaces`. */
export const workspacePatterns = (pnpmWorkspace: string | null, pkg: PackageJson | null): ReadonlyArray<string> => {
  if (pnpmWorkspace !== null) {
    const out: string[] = [];
    let inPackages = false;
    for (const line of pnpmWorkspace.split("\n")) {
      if (/^packages\s*:/.test(line)) {
        inPackages = true;
        continue;
      }
      if (!inPackages) continue;
      const item = /^\s+-\s*(.+?)\s*$/.exec(line);
      if (item !== null) out.push(item[1]!.replace(/^["']|["']$/g, ""));
      else if (/^\S/.test(line)) inPackages = false;
    }
    return out;
  }
  const ws = pkg?.workspaces;
  const list = Array.isArray(ws) ? ws : isRecord(ws) && Array.isArray(ws.packages) ? ws.packages : [];
  return list.filter((p): p is string => typeof p === "string");
};

/** The package folders a workspace glob names (`dir`, `dir/*`; `dir/**` read as `dir/*`). */
const expandPattern = async (root: string, pattern: string): Promise<ReadonlyArray<string>> => {
  if (pattern.startsWith("!")) return [];
  const clean = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  const wild = /^(.*?)\/\*\*?$/.exec(clean);
  if (wild === null) return clean.includes("*") ? [] : [clean];
  const base = wild[1]!;
  if (base.includes("*")) return [];
  const entries = await readdir(join(root, base), { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith(".")).map((e) => `${base}/${e.name}`);
};

const hasDependency = (pkg: PackageJson | null, name: string) =>
  [pkg?.dependencies, pkg?.devDependencies].some((deps) => isRecord(deps) && name in deps);

/** The profile of the checkout at `root` (a checkout with no package.json: npm, no scripts). */
export const detectProfile = (root: string): Effect.Effect<ProjectProfile> =>
  Effect.gen(function* () {
    const pm = yield* detectPackageManager(root);
    return yield* Effect.promise(async (): Promise<ProjectProfile> => {
      const pkg = await readJson(join(root, "package.json"));
      const pnpmWorkspace = pm.name === "pnpm" ? await readFile(join(root, "pnpm-workspace.yaml"), "utf8").catch(() => null) : null;
      const patterns = workspacePatterns(pnpmWorkspace, pkg);
      const dirs = [...new Set((await Promise.all(patterns.map((p) => expandPattern(root, p)))).flat())].sort();
      const workspaceScripts = new Set<string>();
      for (const dir of dirs) for (const s of profileScripts(await readJson(join(root, dir, "package.json")))) workspaceScripts.add(s);
      const taskRunner =
        hasDependency(pkg, "vite-plus") || (await exists(join(root, "node_modules", ".bin", "vp")))
          ? "vp"
          : (await exists(join(root, "turbo.json"))) || hasDependency(pkg, "turbo")
            ? "turbo"
            : (await exists(join(root, "nx.json"))) || hasDependency(pkg, "nx")
              ? "nx"
              : "none";
      return {
        packageManager: pm.name,
        taskRunner,
        workspaces: patterns.length > 0,
        scripts: [...profileScripts(pkg)],
        workspaceScripts: [...workspaceScripts].sort(),
      };
    });
  });

/** The profile for a project whose checkout cannot be read. */
export const EMPTY_PROFILE: ProjectProfile = { packageManager: "npm", taskRunner: "none", workspaces: false, scripts: [], workspaceScripts: [] };

const decodeProfile = Schema.decodeUnknownOption(Schema.fromJsonString(ProjectProfile));

/** `project.profile.<projectId>`: the owner's edit, or none (unset or unreadable). */
export const parseStoredProfile = (raw: Option.Option<string>): ProjectProfile | null =>
  Option.isNone(raw) ? null : Option.getOrNull(decodeProfile(raw.value));

/**
 * `SetMergeSettings`' profile as stored: script names trimmed, blank and repeated ones dropped;
 * null when a list is over `PROJECT_PROFILE_SCRIPTS_MAX` or a name over the length limit.
 */
export const cleanProfile = (p: ProjectProfile): ProjectProfile | null => {
  const clean = (list: ReadonlyArray<string>) => [...new Set(list.map((s) => s.trim()).filter((s) => s !== ""))];
  const scripts = clean(p.scripts);
  const workspaceScripts = clean(p.workspaceScripts);
  const bad = (list: ReadonlyArray<string>) =>
    list.length > PROJECT_PROFILE_SCRIPTS_MAX || list.some((s) => s.length > PROJECT_PROFILE_SCRIPT_MAX_CHARS || /\s/.test(s));
  if (bad(scripts) || bad(workspaceScripts)) return null;
  if (!PROJECT_PACKAGE_MANAGERS.includes(p.packageManager) || !PROJECT_TASK_RUNNERS.includes(p.taskRunner)) return null;
  return { ...p, scripts, workspaceScripts };
};

/** A package manager's `run <script>`. */
const RUN: Record<ProjectPackageManager, string> = { pnpm: "pnpm run", npm: "npm run", yarn: "yarn run", bun: "bun run" };
/**
 * A package manager's exec of a bin installed in the repo; never one that downloads (`npm exec
 * --no`, `bun x --no-install`; pnpm and yarn only run what is installed).
 */
export const EXEC: Record<ProjectPackageManager, string> = {
  pnpm: "pnpm exec",
  npm: "npm exec --no --",
  yarn: "yarn",
  bun: "bun x --no-install",
};
/** A script of every workspace package that has it. */
const RUN_IN_WORKSPACES: Record<ProjectPackageManager, (script: string) => string> = {
  pnpm: (s) => `pnpm -r --if-present run ${s}`,
  npm: (s) => `npm run ${s} --workspaces --if-present`,
  yarn: (s) => `yarn workspaces foreach -A run ${s}`,
  bun: (s) => `bun run --filter '*' ${s}`,
};

/**
 * Aftermath's own repository's checks (Vite+): the typecheck with the task cache off (the merge is
 * verified for real, never from a cache entry cloned with `node_modules`), then the affected unit
 * tests. `npx vp` runs the repo's installed vp (the profile says it is there).
 */
export const VP_TYPECHECK = "npx vp run --no-cache -r typecheck";

/** The checks a profile's default list runs, cheapest first: the typecheck, then the tests. */
const DEFAULT_TASKS = ["typecheck", "test"] as const;

/**
 * The default merge checks of a project with this profile, cheapest first, before the Aftermath-only
 * ones (`withAftermathChecks`). Each task runs through the project's own tools:
 * - Vite+ (Aftermath's repo): `npx vp run --no-cache -r typecheck`, then `affected` (the
 *   `affected-unit-tests` token) when given;
 * - turbo / nx: `<exec> turbo run <task>` / `<exec> nx run-many -t <task>` when the root or a
 *   workspace package has the script;
 * - otherwise the root script (`pnpm run test`), else every workspace package's (`pnpm -r …`).
 */
export const profileChecks = (profile: ProjectProfile, affected: string): ReadonlyArray<string> => {
  const pm = profile.packageManager;
  const root = new Set(profile.scripts);
  const anywhere = new Set([...profile.scripts, ...profile.workspaceScripts]);
  if (profile.taskRunner === "vp") return [...(anywhere.has("typecheck") ? [VP_TYPECHECK] : []), affected];
  return DEFAULT_TASKS.flatMap((task) => {
    if (!anywhere.has(task)) return [];
    if (profile.taskRunner === "turbo") return [`${EXEC[pm]} turbo run ${task}`];
    if (profile.taskRunner === "nx") return [`${EXEC[pm]} nx run-many -t ${task}`];
    if (root.has(task)) return [`${RUN[pm]} ${task}`];
    return profile.workspaces ? [RUN_IN_WORKSPACES[pm](task)] : [];
  });
};
