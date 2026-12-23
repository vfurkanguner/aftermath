import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
  RUNNER_FILE_MAX_BYTES,
  RUNNER_FILES_MAX,
  type RunnerFile,
  type RunnerStage,
  type RunnerSuiteAnswer,
  type RunnerSuiteJob,
  type ProjectPackageManager,
  type SandboxPolicy,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { detectPackageManager, doctorCommand } from "../kanban/e2e-config.js";
import { type CheckOutcome, runGroup, tailLines } from "../kanban/merge-checks.js";
import { childEnv, KEEP_ALL_SCREENSHOTS, type SuiteOutcome, type SuiteSpec } from "../kanban/test-run.js";
import { servicesDown, servicesDownReason } from "../kanban/worktree-env.js";
import { runWorktreeSetup } from "../kanban/worktree-setup.js";
import { configChangedReason, PACKAGE_MANAGER_INSTALLS, PACKAGES_UNREADABLE_REASON, treeSymlinkRefusal } from "../kanban/merge-deps.js";
import { realpathOrSelf, sandboxPolicyFor } from "../sandbox/policy.js";
import { removeTreeEffect } from "../fs/remove-tree.js";

/*
 * AFT-628, the runner's side: one job from a board (`RunnerSuiteJob`, contracts/runner-test.ts).
 *
 * Its tree is its own, under `<root>` (the runner's data dir): a bare mirror per project
 * (`projects/<projectId>/mirror.git`) that keeps every commit a board sent it, and a detached
 * worktree per job (`work/<runId>`), removed with its report folder once the answer is built.
 * Order matters for whose code runs with the runner's own rights (as on the board's Mac, AFT-564):
 * the worktree setup and the install run on the card's base commit (the owner's code), then the
 * card's commit is checked out; a lockfile the card changed is installed again with its scripts
 * off. Only the suite runs the card's code, and under the runner's sandbox when the job says so
 * (seatbelt on macOS, bubblewrap on Linux: `runSuite`'s own `suiteSandboxFor`).
 *
 * Absolute paths never leave the runner: the outcome's report-folder paths are written as
 * `RUNNER_REPORT_DIR_TOKEN`, which the board replaces with its own report folder.
 */

/** Stands for the report folder in an answer's outcome (the board puts its own folder there). */
export const RUNNER_REPORT_DIR_TOKEN = "@@aftermath-runner-report@@";
/** The install's and git's longest time. */
const INSTALL_TIMEOUT_MS = 20 * 60_000;
const GIT_TIMEOUT_MS = 5 * 60_000;
/** The suite's own output folder, relative to its cwd (gitignored by nobody: the tree is thrown away). */
const OUTPUT_REL = ".aftermath-runner";
/** The ref namespace a board's bundle carries (`refs/aftermath/runner/<runId>` and `<runId>-base`). */
export const RUNNER_REF_PREFIX = "refs/aftermath/runner";

export interface RunnerDeps {
  /**
   * The runner's folder for jobs: OUTSIDE its data dir (`<dataDir>-runner`, as card worktrees sit
   * in `Aftermath-worktrees`), since the sandbox denies the data dir whole. A sandboxed suite can
   * read only its own job's tree and its project's mirror in it (`runnerSandboxPolicy`).
   */
  readonly root: string;
  /** What the board's own sandbox denies on this machine (`sandboxPolicyFor`'s inputs). */
  readonly sandbox: {
    readonly home: string;
    readonly dataDir: string;
    readonly accountConfigDirs: () => ReadonlyArray<string>;
  };
  /** This machine's name, as the board shows it. */
  readonly name: string;
  readonly runSuite: (spec: SuiteSpec) => Effect.Effect<SuiteOutcome>;
  /**
   * One of this machine's own test slots; resolves with its release, or null when none came free in
   * time or `signal` aborted (the board went away: its place in line is given up, nothing held).
   */
  readonly takeSlot: (runId: string, signal: AbortSignal) => Promise<(() => void) | null>;
  /** TEST seam: a command in the tree (setup and install); defaults to `/bin/sh -c` with the runner's env. */
  readonly runCommand?: (cwd: string, command: string, timeoutMs: number) => Effect.Effect<CheckOutcome>;
  readonly platform?: NodeJS.Platform;
}

