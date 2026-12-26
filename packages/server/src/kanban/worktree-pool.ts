import { execFile } from "node:child_process";
import { mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PRESERVE_ON_RESET, type WorktreeSlot } from "@aftermath/contracts";
import { Effect } from "effect";
import * as SlotDb from "../db/worktree-slots.js";

/*
 * Board Workflow v2.1: Fixed-Path Reusable Warm Worktree Slot Pool.
 *
 * Hardened against B2 & M1:
 *   - Atomic SQLite slot claiming & allocation (`SlotDb.claimOrAllocateSlot`) — zero double-allocation.
 *   - `git clean` runs BEFORE `git checkout` (plus aborts merge/rebase/cherry-pick/revert), so
 *     untracked files from Card A never break `git checkout` when `main` adds the same path.
 *   - Ref/branch arguments validated against leading `-` option injection.
 *   - `AbortController` + `Effect.onInterrupt` + `Effect.catchCause` ensure fiber interruption
 *     kills in-flight `git` subprocesses and releases the slot instead of leaking `busy` forever.
 *   - Strict/untrusted cache poisoning prevention: `purgeCaches` wipes preserved directories when
 *     deps changed OR when handing a slot to a `strict` card from an untrusted run.
 */

export const SLOT_PORT_STRIDE = 100;
export const SLOT_PORT_START = 41_000;

export interface SlotEnv {
  readonly AFTERMATH_RUN_ID: string;
  readonly AFTERMATH_SLOT_ID: string;
  readonly AFTERMATH_PORT_BASE: string;
  readonly TMPDIR: string;
}

/** Deterministic non-overlapping port base for slot index `0..N` (stays in dynamic ephemeral range). */
export const portBaseForSlotIndex = (slotIndex: number, start = SLOT_PORT_START, stride = SLOT_PORT_STRIDE): number =>
  start + Math.max(0, slotIndex) * stride;

/** Standardized per-run isolation env variables so parallel runs never collide on DBs, ports, or temp dirs. */
export const buildIsolatedRunEnv = (p: {
  readonly runId: string;
  readonly slotId: string;
  readonly portBase: number;
  readonly tempRoot?: string;
}): SlotEnv => ({
  AFTERMATH_RUN_ID: p.runId,
  AFTERMATH_SLOT_ID: p.slotId,
  AFTERMATH_PORT_BASE: String(p.portBase),
  TMPDIR: join(p.tempRoot ?? tmpdir(), `aftermath-run-${p.runId}`),
});

const assertSafeGitRef = (ref: string, label: string): void => {
  if (ref === "" || ref.startsWith("-") || /\s|\0|\.\.|[\^~:?*\\[]/.test(ref)) {
    throw new Error(`unsafe git ${label}: ${ref}`);
  }
};

const SAFE_SLOT_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
] as const;

const runGit = (cwd: string, args: ReadonlyArray<string>, signal?: AbortSignal, timeoutMs = 60_000): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", cwd, ...SAFE_SLOT_GIT_ARGS, ...args],
      {
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" },
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        signal,
      },
      (err, stdout, stderr) => {
        if (err !== null) return reject(new Error(`git ${args.join(" ")} failed: ${stderr.trim() || err.message}`));
        resolve(stdout.trim());
      },
    );
  });

const pathExists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );

/**
 * Builds the `git clean` arguments that remove all untracked/build junk (including nested repos
 * containing `.git` via `-ffdx`) while preserving warm toolchain dependency directories.
 */
export const buildPreservingCleanArgs = (preserve: ReadonlyArray<string> = DEFAULT_PRESERVE_ON_RESET): ReadonlyArray<string> => {
  const args = ["clean", "-ffdx"];
  for (const entry of preserve) {
    const clean = entry.trim().replace(/^\/+|\/+$/g, "");
    if (clean === "" || clean.includes("..")) continue;
    args.push("-e", clean, "-e", `${clean}/`, "-e", `**/${clean}`, "-e", `**/${clean}/`);
  }
  return args;
};

