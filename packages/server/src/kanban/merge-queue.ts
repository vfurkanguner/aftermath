import { maskSecrets, maskSecretsDeep, NO_RUN_ENV, type ProjectRunEnv } from "../environments/environment.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MERGE_CHECK_MAX_CHARS,
  MERGE_CHECKS_MAX,
  type CheckOs,
  type MergeQueuedBy,
  type MergeState,
  type ProjectPackageManager,
  type ProjectProfile,
  type MergeRunnerChoice,
  type RiskLevel,
  type SandboxPolicy,
  type SandboxSkips,
} from "@aftermath/contracts";
import { Cause, Effect, Option, Schema, type Scope, Semaphore } from "effect";
import type { SavedApproval } from "../db/card-runs.js";
import { MERGE_QUEUE_STATES } from "../db/cards.js";
import { type GitRefMoveRow, mergeReason, revertReason } from "../db/git-ref-moves.js";
import {
  cardTreeFacts,
  commitMerge,
  isAncestor,
  mergedPaths,
  abortCardMerge,
  type CardMerge,
  mergeTargetIntoCard,
  mergeTree,
  prepareMergeWorktree,
  type RevertCommit,
  revertInWorktree,
} from "../git/merge.js";
import { baseHolds } from "../git/already-on-main.js";
import { mergeFastForward, type RefMoveLog, readHeads } from "../git/sync.js";
import { gitBaseEnv } from "../git/env.js";
import { projectGitDir } from "../git/project-git-dir.js";
import { runRemoteGit } from "../git/remote.js";
import { type ChangedFile, type HarnessGit, harnessGit } from "../git/worktree.js";
import { type CheckOutcome, checkCacheEnv, MERGE_CHECK_TIMEOUT_MS, runCheck } from "./merge-checks.js";
import { type RemoteCheckOutcome, type RemoteCheckSpec, runnerRepoKey } from "../machines/runner-checks.js";
import { copyWorktreeFiles, parseWorktreeFiles, type Service, servicesDown, servicesDownReason } from "./worktree-env.js";
import { DEPS_STEP_LABEL, type DepsOutcome, type DepsSpec, isInstallCheck, prepareDependencies } from "./merge-deps.js";
import { nodeHintFor } from "./node-version-hint.js";
import { type PinContext, projectName, readPinnedManager, resolveProjectManager, sandboxedPinnedEnv } from "./package-manager-pin.js";
import {
  classifyCheckFailure,
  downloadAttemptLine,
  downloadAttemptReason,
  HARNESS_REASON_COPY,
  mergeSandboxSkips,
} from "./harness-failures.js";
import type { HarnessFailure, HarnessOutcome } from "./harness-write.js";
import {
  type CheckError,
  errorList,
  isStaticCheck,
  type MainHealth,
  mainHealthChecks,
  mainHealthOf,
  noteMainHead,
  parseCheckErrors,
  recordMainHealth,
  redAt,
} from "./main-health.js";
import {
  defaultProbe,
  environmentSkips,
  type MergeEnvironment,
  mainRedCause,
  type RequirementProbe,
  readMergeEnvironment,
} from "./merge-environment.js";
import { profileChecks, shWord, unitTestCheck, unitTestPackage, VP_TYPECHECK, workspacePackages } from "./project-profile.js";
import { productChangesSince } from "./test-paths.js";
import { reportResultNames } from "./test-run.js";
import { orderStacksBottomUp } from "./stack-sync.js";
import { verifyConflictResolution, type ConflictResolutionStats } from "./conflict-fixer.js";
import { executeMergeTrainBatch, planMergeBatch } from "./merge-train.js";
import {
  checkLocalHeavyOs,
  probeLocalHeavyRequirements,
  type LocalHeavyCapabilityResult,
  type PreMergeHeavyChecksResult,
  type WorkflowHeavyCheckCandidate,
} from "./workflow-v2-runtime.js";
import { MAIN_INSTALL_STEP, type MainInstall, refreshMainInstall } from "./worktree-modules.js";

/**
 * 2026-12-10: after a merge landed on main, its install brought up to its lockfile under the git
 * lock (only when pnpm's record of the last install differs: a merge without dependency changes
 * costs two file reads). Logged; a failure is a harness error for the owner on the merged card.
 */
export const afterMergeInstall = (
  deps: Pick<MergeDeps, "withGit" | "refreshMain" | "mainInstallFailed">,
  projectId: string,
  cardId: string,
  root: string,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const result = yield* deps.withGit(projectId, (deps.refreshMain ?? ((r: string) => refreshMainInstall({ root: r })))(root));
    if (result.kind === "installed") yield* Effect.logInfo(`merge ${cardId}: ${MAIN_INSTALL_STEP} ran in the checkout`);
    if (result.kind === "failed") {
      yield* Effect.logWarning(`merge ${cardId}: ${MAIN_INSTALL_STEP} failed`);
      if (deps.mainInstallFailed !== undefined) yield* deps.mainInstallFailed(cardId, result.reason);
    }
  });

/** AFT-576: the checkout's pin, resolved, for a sandboxed check in `tree` (`sandboxedPinnedEnv`). */
export const defaultPinnedCheckEnv = async (root: string, tree: string, ctx?: PinContext) =>
  sandboxedPinnedEnv(await resolveProjectManager(root), root, tree, undefined, undefined, ctx);

/*
 * C3 merge queue (spec `2026-12-06-c3-merge-queue-design.md`): the pure parts. A card that enters
 * Merge (2026-12-07: the column between Test and Done) joins its project's queue; the queue merges
 * one card at a time into the branch the card started from, and only then moves it into Done
 * (`land`): Done means "on main". `mergeOne` (Task 2) does the git; these decide order, refusals
 * and the target.
 */

/** 2026-12-07: the column the queue lives in. */
export const MERGE_COLUMN = "merge";

/** What the queue order reads of a card. */
export type QueueCard = {
  readonly id: string;
  readonly column: string;
  readonly mergeState: string | null;
  readonly mergeQueuedAt: number | null;
};

const inQueue = new Set<string>(MERGE_QUEUE_STATES);

/**
 * The project's merge queue, next first: the cards in Merge that are queued, merging or waiting,
 * by `merge_queued_at` (then id, so equal times read the same every time). Dependency order needs
 * nothing here: the dispatcher starts a card only once its dependencies are reachable.
 */
export const queueOrder = <C extends QueueCard>(cards: ReadonlyArray<C>): ReadonlyArray<C> =>
  cards
    .filter((c) => c.column === MERGE_COLUMN && c.mergeState !== null && inQueue.has(c.mergeState))
    .toSorted((a, b) => (a.mergeQueuedAt ?? 0) - (b.mergeQueuedAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** 1-based queue positions by card id (`BoardCard.merge.position`, "Queued for merge (Nth)"). */
export const queuePositions = (cards: ReadonlyArray<QueueCard>): ReadonlyMap<string, number> =>
  new Map(queueOrder(cards).map((c, i) => [c.id, i + 1] as const));

/**
 * Whether the card's review approval covers its current changes: the same test as
 * `approvalAfterCommit` (`pipeline.ts`): no product change since the approval (test files a test
 * turn added are fine). No approval, or changes that could not be read (null): not covered.
 */
export const approvalCovers = (p: {
  readonly approval: Pick<SavedApproval, "files"> | null;
  readonly files: ReadonlyArray<ChangedFile> | null;
}): boolean => p.approval !== null && p.files !== null && productChangesSince(p.approval, p.files).length === 0;

export type MergeRefusal = { readonly kind: "ok" } | { readonly kind: "refuse"; readonly reason: string };

export const DIRTY_REASON = "uncommitted changes in the card's worktree";
export const NOT_AHEAD_REASON = "no commits beyond the base";
export const NOT_APPROVED_REASON = "changed after its approval";
/** 2026-12-07: the card's worktree existed and is gone: its code cannot be merged (or shown on main). */
export const WORKTREE_GONE_REASON = "the card's worktree is gone";

/**
 * §2 step 1: whether the pinned head may be merged. Refused when the worktree has uncommitted
 * changes, has no commits beyond its base, or the approval does not cover it; the approval check
 * is skipped for a card the owner queued (owner exemption), the other two are not.
 */
export const mergePreconditions = (p: {
  readonly approvalCovers: boolean;
  readonly dirty: boolean;
  readonly ahead: number;
  readonly queuedBy: MergeQueuedBy;
}): MergeRefusal => {
  if (p.dirty) return { kind: "refuse", reason: DIRTY_REASON };
  if (p.ahead <= 0) return { kind: "refuse", reason: NOT_AHEAD_REASON };
  if (!p.approvalCovers && p.queuedBy !== "owner") return { kind: "refuse", reason: NOT_APPROVED_REASON };
  return { kind: "ok" };
};

export type TargetCheck = { readonly kind: "ok"; readonly target: string } | { readonly kind: "wait"; readonly reason: string };

const branchName = (ref: string) => (ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref);

/**
 * §2 step 2: the target is the local branch the project checkout is on, and only when it is the
 * branch the card's worktree was based on (`worktrees.base_ref`); otherwise the card waits. The
 * queue never moves a branch that is not checked out.
 */
export const targetCheck = (p: {
  readonly headBranch: string | null;
  readonly detached: boolean;
  readonly baseRef: string | null;
}): TargetCheck => {
  if (p.baseRef === null || p.baseRef === "") return { kind: "wait", reason: "the card's base branch is unknown" };
  if (p.detached || p.headBranch === null) return { kind: "wait", reason: "detached HEAD" };
  const target = branchName(p.baseRef);
  const head = branchName(p.headBranch);
  if (head !== target) return { kind: "wait", reason: `the checkout is on ${head}, not ${target}` };
  return { kind: "ok", target };
};

/** §1: who queues a card entering Done; null with `merge.auto` off (it passes Merge, with a Merge button in Done). */
export const queuedByOnEnterDone = (p: { readonly auto: boolean; readonly by: MergeQueuedBy }): MergeQueuedBy | null =>
  p.auto ? p.by : null;

/**
 * The owner's Merge button (`MergeCard`): why it does nothing, or null to queue the card. A card in
 * Merge the queue does not hold (refused: `failed`, or never queued), or one in Done that passed
 * Merge (the queue off: never queued); never a merged or reverted one, or one already queued.
 */
export const mergeButtonRefusal = (card: { readonly column: string; readonly mergeState: MergeState | null }): string | null => {
  if (card.column !== MERGE_COLUMN && card.column !== "done") return "the card is not in Merge or Done";
  if (card.mergeState === "merged") return "the card is already merged";
  if (card.mergeState === "reverted") return "the card's merge was reverted: its fix card carries the work";
  if (card.mergeState !== null && inQueue.has(card.mergeState)) return "the card is already in the merge queue";
  return null;
};

/** `merge.auto.<projectId>`: on unless set to "false". */
export const parseMergeAuto = (raw: Option.Option<string>): boolean => !(Option.isSome(raw) && raw.value === "false");

/** `merge.paused.<projectId>`: paused only when set to "true". */
export const parseMergePaused = (raw: Option.Option<string>): boolean => Option.isSome(raw) && raw.value === "true";

/**
 * Stands for "the unit tests of the packages the card touched" in `merge.checks` (resolved by the
 * merge step against the card's changed files).
 */
export const AFFECTED_UNIT_TESTS = "affected-unit-tests";
/**
 * Stands for "the e2e tests the card's change affects" in `merge.checks`: the project's selector
 * (`scripts/board-e2e.mjs`, the Test column's own command) against the merge's base, never the
 * whole suite unless the selection states why. Not a default: the Test column already ran them on
 * the card's tree, and the checks run sandboxed (an Electron suite cannot start there).
 */
export const AFFECTED_E2E_TESTS = "affected-e2e-tests";
/** The project's e2e selector, relative to the merged tree's root. */
const E2E_SELECTOR = "scripts/board-e2e.mjs";

/**
 * Owner rule (2026-12-07): merge checks run the affected tests, never a whole suite, wherever an
 * affected form can stand for the command. Only commands whose affected form is known are
 * recognised: this repository's own runners (`vp test` per package, `scripts/board-e2e.mjs`) and,
 * AFT-594, a monorepo's whole suite (turbo, nx, every workspace's `test`, a workspace root's `npm
 * test`). Any other command (jest, a filtered run) is the owner's and runs as written. Null: not a
 * recognised whole-suite command. Whether the affected form applies to a given merge is
 * `resolveChecks`' (review 3: it falls back to the configured command, saying why, never to no
 * check).
 */
const WHOLE_UNIT_SUITE: ReadonlyArray<RegExp> = [
  /^(?:npx\s+)?vp\s+test(?:\s+(?:--run|run))?(?:\s+--passWithNoTests)?$/,
  /^(?:npx\s+)?vp\s+run\s+(?:--no-cache\s+)?(?:-r\s+)?test$/,
];
/**
 * AFT-594: a monorepo's whole test suite through its own tools: turbo, nx, or every workspace's
 * `test` script (`pnpm -r test`, `npm test --workspaces`, …). On broworks the default `pnpm exec
 * turbo run test` ran ~20 apps that main itself could not pass, and every card was held "main is
 * red". The affected form runs only the touched packages' tests (each through the same tools).
 */
const EXEC_PREFIX = String.raw`(?:(?:pnpm exec|npx|yarn|bun x(?: --no-install)?|npm exec(?: --no)?(?: --)?) )?`;
const WHOLE_MONOREPO_SUITE: ReadonlyArray<RegExp> = [
  new RegExp(String.raw`^${EXEC_PREFIX}turbo (?:run )?test(?: --force)?$`),
  new RegExp(String.raw`^${EXEC_PREFIX}nx run-many (?:-t|--target)[ =]test(?: --skip-nx-cache)?$`),
  /^pnpm (?:-r|--recursive)(?: --if-present)? (?:run )?test(?: --if-present)?$/,
  /^npm (?:run test|test) (?:--workspaces|-ws)(?: --if-present)?$/,
  /^yarn workspaces (?:foreach (?:-A|--all) )?run test$/,
  /^bun run --filter '\*' test$/,
];
/** The root `test` script, a whole suite only at a workspace root (`profile.workspaces`). */
const ROOT_TEST_SCRIPT = /^(?:(?:npm|pnpm|yarn) (?:run )?test|bun run test)$/;
const WHOLE_E2E_SUITE: ReadonlyArray<RegExp> = [
  /^(?:npx\s+)?vp\s+run\s+e2e(?::[\w-]+)?$/,
  /^(?:pnpm|npm)\s+(?:run\s+)?e2e(?::[\w-]+)?$/,
  /^(?:AFTERMATH_E2E_\w+=\S+\s+)*node\s+e2e\/run\.mjs(?:\s+--all)?$/,
];
/**
 * `workspace`: the project is a workspace monorepo with a known profile (not Aftermath's own, on
 * Vite+), where a plain root `npm test` runs every package's tests.
 */
export const affectedFormOf = (command: string, workspace = false): typeof AFFECTED_UNIT_TESTS | typeof AFFECTED_E2E_TESTS | null => {
  const c = command.trim().replace(/\s+/g, " ");
  if (WHOLE_UNIT_SUITE.some((re) => re.test(c))) return AFFECTED_UNIT_TESTS;
  if (WHOLE_MONOREPO_SUITE.some((re) => re.test(c))) return AFFECTED_UNIT_TESTS;
  if (workspace && ROOT_TEST_SCRIPT.test(c)) return AFFECTED_UNIT_TESTS;
  if (WHOLE_E2E_SUITE.some((re) => re.test(c))) return AFFECTED_E2E_TESTS;
  return null;
};

/**
 * Stands for "the packaging externals check" in `merge.checks`: `node <PACKAGING_EXTERNALS_SCRIPT>`
 * at the merge's root (builds the server and desktop dists and runs scripts/check-externals.mjs on
 * them, the check `npm run package` refuses on), when the merged tree has that script; nothing
 * otherwise. Every merge, not only a dependency change: a new import alone can add an external.
 */
export const PACKAGING_EXTERNALS = "packaging-externals";
export const PACKAGING_EXTERNALS_SCRIPT = "scripts/check-packaging-externals.mjs";

/**
 * The Aftermath repository's default checks, cheapest first: what `defaultMergeChecks` gives for its
 * profile (Vite+, with the packaging externals script), and the default before any profile is known.
 * The dependency install is not one: the harness does it before the checks (`prepareDependencies`).
 * The task cache is off: the merge is verified for real, never from a cache entry cloned with
 * `node_modules`.
 */
export const DEFAULT_MERGE_CHECKS: ReadonlyArray<string> = [VP_TYPECHECK, AFFECTED_UNIT_TESTS, PACKAGING_EXTERNALS];

/**
 * AFT-562: a project's default checks, from its profile (`profileChecks`: the project's own
 * typecheck and tests, through its own package manager and installed tools, never an `npx` that
 * downloads), then the Aftermath-only checks whose scripts the checkout has (`exists`, relative to
 * its root): `packaging-externals`. `affected-e2e-tests` stays out of every default: the Test column
 * already ran those tests on the card's tree, and the checks run sandboxed.
 */
export const defaultMergeChecks = (profile: ProjectProfile, exists: (path: string) => boolean): ReadonlyArray<string> => [
  ...profileChecks(profile, AFFECTED_UNIT_TESTS, exists),
  ...(exists(PACKAGING_EXTERNALS_SCRIPT) ? [PACKAGING_EXTERNALS] : []),
];

const decodeChecks = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * The default lists of earlier releases, as saved (their install entry already dropped). Any edit
 * in Board settings stores an explicit list, so a board saved before `packaging-externals` joined
 * the default would keep merging without it (follow-ups B). A saved list equal to one of these was
 * never the owner's own choice: it reads as today's default.
 */
const FORMER_DEFAULT_CHECKS: ReadonlyArray<ReadonlyArray<string>> = [
  ["npx vp run -r typecheck", AFFECTED_UNIT_TESTS],
  ["npx vp run --no-cache -r typecheck", AFFECTED_UNIT_TESTS],
];

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((c, i) => c === b[i]);

/** Follow-ups E: a list saved by this release (`{"checks": […]}`): the owner's own, never upgraded. */
const decodeSavedChecks = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ checks: Schema.Array(Schema.String) })));

/**
 * `merge.checks.<projectId>`: the commands, run in order (trimmed). Saved as `{"checks": […]}`
 * (`serializeMergeChecks`); a plain JSON list was saved by an earlier release. Unset, unreadable,
 * or with a blank entry: the default (`defaults`, AFT-562: the project's, `defaultMergeChecks`). An empty list runs no checks. A `pnpm install` entry (saved
 * before the install became the harness's step) is dropped: the harness installs. A plain list
 * equal to an earlier release's default (`FORMER_DEFAULT_CHECKS`) is today's default; a list saved
 * by this release is kept as it is, so the owner can leave `packaging-externals` out.
 */
