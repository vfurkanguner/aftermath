import { execFile } from "node:child_process";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { HarnessFailure } from "./harness-write.js";
import { type CheckOutcome, runGroup, tailLines } from "./merge-checks.js";
import { ensurePinnedManager, type PinContext, pinnedEnv, resolveProjectManager, shimPath } from "./package-manager-pin.js";
import { childEnv } from "./test-run.js";

/*
 * AFT-564: the project's "Worktree setup" command (`BOARD_WORKTREE_SETUP_KEY_PREFIX`), run in a
 * card's new worktree before its agent starts.
 *
 * A card worktree is a fresh `git worktree add`: its `node_modules` come from main's (the mirror,
 * `worktree-modules.ts`), but nothing gitignored is built, so a workspace package's `dist/` is
 * missing and the agent's typecheck and tests report errors that are not its own. The owner sets
 * a command (the settings suggest one from the project's lockfiles, `suggestedWorktreeSetup`);
 * empty: no setup (the default, as before).
 *
 * - When: before an implement, fix or test run, after the worktree's `node_modules` are synced, in
 *   a worktree not yet set up (no stamp) whose code is still its base commit's (HEAD at its base,
 *   nothing changed). A tree that already holds the card's own commits is never set up: the
 *   command runs with the owner's rights, outside the sandbox (as main's post-merge install), so
 *   it never runs code the card's agent wrote. That tree is left as it is (`skipped`).
 * - Once: a setup that passed leaves a stamp in the worktree's own git dir
 *   (`.git/worktrees/<slug>/aftermath-worktree-setup`, out of the agent's tree and of git's), so a
 *   later run of the card never runs it again.
 * - Failing: the run stops before any turn, as a harness error with the command's output (no
 *   round spent), never handing the agent a half-built tree; the next start tries again.
 */

/** Where a setup failure happened (its "Harness: …" card names it). */
export const WORKTREE_SETUP_WHERE = "Worktree setup";
/** The stamp's name, in the worktree's own git dir. */
export const WORKTREE_SETUP_STAMP = "aftermath-worktree-setup";
/** A setup's longest time before it is killed. */
export const WORKTREE_SETUP_TIMEOUT_MS = 20 * 60_000;
/** The failure keeps this many of the output's last lines. */
const SETUP_TAIL_LINES = 30;

export type WorktreeSetup =
  /** No command set. */
  | { readonly kind: "none" }
  /** Already set up (the stamp is there). */
  | { readonly kind: "current" }
  /** The tree holds the card's own work: never set up by the harness. */
  | { readonly kind: "skipped" }
  | { readonly kind: "ran" }
  /** The harness's failure (no round): the card's run does not start. */
  | { readonly kind: "failed"; readonly reason: string };

export interface WorktreeSetupSpec {
  /** The card's worktree. */
  readonly worktree: string;
  /** The project's setting (trimmed here; empty: no setup). */
  readonly command: string;
  /** The card's base commit: only a tree still at it is set up. */
  readonly baseSha: string;
  /**
   * AFT-570: true when this worktree already had an agent run. Setup runs unsandboxed with the
   * owner's rights, so a tree an agent already ran in is skipped even when `git status` is clean
   * (an agent could have written gitignored files such as `.npmrc` or `dist/`).
   */
  readonly hadAgentRun?: boolean;
  /** TEST seam: runs the command in the worktree; defaults to `/bin/sh -c` with the owner's env. */
  readonly run?: (cwd: string, command: string) => Effect.Effect<CheckOutcome>;
  readonly timeoutMs?: number;
  /** AFT-598: the project and card a package-manager message names. */
  readonly where?: PinContext;
}

const git = (cwd: string, args: ReadonlyArray<string>): Promise<string | null> =>
  new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) =>
      resolve(error === null ? stdout.trim() : null),
    );
  });

/** The worktree's own git dir (`.git/worktrees/<slug>`), or null when git cannot say. */
const gitDirOf = (worktree: string) => git(worktree, ["rev-parse", "--absolute-git-dir"]);

