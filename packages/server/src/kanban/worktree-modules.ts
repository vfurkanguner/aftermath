import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Effect } from "effect";
import { type CheckOutcome, MERGE_CHECK_TIMEOUT_MS, runGroup, tailLines } from "./merge-checks.js";
import { fixPrebuiltHelpers, INSTALL_COMMAND, installIsCurrent, packageManagerField, PNPM_CONFIG_FILES } from "./merge-deps.js";
import type { HarnessFailure } from "./harness-write.js";
import { plainRm } from "./plain-rm.js";
import {
  ensurePinnedManager,
  type ManagerResolution,
  managerCommand,
  type PinContext,
  pinnedEnv,
  pinSpec,
  projectName,
  ranDescription,
  resolveProjectManager,
} from "./package-manager-pin.js";
import { childEnv, SUITE_HARNESS_WHERE, type SuiteOutcome } from "./test-run.js";

/*
 * 2026-12-10: card worktrees' `node_modules` kept in step with the project checkout's ("main").
 *
 * After the Editor card merged new packages, every other card's e2e build failed ("failed to
 * resolve import"): main was not re-installed after the merge, and each card worktree's mirror of
 * main's `node_modules` (made once, when the worktree was set up) never got the new entries; one
 * held a broken absolute link from a sandboxed install. Three harness steps fix that:
 *
 * 1. `refreshMainInstall`: after a merge lands on main, `pnpm install --frozen-lockfile
 *    --prefer-offline` in the checkout (under the git lock) when its install is not from its
 *    current lockfile (pnpm's `node_modules/.pnpm/lock.yaml`). Main is every mirror's source.
 * 2. `syncWorktreeModules`, before every implement, fix or test run in a card worktree:
 *    - the card did not change its dependency inputs since its base commit (lockfile, pnpm
 *      config, every workspace package.json's dependency fields): each package folder's `node_modules` is a MIRROR: a real folder whose entries are
 *      symlinks to main's resolved entries (scoped packages per entry, under a real `@scope`
 *      folder). Missing entries are added, broken or stale ones replaced, entries main no longer
 *      has dropped. Workspace packages (`@aftermath/*`: main's entry links into the checkout,
 *      outside any `node_modules`) stay LOCAL: a relative link to the worktree's own package.
 *      Dot entries other than `.bin` and `.pnpm` (`.cache`, `.vite`, the stamp) are the
 *      worktree's own and never touched, except pnpm's workspace state (`PNPM_WORKSPACE_STATE`),
 *      written from main's for the worktree.
 *    - the card changes its dependencies: the harness installs for that worktree (unsandboxed,
 *      `INSTALL_COMMAND`: no lifecycle scripts, no pnpmfile), only with main's pnpm config and no
 *      workspace folder leading out of the worktree; otherwise, or when the install fails, a
 *      harness error that says so ("this card adds dependencies; install outside the sandbox").
 *    AFT-600: the same step mid-run, when the card's agent calls `board_install_dependencies`
 *    (`pnpm add` in a mirror writes through its links into main's store and fails): the card's
 *    own install, its lockfile brought to its package.json (`CARD_TOOL_INSTALL_COMMAND`).
 *    A mirror first brings main's install up to main's lockfile (`refreshMainInstall`, AFT-566):
 *    a merge made by hand runs no post-merge install, and a mirror of a stale main lacks what it added.
 *    Cheap: a stamp (`node_modules/.aftermath-modules`) records the hash of main's lockfile and
 *    install (a mirror) or of the card's dependency inputs (its own install); unchanged, only the links are checked (a link a
 *    card's own install attempt broke is repaired), nothing is rewritten.
 * 3. `missingDependencyFailure`: an e2e build that failed on "failed to resolve import" or
 *    "Cannot find module/package" for a package that main's `node_modules` (or the card's own
 *    package.json) has is the harness's failure (no round spent), not the card's.
 */

/** The stamp in a worktree's root `node_modules` (a dot entry: never mirrored, never dropped). */
export const MODULES_STAMP = ".aftermath-modules";
/**
 * Harness 2026-12-14: pnpm's record of the workspace it last installed (`verify-deps-before-run`
 * reads it before `pnpm exec` / `pnpm run`). Its projects are absolute paths, so main's cannot be
 * linked: without one, every `pnpm exec` in a mirrored worktree took the install as stale and
 * reinstalled, through the mirror into main's read-only store ("Failed to write shim file …:
 * Operation not permitted"). A mirror gets its own copy, main's projects moved to the worktree.
 */
export const PNPM_WORKSPACE_STATE = ".pnpm-workspace-state-v1.json";
/** The dot entries a mirror links (pnpm's shims and virtual store); every other dot entry is local. */
const MIRRORED_DOT_ENTRIES: ReadonlySet<string> = new Set([".bin", ".pnpm"]);
/** The main checkout's install after a merge (the owner's own command; scripts run as when the owner installs). */
export const MAIN_INSTALL_COMMAND = "pnpm install --frozen-lockfile --prefer-offline";
export const MAIN_INSTALL_STEP = "main dependency install";

/** Where a worktree dependency failure happened (its "Harness: …" card names it). */
export const MODULES_HARNESS_WHERE = "Worktree dependencies";
export const CARD_DEPS_REASON = "This card adds dependencies; install outside the sandbox";
export const cardDepsInstallReason = (why: string): string =>
  `${CARD_DEPS_REASON} (run \`pnpm install\` in the card's worktree): ${why}`;

/**
 * AFT-600: the install `board_install_dependencies` runs for a card mid-run: the harness's own
 * install (fixed, nothing from the card in it; no scripts, no pnpmfile), but the lockfile follows
 * the card's package.json (the agent edited it by hand: `pnpm add` cannot run over the mirror).
 */
export const CARD_TOOL_INSTALL_COMMAND = INSTALL_COMMAND.replace("--frozen-lockfile", "--no-frozen-lockfile");
const CARD_TOOL_INSTALL_ARGS = CARD_TOOL_INSTALL_COMMAND.replace(/^pnpm with current /, "");

export type ModulesSync =
  /** No lockfile or no installed `node_modules` in main: nothing to mirror. */
  | { readonly kind: "none" }
  /** The stamp matched and every link resolves: nothing written. */
  | { readonly kind: "current" }
  | { readonly kind: "mirrored"; readonly added: number; readonly replaced: number; readonly removed: number }
  /** The card's own dependencies, installed for its worktree. */
  | { readonly kind: "installed" }
  /** The harness's failure (no round): the card's run does not start. */
  | { readonly kind: "failed"; readonly reason: string };

export interface ModulesSpec {
  /** The project checkout (main): the mirror's source. */
  readonly root: string;
  /** The card's worktree. */
  readonly worktree: string;
  /**
   * The card's base commit: the card "changes its dependencies" only against it (never against
   * main's working tree: an ignored `.npmrc` there, or a lockfile the card's branch has not caught
   * up with, is not the card's change). Absent: compared with main's working tree.
   */
  readonly baseSha?: string;
  /** AFT-598: the project and card a package-manager message names. */
  readonly where?: PinContext;
  /** TEST seam: the card's own install; defaults to `INSTALL_COMMAND`, unsandboxed. */
  readonly install?: (cwd: string) => Effect.Effect<CheckOutcome>;
  /** TEST seam: main's install when it is behind main's lockfile (`refreshMainInstall`'s default). */
  readonly mainInstall?: (cwd: string) => Effect.Effect<CheckOutcome>;
  /**
   * Follow-ups 5.3: runs `read` under the project's git lock (main's post-merge install and every
   * merge take it). Everything that reads main's checkout runs in it (the mirror included); the
   * card's own install, which reads nothing of main's, runs after it, so a slow install never
   * holds up the other cards' merges and starts. Absent: no lock (tests).
   */
  readonly mainLock?: <A>(read: () => Promise<A>) => Promise<A>;
  /**
   * AFT-600 (`board_install_dependencies`): the card's own install may update its lockfile to its
   * package.json (`CARD_TOOL_INSTALL_COMMAND`). Absent: frozen, as before every run.
   */
  readonly updateLockfile?: boolean;
}