export const parseMergeChecks = (
  raw: Option.Option<string>,
  defaults: ReadonlyArray<string> = DEFAULT_MERGE_CHECKS,
): ReadonlyArray<string> => {
  if (Option.isNone(raw)) return defaults;
  const saved = decodeSavedChecks(raw.value);
  const legacy = Option.isNone(saved);
  const decoded = Option.isSome(saved) ? Option.some(saved.value.checks) : decodeChecks(raw.value);
  if (Option.isNone(decoded)) return defaults;
  const checks = decoded.value.map((c) => c.trim());
  if (checks.some((c) => c === "")) return defaults;
  const kept = checks.filter((c) => !isInstallCheck(c));
  if (legacy && FORMER_DEFAULT_CHECKS.some((former) => sameList(former, kept))) return defaults;
  // AFT-569: on a non-vp project whose defaults differ from Aftermath's own DEFAULT_MERGE_CHECKS,
  // a verbatim save of DEFAULT_MERGE_CHECKS (or an earlier Aftermath default, e.g. from toggling
  // auto-merge before project profiles existed) maps back to the project's defaults.
  if (
    !sameList(defaults, DEFAULT_MERGE_CHECKS) &&
    (sameList(kept, DEFAULT_MERGE_CHECKS) || FORMER_DEFAULT_CHECKS.some((former) => sameList(former, kept)))
  ) {
    return defaults;
  }
  return kept;
};

/** What `SetMergeSettings` stores under `merge.checks.<projectId>` (read by `parseMergeChecks`). */
export const serializeMergeChecks = (checks: ReadonlyArray<string>): string => JSON.stringify({ checks });

/**
 * `SetMergeSettings`' checks as stored: trimmed, blank ones dropped (an empty list runs no
 * checks); null when there are more than `MERGE_CHECKS_MAX` or one is over `MERGE_CHECK_MAX_CHARS`.
 */
export const cleanMergeChecks = (checks: ReadonlyArray<string>): ReadonlyArray<string> | null => {
  const kept = checks.map((c) => c.trim()).filter((c) => c !== "");
  return kept.length > MERGE_CHECKS_MAX || kept.some((c) => c.length > MERGE_CHECK_MAX_CHARS) ? null : kept;
};

// ---------------------------------------------------------------------------------------------
// §2 `mergeOne`.
// ---------------------------------------------------------------------------------------------

/** One check as run: what the badge shows, where it runs, the command line. */
export interface ResolvedCheck {
  readonly label: string;
  /** Relative to the merge worktree ("" for its root). */
  readonly dir: string;
  readonly command: string;
  /** Unexpanded base command used by `mainRedWhy` so `{files}` with brand-new files never blames `main`. */
  readonly mainCommand?: string;
  /** Optional per-check timeout override (ms); defaults to `MERGE_CHECK_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /** Local-only metadata for workflow heavy checks (evaluated AFTER runner placement & dependency install). */
  readonly heavyOs?: ReadonlyArray<CheckOs>;
  readonly heavyRequires?: ReadonlyArray<string>;
  /**
   * AFT-562: set when the check is skipped, not run: why (a configured Aftermath-only check whose
   * script the merged tree lacks). The merge goes on; the note is the card's activity.
   */
  readonly skip?: string;
}

/**
 * AFT-629: `resolveChecks`, each check with the `merge.checks` entry it came from (its placement's
 * key: a check placed on its own is placed by that entry).
 */
export const resolveCheckEntries = (
  checks: ReadonlyArray<string>,
  ...rest: Parameters<typeof resolveChecks> extends [unknown, ...infer R] ? R : never
): ReadonlyArray<ResolvedCheck & { readonly configured: string }> =>
  checks.flatMap((configured) => resolveChecks([configured], ...rest).map((c) => ({ ...c, configured })));

/**
 * Harness 2026-12-23: the affected e2e check with the core set (`--core <why>`) when main has no
 * recent whole-suite result (`why`; null: verified, the checks as they are).
 */
export const withCoreSet = <C extends { readonly command: string }>(checks: ReadonlyArray<C>, why: string | null): ReadonlyArray<C> =>
  why === null
    ? checks
    : checks.map((c) => (c.command.includes(E2E_SELECTOR) && c.command.includes(MERGE_E2E_OUTPUT) ? { ...c, command: `${c.command} --core ${shWord(why)}` } : c));

/** The checks of a resolved list that run (the skipped ones left out). */
export const runnableChecks = <C extends ResolvedCheck>(checks: ReadonlyArray<C>): ReadonlyArray<C> =>
  checks.filter((c) => c.skip === undefined);

/** AFT-562: a configured check skipped because the merged tree lacks its script (`script`). */
const skippedCheck = (label: string, token: string, script: string): ResolvedCheck => ({
  label,
  dir: "",
  command: "",
  skip: `Merge check skipped: ${token} (this project has no ${script})`,
});

/** Aftermath's own package folders (Vite+): `packages/*`, `apps/*`. */
const PACKAGE_DIR = /^((?:packages|apps)\/[^/]+)\//;

/**
 * AFT-582: walks up from a touched file path to the nearest directory below repo root that holds a
 * `package.json` (skipping `node_modules` and dot-directories like `.github`), supporting 1-level
 * (`web/`), 2-level (`packages/a/`), and 3+-level (`packages/scope/name/`) workspace layouts.
 */
const nearestPackageDir = (path: string, exists: (rel: string) => boolean): string | null => {
  const parts = path.split("/");
  if (parts.length < 2) return null;
  if (parts[0] === "node_modules" || parts[0]!.startsWith(".") || parts[0] === "") return null;
  for (let i = parts.length - 1; i >= 1; i -= 1) {
    if (parts[i - 1] === "node_modules") continue;
    const dir = parts.slice(0, i).join("/");
    if (exists(`${dir}/package.json`)) return dir;
  }
  return null;
};

/**
 * AFT-580: how `affected-unit-tests` resolves for the project: its profile, and its packages'
 * package.json (`readPackage`, relative to the merged tree's root; null when unreadable). Absent:
 * Aftermath's own (Vite+) profile.
 */
export interface UnitTestSource {
  readonly profile: ProjectProfile;
  readonly readPackage: (rel: string) => unknown;
}

/** The `UnitTestSource` of the tree checked out at `root` (null: the project's profile is not given). */
export const unitTestSourceAt = (profile: ProjectProfile | null, root: string): UnitTestSource | null =>
  profile === null
    ? null
    : {
        profile,
        readPackage: (rel) => {
          try {
            return JSON.parse(readFileSync(join(root, rel), "utf8")) as unknown;
          } catch {
            return null;
          }
        },
      };

/** Aftermath's own repository's profile, for a merge whose project profile is not given. */
const AFTERMATH_PROFILE: ProjectProfile = { packageManager: "pnpm", taskRunner: "vp", workspaces: true, scripts: [], workspaceScripts: [] };

/** Where the affected e2e check writes its report, relative to the merge worktree. */
const MERGE_E2E_OUTPUT = ".aftermath/merge-e2e";

/** Changed paths that no unit test can depend on (prose). */
const NOT_TESTED = (path: string) => path.startsWith("docs/") || path.endsWith(".md");

/**
 * The checks to run, in order: each configured command at the root (a `pnpm install` entry
 * dropped: the harness installs). `exists` answers for a path relative to the merged tree's root.
 * - `AFFECTED_UNIT_TESTS` becomes the unit tests of every package (`packages/*`, `apps/*` with a
 *   `package.json` in the merged tree; for a project not on Vite+, any `<top>/<name>`) a path of
 *   the merge touches, by name. AFT-580: each through the project's own tools (`unit`, its profile:
 *   `unitTestCheck`), never a command that can download; a package with no test script is skipped
 *   with a note. Absent `unit`: Aftermath's own (`vp test --run` through the installed vp).
 * - `PACKAGING_EXTERNALS` becomes its script when the merged tree has it.
 * - `AFFECTED_E2E_TESTS` becomes the project's e2e selector against `base` (the merge's target).
 * - AFT-562: either of those two (Aftermath-only) on a tree without its script is skipped with a
 *   note (`skip`), never a failing check: another project has neither script.
 * - A recognised whole-suite command (`affectedFormOf`) runs as its affected form only when that
 *   covers the merge: every changed path (but prose) inside a package with a `package.json` (unit),
 *   or the tree has the e2e selector (e2e). Otherwise it runs as configured, under its own label
 *   (review 3: a configured check never disappears).
 */
export const resolveChecks = (
  checks: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
  exists: (path: string) => boolean,
  base: string | null = null,
  unit: UnitTestSource | null = null,
  envSkips: ReadonlyMap<string, string> = new Map(),
  /** AFT-594 (review): every workspace package folder, for a whole suite with no filter of its own (null: unknown). */
  workspaceDirs: ReadonlyArray<string> | null = null,
): ReadonlyArray<ResolvedCheck> => {
  const profile = unit?.profile ?? AFTERMATH_PROFILE;
  const workspace = unit !== null && profile.workspaces && profile.taskRunner !== "vp";
  const dirs = [
    ...new Set(
      profile.taskRunner === "vp"
        ? paths.flatMap((p) => PACKAGE_DIR.exec(p)?.[1] ?? []).filter((dir) => exists(`${dir}/package.json`))
        : paths.flatMap((p) => nearestPackageDir(p, exists) ?? []),
    ),
  ].sort();
  const packageTests = (of: ReadonlyArray<string>, note: string) =>
    of.map((dir): ResolvedCheck => {
      const label = `unit tests: ${dir}${note}`;
      // AFT-594: a package the merge tree cannot run (declared in aftermath.merge.json): skipped
      // for the environment, never run, never "main is red".
      const env = envSkips.get(dir);
      if (env !== undefined) return { label, dir: "", command: "", skip: `Merge check skipped: ${label} (environment: ${env})` };
      const check = unitTestCheck(profile, dir, unitTestPackage(unit?.readPackage(`${dir}/package.json`) ?? null));
      return check.kind === "run"
        ? { label, dir: check.dir, command: check.command }
        : { label, dir: "", command: "", skip: `Merge check skipped: ${label} (${check.why})` };
    });
  const unitTests = (note: string) => packageTests(dirs, note);
  const hasSelector = base !== null && exists(E2E_SELECTOR);
  const e2eTests = (note: string): ResolvedCheck => ({
    label: `e2e tests: affected${note}`,
    dir: "",
    // `--no-main-check` (review 2026-12-14): the adapter's main check (fresh worktree, install,
    // build, re-run: at least 15 min) cannot fit the merge check's limit, and the merge queue asks
    // main itself (`mainRedWhy`). Without it a real failure timed out as a harness failure.
    command: `node ${E2E_SELECTOR} --base ${base ?? "HEAD"} --no-main-check --output ${MERGE_E2E_OUTPUT}`,
  });
  /**
   * The configured command as written, under its own label: no affected form covers this merge
   * (`why`, kept for the reader of this code). The label stays the command, as the badge, the
   * send-back note and the harness's repeat-failure check name it.
   */
  const asConfigured = (command: string, _why: string): ResolvedCheck => ({ label: command, dir: "", command });
  /**
   * AFT-594 (review): a recognised monorepo whole suite that runs whole (the change touches a path
   * outside the packages: a lockfile, turbo.json, the root package.json; or no package at all), as
   * configured, but never the packages the merge tree cannot run (`envSkips`), each with a note:
   * excluded through the tool's own filter (turbo `--filter=!…`, pnpm `--filter '!./<dir>'`, nx
   * `--exclude`, yarn `--exclude`), or, for a form with none (`npm test --workspaces`, bun, a root
   * script), every other workspace package's own tests (`workspace`). Unknown packages: as configured.
   */
  const wholeSuite = (configured: string): ReadonlyArray<ResolvedCheck> => {
    const skipped = [...envSkips]
      .filter(([dir]) => exists(`${dir}/package.json`))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([dir, why]) => ({ dir, why, name: unitTestPackage(unit?.readPackage(`${dir}/package.json`) ?? null).name }));
    if (skipped.length === 0) return [asConfigured(configured, "the whole suite")];
    const wholeNote = ` (whole suite; configured: ${configured})`;
    const notes = skipped.map(
      ({ dir, why }): ResolvedCheck => ({
        label: `unit tests: ${dir}${wholeNote}`,
        dir: "",
        command: "",
        skip: `Merge check skipped: unit tests: ${dir}${wholeNote} (environment: ${why})`,
      }),
    );
    const c = configured.trim().replace(/\s+/g, " ");
    const withExclusions = (command: string): ReadonlyArray<ResolvedCheck> => [{ label: configured, dir: "", command }, ...notes];
    if (/\bturbo (?:run )?test(?: --force)?$/.test(c)) {
      return withExclusions(`${c} ${skipped.map((p) => `--filter=${shWord(`!${p.name ?? `./${p.dir}`}`)}`).join(" ")}`);
    }
    if (/^pnpm (?:-r|--recursive)\b/.test(c)) {
      return withExclusions(`pnpm ${skipped.map((p) => `--filter ${shWord(`!./${p.dir}`)}`).join(" ")} ${c.slice("pnpm ".length)}`);
    }
    const named = skipped.every((p) => p.name !== null) ? skipped.map((p) => p.name!) : null;
    if (named !== null && /\bnx run-many\b/.test(c)) return withExclusions(`${c} --exclude=${shWord(named.join(","))}`);
    if (named !== null && /^yarn workspaces foreach\b/.test(c)) {
      return withExclusions(c.replace(/ run test$/, ` ${named.map((n) => `--exclude ${shWord(n)}`).join(" ")} run test`));
    }
    if (workspaceDirs !== null) {
      const skippedDirs = new Set(skipped.map((p) => p.dir));
      const rest = workspaceDirs.filter((d) => !skippedDirs.has(d) && exists(`${d}/package.json`)).sort();
      return [...packageTests(rest, wholeNote), ...notes];
    }
    return [asConfigured(configured, "no way to leave the skipped packages out")];
  };
  return checks.flatMap((configured): ReadonlyArray<ResolvedCheck> => {
    // A leftover install entry is the harness's step now (`prepareDependencies`), never a check.
    if (isInstallCheck(configured)) return [];
    if (configured === PACKAGING_EXTERNALS) {
      return exists(PACKAGING_EXTERNALS_SCRIPT)
        ? [{ label: "packaging externals", dir: "", command: `node ${PACKAGING_EXTERNALS_SCRIPT}` }]
        : [skippedCheck("packaging externals", PACKAGING_EXTERNALS, PACKAGING_EXTERNALS_SCRIPT)];
    }
    if (configured === AFFECTED_UNIT_TESTS) return unitTests("");
    if (configured === AFFECTED_E2E_TESTS) {
      return hasSelector ? [e2eTests("")] : [skippedCheck(`e2e tests: affected (no ${E2E_SELECTOR})`, AFFECTED_E2E_TESTS, E2E_SELECTOR)];
    }
    const form = affectedFormOf(configured, workspace);
    const note = ` (affected only; configured: ${configured})`;
    if (form === AFFECTED_UNIT_TESTS) {
      const outside = paths.filter((p) => !NOT_TESTED(p) && !dirs.some((d) => p.startsWith(`${d}/`)));
      if (outside.length > 0) return wholeSuite(configured);
      if (dirs.length === 0) return wholeSuite(configured);
      return unitTests(note);
    }
    if (form === AFFECTED_E2E_TESTS) {
      return hasSelector ? [e2eTests(note)] : [asConfigured(configured, `no ${E2E_SELECTOR} to select e2e tests with`)];
    }
    return [{ label: configured, dir: "", command: configured }];
  });
};

/**
 * AFT-594: the packages the merge tree (`tree`) cannot run, by folder (why). The tree's files are
 * the project's Worktree files, copied before this (AFT-596's copier: ignored files only, never
 * over one there); this copies nothing.
 */
const prepareMergeEnvironment = async (
  probeOf: MergeDeps["requirementProbe"],
  tree: string,
  environment: MergeEnvironment,
): Promise<ReadonlyMap<string, string>> => {
  if (environment.packages.size === 0) return new Map();
  const probe = probeOf?.(tree) ?? defaultProbe((rel) => existsSync(join(tree, rel)));
  return environmentSkips(environment, probe);
};

/**
 * AFT-594 (review): the merge tree's workspace package folders, only when a package is skipped for
 * the environment (a whole suite with no filter of its own then runs every other package); null
 * otherwise.
 */
const workspaceDirsFor = (tree: string, envSkips: ReadonlyMap<string, string>): Effect.Effect<ReadonlyArray<string> | null> =>
  envSkips.size === 0 ? Effect.succeed(null) : workspacePackages(tree).pipe(Effect.map((pkgs) => pkgs.map((p) => p.path)));

/** §2 step 6: the target moved during the checks this many times → `failed`. */
export const MAX_TARGET_TRIES = 3;
export const TARGET_MOVING_REASON = "target kept moving";
export const LOCAL_CHANGES_REASON = "local changes in the checkout";
export const GIT_BUSY_REASON = "git is busy in the checkout";
export const SANDBOX_UNAVAILABLE_REASON = "the check sandbox is unavailable";
/** AFT-629: no machine may run a check now (its placement): the card waits. */
export const noRunnerReason = (label: string, why: string): string => `no machine may run ${label} now (${why})`;
/** AFT-629: the badge of a check running on a runner machine. */
export const runnerCheckLabel = (label: string, machine: string): string => `${label} (on ${machine})`;
const ON_THIS_MAC: MergeRunnerChoice = { kind: "this-mac" };
export const RUN_LIVE_REASON = "a run of the card is live";
export const CARD_MERGE_FAILED_REASON = "git failed (merge into the card)";
/**
 * Follow-ups A: a `waiting` reason the queue clears by itself on its next pass, so it is not the
 * queue failing (no "Merge queue is stuck" notice): the card's own live run, git busy for a moment
 * (the owner's `git status` holding the index lock), and git failing to merge the target into the
 * card (a lock; the sync cycle tries again). Local changes in the checkout are not: they wait for
 * the owner.
 */
export const transientMergeWait = (reason: string | null): boolean =>
  reason === RUN_LIVE_REASON ||
  reason === GIT_BUSY_REASON ||
  (reason?.startsWith(`${CARD_MERGE_FAILED_REASON}: `) ?? false) ||
  heldAtSha(reason) !== null;

