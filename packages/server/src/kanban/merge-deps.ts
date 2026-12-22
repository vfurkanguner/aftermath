import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ProjectPackageManager } from "@aftermath/contracts";
import { Effect } from "effect";
import { type CheckOutcome, MERGE_CHECK_TIMEOUT_MS, runGroup, tailLines } from "./merge-checks.js";
import {
  effectiveManager,
  ensurePinnedManager,
  type ManagerResolution,
  managerCommand,
  type PinContext,
  pinnedEnv,
  pinSpec,
  ranDescription,
  resolveProjectManager,
} from "./package-manager-pin.js";
import { plainRm } from "./plain-rm.js";
import { childEnv } from "./test-run.js";

/*
 * C3 hotfix: the merge worktree's dependencies are installed by the harness before the checks,
 * not as a `merge.checks` entry. pnpm cannot install inside the check sandbox (the owner's store,
 * registry config and TLS), so this step runs outside it, and it runs NO card code:
 * - the merged tree's lockfile, pnpm config and every package.json are byte-identical to the
 *   project checkout's: the checkout's `node_modules` dirs are cloned (`cp -Rc`, an APFS clone;
 *   never a symlink, the checks write into them);
 * - otherwise `pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile` (no lifecycle
 *   scripts, no pnpmfile: nothing from the tree runs), through `pnpm with current` so a
 *   `packageManager` field cannot make it fetch and run another pnpm, and with the module dirs
 *   pinned on the command line. Only when the pnpm config (`.npmrc`, `pnpm-workspace.yaml`,
 *   `.pnpmfile.cjs`) is byte-identical to the checkout's: the owner's config, never the card's
 *   (a card's `.npmrc` could move the store or send `${TOKEN}`s from the owner's env to a host of
 *   its own), and only when no tracked symlink leads out of the merge (a workspace glob would
 *   follow it). The merge worktree was `git clean -x`ed first (`prepareMergeWorktree`).
 * The checks (typecheck, unit tests) stay sandboxed. A failure here is the harness's: the card
 * waits, never sent back (`blame: "harness"`); except a lockfile the card left out of date or a
 * symlink out of the tree (`"card"`: its own change, sent back like a failed check), and a change
 * of the pnpm config (`"owner"`: no retry can clear it; the merge is failed with an attention for
 * the owner, who merges it by hand).
 * The clone needs the checkout's install to be current: its lockfile may have moved without an
 * install (the queue's own fast-forward does that), so the clone is taken only when pnpm's record
 * of the last install (`node_modules/.pnpm/lock.yaml`) matches the checkout's lockfile; otherwise
 * the install runs.
 */

/*
 * 2026-12-12: `INSTALL_COMMAND` runs no lifecycle scripts, so the repo's own postinstall
 * (`scripts/node-pty-helper.mjs`) never ran after the harness's installs: node-pty@1.1.0 ships
 * `prebuilds/darwin-*\/spawn-helper` as 0644, and every terminal of a card that changed its
 * dependencies was refused ("helper-not-executable"). The harness does that one step itself after
 * each of its installs (`fixPrebuiltHelpers`): it runs no card code (the card could edit the script).
 */

/** The prebuilt executables a package ships without the exec bit: `[package, path under it]`. */
const PREBUILT_HELPERS: ReadonlyArray<readonly [string, (prebuild: string) => string | null]> = [
  ["node-pty", (prebuild) => (prebuild.startsWith("darwin-") ? join("prebuilds", prebuild, "spawn-helper") : null)],
];

/**
 * After the harness's own install in `cwd`: every prebuilt helper of a package in its virtual
 * store (`node_modules/.pnpm/<name>@*`) or hoisted at `node_modules/<name>` given the exec bit
 * when it lacks it. Only files that resolve inside `cwd` (pnpm's hard links do; a symlink out is
 * left alone). Returns how many it fixed; never fails.
 */