// ------------------------------------------------------------------------------------- helpers

const readOrNull = (path: string) => readFile(path).catch(() => null);
const lstatOrNull = (path: string) => lstat(path).catch(() => null);
const isRealDir = async (path: string) => (await lstatOrNull(path))?.isDirectory() === true;
const isFile = (path: string) => stat(path).then((s) => s.isFile(), () => false);
const within = (root: string, path: string) => path === root || path.startsWith(`${root}/`);

const sha = (parts: ReadonlyArray<Buffer | string | null>): string => {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part === null ? "\u0001none" : part);
    hash.update("\u0000");
  }
  return hash.digest("hex");
};

/**
 * The workspace package folders of the tree at `root` (relative; "" for the root), from its
 * `pnpm-workspace.yaml` `packages:` list (`dir/*` globs and plain folders): each that holds a
 * package.json. Sorted.
 */
export const workspaceDirs = async (root: string): Promise<ReadonlyArray<string>> => {
  const yaml = await readFile(join(root, "pnpm-workspace.yaml"), "utf8").catch(() => "");
  const patterns: string[] = [];
  let inPackages = false;
  for (const line of yaml.split("\n")) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    const item = /^\s+-\s+["']?([^"'#\s]+)["']?\s*(?:#.*)?$/.exec(line);
    if (item !== null) patterns.push(item[1] ?? "");
    else if (/^\S/.test(line)) inPackages = false;
  }
  const dirs = new Set<string>([""]);
  for (const pattern of patterns) {
    if (pattern.startsWith("!") || pattern.includes("..") || isAbsolute(pattern)) continue;
    const base = pattern.replace(/\/\*$/, "");
    if (base.includes("*")) continue; // Only `dir/*` and plain folders.
    const candidates = pattern.endsWith("/*")
      ? (await readdir(join(root, base), { withFileTypes: true }).catch(() => []))
          .filter((e) => e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith("."))
          .map((e) => `${base}/${e.name}`)
      : [base];
    for (const dir of candidates) if (await isFile(join(root, dir, "package.json"))) dirs.add(dir);
  }
  return [...dirs].sort();
};

/** The package.json fields that decide what pnpm installs (a `scripts` or `version` edit does not). */
const DEPENDENCY_KEYS = [
  "name",
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "peerDependenciesMeta",
  "dependenciesMeta",
  "bundledDependencies",
  "bundleDependencies",
  "overrides",
  "resolutions",
  "pnpm",
  "packageManager",
  "workspaces",
] as const;

/** A package.json's dependency fields as stable bytes; the raw bytes when it is not a JSON object. */
const packageDependencyBytes = (bytes: Buffer | null): Buffer | null => {
  if (bytes === null) return null;
  try {
    const json: unknown = JSON.parse(bytes.toString("utf8"));
    if (typeof json !== "object" || json === null || Array.isArray(json)) return bytes;
    const record = json as Record<string, unknown>;
    return Buffer.from(JSON.stringify(DEPENDENCY_KEYS.map((key) => [key, record[key] ?? null])));
  } catch {
    return bytes;
  }
};

/** What decides a tree's `node_modules`: the lockfile, the pnpm config, every package.json's dependency fields. */
const dependencyInputs = async (root: string, dirs: ReadonlyArray<string>) =>
  Promise.all([
    ...["pnpm-lock.yaml", ...PNPM_CONFIG_FILES].map(async (rel) => [rel, await readOrNull(join(root, rel))] as const),
    ...dirs.map(
      async (dir) => [join(dir, "package.json"), packageDependencyBytes(await readOrNull(join(root, dir, "package.json")))] as const,
    ),
  ]);

const sameBytes = (a: Buffer | null, b: Buffer | null) => (a === null ? b === null : b !== null && a.equals(b));

/** A file of the (verified) commit `sha`, null when the commit has none at that path. */
const gitShow = (cwd: string, sha: string, rel: string): Promise<Buffer | null> =>
  new Promise((resolveShow) => {
    execFile(
      "git",
      ["-C", cwd, "cat-file", "blob", `${sha}:${rel}`],
      { encoding: "buffer", maxBuffer: 256 * 1024 * 1024, timeout: 30_000 },
      (error, stdout) => resolveShow(error === null ? stdout : null),
    );
  });

/** Shared bounded concurrency limiter (prevents nested `@scope` walks from multiplying active FDs past limit). */
const makeLimiter = (limit: number) => {
  let active = 0;
  const queue: Array<() => void> = [];
  const run = async <R>(fn: () => Promise<R>): Promise<R> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      queue.shift()?.();
    }
  };
  const map = <T, R>(items: ReadonlyArray<T>, fn: (item: T) => Promise<R>): Promise<R[]> =>
    Promise.all(items.map((item) => run(() => fn(item))));
  return { run, map };
};

const FS_CONCURRENCY = 32;
const GIT_SHOW_CONCURRENCY = 12;

/** `dependencyInputs` as the card's base commit has them; null when git cannot read it. */
const baseDependencyInputs = async (worktree: string, baseSha: string, dirs: ReadonlyArray<string>) => {
  const verify = await new Promise<boolean>((ok) =>
    execFile("git", ["-C", worktree, "cat-file", "-e", `${baseSha}^{commit}`], { timeout: 30_000 }, (error) => ok(error === null)),
  );
  if (!verify) return null;
  const rels = ["pnpm-lock.yaml", ...PNPM_CONFIG_FILES, ...dirs.map((dir) => join(dir, "package.json"))];
  const gitLimit = makeLimiter(GIT_SHOW_CONCURRENCY);
  return gitLimit.map(rels, async (rel) => {
    const bytes = await gitShow(worktree, baseSha, rel);
    return [rel, rel.endsWith("package.json") ? packageDependencyBytes(bytes) : bytes] as const;
  });
};

const inputsHash = (inputs: ReadonlyArray<readonly [string, Buffer | null]>) => sha(inputs.flatMap(([rel, bytes]) => [rel, bytes]));

/** Every symlink of a mirror folder (and its `@scope` folders) resolves (shared concurrency budget). */
const linksResolve = async (nm: string, limiter = makeLimiter(FS_CONCURRENCY)): Promise<boolean> => {
  const top = await limiter.run(() => readdir(nm, { withFileTypes: true }).catch(() => null));
  if (top === null) return false;
  let ok = true;
  await Promise.all(
    top.map(async (entry) => {
      if (!ok) return;
      const path = join(nm, entry.name);
      if (entry.isSymbolicLink()) {
        if (!(await limiter.run(() => stat(path).then(() => true, () => false)))) ok = false;
      } else if (entry.isDirectory() && entry.name.startsWith("@")) {
        if (!(await linksResolve(path, limiter))) ok = false;
      }
    }),
  );
  return ok;
};