/**
 * Resets a fixed-path slot worktree in place to `targetRef` (detached or creating `branchName`),
 * cleaning untracked files BEFORE checkout (M1) and preserving warm dependency directories unless
 * `purgeCaches` is true.
 */
export const resetWorktreeSlotInPlace = async (p: {
  readonly slotPath: string;
  readonly targetRef: string;
  readonly branchName?: string;
  readonly preserveOnReset?: ReadonlyArray<string>;
  /** When true (card modified deps or entering strict isolation), wipes preserved dirs to prevent poisoning. */
  readonly purgeCaches?: boolean;
  readonly signal?: AbortSignal;
}): Promise<{ readonly headSha: string }> => {
  assertSafeGitRef(p.targetRef, "targetRef");
  if (p.branchName !== undefined) assertSafeGitRef(p.branchName, "branchName");

  await runGit(p.slotPath, ["merge", "--abort"], p.signal).catch(() => undefined);
  await runGit(p.slotPath, ["rebase", "--abort"], p.signal).catch(() => undefined);
  await runGit(p.slotPath, ["cherry-pick", "--abort"], p.signal).catch(() => undefined);
  await runGit(p.slotPath, ["revert", "--abort"], p.signal).catch(() => undefined);
  await runGit(p.slotPath, ["reset", "--hard", "HEAD"], p.signal);

  // Clean untracked files BEFORE checkout so newly tracked files on `main` never fail checkout (M1).
  // Double `-f` (`-ffdx`) ensures nested `.git` dirs (e.g. `node_modules/x/.git`) are purged too.
  const cleanArgs = p.purgeCaches === true ? ["clean", "-ffdx"] : buildPreservingCleanArgs(p.preserveOnReset);
  await runGit(p.slotPath, cleanArgs, p.signal);

  if (p.branchName !== undefined) {
    await runGit(p.slotPath, ["checkout", "-B", p.branchName, p.targetRef], p.signal);
  } else {
    await runGit(p.slotPath, ["checkout", "--detach", p.targetRef], p.signal);
  }

  // Second fast clean in case switching refs left empty/untracked dirs behind.
  await runGit(p.slotPath, cleanArgs, p.signal);
  const headSha = await runGit(p.slotPath, ["rev-parse", "HEAD"], p.signal);
  return { headSha };
};

/** Creates a fixed-path git worktree slot on disk if it does not already exist. */
export const ensureSlotOnDisk = async (p: {
  readonly repoRoot: string;
  readonly slotPath: string;
  readonly baseRef: string;
  readonly signal?: AbortSignal;
}): Promise<{ readonly created: boolean; readonly headSha: string }> => {
  assertSafeGitRef(p.baseRef, "baseRef");
  const gitMarker = join(p.slotPath, ".git");
  if (await pathExists(gitMarker)) {
    const headSha = await runGit(p.slotPath, ["rev-parse", "HEAD"], p.signal);
    return { created: false, headSha };
  }
  await rm(p.slotPath, { recursive: true, force: true }).catch(() => undefined);
  await mkdir(join(p.slotPath, ".."), { recursive: true });
  await runGit(p.repoRoot, ["worktree", "add", "--detach", p.slotPath, p.baseRef], p.signal);
  const headSha = await runGit(p.slotPath, ["rev-parse", "HEAD"], p.signal);
  return { created: true, headSha };
};

/**
 * Atomically acquires a fixed-path warm worktree slot for `cardId` (zero double-allocation via
 * `SlotDb.claimOrAllocateSlot`), resets it cleanly in place, and guarantees slot cleanup even on
 * Effect fiber interruption (B2, M1).
 */