export const fixPrebuiltHelpers = async (cwd: string): Promise<number> => {
  const root = await realpath(cwd).catch(() => null);
  if (root === null) return 0;
  let fixed = 0;
  const store = join(root, "node_modules", ".pnpm");
  const storeEntries = await readdir(store).catch(() => [] as string[]);
  for (const [name, helperOf] of PREBUILT_HELPERS) {
    const pkgDirs = [
      join(root, "node_modules", name),
      ...storeEntries.filter((e) => e.startsWith(`${name}@`)).map((e) => join(store, e, "node_modules", name)),
    ];
    const seen = new Set<string>();
    for (const pkgDir of pkgDirs) {
      const real = await realpath(pkgDir).catch(() => null);
      if (real === null || seen.has(real) || !real.startsWith(`${root}/`)) continue;
      seen.add(real);
      for (const prebuild of await readdir(join(real, "prebuilds")).catch(() => [] as string[])) {
        const rel = helperOf(prebuild);
        if (rel === null) continue;
        const helper = await realpath(join(real, rel)).catch(() => null);
        if (helper === null || !helper.startsWith(`${root}/`)) continue;
        if (await addExecBits(helper)) fixed += 1;
      }
    }
  }
  return fixed;
};

/**
 * The exec bits added to a regular file, through one handle: opened without following a final
 * symlink (non-blocking: a FIFO swapped in never hangs), checked and changed with fstat/fchmod, so
 * a path swapped after the realpath check never redirects the change. Only `| 0o111`: read access
 * never widens. True when it changed the mode.
 */
const addExecBits = async (path: string): Promise<boolean> => {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (handle === null) return false;
  try {
    const s = await handle.stat();
    if (!s.isFile() || (s.mode & 0o111) === 0o111) return false;
    await handle.chmod((s.mode & 0o7777) | 0o111);
    return true;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
};

/** The harness's install command (fixed; nothing from the card goes in it). */
export const INSTALL_COMMAND =
  "pnpm with current install --frozen-lockfile --prefer-offline --ignore-scripts --ignore-pnpmfile" +
  " --config.modules-dir=node_modules --config.virtual-store-dir=node_modules/.pnpm";

/** A `merge.checks` entry that is a dependency install: the harness step now, never run as a check. */
export const isInstallCheck = (command: string): boolean => /^pnpm\s+(install|i)(\s|$)/.test(command.trim());

/** Besides every package.json, the files whose bytes decide what `node_modules` holds. */
export const PNPM_CONFIG_FILES: ReadonlyArray<string> = ["pnpm-workspace.yaml", ".npmrc", ".pnpmfile.cjs"];
export const DEPENDENCY_FILES: ReadonlyArray<string> = ["pnpm-lock.yaml", ...PNPM_CONFIG_FILES];

/*
 * AFT-562: the step follows the project profile's package manager. pnpm keeps everything above
 * (the clone from the checkout, `pnpm with current`). npm, yarn and bun always install, with the
 * same rules: no lifecycle scripts, only with the owner's config of that package manager (its
 * files byte-identical to the checkout's, and for yarn its `.yarn/releases` and `.yarn/plugins`,
 * which `.yarnrc.yml` runs), and only with the checkout's `packageManager` field (corepack would
 * fetch and run the version it names).
 */
export interface PackageManagerInstall {
  /** The lockfiles, in lookup order: none in the merged tree, nothing to install. */
  readonly lockfiles: ReadonlyArray<string>;
  /** The config files that must be byte-identical to the checkout's. */
  readonly configFiles: ReadonlyArray<string>;
  /** Folders whose every file must be byte-identical to the checkout's (yarn's own code). */
  readonly configDirs: ReadonlyArray<string>;
  /** The install command in the merged tree (`berry`: a `.yarnrc.yml` is there). */
  readonly command: (p: { readonly berry: boolean }) => string;
  /** The install's output when the card's lockfile is out of date (the card's to fix). */
  readonly outdated: RegExp;
}

export const PACKAGE_MANAGER_INSTALLS: Record<ProjectPackageManager, PackageManagerInstall> = {
  pnpm: {
    lockfiles: ["pnpm-lock.yaml"],
    configFiles: PNPM_CONFIG_FILES,
    configDirs: [],
    command: () => INSTALL_COMMAND,
    outdated: /ERR_PNPM_OUTDATED_LOCKFILE/,
  },
  npm: {
    lockfiles: ["package-lock.json", "npm-shrinkwrap.json"],
    configFiles: [".npmrc"],
    configDirs: [],
    command: () => "npm ci --ignore-scripts --no-audit --no-fund",
    outdated: /can only install packages when your package\.json and/,
  },
  yarn: {
    lockfiles: ["yarn.lock"],
    configFiles: [".yarnrc", ".yarnrc.yml", ".npmrc"],
    configDirs: [".yarn/releases", ".yarn/plugins"],
    command: ({ berry }) => (berry ? "yarn install --immutable --mode=skip-build" : "yarn install --frozen-lockfile --ignore-scripts"),
    outdated: /YN0028|lockfile needs to be updated/,
  },
  bun: {
    lockfiles: ["bun.lock", "bun.lockb"],
    configFiles: ["bunfig.toml", ".npmrc"],
    configDirs: [],
    command: () => "bun install --frozen-lockfile --ignore-scripts",
    outdated: /lockfile had changes, but lockfile is frozen/,
  },
};

/** The refusal when the merge changes a package manager's config (pnpm keeps its own copy). */
export const configChangedReason = (pm: ProjectPackageManager): string =>
  pm === "pnpm"
    ? CONFIG_CHANGED_REASON
    : `Dependency install refused: the merge changes the ${pm} config (${[...PACKAGE_MANAGER_INSTALLS[pm].configFiles, ...PACKAGE_MANAGER_INSTALLS[pm].configDirs, 'package.json "packageManager"'].join(", ")}); merge it by hand`;

/** Every file under `dir` (relative to it), sorted; [] when it is not there. */
const filesUnder = async (dir: string): Promise<ReadonlyArray<string>> => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => !e.isDirectory())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();
};