/** Removes whatever is at `path` (a link is unlinked, never followed); Electron's `.asar` reading bypassed. */
const clear = plainRm;

interface Counts {
  added: number;
  replaced: number;
  removed: number;
}

/**
 * `wtPath` made to stand for main's entry `mainPath`. A workspace package (main's entry is a link
 * into the checkout, outside every `node_modules`) gets the same relative link (it resolves to the
 * worktree's own package); a worktree entry already resolving inside the worktree is kept. Any
 * other entry: a link to main's resolved path.
 */
const syncEntry = async (p: {
  readonly root: string;
  readonly worktree: string;
  readonly mainPath: string;
  readonly wtPath: string;
  readonly counts: Counts;
}): Promise<void> => {
  const { root, worktree, mainPath, wtPath, counts } = p;
  const mainStat = await lstatOrNull(mainPath);
  if (mainStat === null) return;
  const resolved = await realpath(mainPath).catch(() => null);
  const existing = await lstatOrNull(wtPath);
  const place = async (target: string) => {
    if (existing !== null) {
      await clear(wtPath);
      counts.replaced += 1;
    } else counts.added += 1;
    await symlink(target, wtPath);
  };
  if (resolved === null) {
    // Main's own entry is broken: nothing to link to; a stale copy is dropped.
    if (existing !== null) {
      await clear(wtPath);
      counts.removed += 1;
    }
    return;
  }
  const workspace =
    mainStat.isSymbolicLink() && within(root, resolved) && !relative(root, resolved).split("/").includes("node_modules");
  if (workspace) {
    if (existing !== null) {
      const local = await realpath(wtPath).catch(() => null);
      if (local !== null && within(worktree, local)) return;
    }
    const target = relative(dirname(wtPath), join(worktree, relative(root, resolved)));
    await place(target);
    return;
  }
  if (existing?.isSymbolicLink() === true && (await readlink(wtPath).catch(() => null)) === resolved) return;
  await place(resolved);
};

/** The names of a folder (empty when unreadable). */
const names = async (dir: string) => (await readdir(dir).catch(() => [] as string[])).sort();

const mirrored = (name: string) => !name.startsWith(".") || MIRRORED_DOT_ENTRIES.has(name);

/** One package folder's mirror of `mainNm` at `wtNm` (a real folder; made when missing). */
const syncMirror = async (root: string, worktree: string, mainNm: string, wtNm: string, counts: Counts) => {
  const at = await lstatOrNull(wtNm);
  if (at !== null && !at.isDirectory()) {
    // A link (to main's whole folder: its workspace links would be main's packages) or a file.
    await clear(wtNm);
    counts.replaced += 1;
  }
  await mkdir(wtNm, { recursive: true });
  const mainNames = (await names(mainNm)).filter(mirrored);
  const keep = new Set(mainNames);
  const fsLimit = makeLimiter(FS_CONCURRENCY);
  const wtExisting = await names(wtNm);
  const toRemove = wtExisting.filter((name) => mirrored(name) && !keep.has(name));
  await fsLimit.map(toRemove, async (name) => {
    await clear(join(wtNm, name));
    counts.removed += 1;
  });
  await Promise.all(
    mainNames.map(async (name) => {
      const mainPath = join(mainNm, name);
      const wtPath = join(wtNm, name);
      if (name.startsWith("@") && (await fsLimit.run(() => isRealDir(mainPath)))) {
        // A scope: a real folder with one link per package (a link to main's scope folder would
        // carry main's workspace packages, and hides what is missing).
        const scopeAt = await fsLimit.run(() => lstatOrNull(wtPath));
        if (scopeAt !== null && !scopeAt.isDirectory()) {
          await fsLimit.run(() => clear(wtPath));
          counts.replaced += 1;
        }
        await fsLimit.run(() => mkdir(wtPath, { recursive: true }));
        const subs = await fsLimit.run(() => names(mainPath));
        const subSet = new Set(subs);
        const staleSubs = (await fsLimit.run(() => names(wtPath))).filter((sub) => !subSet.has(sub));
        await fsLimit.map(staleSubs, async (sub) => {
          await clear(join(wtPath, sub));
          counts.removed += 1;
        });
        await fsLimit.map(subs, (sub) =>
          syncEntry({ root, worktree, mainPath: join(mainPath, sub), wtPath: join(wtPath, sub), counts }),
        );
        return;
      }
      await fsLimit.run(() => syncEntry({ root, worktree, mainPath, wtPath, counts }));
    }),
  );
};

interface Stamp {
  readonly mode: "mirror" | "install";
  readonly key: string;
}

const readStamp = async (worktree: string): Promise<Stamp | null> => {
  const text = await readFile(join(worktree, "node_modules", MODULES_STAMP), "utf8").catch(() => null);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as Partial<Stamp>;
    return (parsed.mode === "mirror" || parsed.mode === "install") && typeof parsed.key === "string"
      ? { mode: parsed.mode, key: parsed.key }
      : null;
  } catch {
    return null;
  }
};

/**
 * A file of the harness's own in the worktree's root `node_modules`, a folder the sandboxed agent
 * writes in (this runs unsandboxed): never written through a link. A link (or anything) at the
 * path is removed unfollowed and the file created exclusively; a `node_modules` that is no real
 * folder (a link out of the worktree) is refused.
 */
const writeOwnFile = async (worktree: string, name: string, content: string) => {
  const nm = join(worktree, "node_modules");
  await mkdir(nm, { recursive: true });
  if (!(await isRealDir(nm))) throw new Error(`${nm} is not a folder`);
  const target = join(nm, name);
  await clear(target);
  await writeFile(target, content, { flag: "wx" });
};

const writeStamp = (worktree: string, stamp: Stamp) => writeOwnFile(worktree, MODULES_STAMP, `${JSON.stringify(stamp)}\n`);

/**
 * The mirror's `PNPM_WORKSPACE_STATE`: main's, with each project path under main moved to the
 * worktree (a project the worktree lacks is left out) and validated now. Rewritten on every sync
 * (one small file). Main without one, or an unreadable one: the worktree's is removed.
 */
const writeWorkspaceState = async (root: string, worktree: string, wtDirs: ReadonlyArray<string>) => {
  const target = join(worktree, "node_modules", PNPM_WORKSPACE_STATE);
  const text = await readFile(join(root, "node_modules", PNPM_WORKSPACE_STATE), "utf8").catch(() => null);
  let state: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text === null ? null : JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) state = parsed as Record<string, unknown>;
  } catch {
    state = null;
  }
  const projects = state?.["projects"];
  if (state === null || typeof projects !== "object" || projects === null) {
    // Never through a linked `node_modules` (it would remove the link target's file).
    if (await isRealDir(join(worktree, "node_modules"))) await clear(target);
    return;
  }
  const wtSet = new Set(wtDirs);
  const moved: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(projects)) {
    if (!within(root, path)) continue;
    const rel = relative(root, path);
    if (!wtSet.has(rel)) continue;
    moved[rel === "" ? worktree : join(worktree, rel)] = value;
  }
  await writeOwnFile(
    worktree,
    PNPM_WORKSPACE_STATE,
    `${JSON.stringify({ ...state, lastValidatedTimestamp: Date.now(), projects: moved }, null, 2)}\n`,
  );
};