export const acquireWorktreeSlot = (p: {
  readonly projectId: string;
  readonly repoRoot: string;
  readonly slotsRoot: string;
  readonly cardId: string;
  readonly baseRef: string;
  readonly branchName?: string;
  readonly maxSlots?: number;
  readonly preserveOnReset?: ReadonlyArray<string>;
  readonly purgeCaches?: boolean;
  readonly now?: Date;
}) =>
  Effect.gen(function* () {
    const nowIso = (p.now ?? new Date()).toISOString();
    const maxSlots = Math.max(1, p.maxSlots ?? 4);

    const activeSlot = yield* SlotDb.claimOrAllocateSlot({
      projectId: p.projectId,
      cardId: p.cardId,
      maxSlots,
      at: nowIso,
      buildSlot: (idx) => ({
        slotId: `${p.projectId}:slot-${idx + 1}`,
        projectId: p.projectId,
        path: join(p.slotsRoot, `slot-${idx + 1}`),
        state: "busy",
        cardId: p.cardId,
        baseSha: null,
        depsHash: null,
        portBase: portBaseForSlotIndex(idx),
        lastUsedAt: nowIso,
      }),
    });
    if (activeSlot === null) return null;

    const ac = new AbortController();
    const releaseBroken = SlotDb.releaseSlot({
      slotId: activeSlot.slotId,
      state: "broken",
      baseSha: activeSlot.baseSha,
      depsHash: activeSlot.depsHash,
      at: nowIso,
    });

    const headSha = yield* Effect.tryPromise({
      try: async () => {
        await ensureSlotOnDisk({ repoRoot: p.repoRoot, slotPath: activeSlot.path, baseRef: p.baseRef, signal: ac.signal });
        const { headSha: sha } = await resetWorktreeSlotInPlace({
          slotPath: activeSlot.path,
          targetRef: p.baseRef,
          branchName: p.branchName,
          preserveOnReset: p.preserveOnReset,
          purgeCaches: p.purgeCaches,
          signal: ac.signal,
        });
        return sha;
      },
      catch: (cause) => cause,
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => ac.abort()).pipe(Effect.andThen(releaseBroken)),
      ),
      Effect.catch((err) => releaseBroken.pipe(Effect.andThen(Effect.fail(err)))),
    );

    yield* SlotDb.updateSlotMetadata({
      slotId: activeSlot.slotId,
      baseSha: headSha,
      depsHash: activeSlot.depsHash,
      at: nowIso,
    });
    return { ...activeSlot, baseSha: headSha, lastUsedAt: nowIso } satisfies WorktreeSlot;
  });

/**
 * Releases a slot back to `idle` after a card finishes. Resets the worktree in place to `mainRef`
 * (purging preserved caches when `cardTouchedDeps` or `untrustedCard` is true to prevent poisoning).
 */
export const releaseWorktreeSlot = (p: {
  readonly slot: WorktreeSlot;
  readonly mainRef: string;
  readonly cardTouchedDeps: boolean;
  readonly untrustedCard?: boolean;
  readonly preserveOnReset?: ReadonlyArray<string>;
  readonly now?: Date;
}) =>
  Effect.gen(function* () {
    const nowIso = (p.now ?? new Date()).toISOString();
    const purge = p.cardTouchedDeps || p.untrustedCard === true;
    const res = yield* Effect.tryPromise({
      try: () =>
        resetWorktreeSlotInPlace({
          slotPath: p.slot.path,
          targetRef: p.mainRef,
          preserveOnReset: p.preserveOnReset,
          purgeCaches: purge,
        }),
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null)));

    if (res === null) {
      yield* SlotDb.releaseSlot({
        slotId: p.slot.slotId,
        state: "broken",
        baseSha: p.slot.baseSha,
        depsHash: null,
        at: nowIso,
      });
      return { ok: false as const };
    }
    yield* SlotDb.releaseSlot({
      slotId: p.slot.slotId,
      state: "idle",
      baseSha: res.headSha,
      depsHash: purge ? null : p.slot.depsHash,
      at: nowIso,
    });
    return { ok: true as const, headSha: res.headSha };
  });