const git = (cwd: string, args: ReadonlyArray<string>): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ ok: error === null, out: error === null ? stdout.trim() : `${stderr}`.trim() }),
    );
  });

class Refused {
  constructor(
    readonly stage: RunnerStage,
    readonly message: string,
  ) {}
}

const refuse = (stage: RunnerStage, message: string) => Effect.fail(new Refused(stage, tailLines(message, 30)));

/** The install a lockfile asks for at the base (the owner's code, as main's install), or null without one. */
export const installCommandFor = (manager: string, lockfile: string | null): string | null => {
  if (lockfile === null) return null;
  switch (manager) {
    case "pnpm":
      return "pnpm install --frozen-lockfile";
    case "yarn":
      return "yarn install --frozen-lockfile";
    case "bun":
      return "bun install --frozen-lockfile";
    default:
      return "npm ci";
  }
};

/** The package manager's install rules (merge-deps.ts), by the detected name. */
const installRulesOf = (manager: string): { readonly pm: ProjectPackageManager; readonly rules: (typeof PACKAGE_MANAGER_INSTALLS)[ProjectPackageManager] } => {
  const pm: ProjectPackageManager = manager === "pnpm" || manager === "yarn" || manager === "bun" ? manager : "npm";
  return { pm, rules: PACKAGE_MANAGER_INSTALLS[pm] };
};

/** The root package.json's `packageManager` and `devEngines.packageManager` pins at a commit (as merge-deps reads them). */
const pinsAt = async (worktree: string, sha: string): Promise<string | null> => {
  const r = await git(worktree, ["show", `${sha}:package.json`]);
  if (!r.ok) return null;
  try {
    const v = JSON.parse(r.out) as { packageManager?: unknown; devEngines?: { packageManager?: unknown } };
    return JSON.stringify([v.packageManager ?? null, v.devEngines?.packageManager ?? null]);
  } catch {
    return null;
  }
};

/**
 * Review of AFT-628 (finding 1): a lockfile the card changed is installed by the board's own
 * rules for card code (merge-deps.ts), never the card's config: the same fixed command (pnpm:
 * `pnpm with current … --ignore-scripts --ignore-pnpmfile`; npm/yarn/bun: no lifecycle scripts),
 * and only when the card left the package manager's config (its config files and folders, and the
 * package.json pins) as the base has it. Otherwise the refusal merge-deps gives, at `install`.
 */
export const cardInstallPlan = async (
  worktree: string,
  manager: string,
  baseSha: string,
  sha: string,
): Promise<{ readonly command: string } | { readonly refused: string }> => {
  const { pm, rules } = installRulesOf(manager);
  const paths = [...rules.configFiles, ...rules.configDirs];
  const same = await git(worktree, ["diff", "--quiet", baseSha, sha, "--", ...paths]);
  if (!same.ok || (await pinsAt(worktree, baseSha)) !== (await pinsAt(worktree, sha))) return { refused: configChangedReason(pm) };
  // Review of AFT-628 (follow-up): merge-deps' symlink checks too: the install runs unsandboxed,
  // so a package folder that is a symlink (or a tracked symlink out of the tree) would have it
  // write outside the job's tree with the runner's own rights.
  const tree = realpathOrSelf(worktree);
  const listed = (out: string) => out.split("\0").filter((x) => x !== "");
  const [packageJsons, staged] = await Promise.all([
    git(tree, ["ls-files", "-z", "--", ":(glob)**/package.json"]),
    git(tree, ["ls-files", "-s", "-z"]),
  ]);
  if (!packageJsons.ok || !staged.ok) return { refused: PACKAGES_UNREADABLE_REASON };
  const symlinks = listed(staged.out).flatMap((row) => (row.startsWith("120000 ") ? [row.slice(row.indexOf("\t") + 1)] : []));
  const symlinked = await treeSymlinkRefusal(tree, listed(packageJsons.out), symlinks);
  if (symlinked !== null) return { refused: symlinked };
  const berry = await stat(join(worktree, ".yarnrc.yml")).then(() => true, () => false);
  return { command: rules.command({ berry }) };
};