/**
 * AFT-576: a pnpm install in `cwd` with main's pinned pnpm (its root package.json
 * `packageManager`): `unpinned` as today when there is none (or it names another manager), else
 * `pnpm <pinnedArgs>` through corepack. A pin that cannot run fails at once with the mismatch
 * named; a failure's words name the command, what ran and what the project asks for.
 */
export const pinnedPnpmInstall = async (p: {
  readonly root: string;
  readonly cwd: string;
  readonly unpinned: string;
  readonly pinnedArgs: string;
  readonly run?: (cwd: string, command: string, env: Record<string, string>) => Effect.Effect<CheckOutcome>;
  readonly resolveManager?: (root: string) => Promise<ManagerResolution>;
  /** AFT-598: the project and card its messages name (absent: the project, from `root`). */
  readonly where?: PinContext;
}): Promise<CheckOutcome> => {
  const found = await (p.resolveManager ?? resolveProjectManager)(p.root);
  const res: ManagerResolution = found.kind !== "unpinned" && found.pin.name !== "pnpm" ? { kind: "unpinned" } : found;
  // AFT-598: a self-switching pnpm runs the version the package.json in `cwd` names. Outside the
  // sandbox, in a card's tree, that must be main's pin: a card never picks the binary the harness
  // runs (corepack is given main's pin explicitly; merge-deps refuses a changed pin likewise).
  if (res.kind === "self-switch" && p.cwd !== p.root) {
    const [main, tree] = await Promise.all([packageManagerField(p.root), packageManagerField(p.cwd)]);
    if (main !== tree) return { kind: "failed", exitCode: null, tail: PIN_CHANGED_REASON, timedOut: false };
  }
  const notReady = await ensurePinnedManager(res, p.root, p.where ?? { project: projectName(p.root) });
  if (notReady !== null) return { kind: "failed", exitCode: null, tail: notReady, timedOut: false };
  const command = res.kind === "unpinned" ? p.unpinned : managerCommand(res, "pnpm", p.pinnedArgs);
  const run =
    p.run ??
    ((cwd: string, cmd: string, env: Record<string, string>) =>
      runGroup({ cwd, command: cmd, env: childEnv({ CI: "1", ...env }), timeoutMs: MERGE_CHECK_TIMEOUT_MS }));
  const outcome = await Effect.runPromise(run(p.cwd, command, pinnedEnv(res)));
  if (outcome.kind === "passed") return outcome;
  const ran = await ranDescription(res, "pnpm", p.root);
  const wants = res.kind === "unpinned" ? "no version (no packageManager field)" : pinSpec(res.pin);
  return { ...outcome, tail: `${outcome.tail.replace(/\n+$/, "")}\n\nCommand: ${command}\nThe board ran: ${ran}\nThe project asks for: ${wants}` };
};

/** AFT-598: why a card's tree that changes the package manager pin is not installed by the harness. */
export const PIN_CHANGED_REASON =
  "the card changes package.json's packageManager (or devEngines.packageManager): the harness installs only with main's pinned pnpm";

/** pnpm's flags for the harness's own install (`INSTALL_COMMAND` without `pnpm with current`). */
const PINNED_INSTALL_ARGS = INSTALL_COMMAND.replace(/^pnpm with current /, "");

const defaultInstall = (root: string, where?: PinContext, updateLockfile = false) => (cwd: string): Effect.Effect<CheckOutcome> =>
  Effect.promise(() =>
    pinnedPnpmInstall({
      root,
      cwd,
      ...(updateLockfile
        ? { unpinned: CARD_TOOL_INSTALL_COMMAND, pinnedArgs: CARD_TOOL_INSTALL_ARGS }
        : { unpinned: INSTALL_COMMAND, pinnedArgs: PINNED_INSTALL_ARGS }),
      ...(where === undefined ? {} : { where }),
    }),
  );

const failedTail = (outcome: Extract<CheckOutcome, { kind: "failed" }>) => {
  const how = outcome.timedOut ? "timed out" : outcome.exitCode === null ? "failed" : `exit ${outcome.exitCode}`;
  const tail = tailLines(outcome.tail, 14);
  return tail === "" ? `pnpm install ${how}` : `pnpm install ${how}\n\n${tail}`;
};

// ------------------------------------------------------------------------------------- 2. sync

/**
 * Before a run in a card worktree: its `node_modules` made to match main's (a mirror), or the
 * card's own dependencies installed (above). Never fails: a problem is `{ kind: "failed" }`.
 */
export const syncWorktreeModules = (spec: ModulesSpec): Effect.Effect<ModulesSync> =>
  Effect.promise(async (): Promise<ModulesSync> => {
    const step = await (spec.mainLock ?? ((read) => read()))(() => prepareModules(spec));
    if (step.kind !== "install") return step;
    // Out of the lock: only the worktree is written. A mirror's links lead into main's store:
    // never installed over (pnpm would write through them).
    for (const dir of step.wtDirs) await clear(join(step.worktree, dir, "node_modules"));
    const outcome = await Effect.runPromise((spec.install ?? defaultInstall(spec.root, spec.where, spec.updateLockfile === true))(step.worktree));
    if (outcome.kind === "failed") return { kind: "failed", reason: cardDepsInstallReason(failedTail(outcome)) };
    // The repo's postinstall did not run (no lifecycle scripts): its one needed step, done here.
    await fixPrebuiltHelpers(step.worktree);
    // The key of the inputs as installed: an install that updated the lockfile changed them.
    const key = spec.updateLockfile === true ? inputsHash(await dependencyInputs(step.worktree, step.wtDirs)) : step.key;
    await writeStamp(step.worktree, { mode: "install", key });
    return { kind: "installed" };
  }).pipe(
    Effect.catchCause(() =>
      Effect.succeed<ModulesSync>({ kind: "failed", reason: "The harness could not sync the worktree's node_modules with main's" }),
    ),
  );