const stampPath = (gitDir: string) => join(gitDir, WORKTREE_SETUP_STAMP);

/** Whether the worktree was set up (its stamp is there). */
export const worktreeSetUp = (worktree: string): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const dir = await gitDirOf(worktree);
    return dir !== null && (await readFile(stampPath(dir), "utf8").then(() => true, () => false));
  });

/**
 * AFT-576: the setup runs with the project's pinned package manager first on PATH (a shim that runs
 * it through corepack; the tree is still its base commit's, so the pin is the owner's), fetched
 * before it runs. A pin that cannot run fails the setup with the mismatch named.
 */
const defaultRun =
  (timeoutMs: number, where?: PinContext) =>
  (cwd: string, command: string): Effect.Effect<CheckOutcome> =>
    Effect.gen(function* () {
      const res = yield* Effect.promise(() => resolveProjectManager(cwd));
      const notReady = yield* Effect.promise(() => ensurePinnedManager(res, cwd, where));
      if (notReady !== null) return { kind: "failed", exitCode: null, tail: notReady, timedOut: false } as const;
      const path = yield* Effect.promise(() => shimPath(res).catch(() => ({})));
      return yield* runGroup({ cwd, command, env: childEnv({ CI: "1", ...pinnedEnv(res), ...path }), timeoutMs });
    });

/** The failure's words: the command, how it ended, and the output's tail. */
export const setupFailedReason = (command: string, outcome: Extract<CheckOutcome, { kind: "failed" }>): string => {
  const how = outcome.timedOut ? "timed out" : outcome.exitCode === null ? "did not run" : `exited ${outcome.exitCode}`;
  const tail = tailLines(outcome.tail, SETUP_TAIL_LINES);
  const head = `The worktree setup command \`${command}\` ${how}; the card's agent was not started on a half-built worktree`;
  return tail === "" ? head : `${head}\n\n${tail}`;
};

/** AFT-570: why a setup that exited 0 still failed because it dirtied tracked files. */
const setupDirtiedTrackedReason = (command: string, status: string): string => {
  const files = status
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter((f) => f !== "")
    .slice(0, 10);
  const list = files.join(", ");
  return `The worktree setup command \`${command}\` modified tracked files (${list}); those edits were reverted so the card's diff stays clean. Use a non-mutating command (for example \`--frozen-lockfile\`).`;
};

/**
 * Before a run in a card worktree: the project's setup command, once per worktree (above). Never
 * fails: a problem is `{ kind: "failed" }`.
 */