/** The same files, byte for byte, under `rel` in both trees. */
const sameDir = async (a: string, b: string, rel: string): Promise<boolean> => {
  const [x, y] = await Promise.all([filesUnder(join(a, rel)), filesUnder(join(b, rel))]);
  if (x.length !== y.length || x.some((f, i) => f !== y[i])) return false;
  for (const f of x) if (!(await sameBytes(join(a, rel, f), join(b, rel, f)))) return false;
  return true;
};

/** The root package.json's `packageManager` field (null: none or unreadable). */
export const packageManagerField = async (root: string): Promise<string | null> => {
  try {
    const value: unknown = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    if (typeof value !== "object" || value === null) return null;
    const { packageManager, devEngines } = value as { packageManager?: unknown; devEngines?: unknown };
    // AFT-576: `devEngines.packageManager` is a pin too (the harness runs what it names).
    const engines = typeof devEngines === "object" && devEngines !== null ? (devEngines as { packageManager?: unknown }).packageManager : undefined;
    if (typeof packageManager !== "string" && engines === undefined) return null;
    return JSON.stringify([typeof packageManager === "string" ? packageManager : null, engines ?? null]);
  } catch {
    return null;
  }
};

export type DepsOutcome =
  /** No lockfile of the project's package manager in the merged tree: nothing to install. */
  | { readonly kind: "none" }
  | { readonly kind: "cloned"; readonly dirs: ReadonlyArray<string> }
  | { readonly kind: "installed" }
  /** AFT-629 (`guardOnly`): every guard passed; nothing was installed here (a runner installs). */
  | { readonly kind: "guarded" }
  | { readonly kind: "failed"; readonly reason: string; readonly blame: DepsBlame };