/** What `syncWorktreeModules` does under main's lock: the mirror, done; or the card's own install, to run after. */
const prepareModules = async (
  spec: ModulesSpec,
): Promise<ModulesSync | { readonly kind: "install"; readonly worktree: string; readonly wtDirs: readonly string[]; readonly key: string }> => {
  const root = await realpath(spec.root).catch(() => null);
  const worktree = await realpath(spec.worktree).catch(() => null);
  if (root === null || worktree === null) return { kind: "none" };
  const mainLock = await readOrNull(join(root, "pnpm-lock.yaml"));
  if (mainLock === null || !(await isRealDir(join(root, "node_modules")))) return { kind: "none" };
  const [mainDirs, wtDirs] = await Promise.all([workspaceDirs(root), workspaceDirs(worktree)]);
  // No symlink on the way to a folder this step writes in (a card could point one elsewhere).
  for (const dir of wtDirs) {
    if ((await realpath(join(worktree, dir)).catch(() => null)) !== join(worktree, dir)) {
      return { kind: "failed", reason: `${CARD_DEPS_REASON}: the workspace folder ${dir} is a symlink` };
    }
  }
  const wtInputs = await dependencyInputs(worktree, wtDirs);
  // What the card itself changed: its inputs against its base commit's (or main's, no base).
  const baseInputs =
    spec.baseSha === undefined
      ? await dependencyInputs(root, wtDirs)
      : await baseDependencyInputs(worktree, spec.baseSha, wtDirs);
  if (baseInputs === null) return { kind: "failed", reason: "The harness could not read the card's base commit to compare its dependencies" };
  const changed = wtInputs.filter(([rel, bytes], i) => !sameBytes(bytes, baseInputs[i]?.[1] ?? null)).map(([rel]) => rel);
  const stamp = await readStamp(worktree);

  if (changed.length === 0) {
    // The card's dependencies are main's (its lockfile may lag behind: main's install is the source).
    // AFT-566: main's install brought up to its lockfile first. A merge made by hand (not through
    // the merge queue, so no `refreshMainInstall`) left main's node_modules without the packages
    // it added, and every card's mirror copied that stale install. Under main's lock, as after a merge.
    // Only a pnpm install that is behind (pnpm's record of it differs): a `node_modules` with no
    // such record (not pnpm's, or hand-made) is mirrored as it is, never installed over per run.
    const record = await readFile(join(root, "node_modules", ".pnpm", "lock.yaml"), "utf8").catch(() => null);
    if (record !== null && !installIsCurrent(mainLock.toString("utf8"), record)) {
      const refreshed = await Effect.runPromise(
        refreshMainInstall({
          root,
          context: "before-run",
          ...(spec.mainInstall === undefined ? {} : { install: spec.mainInstall }),
        }),
      );
      if (refreshed.kind === "failed") return { kind: "failed", reason: refreshed.reason };
    }
    const installed = await readOrNull(join(root, "node_modules", ".pnpm", "lock.yaml"));
    const key = sha([mainLock, installed]);
    const nms = mainDirs.filter((d) => d === "" || wtDirs.includes(d));
    // A root `node_modules` that is a link (not the mirror's real folder) is mirrored again.
    if (stamp?.mode === "mirror" && stamp.key === key && (await isRealDir(join(worktree, "node_modules")))) {
      let whole = true;
      for (const dir of nms) {
        if (!(await isRealDir(join(root, dir, "node_modules")))) continue;
        if (!(await linksResolve(join(worktree, dir, "node_modules")))) {
          whole = false;
          break;
        }
      }
      if (whole) {
        await writeWorkspaceState(root, worktree, wtDirs);
        return { kind: "current" };
      }
    }
    const counts: Counts = { added: 0, replaced: 0, removed: 0 };
    for (const dir of nms) {
      const mainNm = join(root, dir, "node_modules");
      if (!(await isRealDir(mainNm))) continue;
      await syncMirror(root, worktree, mainNm, join(worktree, dir, "node_modules"), counts);
    }
    await writeWorkspaceState(root, worktree, wtDirs);
    await writeStamp(worktree, { mode: "mirror", key });
    return { kind: "mirrored", ...counts };
  }

  // The card's own dependencies.
  const key = inputsHash(wtInputs);
  if (stamp?.mode === "install" && stamp.key === key) {
    // An install from before the harness fixed the helpers keeps its stamp: fixed here (cheap, idempotent).
    await fixPrebuiltHelpers(worktree);
    return { kind: "current" };
  }
  // pnpm runs unsandboxed: never with a config the card changed, and only with main's.
  for (const rel of PNPM_CONFIG_FILES) {
    if (changed.includes(rel)) return { kind: "failed", reason: cardDepsInstallReason(`the card changes ${rel}`) };
    const [a, b] = await Promise.all([readOrNull(join(root, rel)), readOrNull(join(worktree, rel))]);
    // Main's own untracked config (an ignored `.npmrc` with a token) is absent from the worktree: fine.
    if (b !== null && !sameBytes(a, b)) return { kind: "failed", reason: cardDepsInstallReason(`${rel} differs from main's`) };
  }
  // AFT-600 review: and never on a local spec leading out of the worktree (pnpm would copy what
  // the sandbox denies the agent, `file:~/.ssh`, into the worktree's node_modules).
  const outside = await localSpecOutside(worktree, wtDirs);
  if (outside !== null) return { kind: "failed", reason: cardDepsInstallReason(outside) };
  return { kind: "install", worktree, wtDirs, key };
};

// ------------------------------------------------------------------------------- local specs

/** The package.json fields whose values pnpm resolves (strings, or nested objects of strings). */
const SPEC_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions"] as const;

/** A dependency spec's local path (relative to its package folder or absolute), "" for a refused form, null for no path. */
export const localSpecPath = (spec: string): string | null => {
  const s = spec.trim();
  if (/^git\+file:/i.test(s)) return ""; // A local git repo: anywhere on disk, never checked.
  const proto = /^(file|link|portal):(.*)$/i.exec(s);
  if (proto !== null) {
    const rest = proto[2] ?? "";
    if (rest.trimStart().startsWith("~")) return ""; // `file:~/.ssh`: pnpm expands the home folder.
    return rest.startsWith("//") ? rest.replace(/^\/\/(localhost)?/, "") : rest;
  }
  if (s.startsWith("~")) return ""; // A home path: never resolved here.
  if (s.startsWith("/") || s.startsWith("./") || s.startsWith("../") || s === "." || s === "..") return s;
  if (!s.includes("://") && /\.(tgz|tar\.gz|tar)$/i.test(s)) return s; // A tarball file.
  return null;
};

/** `path`'s real location: its realpath, or (missing) its nearest existing ancestor's plus the rest. */
const realOrNearest = async (path: string): Promise<string> => {
  const real = await realpath(path).catch(() => null);
  if (real !== null) return real;
  const parent = dirname(path);
  if (parent === path) return path;
  return join(await realOrNearest(parent), relative(parent, path));
};

/** Why `spec` (from a file in `from`, inside the real `worktree`) leads outside it, or null. */
const specOutside = async (worktree: string, from: string, spec: string, where: string): Promise<string | null> => {
  const path = localSpecPath(spec);
  if (path === null) return null;
  const refused = `${where} names ${JSON.stringify(spec)}, a local path the harness does not install`;
  if (path === "") return refused;
  const target = await realOrNearest(resolve(from, path));
  return within(worktree, target) ? null : `${where} names ${JSON.stringify(spec)}, which leads outside the card's worktree`;
};

const specStrings = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") out.push(value);
  else if (typeof value === "object" && value !== null) for (const v of Object.values(value)) specStrings(v, out);
  return out;
};

/**
 * AFT-600 review: the first local dependency spec of the worktree (every package.json's dependency
 * fields, pnpm's overrides and patches, and the lockfile's importers and packages) that leads out
 * of `worktree` (a real path), as the reason; null when none does. The harness's unsandboxed pnpm
 * would otherwise copy or link whatever it names (a file the sandbox denies) into node_modules.
 */
export const localSpecOutside = async (worktree: string, dirs: ReadonlyArray<string>): Promise<string | null> => {
  for (const dir of dirs) {
    const rel = join(dir, "package.json");
    const text = await readFile(join(worktree, rel), "utf8").catch(() => null);
    if (text === null) continue;
    let json: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      json = parsed as Record<string, unknown>;
    } catch {
      continue; // pnpm refuses an unreadable package.json itself.
    }
    const pnpm = typeof json["pnpm"] === "object" && json["pnpm"] !== null ? (json["pnpm"] as Record<string, unknown>) : {};
    const specs = [
      ...SPEC_FIELDS.flatMap((f) => specStrings(json[f])),
      ...specStrings(pnpm["overrides"]),
    ];
    for (const spec of specs) {
      const why = await specOutside(worktree, join(worktree, dir), spec, rel);
      if (why !== null) return why;
    }
    // Patch files are paths themselves.
    for (const patch of specStrings(pnpm["patchedDependencies"])) {
      const target = await realOrNearest(resolve(worktree, dir, patch));
      if (!within(worktree, target)) return `${rel} patches with ${JSON.stringify(patch)}, which leads outside the card's worktree`;
    }
  }
  return lockfileSpecOutside(worktree, dirs);
};