/*
 * 2026-12-11 (board steward): while main is red, a card whose merge check fails holds instead of
 * going back to work. Main is red when the nightly's "main is red" card is open (`mainRed`), or
 * when the failing check fails on main alone too (run once per main commit and check). The card
 * waits with `mainRedHoldReason`, which names main's commit: later passes leave it waiting while
 * main is still there, and check it again once main moves (the fix landed). Never for the fixing
 * card itself (`openMainRedTitle`).
 */
const MAIN_RED_HOLD = /^Main is red at ([0-9a-f]{7,64}) /;

/** The `waiting` reason of a card held while main is red at `sha` (`why`: the nightly or the check). */
export const mainRedHoldReason = (sha: string, why: string, errors: ReadonlyArray<CheckError> = []): string =>
  `Main is red at ${sha.slice(0, 12)} (${why}): waiting for main to go green` + (errors.length === 0 ? "" : `\n\n${errorList(errors)}`);

/** The main commit a held card waits on, or null when its reason is not a red-main hold. */
export const heldAtSha = (reason: string | null): string | null => (reason === null ? null : (MAIN_RED_HOLD.exec(reason)?.[1] ?? null));

/** The `why` of a hold the nightly's open "main is red" card made (`mainRedWhy`). */
export const NIGHTLY_WHY = "the nightly: ";
/**
 * Review 2026-12-14: the `why` of a hold an open "main is red" card made that the board opened from
 * cards' test runs (`openMainRedTitle` puts it before that card's title): never the nightly's copy.
 */
export const BOARD_WHY = "the board: ";

/** Whether a `why` names an open "main is red" card (the nightly's or the board's), not a failing check. */
export const whyIsOpenCard = (why: string): boolean => why.startsWith(NIGHTLY_WHY) || why.startsWith(BOARD_WHY);

/** Whether a red-main hold came from an open "main is red" card (it lifts once that card closes). */
export const heldByNightly = (reason: string | null): boolean =>
  heldAtSha(reason) !== null && ((reason?.includes(`(${NIGHTLY_WHY}`) ?? false) || (reason?.includes(`(${BOARD_WHY}`) ?? false));

/** Whether a card held at `held` (a short sha) still waits on main at `head`. */
export const stillHeld = (held: string | null, head: string): boolean => held !== null && head.startsWith(held);

/** Card activity of a red-main hold (exact copy). */
export const mainRedHoldLine = (why: string, errors: ReadonlyArray<CheckError> = []): string =>
  `Merge held: main is red (${why}) → waits, no round spent` + (errors.length === 0 ? "" : `\n${errorList(errors)}`);

/** Per checkout, main commit and check: whether the check failed on main alone (bounded). */
const mainCheckFails = new Map<string, boolean>();
/** AFT-594: the output of a check that failed on main alone (environment or code), same keys. */
const mainCheckTails = new Map<string, string>();
const MAIN_CHECK_CACHE_MAX = 64;
const rememberMainCheck = (key: string, fails: boolean, tail: string | null = null) => {
  if (mainCheckFails.size >= MAIN_CHECK_CACHE_MAX) {
    const oldest = mainCheckFails.keys().next();
    if (oldest.done !== true) {
      mainCheckFails.delete(oldest.value);
      mainCheckTails.delete(oldest.value);
    }
  }
  mainCheckFails.set(key, fails);
  if (tail === null) mainCheckTails.delete(key);
  else mainCheckTails.set(key, tail);
};
/** TEST seam: forgets every main check result. */
export const clearMainCheckCache = () => {
  mainCheckFails.clear();
  mainCheckTails.clear();
};

/** A `merge-tree` that failed for another reason than a conflict. */
export const mergeTreeFailedReason = (message: string): string => `git merge-tree failed: ${message}`;

/** §2a: the conflict note (spec copy). */
export const conflictNote = (target: string, files: ReadonlyArray<string>): string =>
  `Conflict with ${target} in: ${files.length === 0 ? "(no file listed)" : files.join(", ")}. Resolve the markers and commit the merge.`;

/**
 * §2 step 5: the check failure note: the command, the errors parsed from its output (AFT-593:
 * tsc/eslint-style `file:line` lines), and the output's last lines.
 */
export const checkFailedNote = (label: string, outcome: Extract<CheckOutcome, { kind: "failed" }>): string => {
  const errors = parseCheckErrors(outcome.tail);
  return (
    `Merge check failed: ${label}${outcome.timedOut ? " (timed out)" : outcome.exitCode === null ? "" : ` (exit ${outcome.exitCode})`}` +
    (errors.length === 0 ? "" : `\n\nErrors:\n${errorList(errors)}`) +
    (outcome.tail === "" ? "" : `\n\n${outcome.tail}`)
  );
};

/** The merge commit's message: "Merge aftermath/aft-12-x: AFT-12 X" (no key: a card from before 0081). */
export const mergeMessage = (branch: string, title: string, key?: string): string =>
  `Merge ${branch}: ${key === undefined || key === "" ? "" : `${key} `}${title}`;

/** What `mergeOne` reads of a card. */
export interface MergeCard {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  /** Card keys: "AFT-12", put in the merge commit's subject. Absent: none. */
  readonly key?: string;
  readonly column: string;
  readonly mergeState: MergeState | null;
  /** 2026-12-11: the merge state's reason (a red-main hold names main's commit). Absent: none. */
  readonly mergeReason?: string | null;
  /** AFT-572: when the card entered the queue; keys retry streaks to the enqueue. */
  readonly mergeQueuedAt?: number | null;
  readonly queuedBy: MergeQueuedBy | null;
  /**
   * 2026-12-07: the card had a worktree once (its row, any state). One that is gone (removed by
   * hand, or after an earlier merge) is refused, never landed as "nothing to merge": nothing proves
   * its code is on main. Absent: never had one.
   */
  readonly hadWorktree?: boolean;
  /** Card risk level (including owner-raised `risk_raised`), used by C0 conflict-fixer and warm-pool isolation. */
  readonly risk?: RiskLevel;
  /** The card's worktree (active), or null. */
  readonly worktree: {
    readonly path: string;
    readonly branch: string;
    readonly baseSha: string;
    readonly baseRef: string | null;
  } | null;
}

/** How the card goes back to work (§2 step 5, §2a). */
export type SendBack =
  | { readonly kind: "conflict"; readonly note: string; readonly baseSha: string }
  | { readonly kind: "check-failed"; readonly note: string; readonly check: string };

export interface MergeDeps {
  /**
   * AFT-594 TEST seam: how a declared requirement is probed in the merge tree (`fileExists`
   * relative to it). Absent: the real file system and a TCP connect.
   */
  readonly requirementProbe?: (mergeTree: string) => RequirementProbe;
  /** The engine's project (card) lock. Never taken while holding `withGit`. */
  readonly withProject: <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** The engine's git lock (the one a worktree create and the sync's fast-forward take). */
  readonly withGit: <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** The project's checkout, or null when it is gone. */
  readonly root: (projectId: string) => Effect.Effect<string | null>;
  readonly card: (cardId: string) => Effect.Effect<MergeCard | null>;
  /** The card's current review approval (`CardRuns.approvalFor`). */
  readonly approval: (cardId: string) => Effect.Effect<Pick<SavedApproval, "files"> | null>;
  /** The card's changes since its base (`changedFiles`); null when unreadable. */
  readonly changedFiles: (worktreePath: string, baseSha: string) => Effect.Effect<ReadonlyArray<ChangedFile> | null>;
  readonly setMerge: (
    cardId: string,
    m: { readonly state: MergeState; readonly reason: string | null; readonly mergedSha?: string },
  ) => Effect.Effect<void>;
  /** §2 step 1: a refusal: `failed` with the reason and an attention on the card. Under `withProject`. */
  readonly refuse: (cardId: string, reason: string) => Effect.Effect<void>;
  /**
   * §2 step 5, §2a: the card back to In progress with the note (and, for a conflict, its worktree's
   * `base_sha` moved to the target), the round counted. Called under `withProject` (it must not
   * take it), only while the card is still in Merge. False when it did not act (the card left Merge,
   * or a run of it is live): nothing about the card changed.
   */
  readonly sendBack: (cardId: string, back: SendBack) => Effect.Effect<boolean>;
  /** `merge.checks.<projectId>`. */
  readonly checks: (projectId: string) => Effect.Effect<ReadonlyArray<string>>;
  /** AFT-562: the project profile's package manager (the dependency step's). Absent: pnpm. */
  readonly packageManager?: (projectId: string) => Effect.Effect<ProjectPackageManager>;
  /**
   * AFT-580: the project profile, which `affected-unit-tests` resolves from (each package's own
   * test script through the project's tools). Absent, or null (unreadable): Aftermath's own (Vite+).
   */
  readonly profile?: (projectId: string) => Effect.Effect<ProjectProfile | null>;
  /** AFT-562: a configured check skipped (its script is missing): the note, on the card. Absent: logged. */
  readonly checkSkipped?: (cardId: string, note: string) => Effect.Effect<void>;
  /**
   * AFT-610: the project environment's vars and secrets a check runs with (the harness's command,
   * never the agent's env), and the secret values masked out of its output. Absent: none.
   */
  readonly projectEnv?: (projectId: string) => Effect.Effect<ProjectRunEnv>;
  /** The suite sandbox policy for a check in `cwd`; undefined: unavailable (the card waits). */
  readonly sandbox: (projectId: string, cwd: string) => Effect.Effect<SandboxPolicy | null | undefined>;
  /**
   * AFT-629: where each merge check runs, by its `merge.checks` entry (its placement: this Mac, a
   * runner machine, or no machine now), and a check's run on a runner. The merge itself (the merge
   * worktree, the merge commit, main and the queue) never leaves this machine. Absent: this Mac.
   */
  readonly runner?: {
    readonly choose: (projectId: string, configured: string) => Effect.Effect<MergeRunnerChoice>;
    readonly run: (machineId: string, spec: RemoteCheckSpec) => Effect.Effect<RemoteCheckOutcome>;
  };
  /** TEST seam: defaults to `runCheck`. */
  readonly runCheck?: (spec: {
    readonly cwd: string;
    readonly command: string;
    readonly sandbox: SandboxPolicy | null;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
  }) => Effect.Effect<CheckOutcome>;
  /**
   * AFT-576: the env that makes a sandboxed check in `tree` run the checkout's (`root`) pinned
   * package manager; defaults to `defaultPinnedCheckEnv`. TEST seam.
   */
  readonly pinnedCheckEnv?: (
    root: string,
    tree: string,
    ctx?: PinContext,
  ) => Promise<{ readonly ok: true; readonly env: Record<string, string> } | { readonly ok: false; readonly reason: string }>;
  /**
   * AFT-598: the hint a failed check gets when the board's Node is far from the one the tree asks
   * for (`.nvmrc`, `engines.node`); defaults to `nodeHintFor`. TEST seam.
   */
  readonly nodeHint?: (tree: string) => Promise<string | null>;
  /** TEST seam: the harness's dependency step before the checks; defaults to `prepareDependencies`. */
  readonly installDeps?: (spec: DepsSpec) => Effect.Effect<DepsOutcome>;
  /** The ref-move log (C2 §4): every move written before it happens. */
  readonly moves: RefMoveLog;
  /**
   * 2026-12-10, after a merge landed (under `withGit`, no project lock): the checkout's install
   * brought up to its lockfile (`refreshMainInstall`), the source of every card worktree's mirror.
   * TEST seam; defaults to `refreshMainInstall`.
   */
  readonly refreshMain?: (root: string) => Effect.Effect<MainInstall>;
  /** The post-merge install failed: a harness error for the owner (logged; no card goes back). */
  readonly mainInstallFailed?: (cardId: string, reason: string) => Effect.Effect<void>;
  /** §2 step 7, after the locks: the worktree and branch removed, reachability refreshed, dispatch. */
  readonly merged: (cardId: string) => Effect.Effect<void>;
  /**
   * 2026-12-07: the harness's move of the card from Merge into Done: its merge landed (`merged`,
   * `merged_sha` written just before), or there is nothing to merge (`nothing`: no worktree, no
   * commits beyond the base, not a git checkout). Called under `withProject` (it must not take it).
   * Absent (older tests): the card stays where it is.
   */
  readonly land?: (cardId: string, how: "merged" | "nothing" | "already") => Effect.Effect<boolean>;
  /** The board changed (badges). */
  readonly changed: (projectId: string) => Effect.Effect<void>;
  /** TEST seam: runs between the checks and the move (outside every lock). */
  readonly beforeMove?: (cardId: string) => Effect.Effect<void>;
  /**
   * A check failed because of the harness (or the network), not the card (`classifyCheckFailure`):
   * no round is spent; the card's streak and attention are written (`harnessFailureWrite`). Called
   * under `withProject` (it must not take it), only while the card is still in Merge on the pinned
   * head. Absent (tests): the card just waits with the raw reason.
   */
  readonly harnessFailure?: (cardId: string, failure: HarnessFailure) => Effect.Effect<HarnessOutcome>;
  /**
   * Every check passed: the tests they skipped (null: none), and the card's harness streak starts
   * over. Called under `withProject`, only while the card is still in Merge.
   */
  readonly checksPassed?: (cardId: string, skips: SandboxSkips | null) => Effect.Effect<void>;
  /**
   * Harness 2026-12-14: the merge check's affected e2e results, once the merge is on main: main's
   * baseline at `sha` (the merged commit, now main's head), source `merge-check`. Best effort.
   */
  /**
   * Harness 2026-12-23: why main counts as unverified (no whole-suite result on it recently), or
   * null. Absent: never (the checks as configured).
   */
  /** Board Workflow v2.1: content-addressed pass reuse & recording for merge checks (optional). */
  readonly attestations?: {
    readonly canReuse: (p: {
      readonly projectId: string;
      readonly cardId: string;
      readonly treePath: string;
      readonly baseSha: string;
      readonly check: ResolvedCheck;
    }) => Effect.Effect<boolean>;
    readonly record: (p: {
      readonly projectId: string;
      readonly cardId: string;
      readonly treePath: string;
      readonly baseSha: string;
      readonly check: ResolvedCheck;
      readonly passed: boolean;
      readonly durationMs: number;
    }) => Effect.Effect<void>;
  };
  /** Board Workflow v2.1: per-step wall-clock telemetry recorder (optional). */
  readonly stepTelemetry?: (p: {
    readonly projectId: string;
    readonly cardId: string;
    readonly stepName: string;
    readonly wallMs: number;
    readonly passed: boolean;
  }) => Effect.Effect<void>;
  /** Board Workflow v2.1: active stacked parent links for bottom-up ordering & parent-before-child gating (optional). */
  readonly stacks?: (projectId: string) => Effect.Effect<ReadonlyArray<{ readonly cardId: string; readonly parentCardId: string }>>;
  /** Board Workflow v2.1: live wake notice callback on merge hold or landing (optional). */
  readonly onWakeNotice?: (p: {
    readonly kind: "card-merged" | "card-merge-held";
    readonly projectId: string;
    readonly cardId: string;
    readonly title: string;
    readonly summary: string;
  }) => Effect.Effect<void>;
  /** Board Workflow v2.1 (Phase 1): fixed-path warm worktree slot pool for merge checks (optional). */
  readonly worktreePool?: {
    readonly acquire: (p: {
      readonly projectId: string;
      readonly cardId: string;
      readonly commitSha: string;
      readonly mainRef: string;
    }) => Effect.Effect<{
      readonly slotId: string;
      readonly path: string;
      readonly preserveOnReset?: ReadonlyArray<string>;
      readonly release: (poisoned: boolean) => Effect.Effect<void>;
    } | null>;
  };
  /** Board Workflow v2.1 (Phase 4): detached-index bounded in-queue mechanical conflict fixer with C0 verification (optional). */
  readonly resolveConflict?: (p: {
    readonly projectId: string;
    readonly cardId: string;
    readonly baseSha: string;
    readonly headSha: string;
    readonly targetSha: string;
    readonly cardRisk: RiskLevel;
  }) => Effect.Effect<
    | {
        readonly resolved: true;
        readonly resolvedTreeSha: string;
        readonly stats: ConflictResolutionStats;
        readonly maxLines?: number;
        readonly strictPaths?: ReadonlySet<string>;
      }
    | { readonly resolved: false; readonly reason: string }
  >;
  /** Board Workflow v2.1: `tier2PreMerge` heavy check candidates from `aftermath.workflow.json` run inside `mergeOne` (optional). */
  readonly workflowHeavyChecks?: (p: {
    readonly projectId: string;
    readonly treePath: string;
    readonly targetSha: string;
    readonly changedFiles: ReadonlyArray<string>;
    readonly risk: RiskLevel;
  }) => Effect.Effect<PreMergeHeavyChecksResult>;
  /** Optional seam for probing local heavy check `requires` (`env:`/`cmd:`/`tcp:`) AFTER `installInto` (tests). */
  readonly probeHeavyRequirements?: (p: {
    readonly check: Pick<WorkflowHeavyCheckCandidate, "label" | "dir" | "requires">;
    readonly treePath: string;
    readonly extraPath?: string;
  }) => Promise<LocalHeavyCapabilityResult>;
  /** Optional local platform override for OS matching on `this-mac` placements (tests). */
  readonly localPlatform?: NodeJS.Platform;
  /** Board Workflow v2.1 (Phase 5): repo-external hidden holdout verification checks with sanitized output (optional). */
  readonly hiddenChecks?: (p: {
    readonly projectId: string;
    readonly cardId: string;
    readonly treePath: string;
  }) => Effect.Effect<{ readonly passed: boolean; readonly label?: string; readonly sanitizedNote?: string }>;
  /** Board Workflow v2.1 (Phase 4): Merge Train adaptive batching + binary-search bisect (optional). */
  readonly mergeTrain?: {
    readonly batchSize: (projectId: string) => Effect.Effect<number>;
    readonly verifyBatch: (p: {
      readonly projectId: string;
      readonly cards: ReadonlyArray<MergeCard>;
    }) => Effect.Effect<{ readonly passed: boolean; readonly reason?: string }>;
  };
  readonly mainUnverified?: (projectId: string) => Effect.Effect<string | null>;
  readonly mergedTestResults?: (
    projectId: string,
    sha: string,
    results: ReadonlyArray<{ readonly name: string; readonly failed: boolean }>,
  ) => Effect.Effect<void>;
  /**
   * 2026-12-11 (board steward): the nightly says main is red (its open "main is red" card's title,
   * never `cardId` itself), or null. Absent: only the check on main decides.
   */
  readonly mainRed?: (projectId: string, cardId: string) => Effect.Effect<string | null>;
  /**
   * 2026-12-11 (board steward): a card now held while main is red (its `waiting` state written just
   * before): its activity and its Metrics stall. Called under `withProject`. Absent: nothing more.
   * AFT-593: `errors`, the failing check's errors on main (parsed), when it is a check that fails on main.
   */
  readonly held?: (cardId: string, why: string, mainSha: string, errors: ReadonlyArray<CheckError>) => Effect.Effect<void>;
  /**
   * AFT-593: main's health was checked at a new commit (`checkMainHealth`): `before`, the record it
   * replaced (null: none). Absent: only recorded (`mainHealthOf`).
   */
  readonly mainHealthChanged?: (health: MainHealth, before: MainHealth | null) => Effect.Effect<void>;
  /**
   * AFT-561: before every merge attempt, the project's base fetched and fast-forwarded (the git
   * sync's own step, `syncBeforeMerge`: a sync already in flight is waited for; only a clean
   * checkout on its upstream branch with `git.sync` on moves, otherwise the base is fetched but the
   * local branch is used as it is; a project with no remote is skipped quietly). Never fails.
   * Absent (tests): the local branch as it is.
   */
  readonly syncBase?: (projectId: string) => Effect.Effect<void>;
  /** AFT-561: a line on the card's activity. Absent (tests): none. */
  readonly activity?: (cardId: string, line: string) => Effect.Effect<void>;
  /**
   * AFT-596: the project's Worktree files and Services settings (each one entry per line): the
   * files copied into the merge tree, the services checked before the checks. Absent: neither.
   */
  readonly environment?: (projectId: string) => Effect.Effect<{ readonly files: string; readonly services: string }>;
  /** TEST seam: the services that do not answer; defaults to `servicesDown` (a TCP connect each). */
  readonly servicesDown?: (text: string) => Effect.Effect<ReadonlyArray<Service>>;
}