/**
 * Review of AFT-628 (finding 2): the suite's sandbox on the runner is the board's own policy
 * (`sandboxPolicyFor`: every credential location of `readDeniedHomePathsFor(platform)`, the data
 * dir and every account config dir denied, the temp roots and caches writable), with the job's
 * tree as its cwd. The runner's job folder is denied whole besides, and only this job's tree and
 * its project's mirror (git reads the objects there) are re-opened: never another job's tree (its
 * project's worktree files) or another project's mirror. Null when the policy fails its checks.
 */
export const runnerSandboxPolicy = (p: {
  readonly root: string;
  readonly worktree: string;
  readonly mirror: string;
  readonly home: string;
  readonly dataDir: string;
  readonly accountConfigDirs: ReadonlyArray<string>;
}): SandboxPolicy | null => {
  const worktree = realpathOrSelf(p.worktree);
  const mirror = realpathOrSelf(p.mirror);
  const policy = sandboxPolicyFor({
    cwd: worktree,
    // AFT-615: the runner made this worktree for the job; nothing of the owner's listens there.
    cwdSockets: true,
    worktreeGitCommonDir: null,
    excluded: [join(worktree, ".git"), mirror],
    prefs: { extraWritePaths: [] } as never,
    home: p.home,
    accountConfigDirs: p.accountConfigDirs,
    dataDir: p.dataDir,
    turnConfigDir: null,
    threadId: null,
    projectRoots: [worktree],
  });
  if (!policy.ok) return null;
  const root = realpathOrSelf(p.root);
  return {
    ...policy.policy,
    denyRead: [...policy.policy.denyRead, root],
    allowRead: [...policy.policy.allowRead, worktree, mirror],
  };
};

/** Maximum cached base dependency snapshots kept per project on a runner host. */
const DEPS_CACHE_MAX_ENTRIES = 2;
const COW_TIMEOUT_MS = 60_000;

/** CoW directory clone (`cp -Rc` on macOS, `cp -a --reflink=auto` on Linux). */
const cowCloneDir = (from: string, to: string): Promise<boolean> => {
  if (process.platform !== "darwin" && process.platform !== "linux") return Promise.resolve(false);
  const args = process.platform === "darwin" ? ["-Rc", from, to] : ["-a", "--reflink=auto", from, to];
  return new Promise((resolve) => {
    execFile("/bin/cp", args, { timeout: COW_TIMEOUT_MS }, (err) => resolve(err === null));
  });
};

const isRealDirectory = async (path: string): Promise<boolean> => {
  const st = await lstat(path).catch(() => null);
  return st !== null && st.isDirectory();
};

/**
 * Computes a content hash for the base commit's dependency inputs (package manager, lockfile,
 * tracked `package.json` files, and pm config files) plus workspace relative directories.
 */