/**
 * Who a failed dependency step is on: the harness (the card waits, retried on the sync cycle), the
 * card's own change (sent back like a failed check), or the owner (failed with an attention).
 * AFT-576 `install`: the install command itself failed (or the pinned manager cannot run): the
 * owner is told at once (needs-you) and nothing retries it until their Retry, never silently.
 */
export type DepsBlame = "harness" | "card" | "owner" | "install";

/**
 * Whether the checkout's `node_modules` was installed from its current lockfile: pnpm keeps the
 * lockfile of the last install as `node_modules/.pnpm/lock.yaml`, the lockfile's own document
 * without the leading package-manager document pnpm 12 writes (`---` … `---`).
 */
export const installIsCurrent = (lockfile: string, installed: string): boolean => {
  if (lockfile === installed) return true;
  if (!lockfile.startsWith("---\n")) return false;
  const end = lockfile.indexOf("\n---\n", 3);
  return end !== -1 && lockfile.slice(end + 5) === installed;
};

export const DEPS_STEP_LABEL = "dependency install";
export const SYMLINKED_PACKAGE_REASON = "Dependency install refused: a package folder of the merge is a symlink";
export const SYMLINK_OUT_REASON = "Dependency install refused: a symlink in the merge leads outside it";
export const CONFIG_CHANGED_REASON =
  "Dependency install refused: the merge changes the pnpm config (.npmrc, pnpm-workspace.yaml, .pnpmfile.cjs or the package.json \"packageManager\" pin); merge it by hand";
export const PACKAGES_UNREADABLE_REASON = "Dependency install failed: the merge's package.json files could not be listed";

/**
 * The install's failure as the card's reason: how it ended, the command, the manager the board ran
 * and the one the project asks for (AFT-576: a mismatch named as such), and the output's tail.
 */
export const installFailedReason = (
  outcome: Extract<CheckOutcome, { kind: "failed" }>,
  context?: { readonly command: string; readonly ran: string; readonly wants: string | null },
): string => {
  const tail = tailLines(outcome.tail, INSTALL_TAIL_LINES);
  const how = outcome.timedOut ? " (timed out)" : outcome.exitCode === null ? "" : ` (exit ${outcome.exitCode})`;
  const lines =
    context === undefined
      ? ""
      : `\n\nCommand: ${context.command}\nThe board ran: ${context.ran}\nThe project asks for: ${context.wants ?? "no version (no packageManager field)"}`;
  return `Dependency install failed${how}` + lines + (tail === "" ? "" : `\n\n${tail}`);
};

/** The waiting reason keeps this many of the install output's last lines. */
export const INSTALL_TAIL_LINES = 20;

/** The folders of the package.json paths ("" for the root), de-duplicated and sorted. */
export const packageDirs = (packageJsons: ReadonlyArray<string>): ReadonlyArray<string> =>
  [
    ...new Set([
      "",
      ...packageJsons
        .filter((p) => !p.split("/").includes("node_modules"))
        .map((p) => (dirname(p) === "." ? "" : dirname(p))),
    ]),
  ].sort();

const readOrNull = (path: string) => readFile(path).catch(() => null);

const sameBytes = async (a: string, b: string): Promise<boolean> => {
  const [x, y] = await Promise.all([readOrNull(a), readOrNull(b)]);
  return x === null || y === null ? x === y : x.equals(y);
};

/** Identical dependency inputs: the same package.json set, and every input file byte-identical. */
export const sameDependencies = async (p: {
  readonly root: string;
  readonly mergePath: string;
  readonly mergedPackages: ReadonlyArray<string>;
  readonly rootPackages: ReadonlyArray<string>;
  readonly packageManager?: ProjectPackageManager;
}): Promise<boolean> => {
  const a = [...new Set(p.mergedPackages)].sort();
  const b = [...new Set(p.rootPackages)].sort();
  if (a.length !== b.length || a.some((x, i) => x !== b[i])) return false;
  const pmFiles =
    p.packageManager === undefined
      ? DEPENDENCY_FILES
      : [...PACKAGE_MANAGER_INSTALLS[p.packageManager].lockfiles, ...PACKAGE_MANAGER_INSTALLS[p.packageManager].configFiles];
  for (const rel of new Set([...pmFiles, ...a])) {
    if (!(await sameBytes(join(p.root, rel), join(p.mergePath, rel)))) return false;
  }
  return true;
};