export type MergeResult =
  | { readonly kind: "merged"; readonly sha: string }
  /** AFT-561: the card's head was already on its base: marked merged and moved to Done, no merge made. */
  | { readonly kind: "already-merged"; readonly sha: string; readonly base: string }
  | { readonly kind: "waiting"; readonly reason: string }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "conflict"; readonly files: ReadonlyArray<string> }
  | { readonly kind: "check-failed"; readonly check: string }
  /** 2026-12-07: nothing to merge (no worktree, no commits beyond the base): the card went on to Done. */
  | { readonly kind: "nothing"; readonly reason: string }
  /** The card left Merge, or is no longer queued, or moved on (a commit): nothing done. */
  | { readonly kind: "skipped"; readonly reason: string };

const inQueueState = (s: MergeState | null) => s !== null && inQueue.has(s);

/**
 * AFT-561: the sha of the card's base branch as it is now (`refs/heads/<base>`, local only: a
 * remote-tracking ref is writable by a sandboxed card turn, so it never proves a merge), or null.
 */
export const currentBaseSha = (git: HarnessGit, baseRef: string | null): Effect.Effect<string | null> =>
  baseRef === null || baseRef === ""
    ? Effect.succeed(null)
    : git.run(git.realRoot, ["rev-parse", "--verify", "-q", `refs/heads/${branchName(baseRef)}^{commit}`], { readOnly: true }).pipe(
        Effect.map((out) => {
          const sha = out.trim();
          return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? sha : null;
        }),
        Effect.orElseSucceed(() => null),
      );

/**
 * AFT-561: the activity line of a card whose branch was already on its base. AFT-581: naming the
 * base commit that holds it (`baseHolds`) when known.
 */
export const alreadyMergedLine = (base: string, holder?: string): string =>
  holder === undefined ? `Already on ${base}: closed as merged, no merge made` : `Already on ${base} in ${holder.slice(0, 9)}: closed as merged, no merge made`;

/** AFT-561: a waiting merge the queue retries on its own gives up after this many attempts in a row… */
export const MERGE_RETRY_LIMIT = 3;
/** …or once the first of them is this old. */
export const MERGE_RETRY_MAX_MS = 30 * 60_000;
/** Per card: the retried waits in a row, and when the first one was (epoch ms). */
/** AFT-561 / AFT-572: in-memory transient retry streak per card, keyed to its enqueue (`queuedAt`). */
const retryStreaks = new Map<string, { readonly count: number; readonly since: number; readonly queuedAt: number | null }>();
/** TEST seam: forgets every retry streak. */
export const clearMergeRetryStreaks = () => retryStreaks.clear();

/** AFT-561: the network failing a merge check (its line of output kept as the last error). */
const networkWaitReason = (label: string, detail: string) => `${label}: ${HARNESS_REASON_COPY.network} (${detail})`;

/**
 * AFT-561: a `waiting` reason the queue retries by itself, with no one told (git busy or failing,
 * git failing to merge the target into the card, the network failing a check): counted toward
 * `MERGE_RETRY_LIMIT`. Not the card's own live run, nor a red-main hold, nor what already waits
 * for the owner (local changes, the checkout on another branch).
 */
export const retriedMergeWait = (reason: string): boolean =>
  (transientMergeWait(reason) && reason !== RUN_LIVE_REASON && heldAtSha(reason) === null) ||
  reason.startsWith("git failed (") ||
  reason.includes(`: ${HARNESS_REASON_COPY.network}`);

/** AFT-561: the reason a card stops with once its retries ran out: the last error and what to do. */
export const mergeRetryLimitReason = (last: string, attempts: number, ms: number): string =>
  `${attempts} merge attempts failed over ${Math.max(1, Math.round(ms / 60_000))} min (last: ${last}). ` +
  "Check the network and git in the project's checkout, then press Merge again, or move the card to Code Review or Backlog to take it out of the queue";

/** The harness's dependency step for the tree checked out in `dir` (a merge worktree). */
const installTree = (
  deps: Pick<MergeDeps, "installDeps">,
  git: HarnessGit,
  dir: string,
  packageManager: ProjectPackageManager | undefined,
  /** AFT-629: the guards only (every check runs on a runner, which installs there). */
  guardOnly = false,
  /** AFT-598: the project and card its messages name. */
  where?: PinContext,
): Effect.Effect<DepsOutcome> =>
  Effect.gen(function* () {
    const list = (at: string, args: ReadonlyArray<string>) =>
      git.records(at, ["ls-files", "-z", ...args]).pipe(
        Effect.map((files): ReadonlyArray<string> | null => files),
        Effect.orElseSucceed(() => null),
      );
    const packageJsons = ["--", ":(glob)**/package.json"];
    const symlinks = yield* git.records(dir, ["ls-files", "-s", "-z"]).pipe(
      Effect.map((rows): ReadonlyArray<string> | null =>
        rows.flatMap((row) => (row.startsWith("120000 ") ? [row.slice(row.indexOf("\t") + 1)] : [])),
      ),
      Effect.orElseSucceed(() => null),
    );
    return yield* (deps.installDeps ?? prepareDependencies)({
      root: git.realRoot,
      mergePath: dir,
      mergedPackages: yield* list(dir, packageJsons),
      mergedSymlinks: symlinks,
      rootPackages: yield* list(git.realRoot, packageJsons),
      ...(packageManager === undefined ? {} : { packageManager }),
      ...(guardOnly ? { guardOnly: true } : {}),
      ...(where === undefined ? {} : { where }),
    });
  });

/** AFT-593: main commits whose health could not be judged (the harness failed): not retried on every pass. */
const mainHealthUnknown = new Map<string, string>();

/**
 * AFT-593: main's health at its head, before any card reaches Merge. The project's static merge
 * checks (`mainHealthChecks`: typecheck first, then lint) run on main's head in the merge worktree
 * (reset to it, its own dependency step first, sandboxed as a merge check), once per main commit:
 * a head already judged returns its record. The first check that fails (the failure is the
 * tree's, not the harness's) makes main red, with its errors parsed; all passing, green. Recorded
 * (`recordMainHealth`) and told (`mainHealthChanged`); it also answers `mainRedWhy` for the same
 * commit and check. Null: not known (no git, a detached checkout, no static check, or the harness
 * could not run them). Run by each queue pass before its merges (main moved, or board start),
 * holding the merge worktree. Never fails.
 */
const FAST_HEAD_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const checkMainHealth = (deps: MergeDeps, projectId: string): Effect.Effect<MainHealth | null> =>
  Effect.gen(function* () {
    const root = yield* deps.root(projectId);
    if (root === null) return null;
    // Fast path: 1 lightweight read-only `rev-parse` short-circuits `harnessGit` (4 spawns) +
    // `readHeads` (3 spawns) whenever main's HEAD commit is already judged or known-unknown.
    if (projectGitDir(root).ok) {
      const fast = Option.getOrNull(
        yield* runRemoteGit(root, ["rev-parse", "HEAD^{commit}", "--symbolic-full-name", "HEAD"], gitBaseEnv(), {
          mode: "local",
          readOnly: true,
        }).pipe(Effect.option),
      );
      if (fast !== null) {
        const [sha = "", ref = ""] = fast.trim().split("\n");
        if (ref.startsWith("refs/heads/") && FAST_HEAD_SHA.test(sha)) {
          noteMainHead(projectId, sha);
          const before = mainHealthOf(projectId);
          if (before !== null && before.sha === sha) return before;
          if (mainHealthUnknown.get(projectId) === sha) return null;
        }
      }
    }
    const git = Option.getOrNull(yield* harnessGit(root).pipe(Effect.option));
    if (git === null) return null;
    const heads = Option.getOrNull(yield* readHeads(git.realRoot).pipe(Effect.option));
    if (heads === null || heads.ref === "" || heads.head === "") return null;
    const sha = heads.head;
    // AFT-613: main's head is known before it is judged, so a red record of an older commit is no
    // longer told to starting cards while this one is checked (or cannot be).
    noteMainHead(projectId, sha);
    const before = mainHealthOf(projectId);
    if (before !== null && before.sha === sha) return before;
    if (mainHealthUnknown.get(projectId) === sha) return null;
    return yield* Semaphore.withPermit(mainHealthGate, judgeMainHead(deps, projectId, git, sha, before));
  }).pipe(
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(null))),
  );

/**
 * AFT-613: one main check at a time across projects (at board start every project's pass runs
 * one): their installs and typechecks never all run at once.
 */
const mainHealthGate = Semaphore.makeUnsafe(1);

const judgeMainHead = (deps: MergeDeps, projectId: string, git: HarnessGit, sha: string, before: MainHealth | null) =>
  Effect.gen(function* () {
    const unknown = () => {
      mainHealthUnknown.set(projectId, sha);
      return null;
    };
    const commands = yield* deps.checks(projectId);
    if (!commands.some(isStaticCheck)) return unknown();
    const path = Option.getOrNull(yield* prepareMergeWorktree(git, projectId, sha).pipe(Effect.option));
    if (path === null) return null;
    const profile = deps.profile === undefined ? null : yield* deps.profile(projectId);
    const checks = mainHealthChecks(resolveChecks(commands, [], (rel) => existsSync(join(path, rel)), null, unitTestSourceAt(profile, path)));
    if (checks.length === 0) return unknown();
    const packageManager = deps.packageManager === undefined ? undefined : yield* deps.packageManager(projectId);
    const installed = yield* installTree(deps, git, path, packageManager);
    if (installed.kind === "failed") return unknown();
    const pin = yield* Effect.promise(() => (deps.pinnedCheckEnv ?? defaultPinnedCheckEnv)(git.realRoot, path));
    if (!pin.ok) return unknown();
    const run = deps.runCheck ?? runCheck;
    let health: MainHealth = { projectId, sha, state: "green", at: Date.now() };
    for (const check of checks) {
      const policy = yield* deps.sandbox(projectId, path);
      if (policy === undefined) return null;
      // AFT-610: main runs the check with the project's env too (as a card's tree does), or a check
      // that needs a secret would call main red; its output is masked of the secrets.
      const projectEnv = deps.projectEnv === undefined ? NO_RUN_ENV : yield* deps.projectEnv(projectId);
      const outcome = maskSecretsDeep(
        yield* run({
          cwd: check.dir === "" ? path : join(path, check.dir),
          command: check.command,
          sandbox: policy,
          env: { ...projectEnv.env, ...checkCacheEnv(path), ...pin.env },
        }),
        projectEnv.secretValues,
      );
      const key = `${git.realRoot}\0${sha}\0${check.dir}\0${check.command}`;
      if (outcome.kind === "passed") {
        rememberMainCheck(key, false);
        continue;
      }
      const cls = classifyCheckFailure({ label: check.label, exitCode: outcome.exitCode, tail: outcome.tail, timedOut: outcome.timedOut });
      if (cls.origin !== "card") return unknown();
      rememberMainCheck(key, true);
      health = {
        projectId,
        sha,
        state: "red",
        check: check.label,
        exitCode: outcome.exitCode,
        errors: parseCheckErrors(outcome.tail),
        at: Date.now(),
      };
      break;
    }
    recordMainHealth(health);
    mainHealthUnknown.delete(projectId);
    yield* log(`merge queue: main of ${projectId} at ${sha.slice(0, 12)} is ${health.state}${health.state === "red" ? ` (${health.check})` : ""}`);
    if (deps.mainHealthChanged !== undefined) yield* deps.mainHealthChanged(health, before);
    return health;
  }).pipe(
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(null))),
  );

/** TEST seam: forgets which main commits could not be judged. */
export const clearMainHealthUnknown = () => mainHealthUnknown.clear();
const clearMainHealthUnknownOf = (projectId: string) => mainHealthUnknown.delete(projectId);

/**
 * C3 §2: merges one card (`mergeAttempt`). AFT-561: a wait the queue retries silently
 * (`retriedMergeWait`) counts toward a streak; at `MERGE_RETRY_LIMIT` attempts in a row, or
 * `MERGE_RETRY_MAX_MS` after the first, the card stops (`failed`, an attention) with the last
 * error and what to do: it needs the owner. Any other outcome ends the streak.
 */
export const mergeOne = (deps: MergeDeps, cardId: string): Effect.Effect<MergeResult> =>
  Effect.gen(function* () {
    const result = yield* mergeAttempt(deps, cardId);
    if (result.kind !== "waiting" || !retriedMergeWait(result.reason)) {
      retryStreaks.delete(cardId);
      return result;
    }
    const card = yield* deps.card(cardId);
    if (card === null || card.column !== MERGE_COLUMN || !inQueueState(card.mergeState)) {
      retryStreaks.delete(cardId);
      return result;
    }
    const queuedAt = card.mergeQueuedAt ?? null;
    const now = Date.now();
    const existing = retryStreaks.get(cardId);
    const prev = existing !== undefined && existing.queuedAt === queuedAt ? existing : undefined;
    const streak = { count: (prev?.count ?? 0) + 1, since: prev?.since ?? now, queuedAt };
    if (streak.count < MERGE_RETRY_LIMIT && now - streak.since < MERGE_RETRY_MAX_MS) {
      retryStreaks.set(cardId, streak);
      return result;
    }
    retryStreaks.delete(cardId);
    const reason = mergeRetryLimitReason(result.reason, streak.count, now - streak.since);
    const stopped = yield* deps.withProject(
      card.projectId,
      Effect.gen(function* () {
        const still = yield* deps.card(cardId);
        if (still === null || still.column !== MERGE_COLUMN || still.mergeState !== "waiting") return false;
        yield* deps.refuse(cardId, reason);
        return true;
      }),
    );
    if (!stopped) return result;
    yield* deps.changed(card.projectId);
    return { kind: "failed", reason } as const;
  });

/**
 * AFT-561: closes a card whose branch is already on its base: `merged` (its head as the merged
 * sha), into Done, then the cleanup (`merged`). Under `withProject`, the card still in Merge; the
 * cleanup is the caller's, after the lock. Null when its head is not on the base.
 */
const closeIfOnBase = (
  deps: Pick<MergeDeps, "setMerge" | "land" | "activity">,
  git: HarnessGit,
  cardId: string,
  worktree: NonNullable<MergeCard["worktree"]>,
  head: string,
) =>
  Effect.gen(function* () {
    const base = yield* currentBaseSha(git, worktree.baseRef);
    if (base === null) return null;
    // AFT-581: the same check as a Review or Test start: the card's own commits are on the base
    // (merged in, or fast-forwarded onto: its branch's reflog tells), or every one of them is there
    // patch-identical (cherry-picked) with nothing else to merge. AFT-561's rule stays: a head that
    // is an ancestor of the base closes too (the caller already refused a branch with no commits
    // since its base), the activity then naming no commit.
    const held = yield* baseHolds(git, head, base, worktree.branch);
    if (held === null && !(yield* isAncestor(git, head, base).pipe(Effect.orElseSucceed(() => false)))) return null;
    const name = branchName(worktree.baseRef ?? "");
    // No `merged` state with a merged sha: the queue made no merge commit, and Revert (`-m 1` on
    // that sha) would undo the wrong side of the card's own head, a `--no-ff` merge of main into
    // the card after an update from main. Into Done with its merge state cleared (`already`).
    if (deps.land !== undefined) yield* deps.land(cardId, "already");
    else yield* deps.setMerge(cardId, { state: "merged", reason: null });
    if (deps.activity !== undefined) yield* deps.activity(cardId, alreadyMergedLine(name, held?.holder));
    return name;
  });

export type CloseMergedResult = { readonly kind: "closed"; readonly base: string } | { readonly kind: "refused"; readonly reason: string };

/** AFT-561: why "Mark merged and close" did nothing, for the owner (with what to do instead). */
export const notOnBaseReason = (base: string): string =>
  `its branch is not on ${base} yet. Let the merge queue merge it (Merge again), or move it to Code Review or Backlog to take it out of the queue`;

/**
 * AFT-561: the owner's "Mark merged and close" of a card in Merge: allowed only when the card's
 * branch head is an ancestor of its base (fetched and fast-forwarded first). Then it is `merged`
 * and goes to Done, its worktree and branch removed, as if the queue had merged it.
 */
