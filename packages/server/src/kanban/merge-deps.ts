import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import { type CheckOutcome, MERGE_CHECK_TIMEOUT_MS, runGroup, tailLines } from "./merge-checks.js";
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

export type DepsOutcome =
  /** No `pnpm-lock.yaml` in the merged tree: nothing to install. */
  | { readonly kind: "none" }
  | { readonly kind: "cloned"; readonly dirs: ReadonlyArray<string> }
  | { readonly kind: "installed" }
  | { readonly kind: "failed"; readonly reason: string; readonly blame: DepsBlame };

/**
 * Who a failed dependency step is on: the harness (the card waits, retried on the sync cycle), the
 * card's own change (sent back like a failed check), or the owner (failed with an attention).
 */
export type DepsBlame = "harness" | "card" | "owner";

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
  "Dependency install refused: the merge changes the pnpm config (.npmrc, pnpm-workspace.yaml or .pnpmfile.cjs); merge it by hand";
/** pnpm's code for a lockfile that does not match the package.json files. */
const OUTDATED_LOCKFILE = "ERR_PNPM_OUTDATED_LOCKFILE";
export const PACKAGES_UNREADABLE_REASON = "Dependency install failed: the merge's package.json files could not be listed";

/** The install's failure as the card's waiting reason: the command and the output's tail. */
export const installFailedReason = (outcome: Extract<CheckOutcome, { kind: "failed" }>): string => {
  const tail = tailLines(outcome.tail, INSTALL_TAIL_LINES);
  const how = outcome.timedOut ? " (timed out)" : outcome.exitCode === null ? "" : ` (exit ${outcome.exitCode})`;
  return `Dependency install failed${how}` + (tail === "" ? "" : `\n\n${tail}`);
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
}): Promise<boolean> => {
  const a = [...new Set(p.mergedPackages)].sort();
  const b = [...new Set(p.rootPackages)].sort();
  if (a.length !== b.length || a.some((x, i) => x !== b[i])) return false;
  for (const rel of [...DEPENDENCY_FILES, ...a]) {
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

const isRealDir = (path: string) =>
  lstat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );

/** `cp -Rc from to` (APFS clone; `to` must not exist, so nothing nests). */
const cloneDir = (from: string, to: string): Promise<boolean> =>
  new Promise((resolve) => {
    execFile("/bin/cp", ["-Rc", from, to], { timeout: MERGE_CHECK_TIMEOUT_MS }, (error) => resolve(error === null));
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
  /** TEST seam: the install run; defaults to `INSTALL_COMMAND` with the owner's env, unsandboxed. */
  readonly install?: (cwd: string) => Effect.Effect<CheckOutcome>;
}

const defaultInstall = (cwd: string): Effect.Effect<CheckOutcome> =>
  runGroup({ cwd, command: INSTALL_COMMAND, env: childEnv({ CI: "1" }), timeoutMs: MERGE_CHECK_TIMEOUT_MS });

/**
 * The merge worktree's dependencies, before the checks: every package folder's `node_modules`
 * removed (the last checks ran card code that could write there), then cloned from the checkout
 * or installed (above).
 */
export const prepareDependencies = (spec: DepsSpec): Effect.Effect<DepsOutcome> =>
  Effect.gen(function* () {
    const { mergePath } = spec;
    const harness = (reason: string) => ({ kind: "failed", reason, blame: "harness" }) as const;
    const card = (reason: string) => ({ kind: "failed", reason, blame: "card" }) as const;
    const owner = (reason: string) => ({ kind: "failed", reason, blame: "owner" }) as const;
    if (!(yield* Effect.promise(() => stat(join(mergePath, "pnpm-lock.yaml")).then((s) => s.isFile(), () => false)))) {
      return { kind: "none" } as const;
    }
    if (spec.mergedPackages === null) return harness(PACKAGES_UNREADABLE_REASON);
    const dirs = packageDirs(spec.mergedPackages);
    // No symlink on the way to a folder this step deletes in or writes to.
    const realMerge = yield* Effect.promise(() => realpath(mergePath).catch(() => null));
    if (realMerge !== mergePath) return harness(SYMLINKED_PACKAGE_REASON);
    for (const dir of dirs) {
      const real = yield* Effect.promise(() => realpath(join(mergePath, dir)).catch(() => null));
      if (real !== join(mergePath, dir)) return card(SYMLINKED_PACKAGE_REASON);
    }
    const wipe = Effect.promise(() =>
      Promise.all(dirs.map((dir) => plainRm(join(mergePath, dir, "node_modules")))),
    );
    yield* wipe;

    const same =
      spec.rootPackages !== null &&
      (yield* Effect.promise(() =>
        sameDependencies({ root: spec.root, mergePath, mergedPackages: spec.mergedPackages ?? [], rootPackages: spec.rootPackages ?? [] }),
      ));
    const current =
      same &&
      (yield* Effect.promise(async () => {
        const [lock, installed] = await Promise.all([
          readFile(join(spec.root, "pnpm-lock.yaml"), "utf8").catch(() => null),
          readFile(join(spec.root, "node_modules", ".pnpm", "lock.yaml"), "utf8").catch(() => null),
        ]);
        return lock !== null && installed !== null && installIsCurrent(lock, installed);
      }));
    if (current && (yield* Effect.promise(() => isRealDir(join(spec.root, "node_modules"))))) {
      const cloned: string[] = [];
      let ok = true;
      for (const dir of dirs) {
        const from = join(spec.root, dir, "node_modules");
        if (!(yield* Effect.promise(() => isRealDir(from)))) continue;
        if (!(yield* Effect.promise(() => cloneDir(from, join(mergePath, dir, "node_modules"))))) {
          ok = false;
          break;
        }
        cloned.push(dir);
      }
      if (ok) return { kind: "cloned", dirs: cloned } as const;
      yield* wipe; // A half clone: install instead.
    }

    // pnpm runs unsandboxed: only with the owner's pnpm config, and no symlink out of the tree.
    for (const rel of PNPM_CONFIG_FILES) {
      if (!(yield* Effect.promise(() => sameBytes(join(spec.root, rel), join(mergePath, rel))))) return owner(CONFIG_CHANGED_REASON);
    }
    if (spec.mergedSymlinks === null) return harness(PACKAGES_UNREADABLE_REASON);
    for (const rel of spec.mergedSymlinks) {
      if (!(yield* Effect.promise(() => staysInside(mergePath, rel)))) return card(SYMLINK_OUT_REASON);
    }
    const outcome = yield* (spec.install ?? defaultInstall)(mergePath);
    if (outcome.kind === "failed") {
      const reason = installFailedReason(outcome);
      return outcome.tail.includes(OUTDATED_LOCKFILE) ? card(reason) : harness(reason);
    }
    yield* Effect.promise(() => fixPrebuiltHelpers(mergePath));
    return { kind: "installed" } as const;
  });