/** A symlink whose target (resolved; a dangling one by its text) is inside `root`. */
const staysInside = async (root: string, rel: string): Promise<boolean> => {
  const path = join(root, rel);
  const target = await realpath(path).catch(async () => {
    const text = await readlink(path).catch(() => null);
    return text === null ? null : resolve(dirname(path), text);
  });
  return target !== null && (target === root || target.startsWith(`${root}/`));
};

/**
 * Review of AFT-628: the symlink checks an unsandboxed install of card code needs, for a tree at
 * its real path `tree` (`prepareDependencies` makes them on a merge; a runner on a card's
 * lockfile): no package folder is, or sits under, a symlink (the install would write through it),
 * and no tracked symlink leads outside the tree. The refusal, or null.
 */
export const treeSymlinkRefusal = async (
  tree: string,
  packageJsons: ReadonlyArray<string>,
  symlinks: ReadonlyArray<string>,
): Promise<typeof SYMLINKED_PACKAGE_REASON | typeof SYMLINK_OUT_REASON | null> => {
  for (const dir of packageDirs(packageJsons)) {
    const at = join(tree, dir);
    if ((await realpath(at).catch(() => null)) !== at) return SYMLINKED_PACKAGE_REASON;
  }
  for (const rel of symlinks) if (!(await staysInside(tree, rel))) return SYMLINK_OUT_REASON;
  return null;
};

const isRealDir = (path: string) =>
  lstat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );

/**
 * AFT-637: platform-specific `cp` arguments for cloning `node_modules` into a merge worktree
 * (`to` must not exist, so nothing nests). macOS uses APFS clonefile (`-Rc`); Linux GNU `cp`
 * rejects `-c` and uses `-a --reflink=auto` (copy-on-write where supported, regular copy else).
 */
export const cloneDirArgs = (
  from: string,
  to: string,
  platform: NodeJS.Platform = process.platform,
): ReadonlyArray<string> => (platform === "darwin" ? ["-Rc", from, to] : ["-a", "--reflink=auto", from, to]);

const cloneDir = (from: string, to: string): Promise<boolean> =>
  new Promise((resolve) => {
    execFile("/bin/cp", [...cloneDirArgs(from, to)], { timeout: MERGE_CHECK_TIMEOUT_MS }, (error) => resolve(error === null));
  });

export interface DepsSpec {
  /** The project checkout (its `node_modules` are the clone's source). */
  readonly root: string;
  /** The merge worktree (a real path). */
  readonly mergePath: string;
  /** The package.json paths tracked in the merged tree, relative. */
  readonly mergedPackages: ReadonlyArray<string> | null;
  /** The tracked symlinks of the merged tree, relative; null when unreadable (no install). */
  readonly mergedSymlinks: ReadonlyArray<string> | null;
  /** The package.json paths tracked in the checkout, relative; null when unreadable (install). */
  readonly rootPackages: ReadonlyArray<string> | null;
  /** AFT-562: the project profile's package manager; absent: pnpm. */
  readonly packageManager?: ProjectPackageManager;
  /**
   * TEST seam: the install run; defaults to the package manager's install command
   * (`PACKAGE_MANAGER_INSTALLS`, pnpm: `INSTALL_COMMAND`) with the owner's env, unsandboxed.
   */
  readonly install?: (cwd: string, command: string, env: Record<string, string>) => Effect.Effect<CheckOutcome>;
  /**
   * AFT-576: how the checkout's pinned manager runs (`resolveProjectManager`); TEST seam.
   */
  readonly resolveManager?: (root: string) => Promise<ManagerResolution>;
  /** TEST seam: the pinned version fetched before the install (`ensurePinnedManager`). */
  readonly ensureManager?: (res: ManagerResolution, root: string, ctx?: PinContext) => Promise<string | null>;
  /**
   * AFT-629: only the guards, nothing wiped, cloned or installed: the merged tree's checks all run
   * on runner machines, which install there. The same refusals as an install here (a changed
   * package-manager config or pin, a symlinked package folder, a symlink out of the tree), so a
   * card can never get its install config run on a runner either.
   */
  readonly guardOnly?: boolean;
  /** AFT-598: the project and card its messages name. */
  readonly where?: PinContext;
}