export const closeMerged = (deps: MergeDeps, cardId: string): Effect.Effect<CloseMergedResult> =>
  Effect.gen(function* () {
    const refused = (reason: string) => ({ kind: "refused", reason }) as CloseMergedResult;
    const first = yield* deps.card(cardId);
    if (first === null) return refused("card gone");
    if (first.column !== MERGE_COLUMN) return refused("the card is not in Merge");
    if (first.mergeState === "merging") return refused("the merge queue is merging it right now: wait for it to finish");
    const root = yield* deps.root(first.projectId);
    const git = root === null ? null : Option.getOrNull(yield* harnessGit(root).pipe(Effect.option));
    if (git === null) return refused("the project is not a git checkout");
    if (deps.syncBase !== undefined) yield* deps.syncBase(first.projectId);
    const result = yield* deps.withProject(
      first.projectId,
      Effect.gen(function* () {
        const card = yield* deps.card(cardId);
        if (card === null || card.column !== MERGE_COLUMN) return refused("the card is not in Merge");
        if (card.mergeState === "merging") return refused("the merge queue is merging it right now: wait for it to finish");
        const w = card.worktree;
        if (w === null) return refused(`${WORKTREE_GONE_REASON}: its branch cannot be checked. Move it to Backlog instead`);
        const facts = Option.getOrNull(yield* cardTreeFacts(git, w.path, w.baseSha).pipe(Effect.option));
        if (facts === null) return refused("the card's worktree could not be read");
        if (facts.dirty) return refused(DIRTY_REASON);
        const base = yield* closeIfOnBase(deps, git, cardId, w, facts.head);
        return base === null ? refused(notOnBaseReason(branchName(w.baseRef ?? "its base"))) : ({ kind: "closed", base } as CloseMergedResult);
      }),
    );
    yield* deps.changed(first.projectId);
    if (result.kind === "closed") yield* deps.merged(cardId);
    return result;
  });

/**
 * C3 §2: one merge attempt. Pins the card's head `H` (under `withProject`), merges `H` (never the
 * branch name) with the target `M` in core, verifies the exact merge commit `S` with the checks in
 * the merge worktree, then (under `withProject` → `withGit`, everything re-checked) moves the
 * checkout's branch only by `git merge --ff-only S`, logged first as `merge:<cardId>`.
 * AFT-561: the base is fetched and fast-forwarded first (`syncBase`), and a card whose head is
 * already on its base is closed as merged without a merge.
 */