const baseDepsFingerprint = async (
  worktree: string,
  pmName: string,
  lockfile: string,
): Promise<{ readonly key: string; readonly dirs: ReadonlyArray<string> } | null> => {
  const lockBytes = await readFile(join(worktree, lockfile)).catch(() => null);
  if (lockBytes === null) return null;
  const listed = await git(worktree, ["ls-files", "-z", "--", ":(glob)**/package.json"]);
  if (!listed.ok) return null;
  const pkgPaths = listed.out
    .split("\0")
    .filter((p) => p !== "")
    .sort();
  const hash = createHash("sha256");
  hash.update(`${pmName}\0${lockfile}\0`);
  hash.update(lockBytes);
  const dirs = new Set<string>([""]);
  const pkgReads = await Promise.all(
    pkgPaths.map(async (rel) => ({ rel, bytes: await readFile(join(worktree, rel)).catch(() => null) })),
  );
  for (const { rel, bytes } of pkgReads) {
    if (bytes === null) return null;
    // Opt out of CoW `node_modules` caching when a package defines install lifecycle scripts that
    // may generate files outside `node_modules` (e.g. codegen, `.svelte-kit`, custom Prisma outputs).
    try {
      const pkg = JSON.parse(bytes.toString("utf8")) as { scripts?: Record<string, unknown> };
      const scripts = pkg?.scripts;
      if (
        scripts !== undefined &&
        typeof scripts === "object" &&
        scripts !== null &&
        (typeof scripts.postinstall === "string" ||
          typeof scripts.install === "string" ||
          typeof scripts.prepare === "string")
      ) {
        return null;
      }
    } catch {
      return null;
    }
    hash.update(`\0pkg:${rel}\0`);
    hash.update(bytes);
    const d = dirname(rel);
    dirs.add(d === "." ? "" : d);
  }
  const { rules } = installRulesOf(pmName);
  const cfgFiles = [...new Set([...rules.configFiles, "pnpm-workspace.yaml"])].sort();
  const cfgReads = await Promise.all(
    cfgFiles.map(async (rel) => ({ rel, bytes: await readFile(join(worktree, rel)).catch(() => null) })),
  );
  for (const { rel, bytes } of cfgReads) {
    if (bytes !== null) {
      hash.update(`\0cfg:${rel}\0`);
      hash.update(bytes);
    }
  }
  for (const cfgDir of rules.configDirs) {
    const absDir = join(worktree, cfgDir);
    const entries = await readdir(absDir, { recursive: true, withFileTypes: true }).catch(() => []);
    const rels = entries
      .filter((e) => !e.isDirectory())
      .map((e) => relative(worktree, join(e.parentPath, e.name)))
      .sort();
    for (const rel of rels) {
      const bytes = await readFile(join(worktree, rel)).catch(() => null);
      if (bytes === null) return null;
      hash.update(`\0cfgdir:${rel}\0`);
      hash.update(bytes);
    }
  }
  return { key: hash.digest("hex").slice(0, 32), dirs: [...dirs].sort() };
};

/** Restores cached base `node_modules` directories into `worktree` via CoW clone; false on miss or failure. */
const restoreDepsCache = async (cacheDir: string, worktree: string): Promise<boolean> => {
  const raw = await readFile(join(cacheDir, "manifest.json"), "utf8").catch(() => null);
  if (raw === null) return false;
  let dirs: string[];
  try {
    const parsed = JSON.parse(raw) as { dirs?: unknown };
    if (!Array.isArray(parsed.dirs) || !parsed.dirs.every((d) => typeof d === "string")) return false;
    dirs = parsed.dirs;
  } catch {
    return false;
  }
  if (dirs.length === 0) return false;
  const results = await Promise.all(
    dirs.map(async (rel, idx) => {
      const src = join(cacheDir, `nm-${idx}`);
      const dest = join(worktree, rel, "node_modules");
      await mkdir(dirname(dest), { recursive: true });
      // Ensure `dest` is absent before `cp -Rc` so a pre-existing directory can never nest `nm-<i>` inside it.
      await rm(dest, { recursive: true, force: true }).catch(() => undefined);
      const ok = await cowCloneDir(src, dest);
      if (!ok) await rm(dest, { recursive: true, force: true }).catch(() => undefined);
      return ok;
    }),
  );
  if (results.every(Boolean)) {
    const now = new Date();
    await utimes(cacheDir, now, now).catch(() => undefined);
    return true;
  }
  await Promise.all(dirs.map((rel) => rm(join(worktree, rel, "node_modules"), { recursive: true, force: true }).catch(() => undefined)));
  return false;
};