const defaultInstall = (cwd: string, command: string, env: Record<string, string>): Effect.Effect<CheckOutcome> =>
  runGroup({ cwd, command, env: childEnv({ CI: "1", ...env }), timeoutMs: MERGE_CHECK_TIMEOUT_MS });

/** pnpm's install flags (after `pnpm`; unpinned: `with current` keeps the PATH's pnpm). */
const PNPM_INSTALL_ARGS =
  "install --frozen-lockfile --prefer-offline --ignore-scripts --ignore-pnpmfile" +
  " --config.modules-dir=node_modules --config.virtual-store-dir=node_modules/.pnpm";

/**
 * AFT-576: the install command of `pm` as the board runs it: the pinned version through corepack
 * (`'<corepack>' pnpm@10.18.2 install …`), else today's command.
 */
export const resolvedInstallCommand = (res: ManagerResolution, pm: ProjectPackageManager, berry: boolean): string => {
  if (res.kind === "unpinned" || res.pin.name !== pm) return PACKAGE_MANAGER_INSTALLS[pm].command({ berry });
  const full = pm === "pnpm" ? `pnpm ${PNPM_INSTALL_ARGS}` : PACKAGE_MANAGER_INSTALLS[pm].command({ berry });
  return managerCommand(res, pm, full.slice(pm.length + 1));
};

/**
 * The merge worktree's dependencies, before the checks: every package folder's `node_modules`
 * removed (the last checks ran card code that could write there), then cloned from the checkout
 * or installed (above).
 */
/**
 * The install runs unsandboxed (here, or on a runner): only with the owner's config and pin, and
 * no symlink out of the tree. The refusal, or null when every guard passes.
 */
const installGuards = (spec: DepsSpec, pm: ProjectPackageManager): Effect.Effect<Extract<DepsOutcome, { kind: "failed" }> | null> =>
  Effect.gen(function* () {
    const { mergePath } = spec;
    const manager = PACKAGE_MANAGER_INSTALLS[pm];
    const owner = (reason: string) => ({ kind: "failed", reason, blame: "owner" }) as const;
    for (const rel of manager.configFiles) {
      if (!(yield* Effect.promise(() => sameBytes(join(spec.root, rel), join(mergePath, rel))))) return owner(configChangedReason(pm));
    }
    for (const rel of manager.configDirs) {
      if (!(yield* Effect.promise(() => sameDir(spec.root, mergePath, rel)))) return owner(configChangedReason(pm));
    }
    // Unpinned pnpm runs `with current`; a pin, and the others, run what this field names.
    // AFT-576: whenever either side pins one (a card that adds a pin to an unpinned main too: the
    // next main refresh and every worktree install would run the version it chose).
    {
      const [a, b] = yield* Effect.promise(() => Promise.all([packageManagerField(spec.root), packageManagerField(mergePath)]));
      if (a !== b) return owner(configChangedReason(pm));
    }
    if (spec.mergedSymlinks === null) return { kind: "failed", reason: PACKAGES_UNREADABLE_REASON, blame: "harness" } as const;
    for (const rel of spec.mergedSymlinks) {
      if (!(yield* Effect.promise(() => staysInside(mergePath, rel)))) return { kind: "failed", reason: SYMLINK_OUT_REASON, blame: "card" } as const;
    }
    return null;
  });