const mergeAttempt = (deps: MergeDeps, cardId: string): Effect.Effect<MergeResult> =>
  Effect.gen(function* () {
    const first = yield* deps.card(cardId);
    if (first === null) return { kind: "skipped", reason: "card gone" } as const;
    const projectId = first.projectId;
    // AFT-561: never merge onto a stale base: fetch and fast-forward it first.
    if (deps.syncBase !== undefined) yield* deps.syncBase(projectId);
    const root = yield* deps.root(projectId);
    const git = root === null ? null : Option.getOrNull(yield* harnessGit(root).pipe(Effect.option));
    /** A state written only while the card is still in Merge and in the queue (a move out cleared it). */
    const mark = (state: MergeState, reason: string | null) =>
      deps.withProject(
        projectId,
        Effect.gen(function* () {
          const now = yield* deps.card(cardId);
          if (now === null || now.column !== MERGE_COLUMN || !inQueueState(now.mergeState)) return false;
          yield* deps.setMerge(cardId, { state, reason });
          return true;
        }),
      ).pipe(Effect.tap(() => deps.changed(projectId)));
    /**
     * 2026-12-07: nothing to merge (not a git checkout, no worktree, no commits beyond the base): the
     * card goes on to Done (without `land`, older tests: refused as before). Under `withProject`.
     */
    const land = deps.land;
    const nothing = (reason: string) =>
      land === undefined
        ? Effect.succeed(false)
        : deps.withProject(
            projectId,
            Effect.gen(function* () {
              const now = yield* deps.card(cardId);
              if (now === null || now.column !== MERGE_COLUMN || !inQueueState(now.mergeState)) return false;
              return yield* land(cardId, "nothing");
            }),
          ).pipe(Effect.tap((moved) => (moved ? deps.changed(projectId) : Effect.void)), Effect.tap(() => log(`merge queue: nothing to merge (${reason})`)));
    if (git === null) {
      const reason = "the project is not a git checkout";
      if (yield* nothing(reason)) return { kind: "nothing", reason } as const;
      yield* mark("waiting", reason);
      return { kind: "waiting", reason } as const;
    }

    // 1. Pin and check, under the project lock.
    type Pinned =
      | { readonly kind: "ok"; readonly card: MergeCard; readonly worktree: NonNullable<MergeCard["worktree"]>; readonly head: string }
      | { readonly kind: "skip"; readonly reason: string }
      | { readonly kind: "nothing"; readonly reason: string }
      | { readonly kind: "refuse"; readonly reason: string }
      | { readonly kind: "held"; readonly reason: string }
      | { readonly kind: "already"; readonly sha: string; readonly base: string };
    const pinned: Pinned = yield* deps.withProject(
      projectId,
      Effect.gen(function* () {
        const card = yield* deps.card(cardId);
        if (card === null || card.column !== MERGE_COLUMN) return { kind: "skip", reason: "not in Merge" } as Pinned;
        if (!inQueueState(card.mergeState)) return { kind: "skip", reason: "not queued" } as Pinned;
        // Board steward: held while main is red, and main has not moved: it keeps waiting as it is.
        const held = card.mergeState === "waiting" ? heldAtSha(card.mergeReason ?? null) : null;
        if (held !== null) {
          const heads = Option.getOrNull(yield* readHeads(git.realRoot).pipe(Effect.option));
          // A hold the nightly made lasts only while its "main is red" card is still open.
          const nightlyGreen =
            heldByNightly(card.mergeReason ?? null) && deps.mainRed !== undefined && (yield* deps.mainRed(projectId, cardId)) === null;
          if (heads !== null && stillHeld(held, heads.head) && !nightlyGreen) return { kind: "held", reason: card.mergeReason ?? "" } as Pinned;
        }
        const refuse = (reason: string) => deps.refuse(cardId, reason).pipe(Effect.as({ kind: "refuse", reason } as Pinned));
        /** 2026-12-07: nothing to merge: on to Done (`land`), or refused without it (older tests). */
        const landNothing = (reason: string) =>
          deps.land === undefined
            ? refuse(reason)
            : deps.land(cardId, "nothing").pipe(Effect.as({ kind: "nothing", reason } as Pinned));
        const w = card.worktree;
        if (w === null) {
          return card.hadWorktree === true
            ? yield* refuse(WORKTREE_GONE_REASON)
            : yield* landNothing("the card has no worktree");
        }
        // AFT-561: `ahead` counts against the base as it is now (fetched just before), not the
        // sha the card started from: a branch merged by other means (a pull request, by hand) is
        // not ahead. One with commits of its own that is on the base is closed as merged.
        const base = yield* currentBaseSha(git, w.baseRef);
        const facts = Option.getOrNull(yield* cardTreeFacts(git, w.path, base ?? w.baseSha).pipe(Effect.option));
        if (facts === null) return yield* refuse("the card's worktree could not be read");
        // AFT-572: never close a dirty worktree as merged (it would orphan uncommitted edits).
        if (facts.dirty) return yield* refuse(DIRTY_REASON);
        if (base !== null && facts.head !== w.baseSha) {
          const on = yield* closeIfOnBase(deps, git, cardId, w, facts.head);
          if (on !== null) return { kind: "already", sha: facts.head, base: on } as Pinned;
        }
        const queuedBy = card.queuedBy ?? "pipeline";
        const covers =
          queuedBy === "owner"
            ? true
            : approvalCovers({ approval: yield* deps.approval(cardId), files: yield* deps.changedFiles(w.path, w.baseSha) });
        const verdict = mergePreconditions({ approvalCovers: covers, dirty: facts.dirty, ahead: facts.ahead, queuedBy });
        if (verdict.kind === "refuse" && verdict.reason === NOT_AHEAD_REASON) return yield* landNothing(verdict.reason);
        if (verdict.kind === "refuse") return yield* refuse(verdict.reason);
        yield* deps.setMerge(cardId, { state: "merging", reason: null });
        return { kind: "ok", card, worktree: w, head: facts.head } as Pinned;
      }),
    );
    yield* deps.changed(projectId);
    if (pinned.kind === "skip") return { kind: "skipped", reason: pinned.reason } as const;
    if (pinned.kind === "refuse") return { kind: "refused", reason: pinned.reason } as const;
    if (pinned.kind === "nothing") return { kind: "nothing", reason: pinned.reason } as const;
    if (pinned.kind === "held") return { kind: "waiting", reason: pinned.reason } as const;
    if (pinned.kind === "already") {
      // After the locks, as after a merge: the worktree and branch go, dependents start.
      yield* deps.merged(cardId);
      return { kind: "already-merged", sha: pinned.sha, base: pinned.base } as const;
    }
    const { card, worktree } = pinned;
    let head = pinned.head;
    const waiting = (reason: string) => mark("waiting", reason).pipe(Effect.as({ kind: "waiting", reason } as MergeResult));
    const gitFailed = (step: string) => waiting(`git failed (${step})`);
    /** The card is still in Merge, merging, on `head`. Read under `withProject`. */
    const unchanged = Effect.gen(function* () {
      const now = yield* deps.card(cardId);
      if (now === null || now.column !== MERGE_COLUMN || now.mergeState !== "merging") return "left" as const;
      const facts = Option.getOrNull(yield* cardTreeFacts(git, worktree.path, worktree.baseSha).pipe(Effect.option));
      return facts !== null && facts.head === head && !facts.dirty ? ("same" as const) : ("moved" as const);
    });

    /** The merge check's affected e2e results (harness 2026-12-14), for main's baseline once merged. */
    let e2eResults: ReadonlyArray<{ readonly name: string; readonly failed: boolean }> = [];
    for (let attempt = 0; attempt < MAX_TARGET_TRIES; attempt += 1) {
      e2eResults = [];
      // 2. Target: the branch the checkout is on, and the card's base branch.
      const heads = Option.getOrNull(yield* readHeads(git.realRoot).pipe(Effect.option));
      if (heads === null) return yield* gitFailed("HEAD");
      const target = targetCheck({
        headBranch: heads.ref === "" ? null : heads.ref,
        detached: heads.ref === "",
        baseRef: worktree.baseRef,
      });
      if (target.kind === "wait") return yield* waiting(target.reason);
      const targetSha = heads.head;
      const targetRef = `refs/heads/${target.target}`;

      // 3. The merge, in core.
      let tree = Option.getOrNull(yield* mergeTree(git, targetSha, head).pipe(Effect.option));
      if (tree === null) return yield* gitFailed("merge-tree");
      if (tree.kind === "error") {
        // Not a conflict: git itself failed. Nothing is sent back; the card shows git's message.
        const reason = mergeTreeFailedReason(tree.message);
        yield* mark("failed", reason);
        return { kind: "failed", reason } as const;
      }
      if (tree.kind === "conflict" && deps.resolveConflict !== undefined && card.risk !== "strict") {
        // Board Workflow v2.1 (Phase 4, hardened against B5 & B6): attempt detached-index mechanical
        // resolution BEFORE touching the card worktree or branch (`approvalCovers` stays 100% intact).
        const attemptFix = yield* deps
          .resolveConflict({
            projectId,
            cardId,
            baseSha: worktree.baseSha,
            headSha: head,
            targetSha,
            cardRisk: card.risk ?? "normal",
          })
          .pipe(Effect.catchCause(() => Effect.succeed({ resolved: false as const, reason: "conflict fixer failed" })));
        if (attemptFix.resolved) {
          const verified = verifyConflictResolution({
            stats: attemptFix.stats,
            maxLines: attemptFix.maxLines ?? 60,
            strictPaths: attemptFix.strictPaths,
          });
          if (verified.accepted) {
            yield* log(`merge ${cardId}: mechanical conflict resolved in-queue (detached tree ${attemptFix.resolvedTreeSha.slice(0, 7)})`);
            tree = { kind: "clean", tree: attemptFix.resolvedTreeSha };
          } else {
            yield* log(`merge ${cardId}: conflict fixer rejected (${verified.reason})`);
          }
        }
      }
      if (tree.kind === "conflict") {
        // §2a: back to work with the markers, under the project lock (still in Merge, on `head`).
        const sent = yield* deps.withProject(
          projectId,
          Effect.gen(function* () {
            const now = yield* unchanged;
            // A commit after the pin: queued again, so the next pass re-pins it.
            if (now === "moved") yield* deps.setMerge(cardId, { state: "queued", reason: null });
            if (now !== "same") return null;
            const into = Option.getOrElse(
              yield* mergeTargetIntoCard(git, worktree.path, targetSha).pipe(Effect.option),
              (): CardMerge => ({ kind: "failed", message: "git did not answer", started: false }),
            );
            if (into.kind === "failed") {
              // Git did not merge the target into the card (a lock, a git error): nothing is sent
              // back and `base_sha` stays; a merge git left started is undone. The card waits
              // with git's message and the sync cycle tries it again.
              if (into.started) yield* abortCardMerge(git, worktree.path).pipe(Effect.ignore);
              const reason = `${CARD_MERGE_FAILED_REASON}: ${into.message}`;
              yield* deps.setMerge(cardId, { state: "waiting", reason });
              return { kind: "waiting", reason } as MergeResult;
            }
            const files = into.files;
            const sentBack = yield* deps.sendBack(cardId, { kind: "conflict", note: conflictNote(target.target, files), baseSha: targetSha });
            if (!sentBack) {
              // Not sent back (a run of the card is live): the half-done merge leaves the card's
              // worktree as it was; the card waits (retried on the sync cycle, never in a loop).
              yield* abortCardMerge(git, worktree.path).pipe(Effect.ignore);
              yield* deps.setMerge(cardId, { state: "waiting", reason: RUN_LIVE_REASON });
              return { kind: "waiting", reason: RUN_LIVE_REASON } as MergeResult;
            }
            return { kind: "conflict", files } as MergeResult;
          }),
        );
        yield* deps.changed(projectId);
        return sent ?? ({ kind: "skipped", reason: "the card changed during the merge" } as const);
      }

      // 4. Verify the exact tree: `S` checked out in the merge worktree, the checks sandboxed.
      const merged = Option.getOrNull(
        yield* commitMerge(git, {
          tree: tree.tree,
          target: targetSha,
          head,
          message: mergeMessage(worktree.branch, card.title, card.key),
        }).pipe(Effect.option),
      );
      if (merged === null) return yield* gitFailed("commit-tree");
      const commands = yield* deps.checks(projectId);
      /** AFT-613: main's health checks all ran and passed on the merged tree. */
      let staticGreen = false;
      if (commands.length > 0 || deps.workflowHeavyChecks !== undefined) {
        // AFT-596: the project's environment. A service its checks need that does not answer: the
        // card waits (an environment problem, never a failed check, no round), retried by the sync
        // cycle until it answers.
        const env = deps.environment === undefined ? null : yield* deps.environment(projectId);
        if (commands.length > 0 && env !== null) {
          const down = yield* (deps.servicesDown ?? servicesDown)(env.services);
          if (down.length > 0) return yield* waiting(servicesDownReason(down));
        }
        // Board Workflow v2.1 (Phase 1): prefer a fixed-path warm worktree slot when enabled,
        // releasing it cleanly via `Effect.ensuring` (purging caches on poisoning/failure).
        const warmSlot =
          deps.worktreePool === undefined
            ? null
            : yield* deps.worktreePool
                .acquire({ projectId, cardId, commitSha: merged, mainRef: targetRef })
                .pipe(Effect.catchCause(() => Effect.succeed(null)));
        let slotPoisoned = card.risk === "strict";
        let checkPhaseSucceeded = false;
        const path =
          warmSlot !== null
            ? warmSlot.path
            : Option.getOrNull(yield* prepareMergeWorktree(git, projectId, merged).pipe(Effect.option));
        if (path === null) {
          if (warmSlot !== null) yield* warmSlot.release(true);
          return yield* gitFailed("merge worktree");
        }
        const checkPhaseOutcome = yield* Effect.gen(function* () {
        // AFT-596: the gitignored files the project declared, from its checkout (the merge tree is
        // cleaned of every ignored file each time, so they are copied each time).
        const files = env === null ? [] : parseWorktreeFiles(env.files);
        if (files.length > 0) yield* copyWorktreeFiles({ root: git.realRoot, tree: path, files });
        const paths = Option.getOrElse(yield* mergedPaths(git, targetSha, merged).pipe(Effect.option), () => [] as string[]);
        if (
          paths.some((p) =>
            /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|uv\.lock|poetry\.lock|Package\.swift|Package\.resolved)$/.test(
              p,
            ),
          )
        ) {
          slotPoisoned = true;
        }
        const profile = deps.profile === undefined ? null : yield* deps.profile(projectId);
        // AFT-594: the project's declared environment (from main's checkout, never the card's
        // change): its gitignored files copied in, and the packages the merge tree cannot run.
        const environment = readMergeEnvironment(git.realRoot);
        const envSkips = yield* Effect.promise(() => prepareMergeEnvironment(deps.requirementProbe, path, environment));
        const all = resolveCheckEntries(
          commands,
          paths,
          (rel) => existsSync(join(path, rel)),
          targetSha,
          unitTestSourceAt(profile, path),
          envSkips,
          yield* workspaceDirsFor(path, envSkips),
        );
        for (const check of all) {
          if (check.skip === undefined) continue;
          yield* log(`merge ${cardId}: ${check.skip}`);
          if (deps.checkSkipped !== undefined) yield* deps.checkSkipped(cardId, check.skip);
        }
        // Harness 2026-12-23: main has no recent whole-suite result: the affected e2e check also runs
        // the app's life-cycle tests (`--core`), so a merge never lands on an unverified main
        // unchecked on what every user hits.
        const unverified = deps.mainUnverified === undefined ? null : yield* deps.mainUnverified(projectId);
        const baseResolved = withCoreSet(runnableChecks(all), unverified);
        const heavyPlan: PreMergeHeavyChecksResult =
          deps.workflowHeavyChecks === undefined
            ? { kind: "ok", checks: [], skips: [] }
            : yield* deps
                .workflowHeavyChecks({
                  projectId,
                  treePath: path,
                  targetSha,
                  changedFiles: paths,
                  risk: card.risk ?? "normal",
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.failCause(cause)
                      : Effect.succeed<PreMergeHeavyChecksResult>({
                          kind: "error",
                          reason: `Workflow heavy checks failed: ${Cause.pretty(cause).split("\n")[0] ?? "internal error"}`,
                        }),
                  ),
                );
        if (heavyPlan.kind === "error") {
          return yield* waiting(heavyPlan.reason);
        }
        for (const skipNote of heavyPlan.skips) {
          yield* log(`merge ${cardId}: ${skipNote}`);
          if (deps.checkSkipped !== undefined) yield* deps.checkSkipped(cardId, skipNote);
        }
        if (commands.length === 0 && heavyPlan.checks.length > 0 && env !== null) {
          const down = yield* (deps.servicesDown ?? servicesDown)(env.services);
          if (down.length > 0) return yield* waiting(servicesDownReason(down));
        }
        // Preserve heavy check `timeoutMs` even when the same command is already configured in `merge.checks`.
        const heavyByKey = new Map<string, WorkflowHeavyCheckCandidate>();
        for (const h of heavyPlan.checks) {
          heavyByKey.set(`${h.dir}\0${h.command}`, h);
          if (h.baseCommand !== h.command) heavyByKey.set(`${h.dir}\0${h.baseCommand}`, h);
        }
        const mergedBase = baseResolved.map((c) => {
          const match = heavyByKey.get(`${c.dir}\0${c.command}`) ?? heavyByKey.get(`${c.dir}\0${c.configured}`);
          if (match === undefined) return c;
          return {
            ...c,
            ...(match.timeoutMs !== undefined && c.timeoutMs === undefined ? { timeoutMs: match.timeoutMs } : {}),
          };
        });
        const seenCmds = new Set(mergedBase.flatMap((c) => [`${c.dir}\0${c.command}`, `${c.dir}\0${c.configured}`]));
        const candidateResolved = [
          ...mergedBase,
          ...heavyPlan.checks
            .filter((c) => !seenCmds.has(`${c.dir}\0${c.command}`) && !seenCmds.has(`${c.dir}\0${c.baseCommand}`))
            .map((c): ResolvedCheck & { readonly configured: string } => ({
              label: c.label,
              dir: c.dir,
              command: c.command,
              ...(c.baseCommand !== c.command ? { mainCommand: c.baseCommand } : {}),
              ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}),
              ...(c.os !== undefined && c.os.length > 0 ? { heavyOs: c.os } : {}),
              ...(c.requires !== undefined && c.requires.length > 0 ? { heavyRequires: c.requires } : {}),
              configured: c.baseCommand,
            })),
        ];
        const packageManager = deps.packageManager === undefined ? undefined : yield* deps.packageManager(projectId);
        // AFT-629: where each check runs, chosen BEFORE local OS / tool probing and before anything is
        // installed (a check no machine may run now waits, like a service that is down: retried on the sync cycle).
        const rawPlacements: MergeRunnerChoice[] = [];
        for (const check of candidateResolved) {
          rawPlacements.push(deps.runner === undefined ? ON_THIS_MAC : yield* deps.runner.choose(projectId, check.configured));
        }
        const unplaced = rawPlacements.findIndex((p) => p.kind === "none");
        if (unplaced >= 0) {
          const none = rawPlacements[unplaced] as Extract<MergeRunnerChoice, { kind: "none" }>;
          return yield* waiting(noRunnerReason(candidateResolved[unplaced]!.label, none.why));
        }
        // Check local OS compatibility ONLY for heavy checks placed on `this-mac` (remote runners have their own OS).
        const localPlatform = deps.localPlatform ?? process.platform;
        const resolved: Array<ResolvedCheck & { readonly configured: string }> = [];
        const placements: MergeRunnerChoice[] = [];
        for (let i = 0; i < candidateResolved.length; i += 1) {
          const check = candidateResolved[i]!;
          const placed = rawPlacements[i]!;
          if (placed.kind === "this-mac" && check.heavyOs !== undefined && check.heavyOs.length > 0) {
            const osSkip = checkLocalHeavyOs({ label: check.label, os: check.heavyOs }, localPlatform);
            if (osSkip !== null) {
              yield* log(`merge ${cardId}: ${osSkip}`);
              if (deps.checkSkipped !== undefined) yield* deps.checkSkipped(cardId, osSkip);
              continue;
            }
          }
          resolved.push(check);
          placements.push(placed);
        }
        const anyHere = placements.some((p) => p.kind === "this-mac");
        // Review of AFT-629: the runner installs with the manager the guards checked (`installGuards`:
        // main's pin over the profile's, `effectiveManager`), never the profile's alone, or a card's
        // other manager's lockfile and config would install there unchecked.
        const pinned = placements.some((p) => p.kind === "machine") ? yield* Effect.promise(() => readPinnedManager(git.realRoot)) : null;
        const runnerManager: ProjectPackageManager = pinned?.name ?? packageManager ?? "pnpm";
        /** AFT-629: one check on a runner machine, of the tree `treePath` checked out at `sha`. */
        const onRunner = (machineId: string, check: ResolvedCheck, treePath: string, sha: string, env: Readonly<Record<string, string>>) =>
          deps.runner!.run(machineId, {
            repoKey: runnerRepoKey(projectId),
            sha,
            treePath,
            dir: check.dir,
            command: check.command,
            env,
            packageManager: runnerManager,
            timeoutMs: check.timeoutMs ?? MERGE_CHECK_TIMEOUT_MS,
          });
        /** 5. Back to work with the note; the round is counted. */
        const failCheck = (label: string, note: string) =>
          Effect.gen(function* () {
            const sent = yield* deps.withProject(
              projectId,
              Effect.gen(function* () {
                const now = yield* unchanged;
                if (now === "left") return false;
                // A commit during the checks: the failure is the old head's, so no round is spent;
                // queued again, the next pass re-pins and re-checks the new head.
                if (now === "moved") {
                  yield* deps.setMerge(cardId, { state: "queued", reason: null });
                  return { kind: "skipped", reason: "the card changed during the checks" } as MergeResult;
                }
                const back = { kind: "check-failed", note, check: label } as const;
                if (yield* deps.sendBack(cardId, back)) return { kind: "check-failed", check: label } as MergeResult;
                // Not sent back (a run of the card is live): the card waits (retried on the sync
                // cycle), never left `merging`.
                yield* deps.setMerge(cardId, { state: "waiting", reason: RUN_LIVE_REASON });
                return { kind: "waiting", reason: RUN_LIVE_REASON } as MergeResult;
              }),
            );
            yield* deps.changed(projectId);
            return sent === false ? ({ kind: "skipped", reason: "left Merge" } as MergeResult) : sent;
          });
        /**
         * A check that failed because of the harness: never sent back, no round
         * spent. Below the limit the card waits (the sync cycle tries it again); at the limit it
         * stops (`failed`) and the harness card is opened (`harnessFailure`).
         */
        const harnessCheck = (failure: HarnessFailure) =>
          Effect.gen(function* () {
            const reason = `${failure.where}: ${HARNESS_REASON_COPY[failure.reason]}`;
            const record = deps.harnessFailure;
            if (record === undefined) return yield* waiting(failure.detail);
            const result = yield* deps.withProject(
              projectId,
              Effect.gen(function* () {
                const now = yield* unchanged;
                if (now === "left") return { kind: "skipped", reason: "left Merge" } as MergeResult;
                if (now === "moved") {
                  yield* deps.setMerge(cardId, { state: "queued", reason: null });
                  return { kind: "skipped", reason: "the card changed during the checks" } as MergeResult;
                }
                const out = yield* record(cardId, failure);
                yield* deps.setMerge(cardId, { state: out.stopped ? "failed" : "waiting", reason });
                return (out.stopped ? { kind: "failed", reason } : { kind: "waiting", reason }) as MergeResult;
              }),
            );
            yield* deps.changed(projectId);
            return result;
          });
        /** A refusal no retry clears: failed with an attention (needs-you), never sent back. */
        const refuseForOwner = (reason: string) =>
          Effect.gen(function* () {
            const refused = yield* deps.withProject(
              projectId,
              Effect.gen(function* () {
                const now = yield* deps.card(cardId);
                if (now === null || now.column !== MERGE_COLUMN || now.mergeState !== "merging") return false;
                yield* deps.refuse(cardId, reason);
                return true;
              }),
            );
            yield* deps.changed(projectId);
            return refused ? ({ kind: "failed", reason } as MergeResult) : ({ kind: "skipped", reason: "left Merge" } as MergeResult);
          });
        /** AFT-598: the project and card a package-manager message names (it can reach another chat). */
        const pinWhere: PinContext = {
          project: projectName(git.realRoot),
          card: card.key === undefined || card.key === "" ? `"${card.title}"` : `${card.key} "${card.title}"`,
        };
        /** AFT-576: the pinned manager's env for the sandboxed checks (none: unpinned). */
        let pinEnv: Record<string, string> = {};
        /** The dependency step for the tree checked out in `dir` (the merge worktree). */
        const installInto = (dir: string, guardOnly = false) => installTree(deps, git, dir, packageManager, guardOnly, pinWhere);
        /**
         * Board steward: why main is red for this failed check (the nightly, or the check fails on
         * main alone too: run once per main commit in the merge worktree, reset to main, with its
         * own dependency step first: the reset cleans what the merged tree's step installed), else
         * null. Main's tree that cannot be prepared or installed tells nothing: null (the card's
         * failure stands).
         */
        const mainRedWhy = (check: ResolvedCheck, placed: MergeRunnerChoice = ON_THIS_MAC) =>
          Effect.gen(function* () {
            const nightly = deps.mainRed === undefined ? null : yield* deps.mainRed(projectId, cardId);
            if (nightly !== null) return { why: nightly.startsWith(BOARD_WHY) ? nightly : `${NIGHTLY_WHY}${nightly}`, errors: [] };
            // Always test main with the unexpanded base command so `{files}` referencing brand-new
            // card files never falsely declares main red.
            const mainCmd = check.mainCommand ?? check.command;
            const key = `${git.realRoot}\0${targetSha}\0${check.dir}\0${mainCmd}`;
            let fails = mainCheckFails.get(key);
            if (fails === undefined) {
              const mainPath = Option.getOrNull(yield* prepareMergeWorktree(git, projectId, targetSha).pipe(Effect.option));
              if (mainPath === null) return null;
              if (check.dir !== "" && !existsSync(join(mainPath, check.dir))) return null;
              // AFT-610: the same env the card's tree ran with (its output masked), so a check that
              // needs a project secret never blames main for the secret it lacked.
              const mainEnv = deps.projectEnv === undefined ? NO_RUN_ENV : yield* deps.projectEnv(projectId);
              let ran: CheckOutcome;
              if (placed.kind === "machine") {
                // AFT-629: on the runner the card's check ran on (its setup, its tools), main's tree sent.
                const remote = yield* onRunner(placed.machineId, { ...check, command: mainCmd }, mainPath, targetSha, mainEnv.env);
                // A runner lost or unable tells nothing about main: the card's failure stands.
                if (remote.kind === "lost" || remote.kind === "unavailable") return null;
                ran = remote;
              } else {
                const installed = yield* installInto(mainPath);
                if (installed.kind === "failed") return null;
                // AFT-594: main's tree gets the project's Worktree files too, as the merged tree had
                // them (AFT-596's copier: ignored files only, never over one there).
                if (files.length > 0) yield* copyWorktreeFiles({ root: git.realRoot, tree: mainPath, files });
                const mainPin = yield* Effect.promise(() => (deps.pinnedCheckEnv ?? defaultPinnedCheckEnv)(git.realRoot, mainPath, pinWhere));
                if (!mainPin.ok) return null;
                const policy = yield* deps.sandbox(projectId, mainPath);
                if (policy === undefined) return null;
                ran = yield* (deps.runCheck ?? runCheck)({
                  cwd: check.dir === "" ? mainPath : join(mainPath, check.dir),
                  command: mainCmd,
                  sandbox: policy,
                  env: { ...mainEnv.env, ...checkCacheEnv(mainPath), ...mainPin.env },
                  ...(check.timeoutMs !== undefined ? { timeoutMs: check.timeoutMs } : {}),
                });
              }
              const onMain = maskSecretsDeep(ran, mainEnv.secretValues);
              fails =
                onMain.kind === "failed" &&
                classifyCheckFailure({ label: check.label, exitCode: onMain.exitCode, tail: onMain.tail, timedOut: onMain.timedOut }).origin ===
                  "card";
              rememberMainCheck(key, fails, fails && onMain.kind === "failed" ? onMain.tail : null);
              // AFT-593: what this found is main's health at its commit, with the errors named.
              if (fails && onMain.kind === "failed") {
                const before = mainHealthOf(projectId);
                const health: MainHealth = {
                  projectId,
                  sha: targetSha,
                  state: "red",
                  check: check.label,
                  exitCode: onMain.exitCode,
                  errors: parseCheckErrors(onMain.tail),
                  at: Date.now(),
                };
                recordMainHealth(health);
                if (deps.mainHealthChanged !== undefined) yield* deps.mainHealthChanged(health, before);
              }
            }
            if (!fails) return null;
            // AFT-594: the hold says whether main is red because of its code or its environment.
            return { why: mainRedCause(check.label, mainCheckTails.get(key) ?? null), errors: redAt(projectId, targetSha, check.label)?.errors ?? [] };
          });
        /** Board steward: the card waits while main is red (no round, never sent back). */
        const holdForMain = ({ why, errors }: { readonly why: string; readonly errors: ReadonlyArray<CheckError> }) =>
          Effect.gen(function* () {
            const reason = mainRedHoldReason(targetSha, why, errors);
            const result = yield* deps.withProject(
              projectId,
              Effect.gen(function* () {
                const now = yield* unchanged;
                if (now === "left") return { kind: "skipped", reason: "left Merge" } as MergeResult;
                if (now === "moved") {
                  yield* deps.setMerge(cardId, { state: "queued", reason: null });
                  return { kind: "skipped", reason: "the card changed during the checks" } as MergeResult;
                }
                yield* deps.setMerge(cardId, { state: "waiting", reason });
                if (deps.held !== undefined) yield* deps.held(cardId, why, targetSha, errors);
                return { kind: "waiting", reason } as MergeResult;
              }),
            );
            yield* deps.changed(projectId);
            return result;
          });
        if (resolved.length > 0) {
          // The dependencies: the harness's step, outside the sandbox, running no card code. Its
          // failure is the harness's: the card waits (retried on the sync cycle), never sent back,
          // no round spent; unless the card's own change is at fault (an out-of-date lockfile).
          // AFT-629: with every check on a runner nothing is installed here, but the guards still
          // run here (a changed package-manager config or pin, a symlink out of the tree): the
          // runner's install is unsandboxed too, so it never gets a card's install config.
          if (!(yield* mark("merging", DEPS_STEP_LABEL))) return { kind: "skipped", reason: "left Merge" } as const;
          const installed = yield* installInto(path, !anyHere);
          if (installed.kind === "failed") {
            if (installed.blame === "card") return yield* failCheck(DEPS_STEP_LABEL, installed.reason);
            // No retry clears it: failed with an attention, never sent back (no round spent).
            // AFT-576: an install that failed (or a pinned manager that cannot run) is the
            // owner's at once too, never retried silently: it waits for their Retry.
            if (installed.blame === "owner" || installed.blame === "install") return yield* refuseForOwner(installed.reason);
            // The harness's own failure (a registry, the store): no round, retried once, then the
            // card stops and the harness card is opened.
            return yield* harnessCheck({ origin: "harness", where: DEPS_STEP_LABEL, reason: "deps-install", detail: installed.reason, retried: true });
          }
          // AFT-576: the checks run the project's pinned manager too: fetched outside the sandbox,
          // copied into the merge worktree, run offline in it. A pin that cannot run: the owner's.
          if (anyHere) {
            const pinned = yield* Effect.promise(() => (deps.pinnedCheckEnv ?? defaultPinnedCheckEnv)(git.realRoot, path, pinWhere));
            if (!pinned.ok) return yield* refuseForOwner(pinned.reason);
            pinEnv = pinned.env;
          }
        }
        // Probe local `cmd:` / `env:` / `tcp:` requirements for `this-mac` heavy checks AFTER
        // dependency installation (`installInto`) and `pinEnv` preparation.
        const runnableChecksFinal: Array<{
          readonly check: ResolvedCheck & { readonly configured: string };
          readonly placed: MergeRunnerChoice;
        }> = [];
        const probeHeavy = deps.probeHeavyRequirements ?? probeLocalHeavyRequirements;
        for (let i = 0; i < resolved.length; i += 1) {
          const check = resolved[i]!;
          const placed = placements[i]!;
          if (placed.kind === "this-mac" && check.heavyRequires !== undefined && check.heavyRequires.length > 0) {
            const reqOutcome = yield* Effect.promise(() =>
              probeHeavy({
                check: { label: check.label, dir: check.dir, requires: check.heavyRequires },
                treePath: path,
                ...(pinEnv.PATH !== undefined ? { extraPath: pinEnv.PATH } : {}),
              }),
            ).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.succeed<LocalHeavyCapabilityResult>({
                      kind: "wait",
                      reason: `Workflow heavy check "${check.label}" failed requirement probe: ${Cause.pretty(cause).split("\n")[0] ?? "internal error"}`,
                    }),
              ),
            );
            if (reqOutcome.kind === "wait") {
              return yield* waiting(reqOutcome.reason);
            }
            if (reqOutcome.kind === "skip") {
              yield* log(`merge ${cardId}: ${reqOutcome.reason}`);
              if (deps.checkSkipped !== undefined) yield* deps.checkSkipped(cardId, reqOutcome.reason);
              continue;
            }
          }
          runnableChecksFinal.push({ check, placed });
        }
        const run = deps.runCheck ?? runCheck;
        let skips: SandboxSkips | null = null;
        for (const { check, placed } of runnableChecksFinal) {
          if (!(yield* mark("merging", placed.kind === "machine" ? runnerCheckLabel(check.label, placed.name) : check.label)))
            return { kind: "skipped", reason: "left Merge" } as const;
          // Board Workflow v2.1: sound pass reuse skips identical already-attested checks in 0ms.
          if (
            placed.kind === "this-mac" &&
            deps.attestations !== undefined &&
            (yield* deps.attestations.canReuse({ projectId, cardId, treePath: path, baseSha: targetSha, check }))
          ) {
            yield* log(`merge ${cardId}: reused attested pass for ${check.label}`);
            continue;
          }
          // AFT-610: the project's vars and secrets first, so the cache and the pin win.
          const projectEnv = deps.projectEnv === undefined ? NO_RUN_ENV : yield* deps.projectEnv(projectId);
          const checkStarted = Date.now();
          let ran: CheckOutcome;
          /** Whether the check ran sandboxed (a runner always sandboxes its checks). */
          let sandboxed = true;
          if (placed.kind === "machine") {
            const remote = yield* onRunner(placed.machineId, check, path, merged, projectEnv.env);
            // AFT-629: the runner's own failure (its link lost, or it could not set the check up) is
            // the harness's: no round, never the card's, never "main is red".
            if (remote.kind === "lost" || remote.kind === "unavailable")
              return yield* harnessCheck({
                origin: "harness",
                where: check.label,
                reason: remote.kind === "lost" ? "runner-lost" : "runner-unavailable",
                detail: maskSecrets(`${placed.name}: ${remote.detail}`, projectEnv.secretValues),
                retried: true,
              });
            ran = remote;
          } else {
            const cwd = check.dir === "" ? path : join(path, check.dir);
            const policy = yield* deps.sandbox(projectId, path);
            if (policy === undefined) return yield* waiting(SANDBOX_UNAVAILABLE_REASON);
            sandboxed = policy !== null;
            // Always purge preserved slot caches after card code runs (never denyWrite on
            // node_modules/target, which breaks Vitest `.vite-temp` & Cargo builds; cleaning on
            // release wipes root + nested `packages/*/node_modules`, `.venv`, `target`, `.build`).
            if (warmSlot !== null) slotPoisoned = true;
            ran = yield* run({
              cwd,
              command: check.command,
              sandbox: policy,
              env: { ...projectEnv.env, ...checkCacheEnv(path), ...pinEnv },
              ...(check.timeoutMs !== undefined ? { timeoutMs: check.timeoutMs } : {}),
            });
          }
          const checkDurationMs = Math.max(0, Date.now() - checkStarted);
          // Its output is masked of the secrets before it reaches the card's note or a fix agent.
          const outcome = maskSecretsDeep(ran, projectEnv.secretValues);
          if (deps.stepTelemetry !== undefined) {
            yield* deps.stepTelemetry({
              projectId,
              cardId,
              stepName: `merge:${check.label}`,
              wallMs: checkDurationMs,
              passed: outcome.kind === "passed",
            });
          }
          if (placed.kind === "this-mac" && deps.attestations !== undefined) {
            yield* deps.attestations.record({
              projectId,
              cardId,
              treePath: path,
              baseSha: targetSha,
              check,
              passed: outcome.kind === "passed",
              durationMs: checkDurationMs,
            });
          }
          if (outcome.kind === "failed") {
            // AFT-598: a Node far from the project's is named on the failing check.
            const hint = yield* Effect.promise(() => (deps.nodeHint ?? nodeHintFor)(path).catch(() => null));
            const withHint = (text: string) => (hint === null ? text : `${text}\n\n${hint}`);
            const failure = { label: check.label, exitCode: outcome.exitCode, tail: outcome.tail, timedOut: outcome.timedOut };
            const cls = classifyCheckFailure(failure);
            // AFT-580: in the sandbox a failed name lookup is the check downloading something (npx
            // fetching a bin): no retry clears it, so it is the owner's at once, never transient.
            const download = !sandboxed || cls.origin === "harness" ? null : downloadAttemptLine(failure);
            if (download !== null) return yield* refuseForOwner(downloadAttemptReason(check.label, check.command, download));
            if (cls.origin === "card") {
              const red = yield* mainRedWhy(check, placed);
              if (red !== null) return yield* holdForMain(red);
              return yield* failCheck(check.label, withHint(checkFailedNote(check.label, outcome)));
            }
            // The network: no round, no harness streak; the sync cycle tries it again, and after
            // `MERGE_RETRY_LIMIT` such waits in a row the card needs the owner (`mergeOne`).
            if (cls.origin === "transient") return yield* waiting(networkWaitReason(check.label, cls.detail));
            return yield* harnessCheck({ origin: "harness", where: check.label, reason: cls.reason, detail: withHint(cls.detail), retried: true });
          }
          skips = mergeSandboxSkips(skips, outcome.skips ?? null);
          // Harness 2026-12-14: the affected e2e check's per-test results, for main's baseline (a
          // runner's report stays on the runner: none then).
          if (placed.kind === "this-mac" && check.command.includes(MERGE_E2E_OUTPUT)) {
            const names = yield* Effect.promise(() => reportResultNames(join(path, MERGE_E2E_OUTPUT)));
            if (names !== null)
              e2eResults = [...names.passed.map((name) => ({ name, failed: false })), ...names.failed.map((name) => ({ name, failed: true }))];
          }
        }
        // Board Workflow v2.1 (Phase 5): run repo-external hidden holdout verification checks if configured.
        if (deps.hiddenChecks !== undefined) {
          const hidden = yield* deps
            .hiddenChecks({ projectId, cardId, treePath: path })
            .pipe(Effect.catchCause(() => Effect.succeed({ passed: false, label: "hidden-checks", sanitizedNote: "Hidden check runner failed." })));
          if (!hidden.passed) {
            slotPoisoned = true;
            return yield* failCheck(hidden.label ?? "hidden-checks", hidden.sanitizedNote ?? "Hidden verification check failed.");
          }
        }
        // AFT-613: every check main's health runs (the whole-tree typecheck and lint) passed on
        // this exact tree: once it is main, main is green there without checking it again.
        const ranChecks = new Set(runnableChecksFinal.map(({ check }) => `${check.dir}\0${check.command}`));
        const healthChecks = mainHealthChecks(resolveChecks(commands, [], (rel) => existsSync(join(path, rel)), null, unitTestSourceAt(profile, path)));
        staticGreen = healthChecks.length > 0 && healthChecks.every((c) => ranChecks.has(`${c.dir}\0${c.command}`));
        const passed = deps.checksPassed;
        if (passed !== undefined) {
          const still = yield* deps.withProject(
            projectId,
            Effect.gen(function* () {
              const now = yield* deps.card(cardId);
              if (now === null || now.column !== MERGE_COLUMN) return false;
              yield* passed(cardId, skips);
              return true;
            }),
          );
          if (!still) return { kind: "skipped", reason: "left Merge" } as const;
        }
        checkPhaseSucceeded = true;
        return null;
        }).pipe(
          Effect.ensuring(warmSlot === null ? Effect.void : warmSlot.release(slotPoisoned || !checkPhaseSucceeded)),
        );
        if (checkPhaseOutcome !== null) return checkPhaseOutcome;
      }
      if (deps.beforeMove !== undefined) yield* deps.beforeMove(cardId);

      // 6. The move: project lock, then git lock; everything re-checked right before it.
      type Moved =
        | { readonly kind: "merged" }
        | { readonly kind: "retry" }
        | { readonly kind: "skip"; readonly reason: string }
        | { readonly kind: "wait"; readonly reason: string };
      const moved: Moved = yield* deps.withProject(
        projectId,
        deps.withGit(
          projectId,
          Effect.gen(function* () {
            const now = yield* unchanged;
            if (now === "left") return { kind: "skip", reason: "left Merge" } as Moved;
            if (now === "moved") {
              // A commit after the pin: queued again, so the next pass re-pins (and re-checks the approval).
              yield* deps.setMerge(cardId, { state: "queued", reason: null });
              return { kind: "skip", reason: "the card changed during the merge" } as Moved;
            }
            const heads = Option.getOrNull(yield* readHeads(git.realRoot).pipe(Effect.option));
            if (heads === null) return { kind: "wait", reason: "git failed (HEAD)" } as Moved;
            if (heads.ref !== targetRef) {
              const again = targetCheck({ headBranch: heads.ref === "" ? null : heads.ref, detached: heads.ref === "", baseRef: worktree.baseRef });
              return { kind: "wait", reason: again.kind === "wait" ? again.reason : `the checkout is not on ${target.target}` } as Moved;
            }
            if (heads.head !== targetSha) return { kind: "retry" } as Moved;
            const outcome = yield* mergeFastForward(git.realRoot, deps.moves, {
              projectId,
              ref: targetRef,
              oldSha: targetSha,
              newSha: merged,
              reason: mergeReason(cardId),
            });
            if (outcome === "busy") return { kind: "wait", reason: GIT_BUSY_REASON } as Moved;
            if (outcome === "refused") return { kind: "wait", reason: LOCAL_CHANGES_REASON } as Moved;
            yield* deps.setMerge(cardId, { state: "merged", reason: null, mergedSha: merged });
            // 2026-12-07: on main, so into Done (same lock: nothing sees it merged in Merge).
            if (deps.land !== undefined) yield* deps.land(cardId, "merged");
            return { kind: "merged" } as Moved;
          }),
        ),
      );
      yield* deps.changed(projectId);
      if (moved.kind === "retry") continue;
      if (moved.kind === "skip") return { kind: "skipped", reason: moved.reason } as const;
      if (moved.kind === "wait") return yield* waiting(moved.reason);
      // AFT-613: main is green at the merge commit (its checks just passed on that tree), so the
      // next pass does not install and typecheck it again before the next card's merge.
      if (staticGreen) {
        const before = mainHealthOf(projectId);
        if (before === null || before.sha !== merged) {
          const health: MainHealth = { projectId, sha: merged, state: "green", at: Date.now() };
          recordMainHealth(health);
          clearMainHealthUnknownOf(projectId);
          yield* log(`merge queue: main of ${projectId} at ${merged.slice(0, 12)} is green (its merge checks)`);
          if (deps.mainHealthChanged !== undefined) yield* deps.mainHealthChanged(health, before);
        }
      }
      // Harness 2026-12-14: the merged tree is main now: its affected e2e results are main's.
      if (e2eResults.length > 0 && deps.mergedTestResults !== undefined)
        yield* deps.mergedTestResults(projectId, merged, e2eResults).pipe(
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)),
        );
      // 2026-12-10: main stays installed (every card worktree mirrors it): under the git lock.
      yield* afterMergeInstall(deps, projectId, cardId, git.realRoot);
      // 7. After: the worktree and branch go, dependents start.
      yield* deps.merged(cardId);
      return { kind: "merged", sha: merged } as const;
    }
    yield* mark("failed", TARGET_MOVING_REASON);
    return { kind: "failed", reason: TARGET_MOVING_REASON } as const;
  });