export const runWorktreeSetup = (spec: WorktreeSetupSpec): Effect.Effect<WorktreeSetup> =>
  Effect.gen(function* () {
    const command = spec.command.trim();
    if (command === "") return { kind: "none" } as const;
    const gitDir = yield* Effect.promise(() => gitDirOf(spec.worktree));
    if (gitDir === null) return { kind: "failed", reason: "The harness could not read the worktree's git dir to set it up" } as const;
    const stamped = yield* Effect.promise(() => stat(stampPath(gitDir)).then(() => true, () => false));
    if (stamped) return { kind: "current" } as const;
    // AFT-570: never run an unsandboxed owner setup command in a worktree an agent already ran in
    // (an agent can write gitignored files without showing up in `git status`).
    if (spec.hadAgentRun === true) return { kind: "skipped" } as const;
    // Only a tree that is still its base commit's: never code the card's agent wrote.
    const [head, status] = yield* Effect.promise(() =>
      Promise.all([git(spec.worktree, ["rev-parse", "HEAD"]), git(spec.worktree, ["status", "--porcelain", "--untracked-files=normal"])]),
    );
    if (head === null || status === null) {
      return { kind: "failed", reason: "The harness could not read the worktree's state to set it up" } as const;
    }
    if (head !== spec.baseSha || status !== "") return { kind: "skipped" } as const;
    const outcome = yield* (spec.run ?? defaultRun(spec.timeoutMs ?? WORKTREE_SETUP_TIMEOUT_MS, spec.where))(spec.worktree, command);
    if (outcome.kind === "failed") {
      // AFT-570: reset tracked edits and non-ignored untracked files left by the failed setup so
      // the next start retries cleanly instead of skipping a half-built tree.
      yield* Effect.promise(async () => {
        await git(spec.worktree, ["checkout", "--", "."]);
        await git(spec.worktree, ["clean", "-fd"]);
        await rm(stampPath(gitDir), { force: true }).catch(() => undefined);
      });
      return { kind: "failed", reason: setupFailedReason(command, outcome) } as const;
    }
    // AFT-570: a setup that rewrote tracked files (e.g. a lockfile) would leak harness edits into
    // the card's reviewed diff: revert them and fail with a clear reason.
    const dirtyTracked = yield* Effect.promise(() => git(spec.worktree, ["status", "--porcelain", "--untracked-files=no"]));
    if (dirtyTracked !== null && dirtyTracked !== "") {
      yield* Effect.promise(async () => {
        await git(spec.worktree, ["checkout", "--", "."]);
        await rm(stampPath(gitDir), { force: true }).catch(() => undefined);
      });
      return { kind: "failed", reason: setupDirtiedTrackedReason(command, dirtyTracked) } as const;
    }
    yield* Effect.promise(() => writeFile(stampPath(gitDir), `${JSON.stringify({ command, at: new Date().toISOString() })}\n`));
    return { kind: "ran" } as const;
  }).pipe(
    Effect.catchCause(() =>
      Effect.succeed<WorktreeSetup>({ kind: "failed", reason: "The harness could not run the worktree setup command" }),
    ),
  );

/** The harness failure a failed setup writes on the card (no round), or null. */
export const worktreeSetupHarnessFailure = (setup: WorktreeSetup): HarnessFailure | null =>
  setup.kind === "failed"
    ? { origin: "harness", where: WORKTREE_SETUP_WHERE, reason: "worktree-setup", detail: setup.reason, retried: false }
    : null;

// ------------------------------------------------------------------------------------- profile

const isFile = (path: string) => stat(path).then((s) => s.isFile(), () => false);

const hasBuildScript = async (root: string): Promise<boolean> => {
  const text = await readFile(join(root, "package.json"), "utf8").catch(() => null);
  if (text === null) return false;
  try {
    const json = JSON.parse(text) as { scripts?: Record<string, unknown> };
    return typeof json.scripts?.["build"] === "string";
  } catch {
    return false;
  }
};

/**
 * The setup the project's own files suggest (its "profile"), or "" for none. pnpm: only the
 * build, since the harness gives a card worktree main's `node_modules` (an install there would
 * write through the mirror into main's store); a workspace builds every package that has a build
 * script (`-r --if-present`). Yarn, npm, bun: their worktrees get no `node_modules` from the
 * harness, so an offline-first install, then the build when the root has one.
 */
export const suggestedWorktreeSetup = (root: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    if (root === "") return "";
    const build = await hasBuildScript(root);
    if (await isFile(join(root, "pnpm-lock.yaml"))) {
      if (await isFile(join(root, "pnpm-workspace.yaml"))) return "pnpm -r --if-present build";
      return build ? "pnpm run build" : "";
    }
    const withBuild = (install: string, run: string) => (build ? `${install} && ${run}` : install);
    if (await isFile(join(root, "yarn.lock"))) return withBuild("yarn install --frozen-lockfile --prefer-offline", "yarn build");
    if ((await isFile(join(root, "bun.lock"))) || (await isFile(join(root, "bun.lockb")))) {
      return withBuild("bun install --frozen-lockfile", "bun run build");
    }
    if (await isFile(join(root, "package-lock.json"))) return withBuild("npm ci --prefer-offline", "npm run build");
    return "";
  }).pipe(Effect.catchCause(() => Effect.succeed("")));