export const prepareDependencies = (spec: DepsSpec): Effect.Effect<DepsOutcome> =>
  Effect.gen(function* () {
    const { mergePath } = spec;
    const harness = (reason: string) => ({ kind: "failed", reason, blame: "harness" }) as const;
    const card = (reason: string) => ({ kind: "failed", reason, blame: "card" }) as const;
    const owner = (reason: string) => ({ kind: "failed", reason, blame: "owner" }) as const;
    const install = (reason: string) => ({ kind: "failed", reason, blame: "install" }) as const;
    // AFT-576: the checkout's pinned manager (never the merge's: a change of it is refused below).
    const res = yield* Effect.promise(() => (spec.resolveManager ?? resolveProjectManager)(spec.root));
    const pm = effectiveManager(res, spec.packageManager ?? "pnpm");
    const manager = PACKAGE_MANAGER_INSTALLS[pm];
    const isFileAt = (rel: string) => stat(join(mergePath, rel)).then((s) => s.isFile(), () => false);
    let hasLockfile = false;
    for (const lockfile of manager.lockfiles) if (yield* Effect.promise(() => isFileAt(lockfile))) hasLockfile = true;
    if (!hasLockfile) return { kind: "none" } as const;
    if (spec.mergedPackages === null) return harness(PACKAGES_UNREADABLE_REASON);
    const dirs = packageDirs(spec.mergedPackages);
    // No symlink on the way to a folder this step deletes in or writes to.
    const realMerge = yield* Effect.promise(() => realpath(mergePath).catch(() => null));
    if (realMerge !== mergePath) return harness(SYMLINKED_PACKAGE_REASON);
    for (const dir of dirs) {
      const real = yield* Effect.promise(() => realpath(join(mergePath, dir)).catch(() => null));
      if (real !== join(mergePath, dir)) return card(SYMLINKED_PACKAGE_REASON);
    }
    if (spec.guardOnly === true) {
      const refused = yield* installGuards(spec, pm);
      return refused ?? ({ kind: "guarded" } as const);
    }
    const wipe = Effect.promise(() =>
      Promise.all(dirs.map((dir) => plainRm(join(mergePath, dir, "node_modules")))),
    );
    yield* wipe;

    // The clone from the checkout: pnpm (via `.pnpm/lock.yaml`), plus npm when `node_modules/.package-lock.json`
    // is present and matches `package-lock.json` (and dependencies match main's checkout).
    const same =
      (pm === "pnpm" || pm === "npm") &&
      spec.rootPackages !== null &&
      (yield* Effect.promise(() =>
        sameDependencies({
          root: spec.root,
          mergePath,
          mergedPackages: spec.mergedPackages ?? [],
          rootPackages: spec.rootPackages ?? [],
          packageManager: pm,
        }),
      ));
    const current =
      same &&
      (yield* Effect.promise(async () => {
        if (pm === "pnpm") {
          const [lock, installed] = await Promise.all([
            readFile(join(spec.root, "pnpm-lock.yaml"), "utf8").catch(() => null),
            readFile(join(spec.root, "node_modules", ".pnpm", "lock.yaml"), "utf8").catch(() => null),
          ]);
          return lock !== null && installed !== null && installIsCurrent(lock, installed);
        }
        // npm: refuse clone if npm-shrinkwrap.json is present (takes precedence over package-lock.json);
        // otherwise verify root package-lock.json exists and matches `node_modules/.package-lock.json`.
        const [shrinkwrapStat, lockStat, hiddenStat] = await Promise.all([
          stat(join(spec.root, "npm-shrinkwrap.json")).catch(() => null),
          stat(join(spec.root, "package-lock.json")).catch(() => null),
          stat(join(spec.root, "node_modules", ".package-lock.json")).catch(() => null),
        ]);
        if (shrinkwrapStat !== null) return false;
        if (lockStat === null || hiddenStat === null || !lockStat.isFile() || !hiddenStat.isFile()) return false;
        if (hiddenStat.mtimeMs < lockStat.mtimeMs) return false;
        const [lockRaw, hiddenRaw] = await Promise.all([
          readFile(join(spec.root, "package-lock.json"), "utf8").catch(() => null),
          readFile(join(spec.root, "node_modules", ".package-lock.json"), "utf8").catch(() => null),
        ]);
        if (lockRaw === null || hiddenRaw === null) return false;
        try {
          type LockPkg = { version?: unknown; integrity?: unknown; resolved?: unknown; link?: unknown };
          const a = JSON.parse(lockRaw) as { lockfileVersion?: unknown; packages?: Record<string, LockPkg> };
          const b = JSON.parse(hiddenRaw) as { lockfileVersion?: unknown; packages?: Record<string, LockPkg> };
          if (a.lockfileVersion !== b.lockfileVersion || typeof a.packages !== "object" || typeof b.packages !== "object" || a.packages === null || b.packages === null) {
            return false;
          }
          const aKeys = Object.keys(a.packages).filter((k) => k !== "");
          const bKeys = Object.keys(b.packages).filter((k) => k !== "");
          if (aKeys.length !== bKeys.length) return false;
          for (const k of aKeys) {
            if (!Object.prototype.hasOwnProperty.call(b.packages, k)) return false;
            const ap = a.packages[k];
            const bp = b.packages[k];
            if (typeof ap !== "object" || ap === null || typeof bp !== "object" || bp === null) return false;
            if (ap.version !== bp.version || ap.integrity !== bp.integrity || ap.resolved !== bp.resolved || ap.link !== bp.link) {
              return false;
            }
          }
          return true;
        } catch {
          return false;
        }
      }));
    if (current && (yield* Effect.promise(() => isRealDir(join(spec.root, "node_modules"))))) {
      // Clone all existing workspace `node_modules` dirs concurrently (preserving `dirs` order).
      const results = yield* Effect.promise(() =>
        Promise.all(
          dirs.map(async (dir) => {
            const from = join(spec.root, dir, "node_modules");
            if (!(await isRealDir(from))) return { dir, state: "skip" as const };
            const copied = await cloneDir(from, join(mergePath, dir, "node_modules"));
            return { dir, state: copied ? ("ok" as const) : ("fail" as const) };
          }),
        ),
      );
      if (results.every((r) => r.state !== "fail")) {
        return { kind: "cloned", dirs: results.filter((r) => r.state === "ok").map((r) => r.dir) } as const;
      }
      yield* wipe; // A half clone: install instead.
    }

    const refused = yield* installGuards(spec, pm);
    if (refused !== null) return refused;
    // The pinned version: fetched once (outside the sandbox), or the mismatch named (no run).
    const notReady = yield* Effect.promise(() => (spec.ensureManager ?? ensurePinnedManager)(res, spec.root, spec.where));
    if (notReady !== null) return install(notReady);
    const berry = yield* Effect.promise(() => isFileAt(".yarnrc.yml"));
    const command = resolvedInstallCommand(res, pm, berry);
    const outcome = yield* (spec.install ?? defaultInstall)(mergePath, command, pinnedEnv(res));
    if (outcome.kind === "failed") {
      const ran = yield* Effect.promise(() => ranDescription(res, pm, spec.root));
      const reason = installFailedReason(outcome, { command, ran, wants: res.kind === "unpinned" ? null : pinSpec(res.pin) });
      return manager.outdated.test(outcome.tail) ? card(reason) : install(reason);
    }
    yield* Effect.promise(() => fixPrebuiltHelpers(mergePath));
    return { kind: "installed" } as const;
  });