// ---------------------------------------------------------------------------------------------
// §3 Revert.
// ---------------------------------------------------------------------------------------------

/** §3: the card's badge when the revert could not be made by the queue (spec copy). */
export const REVERT_NEEDS_CARD = "Revert needs a card";
export const NOT_MERGED_REASON = "the card is not merged";
export const MERGE_REF_UNKNOWN_REASON = "the branch the card was merged into is unknown";
export const CARD_CHANGED_REASON = "the card changed during the revert";
/** The merge is no longer on the target (a reset, or the branch was rewritten). */
export const notOnTargetReason = (target: string): string => `the merge is no longer on ${target}`;

/** §3: the fix card's title (spec copy). */
export const fixCardTitle = (title: string): string => `Fix: ${title}`;

const short = (sha: string) => sha.slice(0, 7);
const reasonLine = (reason: string) => `Reason: ${reason.trim() === "" ? "(none given)" : reason.trim()}`;
const mergeLine = (card: RevertCard) =>
  `the merge of "${card.title}"${card.branch === null ? "" : ` (branch ${card.branch})`}, merge commit ${card.mergedSha ?? "?"}`;

/** §3: the fix card's body after a clean revert: the owner's reason and the original branch/sha. */
export const revertedFixBody = (card: RevertCard, revertSha: string, reason: string): string =>
  [
    `Reverted ${mergeLine(card)}, as ${short(revertSha)}.`,
    reasonLine(reason),
    "Make the change again with the fix.",
  ].join("\n\n");

/** §3: the fix card's body when the queue could not revert: do the revert by hand. */
export const revertByHandBody = (card: RevertCard, cause: string, reason: string): string =>
  [
    `${REVERT_NEEDS_CARD}: ${mergeLine(card)} was not reverted automatically (${cause}).`,
    `Revert it by hand: \`git revert -m 1 ${card.mergedSha ?? "<merge commit>"}\`, resolve any conflicts, and commit.`,
    reasonLine(reason),
  ].join("\n\n");

/** What `revertMerge` reads of a card. */
export interface RevertCard {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly column: string;
  readonly mergeState: MergeState | null;
  readonly mergedSha: string | null;
  /** The card's branch (its worktree row, removed or not), for the fix card's body. */
  readonly branch: string | null;
}

export interface RevertDeps
  extends Pick<
    MergeDeps,
    | "withProject"
    | "withGit"
    | "root"
    | "setMerge"
    | "checks"
    | "packageManager"
    | "profile"
    | "sandbox"
    | "runCheck"
    | "installDeps"
    | "moves"
    | "changed"
    | "refreshMain"
    | "mainInstallFailed"
    | "environment"
  > {
  readonly revertCard: (cardId: string) => Effect.Effect<RevertCard | null>;
  /** The full ref the card's merge moved (its newest logged `merge:<cardId>`), or null. */
  readonly mergeRef: (projectId: string, cardId: string) => Effect.Effect<string | null>;
  /** Creates the fix card in Todo (outside every lock); its id, or null when it was not made. */
  readonly openFixCard: (card: RevertCard, fix: { readonly title: string; readonly body: string }) => Effect.Effect<string | null>;
  /**
   * 2026-12-07: a reverted card leaves Done (to Backlog, its fix card carrying the work). Called
   * under `withProject` right after the card is marked `reverted`. Absent (older tests): it stays.
   */
  readonly parkReverted?: (cardId: string) => Effect.Effect<boolean>;
  /** TEST seam: runs between the checks and the move (outside every lock). */
  readonly beforeMove?: (cardId: string) => Effect.Effect<void>;
}

export type RevertResult =
  /** The revert commit is on the target; the card is `reverted`; a fix card is in Todo. */
  | { readonly kind: "reverted"; readonly sha: string; readonly fixCardId: string | null }
  /** Nothing moved; the card shows "Revert needs a card"; a fix card to revert by hand is in Todo. */
  | { readonly kind: "needs-card"; readonly cause: string; readonly fixCardId: string | null }
  /** Nothing done (not merged, the checkout elsewhere, git busy): the reason for the owner. */
  | { readonly kind: "refused"; readonly reason: string };

/**
 * C3 §3: reverts a merged card. `git revert --no-edit -m 1 <merged_sha>` is made in the merge
 * worktree on the current target sha, verified by the merge checks, then (under `withProject` →
 * `withGit`, everything re-checked) moved onto the checkout's branch only by `git merge --ff-only`,
 * logged first as `revert:<cardId>`. The card becomes `reverted` and a fix card ("Fix: <title>")
 * is opened in Todo. A revert that does not apply cleanly, fails a check, or that the checkout's
 * local edits block moves nothing: the card shows "Revert needs a card" and the fix card says
 * to revert by hand. MUST NOT run alongside a `mergeOne` of the same project (the merge worktree
 * is shared): `MergeQueue.revert` serialises them.
 */
export const revertMerge = (deps: RevertDeps, cardId: string, reason: string): Effect.Effect<RevertResult> =>
  Effect.gen(function* () {
    const refused = (why: string) => Effect.succeed({ kind: "refused", reason: why } as RevertResult);
    const first = yield* deps.revertCard(cardId);
    if (first === null) return yield* refused("card gone");
    if (first.mergeState !== "merged" || first.mergedSha === null) return yield* refused(NOT_MERGED_REASON);
    const card = first;
    const mergedSha = first.mergedSha;
    const projectId = card.projectId;
    const root = yield* deps.root(projectId);
    const git = root === null ? null : Option.getOrNull(yield* harnessGit(root).pipe(Effect.option));
    if (git === null) return yield* refused("the project is not a git checkout");
    const ref = yield* deps.mergeRef(projectId, cardId);
    if (ref === null || !ref.startsWith("refs/heads/")) return yield* refused(MERGE_REF_UNKNOWN_REASON);
    const target = branchName(ref);
    /** The card is still merged as `mergedSha`. Read under `withProject`. */
    const stillMerged = deps.revertCard(cardId).pipe(
      Effect.map((now) => now !== null && now.mergeState === "merged" && now.mergedSha === mergedSha),
    );

    const needsCard = (cause: string) =>
      Effect.gen(function* () {
        const marked = yield* deps.withProject(
          projectId,
          Effect.gen(function* () {
            if (!(yield* stillMerged)) return false;
            yield* deps.setMerge(cardId, { state: "merged", reason: REVERT_NEEDS_CARD });
            return true;
          }),
        );
        yield* deps.changed(projectId);
        if (!marked) return { kind: "refused", reason: CARD_CHANGED_REASON } as RevertResult;
        const fixCardId = yield* deps.openFixCard(card, { title: fixCardTitle(card.title), body: revertByHandBody(card, cause, reason) });
        return { kind: "needs-card", cause, fixCardId } as RevertResult;
      });

    for (let attempt = 0; attempt < MAX_TARGET_TRIES; attempt += 1) {
      // The target: the checkout on the branch the merge moved, the merge still on it.
      const heads = Option.getOrNull(yield* readHeads(git.realRoot).pipe(Effect.option));
      if (heads === null) return yield* refused("git failed (HEAD)");
      if (heads.ref !== ref) {
        const check = targetCheck({ headBranch: heads.ref === "" ? null : heads.ref, detached: heads.ref === "", baseRef: ref });
        return yield* refused(check.kind === "wait" ? check.reason : `the checkout is not on ${target}`);
      }
      const targetSha = heads.head;
      if (!(yield* isAncestor(git, mergedSha, targetSha).pipe(Effect.orElseSucceed(() => false)))) {
        return yield* refused(notOnTargetReason(target));
      }

      // The revert commit, in the merge worktree on the target.
      const path = Option.getOrNull(yield* prepareMergeWorktree(git, projectId, targetSha).pipe(Effect.option));
      if (path === null) return yield* refused("git failed (merge worktree)");
      const made = Option.getOrElse(
        yield* revertInWorktree(git, path, mergedSha).pipe(Effect.option),
        (): RevertCommit => ({ kind: "failed", message: "git did not answer" }),
      );
      if (made.kind === "failed") return yield* needsCard(`the revert does not apply cleanly: ${made.message}`);
      const revertSha = made.sha;

      // Verified by the merge checks, like a merge.
      const commands = yield* deps.checks(projectId);
      if (commands.length > 0) {
        const paths = Option.getOrElse(yield* mergedPaths(git, targetSha, revertSha).pipe(Effect.option), () => [] as string[]);
        const profile = deps.profile === undefined ? null : yield* deps.profile(projectId);
        // AFT-594: the project's Worktree files (AFT-596's copier), then its packages' declared
        // requirements, as for a merge.
        const revertEnv = deps.environment === undefined ? null : yield* deps.environment(projectId);
        const revertFiles = revertEnv === null ? [] : parseWorktreeFiles(revertEnv.files);
        if (revertFiles.length > 0) yield* copyWorktreeFiles({ root: git.realRoot, tree: path, files: revertFiles });
        const envSkips = yield* Effect.promise(() => prepareMergeEnvironment(undefined, path, readMergeEnvironment(git.realRoot)));
        const resolved = runnableChecks(
          resolveChecks(commands, paths, (rel) => existsSync(join(path, rel)), targetSha, unitTestSourceAt(profile, path), envSkips, yield* workspaceDirsFor(path, envSkips)),
        );
        const packageManager = deps.packageManager === undefined ? undefined : yield* deps.packageManager(projectId);
        if (resolved.length > 0) {
          // The dependencies, as for a merge: the harness's step, outside the sandbox. A harness
          // failure moves nothing and is the owner's to retry; a revert whose own dependency
          // files cannot be installed needs a card.
          const list = (dir: string) =>
            git.records(dir, ["ls-files", "-z", "--", ":(glob)**/package.json"]).pipe(
              Effect.map((files): ReadonlyArray<string> | null => files),
              Effect.orElseSucceed(() => null),
            );
          const symlinks = yield* git.records(path, ["ls-files", "-s", "-z"]).pipe(
            Effect.map((rows): ReadonlyArray<string> | null =>
              rows.flatMap((row) => (row.startsWith("120000 ") ? [row.slice(row.indexOf("\t") + 1)] : [])),
            ),
            Effect.orElseSucceed(() => null),
          );
          const installed = yield* (deps.installDeps ?? prepareDependencies)({
            root: git.realRoot,
            mergePath: path,
            mergedPackages: yield* list(path),
            mergedSymlinks: symlinks,
            rootPackages: yield* list(git.realRoot),
            ...(packageManager === undefined ? {} : { packageManager }),
          });
          if (installed.kind === "failed") {
            if (installed.blame === "harness" || installed.blame === "install") return yield* refused(installed.reason);
            return yield* needsCard(`${DEPS_STEP_LABEL} failed: ${installed.reason}`);
          }
        }
        const run = deps.runCheck ?? runCheck;
        for (const check of resolved) {
          const policy = yield* deps.sandbox(projectId, path);
          if (policy === undefined) return yield* refused(SANDBOX_UNAVAILABLE_REASON);
          const outcome = yield* run({ cwd: check.dir === "" ? path : join(path, check.dir), command: check.command, sandbox: policy });
          if (outcome.kind === "failed") return yield* needsCard(`merge check failed: ${check.label}`);
        }
      }
      if (deps.beforeMove !== undefined) yield* deps.beforeMove(cardId);

      // The move: project lock, then git lock; everything re-checked right before it.
      type Moved =
        | { readonly kind: "reverted" }
        | { readonly kind: "retry" }
        | { readonly kind: "refused"; readonly reason: string }
        | { readonly kind: "blocked"; readonly cause: string };
      const moved: Moved = yield* deps.withProject(
        projectId,
        deps.withGit(
          projectId,
          Effect.gen(function* () {
            if (!(yield* stillMerged)) return { kind: "refused", reason: CARD_CHANGED_REASON } as Moved;
            const now = Option.getOrNull(yield* readHeads(git.realRoot).pipe(Effect.option));
            if (now === null) return { kind: "refused", reason: "git failed (HEAD)" } as Moved;
            if (now.ref !== ref) return { kind: "refused", reason: `the checkout is not on ${target}` } as Moved;
            if (now.head !== targetSha) return { kind: "retry" } as Moved;
            const outcome = yield* mergeFastForward(git.realRoot, deps.moves, {
              projectId,
              ref,
              oldSha: targetSha,
              newSha: revertSha,
              reason: revertReason(cardId),
            });
            if (outcome === "busy") return { kind: "refused", reason: GIT_BUSY_REASON } as Moved;
            if (outcome === "refused") return { kind: "blocked", cause: LOCAL_CHANGES_REASON } as Moved;
            yield* deps.setMerge(cardId, { state: "reverted", reason: null });
            // 2026-12-07: no longer on main, so never in Done (same lock).
            if (deps.parkReverted !== undefined) yield* deps.parkReverted(cardId);
            return { kind: "reverted" } as Moved;
          }),
        ),
      );
      yield* deps.changed(projectId);
      if (moved.kind === "retry") continue;
      if (moved.kind === "refused") return yield* refused(moved.reason);
      if (moved.kind === "blocked") return yield* needsCard(moved.cause);
      // 2026-12-10: a revert can take dependencies out of main: its install follows.
      yield* afterMergeInstall(deps, projectId, cardId, git.realRoot);
      const fixCardId = yield* deps.openFixCard(card, {
        title: fixCardTitle(card.title),
        body: revertedFixBody(card, revertSha, reason),
      });
      return { kind: "reverted", sha: revertSha, fixCardId } as RevertResult;
    }
    return yield* needsCard(TARGET_MOVING_REASON);
  });