/** A remote location (pnpm fetches it over the network): a URL scheme other than file:, or scp-style `git@host:`. */
const REMOTE = /^(?:(?:https?|git\+https?|git\+ssh|ssh|git):\/\/|[\w.-]+@[\w.-]+:|(?:github|gitlab|bitbucket):)/i;

/**
 * Why a lockfile resolution value leads out of the worktree, or null: a `directory`, or a
 * `tarball` that is no remote URL, whose real location (from the lockfile's folder) is outside it;
 * a git `repo` that is no remote URL (a local repository: anywhere on disk).
 */
const resolutionOutside = async (worktree: string, base: string, rel: string, key: string, value: string): Promise<string | null> => {
  const named = `${rel} resolves to ${key} ${JSON.stringify(value)}`;
  if (key === "repo") return REMOTE.test(value) ? null : `${named}, a local repository the harness does not install`;
  if ((key === "tarball" || key === "url") && REMOTE.test(value)) return null;
  const path = value.replace(/^file:(\/\/(localhost)?)?/i, "");
  if (path.startsWith("~")) return `${named}, a home path the harness does not install`;
  const target = await realOrNearest(resolve(base, path));
  return within(worktree, target) ? null : `${named}, which leads outside the card's worktree`;
};

/**
 * The lockfile's local specs: under `importers:` relative to their importer's folder, elsewhere
 * (`packages:`, `snapshots:`) relative to the lockfile's.
 */
export const lockfileSpecOutside = async (worktree: string, dirs: ReadonlyArray<string> = [""]): Promise<string | null> => {
  // Each package folder's own lockfile too (a config without a shared workspace lockfile).
  for (const dir of dirs) {
    const rel = join(dir, "pnpm-lock.yaml");
    const text = await readFile(join(worktree, rel), "utf8").catch(() => null);
    if (text === null) continue;
    const why = await oneLockfileOutside(worktree, join(worktree, dir), rel, text);
    if (why !== null) return why;
  }
  return null;
};

/** The harness reads only the plain YAML pnpm writes; anything else is refused, never guessed at. */
export const LOCKFILE_FORM_REASON = "is not in the plain form pnpm writes";
const lockfileFormReason = (rel: string, line: number, what: string): string =>
  `${rel} ${LOCKFILE_FORM_REASON} (line ${line}: ${what}); regenerate it with pnpm install`;