/** Saves freshly installed base `node_modules` directories into `cacheRoot/<key>` via atomic CoW clone. */
const saveDepsCache = async (
  cacheRoot: string,
  key: string,
  worktree: string,
  candidateDirs: ReadonlyArray<string>,
): Promise<void> => {
  if (!(await isRealDirectory(join(worktree, "node_modules")))) return;
  const presentDirs: string[] = [];
  const checks = await Promise.all(
    candidateDirs.map(async (rel) => ({ rel, exists: await isRealDirectory(join(worktree, rel, "node_modules")) })),
  );
  for (const c of checks) if (c.exists) presentDirs.push(c.rel);
  if (presentDirs.length === 0) return;

  const finalDir = join(cacheRoot, key);
  if (await isRealDirectory(finalDir)) return;
  const staging = join(cacheRoot, `.tmp-${key}-${process.pid}-${Date.now()}`);
  try {
    await mkdir(staging, { recursive: true });
    const cloned = await Promise.all(
      presentDirs.map((rel, idx) => cowCloneDir(join(worktree, rel, "node_modules"), join(staging, `nm-${idx}`))),
    );
    if (!cloned.every(Boolean)) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    await writeFile(join(staging, "manifest.json"), JSON.stringify({ dirs: presentDirs }));
    await rename(staging, finalDir).catch(async () => {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    });
    // Keep at most `DEPS_CACHE_MAX_ENTRIES` newest snapshots per project so runner disk stays bounded.
    const entries = await readdir(cacheRoot, { withFileTypes: true }).catch(() => []);
    const cached = (
      await Promise.all(
        entries
          .filter((e) => e.isDirectory() && !e.name.startsWith(".tmp-"))
          .map(async (e) => {
            const p = join(cacheRoot, e.name);
            const st = await stat(p).catch(() => null);
            return { name: e.name, path: p, mtimeMs: st?.mtimeMs ?? 0 };
          }),
      )
    ).sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of cached.slice(DEPS_CACHE_MAX_ENTRIES)) {
      if (stale.name === key) continue;
      await rm(stale.path, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
};

/** Every file under `dir` (relative, `/`-separated), the largest left out past the caps. */
export const reportFilesOf = async (dir: string): Promise<RunnerFile[]> => {
  const paths: string[] = [];
  const walk = async (at: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const path = join(at, e.name);
      if (e.isDirectory()) await walk(path);
      else if (e.isFile()) paths.push(path);
    }
  };
  await walk(dir);
  const out: RunnerFile[] = [];
  const CONCURRENCY = 16;
  for (let i = 0; i < paths.length && out.length < RUNNER_FILES_MAX; i += CONCURRENCY) {
    const batch = paths.slice(i, i + CONCURRENCY);
    const items = await Promise.all(
      batch.map(async (path): Promise<RunnerFile | null> => {
        const st = await stat(path).catch(() => null);
        if (st === null || st.size > RUNNER_FILE_MAX_BYTES) return null;
        const buf = await readFile(path).catch(() => null);
        if (buf === null) return null;
        return { path: relative(dir, path).split(sep).join("/"), content: buf.toString("base64") };
      }),
    );
    for (const item of items) {
      if (item === null) continue;
      out.push(item);
      if (out.length >= RUNNER_FILES_MAX) break;
    }
  }
  return out;
};

/** The outcome with the runner's report folder replaced by the token (deep, strings only). */
export const portableOutcome = (outcome: SuiteOutcome, reportDir: string): unknown =>
  JSON.parse(JSON.stringify(outcome).split(JSON.stringify(reportDir).slice(1, -1)).join(RUNNER_REPORT_DIR_TOKEN));

/**
 * Runs one job: the slot, the tree, the suite, the answer. Never fails: a stage it could not do is
 * `refused` (the board's harness error). `bundle` is the board's git bundle, already on disk.
 */
export const runRunnerJob = (deps: RunnerDeps, job: RunnerSuiteJob, bundle: string): Effect.Effect<RunnerSuiteAnswer> => {
  const mirror = join(deps.root, "projects", job.projectId, "mirror.git");
  const worktree = join(deps.root, "work", job.runId);
  const reportDir = join(deps.root, "reports", job.runId);
  const run = deps.runCommand ?? ((cwd: string, command: string, timeoutMs: number) => runGroup({ cwd, command, env: childEnv({ CI: "1" }), timeoutMs }));
  const commandOrRefuse = (stage: RunnerStage, cwd: string, command: string) =>
    run(cwd, command, INSTALL_TIMEOUT_MS).pipe(
      Effect.flatMap((o) => (o.kind === "passed" ? Effect.void : refuse(stage, `\`${command}\` ${o.timedOut ? "timed out" : `exited ${o.exitCode ?? "?"}`}\n${o.tail}`))),
    );
  const gitOrRefuse = (stage: RunnerStage, cwd: string, args: ReadonlyArray<string>) =>
    Effect.promise(() => git(cwd, args)).pipe(Effect.flatMap((r) => (r.ok ? Effect.succeed(r.out) : refuse(stage, r.out))));

  const body = Effect.gen(function* () {
    // 1. The tree: the mirror takes the bundle, a worktree at the base.
    yield* Effect.promise(() => mkdir(dirname(mirror), { recursive: true }));
    const isRepo = yield* Effect.promise(() => stat(join(mirror, "HEAD")).then(() => true, () => false));
    if (!isRepo) yield* gitOrRefuse("fetch", dirname(mirror), ["init", "--bare", "--quiet", mirror]);
    yield* gitOrRefuse("fetch", mirror, ["fetch", "--quiet", bundle, `+${RUNNER_REF_PREFIX}/*:${RUNNER_REF_PREFIX}/*`]);
    yield* Effect.all(
      [job.sha, job.baseSha].map((sha) => gitOrRefuse("fetch", mirror, ["cat-file", "-e", `${sha}^{commit}`])),
      { concurrency: 2 },
    );
    // Harness 2026-12-23: a tree the last job left that will not go is moved aside, never a defect.
    yield* removeTreeEffect(worktree).pipe(Effect.catch((message) => refuse("checkout", message)));
    yield* Effect.promise(() => mkdir(dirname(worktree), { recursive: true }));
    yield* gitOrRefuse("checkout", mirror, ["worktree", "add", "--detach", "--force", worktree, job.baseSha]);
    // 2. The declared worktree files (AFT-596), as the board's Mac has them.
    yield* Effect.forEach(
      job.worktreeFiles,
      (f) => {
        const path = join(worktree, ...f.path.split("/"));
        return Effect.tryPromise({
          try: async () => {
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, Buffer.from(f.content, "base64"), { mode: f.mode });
            await chmod(path, f.mode);
          },
          catch: () => new Refused("files", f.path),
        });
      },
      { concurrency: 16 },
    );
    // 3. The install from the lockfile, then the owner's setup, on the base commit. (The declared
    // files are gitignored, as node_modules is: the tree still reads as its base's to the setup.)
    // Real installs reuse a per-project CoW `node_modules` cache keyed by the base commit's inputs.
    const pm = yield* detectPackageManager(worktree);
    const install = installCommandFor(pm.name, pm.lockfile);
    if (install !== null) {
      const cacheRoot = join(deps.root, "projects", job.projectId, "deps-cache");
      const fp =
        deps.runCommand === undefined && pm.lockfile !== null
          ? yield* Effect.promise(() => baseDepsFingerprint(worktree, pm.name, pm.lockfile!))
          : null;
      const restored =
        fp !== null
          ? yield* Effect.promise(() => restoreDepsCache(join(cacheRoot, fp.key), worktree))
          : false;
      if (!restored) {
        yield* commandOrRefuse("install", worktree, install);
        if (fp !== null) {
          yield* Effect.promise(() => saveDepsCache(cacheRoot, fp.key, worktree, fp.dirs));
        }
      }
    }
    const setup = yield* runWorktreeSetup({
      worktree,
      command: job.setupCommand,
      baseSha: job.baseSha,
      run: (cwd, command) => run(cwd, command, INSTALL_TIMEOUT_MS),
      timeoutMs: INSTALL_TIMEOUT_MS,
    });
    if (setup.kind === "failed") return yield* refuse("setup", setup.reason);
    // 4. The card's commit; a lockfile it changed installed by the board's rules for card code.
    yield* gitOrRefuse("checkout", worktree, ["checkout", "--quiet", "--detach", job.sha]);
    if (pm.lockfile !== null) {
      const same = yield* Effect.promise(() => git(worktree, ["diff", "--quiet", job.baseSha, job.sha, "--", pm.lockfile!]));
      if (!same.ok) {
        const plan = yield* Effect.promise(() => cardInstallPlan(worktree, pm.name, job.baseSha, job.sha));
        if ("refused" in plan) return yield* refuse("install", plan.refused);
        yield* commandOrRefuse("install", worktree, plan.command);
      }
    }
    // 5. The project's services (AFT-596) must answer here, as on the board's Mac.
    const down = yield* servicesDown(job.services);
    if (down.length > 0) return yield* refuse("services", servicesDownReason(down));
    // 6. The suite, under this machine's sandbox when the job is sandboxed.
    const cwd = job.suiteDir === "" ? worktree : join(worktree, ...job.suiteDir.split("/"));
    let sandbox: SuiteSpec["sandbox"] = null;
    if (job.sandboxed) {
      const policy = runnerSandboxPolicy({
        root: deps.root,
        worktree,
        mirror,
        home: deps.sandbox.home,
        dataDir: deps.sandbox.dataDir,
        accountConfigDirs: deps.sandbox.accountConfigDirs(),
      });
      if (policy === null) return yield* refuse("run", "the runner's sandbox policy could not be built for this tree");
      sandbox = { policy, doctorCommand: yield* doctorCommand(cwd) };
    }
    const spec: SuiteSpec = {
      cwd,
      command: job.command,
      outputRel: `${OUTPUT_REL}/${job.runId}`,
      reportDir,
      timeoutMs: job.timeoutMs,
      app: job.app,
      sandbox,
      extraEnv: job.extraEnv,
      projectEnv: job.projectEnv,
      ...(job.idleMs === null ? {} : { idleMs: job.idleMs }),
      ...(Array.isArray(job.testInstructions) ? { testInstructions: job.testInstructions as NonNullable<SuiteSpec["testInstructions"]> } : {}),
      ...(job.repeatTests !== null && typeof job.repeatTests === "object" ? { repeatTests: job.repeatTests as NonNullable<SuiteSpec["repeatTests"]> } : {}),
      ...(job.keepAllScreenshots ? { keepScreenshots: KEEP_ALL_SCREENSHOTS } : {}),
    };
    const outcome = yield* deps.runSuite(spec);
    const files = yield* Effect.promise(() => reportFilesOf(reportDir));
    return { kind: "ran", runner: deps.name, outcome: portableOutcome(outcome, reportDir), files } satisfies RunnerSuiteAnswer;
  });

  return Effect.gen(function* () {
    // Review of AFT-628 (finding 3): the wait is interruptible; a slot granted after the board went
    // away is given straight back, so a cancelled job never keeps one.
    const release = yield* Effect.callback<(() => void) | null>((resume, signal) => {
      deps.takeSlot(job.runId, signal).then(
        (r) => {
          if (signal.aborted) r?.();
          else resume(Effect.succeed(r));
        },
        () => resume(Effect.succeed(null)),
      );
    });
    if (release === null) return { kind: "refused", runner: deps.name, stage: "slot", message: "" } satisfies RunnerSuiteAnswer;
    return yield* body.pipe(
      Effect.catch((e: Refused) => Effect.succeed<RunnerSuiteAnswer>({ kind: "refused", runner: deps.name, stage: e.stage, message: e.message })),
      Effect.catchCause((cause) =>
        Effect.succeed<RunnerSuiteAnswer>({ kind: "refused", runner: deps.name, stage: "run", message: String(cause).slice(0, 500) }),
      ),
      Effect.ensuring(
        Effect.promise(async () => {
          release();
          await git(mirror, ["worktree", "remove", "--force", worktree]);
          await rm(worktree, { recursive: true, force: true }).catch(() => undefined);
          await rm(reportDir, { recursive: true, force: true }).catch(() => undefined);
          await git(mirror, ["worktree", "prune"]);
        }),
      ),
    );
  });
};