// ---------------------------------------------------------------------------------------------
// Boot reconcile.
// ---------------------------------------------------------------------------------------------

/**
 * Safety details: a restart mid-merge. A `merging` card is `merged` (no second merge) only when
 * its merge of THIS queueing landed: the card's newest logged merge move (`merge:<cardId>`) was
 * logged at or after the card's `merge_queued_at` (an older one is an earlier merge of the same
 * card, before it went back to work or was reverted), its `new_sha` is an ancestor of the ref
 * now, and so is the card's current head (`merge-base --is-ancestor`): its newest work is on the
 * branch. Anything else (no such move, no worktree to read the head from) goes back to `queued`:
 * the card's worktree and branch are never removed on an older merge. A `merged` card whose
 * worktree is still there gets its cleanup again. 2026-12-07: the queue lives in Merge; a `merged`
 * card still in Merge (a restart between the merge and its move) goes on to Done (`land`).
 */
export const reconcileAtBoot = (
  deps: Pick<MergeDeps, "root" | "setMerge" | "merged" | "withProject" | "land"> & {
    readonly cards: (projectId: string) => Effect.Effect<ReadonlyArray<MergeCard & { readonly mergeQueuedAt: number | null }>>;
    /** The card's newest logged merge move at or after `since` (epoch ms), or null. */
    readonly lastMerge: (projectId: string, cardId: string, since: number) => Effect.Effect<GitRefMoveRow | null>;
  },
  projectId: string,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const root = yield* deps.root(projectId);
    const git: HarnessGit | null = root === null ? null : Option.getOrNull(yield* harnessGit(root).pipe(Effect.option));
    const cleanups: string[] = [];
    yield* deps.withProject(
      projectId,
      Effect.gen(function* () {
        for (const card of yield* deps.cards(projectId)) {
          if (card.column !== MERGE_COLUMN && card.column !== "done") continue;
          if (card.mergeState === "merged") {
            if (card.column === MERGE_COLUMN && deps.land !== undefined) yield* deps.land(card.id, "merged");
            if (card.worktree !== null) cleanups.push(card.id);
            continue;
          }
          if (card.column !== MERGE_COLUMN) continue;
          if (card.mergeState !== "merging") continue;
          const since = card.mergeQueuedAt;
          const move = since === null ? null : yield* deps.lastMerge(projectId, card.id, since);
          let landed = false;
          if (git !== null && move !== null && since !== null && move.at >= since && card.worktree !== null) {
            const now = yield* git
              .run(git.realRoot, ["rev-parse", "--verify", "-q", `${move.ref}^{commit}`], { readOnly: true })
              .pipe(Effect.map((s) => s.trim()), Effect.orElseSucceed(() => ""));
            const head = Option.getOrNull(
              yield* cardTreeFacts(git, card.worktree.path, card.worktree.baseSha).pipe(Effect.option),
            )?.head;
            landed =
              head !== undefined &&
              (yield* isAncestor(git, move.newSha, now).pipe(Effect.orElseSucceed(() => false))) &&
              (yield* isAncestor(git, head, now).pipe(Effect.orElseSucceed(() => false)));
          }
          if (landed && move !== null) {
            yield* deps.setMerge(card.id, { state: "merged", reason: null, mergedSha: move.newSha });
            if (deps.land !== undefined) yield* deps.land(card.id, "merged");
            cleanups.push(card.id);
          } else {
            yield* deps.setMerge(card.id, { state: "queued", reason: null });
          }
        }
      }),
    );
    for (const id of cleanups) yield* deps.merged(id);
  });

// ---------------------------------------------------------------------------------------------
// The worker.
// ---------------------------------------------------------------------------------------------

export interface MergeQueueDeps extends MergeDeps, Pick<RevertDeps, "revertCard" | "mergeRef" | "openFixCard" | "parkReverted"> {
  readonly projects: Effect.Effect<ReadonlyArray<string>>;
  readonly cards: (projectId: string) => Effect.Effect<ReadonlyArray<MergeCard & { readonly mergeQueuedAt: number | null }>>;
  readonly lastMerge: (projectId: string, cardId: string, since: number) => Effect.Effect<GitRefMoveRow | null>;
  /** `merge.paused.<projectId>`. */
  readonly paused: (projectId: string) => Effect.Effect<boolean>;
}

export interface MergeQueue {
  /**
   * One pass of the project's queue, in order, one card at a time: the `queued` cards, and with
   * `retryWaiting` the `waiting` ones too (the C2 sync cycle). A pass asked for while one runs
   * runs right after it. Never fails.
   */
  readonly kick: (projectId: string, retryWaiting: boolean) => Effect.Effect<void>;
  /**
   * §3: the owner's Revert of a merged card (`revertMerge`), never alongside a merge of the same
   * project (it waits for the merge in flight: they share the merge worktree).
   */
  readonly revert: (cardId: string, reason: string) => Effect.Effect<RevertResult>;
  /**
   * AFT-561: the owner's "Mark merged and close" (`closeMerged`), never alongside a merge of the
   * same project.
   */
  readonly closeMerged: (cardId: string) => Effect.Effect<CloseMergedResult>;
  /** AFT-561: the base sync before each merge attempt (`MergeDeps.syncBase`), set once git sync started. */
  readonly setSyncBase: (sync: (projectId: string) => Effect.Effect<void>) => void;
  /** Boot: reconcile every project, then a full pass of each. */
  readonly start: Effect.Effect<void>;
  /** Release updates: a pass (or the boot reconcile) is running in some project. */
  readonly busy: () => boolean;
}

const log = (line: string) => Effect.logInfo(line);

export const makeMergeQueue = (given: MergeQueueDeps, scope: Scope.Scope): MergeQueue => {
  let syncBase = given.syncBase;
  const deps: MergeQueueDeps = {
    ...given,
    syncBase: (projectId) => (syncBase === undefined ? Effect.void : syncBase(projectId)),
  };
  /** Per project: a pass is running; and what the next pass must cover. */
  const running = new Set<string>();
  const pending = new Map<string, boolean>();
  /** Per project: one user of the merge worktree at a time (a card's merge, or a revert). */
  const worktreeLocks = new Map<string, Semaphore.Semaphore>();
  const withWorktree = <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) => {
    let lock = worktreeLocks.get(projectId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      worktreeLocks.set(projectId, lock);
    }
    return Semaphore.withPermit(lock, effect);
  };

  const pass = (projectId: string, retryWaiting: boolean): Effect.Effect<void> =>
    Effect.gen(function* () {
      // AFT-593: main's health first (a no-op while main stays on a commit already judged), so a
      // red main is known before any card reaches Merge, paused or not.
      yield* withWorktree(projectId, checkMainHealth(deps, projectId));
      if (yield* deps.paused(projectId)) return;
      const tried = new Set<string>();
      for (;;) {
        const allCards = yield* deps.cards(projectId);
        const rawQueue = queueOrder(allCards);
        const projectStacks = deps.stacks === undefined ? [] : yield* deps.stacks(projectId);
        // Board Workflow v2.1 (B4): order stacks bottom-up and NEVER merge a stacked child while its parent has not landed.
        const parentOf = new Map(projectStacks.map((s) => [s.cardId, s.parentCardId]));
        const mergedIds = new Set(allCards.filter((c) => c.mergeState === "merged").map((c) => c.id));
        const queue = projectStacks.length > 0 ? orderStacksBottomUp(rawQueue, projectStacks) : rawQueue;
        const eligible: Array<(typeof queue)[number]> = [];
        for (const c of queue) {
          if (tried.has(c.id)) continue;
          if (!(c.mergeState === "queued" || (retryWaiting && c.mergeState === "waiting"))) continue;
          const parentId = parentOf.get(c.id);
          if (parentId !== undefined && !mergedIds.has(parentId)) {
            const waitReason = `Waiting for parent card ${parentId} to merge first`;
            if (c.mergeState !== "waiting" || c.mergeReason !== waitReason) {
              yield* deps.setMerge(c.id, { state: "waiting", reason: waitReason }).pipe(Effect.catchCause(() => Effect.void));
            }
            continue;
          }
          eligible.push(c);
        }
        if (eligible.length === 0) return;

        // Board Workflow v2.1 (Phase 4, hardened against B4): Merge Train batching + binary-search bisect.
        const trainBatchSize =
          deps.mergeTrain === undefined ? 1 : yield* deps.mergeTrain.batchSize(projectId).pipe(Effect.catchCause(() => Effect.succeed(1)));
        if (deps.mergeTrain !== undefined && trainBatchSize > 1 && eligible.length >= 2) {
          const byId = new Map(eligible.map((c) => [c.id, c]));
          const activeStacks = projectStacks.filter((s) => !mergedIds.has(s.parentCardId));
          const queuedCandidates = yield* Effect.forEach(eligible, (c) =>
            c.worktree === null
              ? Effect.succeed({ id: c.id, branchSha: "", touchedFiles: [] as ReadonlyArray<string> })
              : deps.changedFiles(c.worktree.path, c.worktree.baseSha).pipe(
                  Effect.map((fs) => ({
                    id: c.id,
                    branchSha: c.worktree!.baseSha,
                    touchedFiles: fs === null ? ([] as ReadonlyArray<string>) : fs.map((f) => f.path),
                  })),
                  Effect.catchCause(() => Effect.succeed({ id: c.id, branchSha: c.worktree!.baseSha, touchedFiles: [] as ReadonlyArray<string> })),
                ),
          );
          const selection = planMergeBatch({
            queued: queuedCandidates,
            stacks: activeStacks,
            config: { maxBatchSize: trainBatchSize },
          });
          if (selection.batch.length >= 2) {
            const verifyBatchFn = deps.mergeTrain.verifyBatch;
            const trainOutcome = yield* withWorktree(
              projectId,
              executeMergeTrainBatch({
                batch: selection.batch,
                stacks: projectStacks,
                executor: {
                  verifyBatch: (slice) => {
                    const cardsInSlice = slice.map((c) => byId.get(c.id)).filter((c): c is NonNullable<typeof c> => c !== undefined);
                    return verifyBatchFn({ projectId, cards: cardsInSlice }).pipe(
                      Effect.map((r) =>
                        r.passed
                          ? ({ kind: "passed" as const, mergedSha: "batch" })
                          : ({ kind: "failed" as const, detail: r.reason ?? "batch verification failed" }),
                      ),
                      Effect.catchCause(() => Effect.succeed({ kind: "failed" as const, detail: "batch verification error" })),
                    );
                  },
                  landBatch: () => Effect.void,
                },
              }),
            );
            // Land passing cards first, then ALWAYS run `mergeOne` on direct failed/conflicting cards
            // so `resolveConflict`, `sendBack`, `refuse`, and retry streaks run cleanly (B4: never starve!).
            const orderedIds = [
              ...trainOutcome.landed,
              ...trainOutcome.failed.filter((f) => f.kind !== "parent-failed").map((f) => f.cardId),
            ];
            for (const f of trainOutcome.failed) {
              if (f.kind === "parent-failed") tried.add(f.cardId);
            }
            for (const cid of orderedIds) {
              tried.add(cid);
              const card = byId.get(cid);
              if (card === undefined) continue;
              const result = yield* withWorktree(projectId, mergeOne(deps, cid));
              yield* log(`merge train: ${cid} -> ${result.kind}`);
              if (deps.onWakeNotice !== undefined && (result.kind === "merged" || result.kind === "waiting")) {
                yield* deps.onWakeNotice({
                  kind: result.kind === "merged" ? "card-merged" : "card-merge-held",
                  projectId,
                  cardId: cid,
                  title: card.title,
                  summary: result.kind === "merged" ? `Merged into main (${result.sha.slice(0, 9)})` : result.reason,
                });
              }
              if (yield* deps.paused(projectId)) return;
            }
            continue;
          }
        }

        const next = eligible[0]!;
        tried.add(next.id);
        const result = yield* withWorktree(projectId, mergeOne(deps, next.id));
        yield* log(`merge queue: ${result.kind}`);
        if (deps.onWakeNotice !== undefined && (result.kind === "merged" || result.kind === "waiting")) {
          yield* deps.onWakeNotice({
            kind: result.kind === "merged" ? "card-merged" : "card-merge-held",
            projectId,
            cardId: next.id,
            title: next.title,
            summary: result.kind === "merged" ? `Merged into main (${result.sha.slice(0, 9)})` : result.reason,
          });
        }
        if (yield* deps.paused(projectId)) return;
      }
    });

  const drain = (projectId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (;;) {
        const retry = pending.get(projectId);
        if (retry === undefined) return;
        pending.delete(projectId);
        yield* pass(projectId, retry).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("merge queue pass failed"),
          ),
        );
      }
    }).pipe(Effect.ensuring(Effect.sync(() => running.delete(projectId))));

  const kick: MergeQueue["kick"] = (projectId, retryWaiting) =>
    Effect.suspend(() => {
      pending.set(projectId, (pending.get(projectId) ?? false) || retryWaiting);
      if (running.has(projectId)) return Effect.void;
      running.add(projectId);
      return drain(projectId).pipe(Effect.forkIn(scope), Effect.asVoid);
    });

  /** Release updates: reverts running now (a revert moves the target like a merge). */
  let reverting = 0;
  const revert: MergeQueue["revert"] = (cardId, reason) =>
    Effect.gen(function* () {
      const card = yield* deps.revertCard(cardId);
      if (card === null) return { kind: "refused", reason: "card gone" } as RevertResult;
      reverting += 1;
      const result = yield* withWorktree(card.projectId, revertMerge(deps, cardId, reason)).pipe(
        Effect.ensuring(Effect.sync(() => (reverting -= 1))),
      );
      yield* log(`merge queue: revert ${result.kind}`);
      return result;
    });

  const closeMergedCard: MergeQueue["closeMerged"] = (cardId) =>
    Effect.gen(function* () {
      const card = yield* deps.card(cardId);
      if (card === null) return { kind: "refused", reason: "card gone" } as CloseMergedResult;
      const result = yield* withWorktree(card.projectId, closeMerged(deps, cardId));
      yield* log(`merge queue: close merged ${result.kind}`);
      return result;
    });

  let booting = false;
  return {
    kick,
    revert,
    closeMerged: closeMergedCard,
    setSyncBase: (sync) => {
      syncBase = sync;
    },
    busy: () => booting || reverting > 0 || running.size > 0,
    start: Effect.gen(function* () {
      booting = true;
      for (const projectId of yield* deps.projects) {
        yield* reconcileAtBoot(deps, projectId).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("merge queue reconcile failed"),
          ),
        );
        yield* kick(projectId, true);
      }
    }).pipe(Effect.ensuring(Effect.sync(() => (booting = false)))),
  };
};