/** A plain scalar pnpm writes: no YAML indicator first, no `: ` or ` #` inside, no quote or escape. */
const PLAIN = /^[^\s&*!|>%@?{}[\],#'"`-]\S*(?: +\S+)*$|^-\S+$/;
/** A single-quoted scalar with no `''` escape inside. */
const SINGLE = /^'(?:[^']|'')*'$/;
/** A block key: plain (colons allowed when no space follows, `secret@file:inside`) or single-quoted. */
const KEY = /^(?:'[^']*'|[^\s&*!|>%@?{}[\],#'"`-][^\s'"]*?|-[^\s'"]+?)$/;

const unquote = (s: string): string => (s.startsWith("'") ? s.slice(1, -1).replace(/''/g, "'") : s);

/** A scalar's value, or null when it is not one pnpm writes. */
const scalarOf = (raw: string): string | null => {
  const s = raw.trim();
  if (s === "") return null;
  if (SINGLE.test(s)) return unquote(s);
  if (!PLAIN.test(s) || s.includes(": ") || s.includes(" #") || s.endsWith(":")) return null;
  return s;
};

/**
 * A block value (after `key: `): a scalar, or a one-level flow mapping or sequence of scalars on
 * this line, as `[key, value]` pairs (a sequence's items have the key ""); null when not that form.
 */
const valuePairs = (raw: string): Array<readonly [string, string]> | null => {
  const v = raw.trim();
  if (v.startsWith("{") || v.startsWith("[")) {
    const map = v.startsWith("{");
    if (!v.endsWith(map ? "}" : "]")) return null;
    const inner = v.slice(1, -1).trim();
    if (/[{}[\]]/.test(inner)) return null; // One level only.
    if (inner === "") return [];
    const out: Array<readonly [string, string]> = [];
    // No quote holds a comma (a single-quoted scalar has no `'` inside, checked below).
    for (const part of inner.split(",")) {
      if (!map) {
        const item = scalarOf(part);
        if (item === null) return null;
        out.push(["", item]);
        continue;
      }
      const at = part.indexOf(": ");
      if (at < 0) return null;
      const k = part.slice(0, at).trim();
      const item = scalarOf(part.slice(at + 2));
      if (!KEY.test(k) || item === null) return null;
      out.push([unquote(k), item]);
    }
    return out;
  }
  const item = scalarOf(v);
  return item === null ? null : [["", item]];
};

/**
 * AFT-600 reviews 2 and 3: one lockfile's local specs and resolutions. pnpm reads YAML, and YAML
 * spells one value many ways (`"\x2e\x2e/secret"`, a quoted key, a folded or block scalar, an
 * alias, a value with a space), so a scan of its lines could be fooled; this reads the lockfile
 * only in the plain form pnpm itself writes (one key or `- item` per line, single-quoted or plain
 * scalars, one-level flow maps and lists; no double quotes, escapes, tags, anchors, aliases, block
 * or multi-line scalars, directives) and refuses anything else. Within that form every value is
 * literal, and each one is checked: a `directory`, a non-URL `tarball` or a non-remote `repo`
 * resolution (from the lockfile's folder), and every `file:`/`link:`/`portal:` value (under
 * `importers:` from its importer's folder).
 */
const oneLockfileOutside = async (worktree: string, base: string, rel: string, text: string): Promise<string | null> => {
  let section = "";
  let importer = "";
  // AFT-600 review 5: the reader's lines must be the parser's. js-yaml breaks lines at `\r` as at
  // `\n`, so a lone CR (in a comment, or a skipped deprecation block) hid a real line from this
  // reader. Before any line is read or skipped: CR only right before LF, no other control
  // character (a tab is refused per line below), and none of the Unicode line or paragraph breaks.
  const stray = /\r(?!\n)|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/.exec(text);
  if (stray !== null) {
    const line = text.slice(0, stray.index).split("\n").length;
    const what = stray[0] === "\r" ? "a carriage return not followed by a line feed" : "a control or line-separator character";
    return lockfileFormReason(rel, line, what);
  }
  const lines = text.split("\n");
  /**
   * AFT-600 review 4: YAML folds a more-indented line into the plain scalar above it, `- ` lines
   * included (`directory: inside` / `  - /../../secret` is "inside - /../../secret"). After a line
   * that completes a value, no line may be indented past that value's key (or list dash) column:
   * this, kept across blank and comment lines, is what makes every value one line.
   */
  let limit: number | null = null;
  /** The keys still open for nested content (`key:` with nothing after), by key column. */
  const open: Array<{ readonly col: number; readonly key: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").replace(/\r$/, "").replace(/ +$/, "");
    const n = i + 1;
    if (line === "---") {
      limit = null;
      open.length = 0;
      continue;
    }
    if (line === "" || /^ *#/.test(line)) continue;
    if (line.includes("\t")) return lockfileFormReason(rel, n, "a tab");
    // Inside a single-quoted scalar every character is literal (`''` aside): a deprecation
    // message may quote a name. Outside one, a double quote starts an escaping scalar.
    const unquoted = line.replace(/'(?:[^']|'')*'/g, "''");
    if (unquoted.includes('"') || unquoted.includes("\\")) return lockfileFormReason(rel, n, "a double quote or a backslash");
    const m = /^( *)(- +)?(.*)$/.exec(line);
    const indent = m?.[1]?.length ?? 0;
    const body = m?.[3] ?? "";
    if (limit !== null && indent > limit) return lockfileFormReason(rel, n, "a value continued over lines");
    const isItem = m?.[2] !== undefined;
    // The open keys this line is not nested in: a key ends at a line at or left of its column; a
    // list may sit at its key's own column (`cpu:` / `- x64`), so an item ends only one further left.
    while (open.length > 0 && (isItem ? (open.at(-1)?.col ?? 0) > indent : (open.at(-1)?.col ?? 0) >= indent)) open.pop();
    const parentKey = open.at(-1)?.key ?? "";
    const keyCol = indent + (m?.[2]?.length ?? 0);
    // `key:` or `key: value` (the key never holds `: `), or a sequence item's bare value.
    const at = body.search(/:(?: |$)/);
    let pairs: Array<readonly [string, string]>;
    let key = "";
    if (at >= 0 && !body.startsWith("{") && !body.startsWith("[")) {
      key = body.slice(0, at);
      if (!KEY.test(key)) return lockfileFormReason(rel, n, "a key pnpm does not write");
      key = unquote(key);
      const rest = body.slice(at + 1).trim();
      if (key === "deprecated" && /^[|>][+-]?$/.test(rest)) {
        // pnpm writes a multi-line deprecation message as a block scalar: free text, never a
        // path pnpm reads. Its lines (more indented, or blank) are skipped; nowhere else.
        const own = indent + (m?.[2]?.length ?? 0);
        while (i + 1 < lines.length) {
          const next = (lines[i + 1] ?? "").replace(/\r$/, "");
          if (next.trim() !== "" && (/^ */.exec(next)?.[0].length ?? 0) <= own) break;
          i += 1;
        }
        limit = null;
        continue;
      }
      if (rest === "") {
        pairs = [];
        open.push({ col: keyCol, key });
        limit = null;
      } else {
        const vp = valuePairs(rest);
        if (vp === null) return lockfileFormReason(rel, n, "a value pnpm does not write");
        pairs = vp.map(([k, v]) => [k === "" ? key : k, v] as const);
        limit = keyCol;
      }
    } else if (isItem) {
      const vp = valuePairs(body);
      if (vp === null) return lockfileFormReason(rel, n, "a list item pnpm does not write");
      // An item of `directory:` (a list) is checked as the key it sits under.
      pairs = vp.map(([k, v]) => [k === "" ? parentKey : k, v] as const);
      limit = indent;
    } else {
      // A plain scalar continued from the line above (YAML folds it in): never pnpm's.
      return lockfileFormReason(rel, n, "a value continued over lines");
    }
    if (indent === 0 && m?.[2] === undefined) {
      section = key;
      importer = "";
    } else if (section === "importers" && indent === 2 && m?.[2] === undefined && pairs.length === 0) {
      importer = key === "." ? "" : key;
    }
    const from = section === "importers" ? join(base, importer) : base;
    for (const [k, v] of pairs) {
      if (/^git\+file:/i.test(v)) return `${rel} names a git+file: repository, a local path the harness does not install`;
      if (k === "directory" || k === "tarball" || k === "url" || k === "repo") {
        const why = await resolutionOutside(worktree, base, rel, k, v);
        if (why !== null) return why;
      }
      for (const tok of v.matchAll(/(?<![\w-])(?:file|link|portal):(\S+)/gi)) {
        const why = await specOutside(worktree, from, `file:${tok[1] ?? ""}`, rel);
        if (why !== null) return why;
      }
    }
    // A key holding a spec (`secret@file:../x:` under packages) is checked as written.
    for (const tok of key.matchAll(/(?<![\w-])(?:file|link|portal):(\S+)/gi)) {
      const why = await specOutside(worktree, from, `file:${tok[1] ?? ""}`, rel);
      if (why !== null) return why;
    }
  }
  return null;
};

// ------------------------------------------------------------------------------------- 1. main

export type MainInstall =
  | { readonly kind: "none" }
  | { readonly kind: "current" }
  | { readonly kind: "installed" }
  | { readonly kind: "failed"; readonly reason: string };

/**
 * AFT-567: remembers a failed main install per checkout and `(lockfile, installed-record)` hash so
 * queued card starts fail fast instead of repeating a failing `pnpm install` under the git lock
 * until main's lockfile or install changes.
 */
const failedMainInstalls = new Map<string, { readonly key: string; readonly tail: string }>();
const FAILED_MAIN_INSTALLS_MAX = 64;

/** TEST seam: forgets cached failed main installs. */
export const clearFailedMainInstallCache = () => failedMainInstalls.clear();

const formatMainInstallFailure = (context: "after-merge" | "before-run", tail: string): string =>
  context === "before-run"
    ? `The main checkout's install is behind its lockfile and \`pnpm install\` failed before this card's run (run \`pnpm install\` in the main checkout to fix it): ${tail}`
    : `The main checkout's dependency install failed after the merge: ${tail}`;

/**
 * After a merge landed on main or before a card run starts (called under the git lock): the
 * checkout's install brought up to its lockfile when pnpm's record of the last install differs.
 * No lockfile: nothing to do.
 */
export const refreshMainInstall = (p: {
  readonly root: string;
  /** AFT-567: caller context so the error copy never claims a merge happened on a before-run check. */
  readonly context?: "after-merge" | "before-run";
  /** TEST seam: defaults to `MAIN_INSTALL_COMMAND` with the owner's env. */
  readonly install?: (cwd: string) => Effect.Effect<CheckOutcome>;
  /** TEST seams (AFT-576): the pinned manager's resolution and the command's run. */
  readonly resolveManager?: (root: string) => Promise<ManagerResolution>;
  readonly run?: (cwd: string, command: string, env: Record<string, string>) => Effect.Effect<CheckOutcome>;
}): Effect.Effect<MainInstall> =>
  Effect.gen(function* () {
    const context = p.context ?? "after-merge";
    const [lock, installed] = yield* Effect.promise(() =>
      Promise.all([
        readFile(join(p.root, "pnpm-lock.yaml"), "utf8").catch(() => null),
        readFile(join(p.root, "node_modules", ".pnpm", "lock.yaml"), "utf8").catch(() => null),
      ]),
    );
    // Never installed (no `node_modules`): not the harness's to start; main only STAYS installed.
    if (lock === null || !(yield* Effect.promise(() => isRealDir(join(p.root, "node_modules"))))) return { kind: "none" } as const;
    if (installed !== null && installIsCurrent(lock, installed)) {
      failedMainInstalls.delete(p.root);
      return { kind: "current" } as const;
    }
    const pairKey = sha([Buffer.from(lock), installed === null ? null : Buffer.from(installed)]);
    const cached = failedMainInstalls.get(p.root);
    if (cached !== undefined && cached.key === pairKey) {
      return { kind: "failed", reason: formatMainInstallFailure(context, cached.tail) } as const;
    }
    const run =
      p.install ??
      ((cwd: string) =>
        Effect.promise(() =>
          pinnedPnpmInstall({
            root: cwd,
            cwd,
            unpinned: MAIN_INSTALL_COMMAND,
            pinnedArgs: MAIN_INSTALL_COMMAND.replace(/^pnpm /, ""),
            ...(p.resolveManager === undefined ? {} : { resolveManager: p.resolveManager }),
            ...(p.run === undefined ? {} : { run: p.run }),
          }),
        ));
    const outcome = yield* run(p.root);
    if (outcome.kind === "failed") {
      const tail = failedTail(outcome);
      if (failedMainInstalls.size >= FAILED_MAIN_INSTALLS_MAX) {
        const oldest = failedMainInstalls.keys().next();
        if (oldest.done !== true) failedMainInstalls.delete(oldest.value);
      }
      failedMainInstalls.set(p.root, { key: pairKey, tail });
      return { kind: "failed", reason: formatMainInstallFailure(context, tail) } as const;
    }
    failedMainInstalls.delete(p.root);
    return { kind: "installed" } as const;
  });

// ------------------------------------------------------------------------------------- 3. class

// Vite: `Failed to resolve import "x" from "src/a.ts"`; Rolldown: `Could not resolve 'x'`; Node:
// `Cannot find module 'x'`, `Cannot find package 'x'`; TypeScript: `Cannot find module 'x' or its`.
const MISSING_IMPORT = [
  /\bfailed to resolve import\s+["'`]([^"'`\s]+)["'`]/i,
  /\bcould not resolve\s+["'`]([^"'`\s]+)["'`]/i,
  /\bcannot find (?:module|package)\s+["'`]([^"'`\s]+)["'`]/i,
];

/** The package an import specifier names (`@a/b/c` → `@a/b`, `x/y` → `x`); null for a relative or absolute path or a builtin. */
export const packageOf = (specifier: string): string | null => {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || /^[a-z]:/i.test(specifier)) return null;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null) : (parts[0] ?? null);
  return name === null || name === "" || /[\s\\]/.test(name) ? null : name;
};

/** The packages a build's output says it could not find, in order, de-duplicated. */
export const missingPackages = (tail: string): ReadonlyArray<string> => {
  const found = new Set<string>();
  for (const line of tail.split("\n")) {
    for (const pattern of MISSING_IMPORT) {
      const m = pattern.exec(line);
      const name = m === null ? null : packageOf(m[1] ?? "");
      if (name !== null) found.add(name);
    }
  }
  return [...found];
};

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

/** Whether the package.json in `dir` declares `name`. */
const declares = async (root: string, dir: string, name: string) => {
  const text = await readFile(join(root, dir, "package.json"), "utf8").catch(() => null);
  if (text === null) return false;
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    return DEP_FIELDS.some((f) => typeof json[f] === "object" && json[f] !== null && name in (json[f] as object));
  } catch {
    return false; // An unreadable package.json declares nothing.
  }
};

/** Whether anything (even a dangling link) is at `path`; a dangling link counts as missing. */
const resolves = (path: string) => stat(path).then(() => true, () => false);

/**
 * A suite that could not run because an import was not found, where the worktree's own install is
 * what is short: in some workspace folder, main's `node_modules` has the package (or the card's
 * package.json there declares it) while the worktree's `node_modules` in that same folder lacks
 * it (or holds a broken link). The harness's failure; the detail names the package. Null when the
 * output says nothing of the kind, or the package is where it should be (the import is the card's
 * bug: a package used from a folder that does not depend on it).
 */
export const missingDependencyFailure = (p: {
  readonly tail: string;
  readonly root: string;
  readonly worktree: string;
}): Effect.Effect<string | null> =>
  Effect.promise(async () => {
    const missing = missingPackages(p.tail);
    if (missing.length === 0) return null;
    const [mainDirs, wtDirs] = await Promise.all([workspaceDirs(p.root), workspaceDirs(p.worktree)]);
    for (const name of missing) {
      for (const dir of wtDirs) {
        if (await resolves(resolve(p.worktree, dir, "node_modules", name))) continue;
        if (mainDirs.includes(dir) && (await lstatOrNull(resolve(p.root, dir, "node_modules", name))) !== null) {
          return `the worktree's node_modules lacks ${name} (main's has it)`;
        }
        if (await declares(p.worktree, dir, name)) {
          return `the worktree's node_modules lacks ${name} (the card's package.json declares it)`;
        }
      }
    }
    return null;
  }).pipe(Effect.catchCause(() => Effect.succeed(null)));

// ------------------------------------------------------------------------------------- tool

/** AFT-600: `board_install_dependencies` refusals. */
export const DEPS_NOT_A_CARD_RUN = "Only a card's own run (implement, fix or test) installs its dependencies: this turn is none.";
export const DEPS_REVIEW_RUN = "A review installs nothing: it reviews the change as it is.";
export const DEPS_NO_WORKTREE = "This card has no worktree yet.";
export const DEPS_BUSY = "An install for this card is already running: wait for it to answer.";

/** What `board_install_dependencies` answers for a sync the engine ran for the card. */
export const depsToolAnswer = (sync: ModulesSync): { readonly result: ModulesSync["kind"]; readonly note: string } => {
  switch (sync.kind) {
    case "none":
      return {
        result: "none",
        note: "The project's checkout has no pnpm lockfile or no installed node_modules: the harness installs nothing for it. Install as the project's own docs say.",
      };
    case "current":
    case "mirrored":
      return {
        result: sync.kind,
        note: "No dependency change against the card's base, or its install is already current: node_modules matches its package.json files. Edit a package.json (dependencies, devDependencies, …) first, then call this again.",
      };
    case "installed":
      return {
        result: "installed",
        note: "The card's dependencies are installed in its worktree (outside the sandbox, no lifecycle scripts) and pnpm-lock.yaml follows its package.json files: run the tests now, and commit package.json and pnpm-lock.yaml with your change. After the card merges, the project's checkout is installed again for the next cards.",
      };
    case "failed":
      return { result: "failed", note: sync.reason };
  }
};

// ------------------------------------------------------------------------------------- engine

/** The harness failure a failed `syncWorktreeModules` writes on the card (no round), or null. */
export const modulesHarnessFailure = (sync: ModulesSync): HarnessFailure | null =>
  sync.kind === "failed"
    ? { origin: "harness", where: MODULES_HARNESS_WHERE, reason: "deps-install", detail: sync.reason, retried: false }
    : null;

/** A suite error marked as the harness's when its output named a dependency the worktree lacks. */
export const markMissingDeps = (outcome: SuiteOutcome, detail: string | null): SuiteOutcome =>
  outcome.kind === "error" && detail !== null ? { kind: "error", message: outcome.message, harness: detail } : outcome;

/** The harness failure a suite outcome marked by `markMissingDeps` writes (no round), or null. */
/** AFT-628: a runner job's harness detail starts so (`outcomeOfAnswer`: `runner <stage>`). */
export const RUNNER_HARNESS_PREFIX = "runner ";

export const suiteHarnessFailure = (outcome: SuiteOutcome): HarnessFailure | null =>
  outcome.kind === "error" && outcome.harness !== undefined
    ? {
        origin: "harness",
        where: SUITE_HARNESS_WHERE,
        // AFT-628: a runner's refusal (`runner <stage>`) is the runner's, not an install's.
        reason: outcome.harness.startsWith(RUNNER_HARNESS_PREFIX) ? "runner" : "deps-install",
        detail: outcome.harness.startsWith(RUNNER_HARNESS_PREFIX) ? outcome.message : `${outcome.message} (${outcome.harness})`,
        retried: false,
      }
    : null;
