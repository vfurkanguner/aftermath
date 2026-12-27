import { MERGE_CHECKS_KEY_PREFIX, MERGE_PAUSED_KEY_PREFIX, type ProjectPackageManager, type ProjectProfile } from "@aftermath/contracts";
import { Cause, type Context, Effect, Option, Scope, Stream } from "effect";
import { SqlClient } from "effect/sql";
import type { ChatServiceShape } from "../chat/chat-service.js";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import * as GitRefMoves from "../db/git-ref-moves.js";
import * as MainTestResults from "../db/main-test-results.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as StackDb from "../db/card-stacks.js";
import * as SlotDb from "../db/worktree-slots.js";
import * as Worktrees from "../db/worktrees.js";
import { onlyGenerated } from "../git/generated-paths.js";
import { type ChangedFile, changedFiles, uncommittedPaths } from "../git/worktree.js";
import type { BoardServiceShape } from "./board-service.js";
import { projectKey, readTestSettings } from "./e2e-config.js";
import { flakyFixMergedWrite } from "./flaky-quarantine.js";
import { ALL_PROJECTS, type KanbanEngineShape, landMergedWrite, parkRevertedWrite } from "./engine.js";
import { clearHarnessStreak, harnessFailureWrite, type HarnessOutcome } from "./harness-write.js";
import { MAIN_RED_STALL, recordStewardStall } from "../db/card-metrics.js";
import { openMainRedTitle } from "./main-red.js";
import { projectProfileState } from "./project-profile-store.js";
import * as ScheduledStore from "../scheduled/store.js";
import * as Outcomes from "../db/outcomes.js";
import { culpritsOf } from "./outcomes.js";
import { cardRiskOfRow, effectiveRisk } from "./risk-policy.js";
import {
  computeEnvFingerprint,
  computeInputsHash,
  isGitWorktreeClean,
  lookupReusablePass,
  readGitTreeBlobs,
  readGitTreeSha,
  recordAndCompareStep,
  saveCheckAttestation,
} from "./workflow-v2.js";
import {
  acquireMergeWarmSlot,
  mergeBatchSizeFor,
  resolveMechanicalConflictDetached,
  resolvePreMergeHeavyChecks,
  runHiddenHoldoutChecks,
  runPostMergeDeferredChecks,
} from "./workflow-v2-runtime.js";
import { harnessGit } from "../git/worktree.js";
import { mergeTree } from "../git/merge.js";
import { readHeads } from "../git/sync.js";
import {
  mainRedHoldLine,
  makeMergeQueue,
  type MergeCard,
  type MergeQueue,
  type MergeQueueDeps,
  parseMergeChecks,
  parseMergePaused,
  type RevertCard,
  whyIsOpenCard,
} from "./merge-queue.js";

/*
 * C3 at server boot: the merge queue's deps from the database, the board engine (its locks, the
 * send-back, reachability and dispatch), the board service (the worktree removal) and the chat
 * service (the check sandbox). Boot reconciles every project, then a pass of each; afterwards a
 * board change runs a pass of that project's `queued` cards and the C2 sync cycle (`retry`) runs
 * one that retries the `waiting` cards too.
 */

export const startMergeQueue = (
  db: Context.Context<SqlClient.SqlClient>,
  board: KanbanEngineShape,
  boardService: BoardServiceShape,
  chat: Pick<ChatServiceShape, "harnessSandbox">,
  scope: Scope.Scope,
  /** AFT-629: where each merge check runs (its placement) and its run on a runner. Absent: this Mac. */
  runner?: MergeQueueDeps["runner"],
  /** Server's resolved dataDir (used to enforce sandbox-denied containment for hidden holdout checks — B3). */
  dataDir?: string,
): Effect.Effect<MergeQueue> =>
  Effect.gen(function* () {
    const withDb = Effect.provideContext(db);
    let queueRef: MergeQueue | null = null;
    // Board Workflow v2.1 (M2): recover any stale busy/broken warm worktree slots from a prior crash/restart.
    yield* SlotDb.recoverStaleSlots(new Date().toISOString()).pipe(withDb, Effect.catchCause(() => Effect.void));
    const orElse =
      <A>(fallback: A) =>
      <E>(effect: Effect.Effect<A, E>): Effect.Effect<A> =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : Effect.succeed(fallback),
          ),
        );

    const toMergeCard = (row: Cards.CardRow) =>
      Effect.gen(function* () {
        const w = yield* Worktrees.byCard(row.id);
        const active = Option.isSome(w) && w.value.state === "active" ? w.value : null;
        const card: MergeCard & { readonly mergeQueuedAt: number | null } = {
          id: row.id,
          projectId: row.projectId,
          title: row.title,
          ...(row.number > 0 ? { key: row.key } : {}),
          column: row.column,
          mergeState: row.mergeState,
          mergeReason: row.mergeReason,
          queuedBy: row.mergeQueuedBy,
          mergeQueuedAt: row.mergeQueuedAt,
          hadWorktree: Option.isSome(w),
          risk: effectiveRisk(cardRiskOfRow(row)),
          worktree:
            active === null
              ? null
              : { path: active.path, branch: active.branch, baseSha: active.baseSha, baseRef: active.baseRef },
        };
        return card;
      });

    const deps: MergeQueueDeps = {
      withProject: board.withProject,
      withGit: board.withGit,
      root: (projectId) =>
        Projects.get(projectId).pipe(
          withDb,
          Effect.map((p) => (Option.isSome(p) ? p.value.path : null)),
          orElse<string | null>(null),
        ),
      card: (cardId) =>
        Cards.get(cardId).pipe(
          Effect.flatMap((row) => (Option.isSome(row) ? toMergeCard(row.value) : Effect.succeed(null))),
          withDb,
          orElse<MergeCard | null>(null),
        ),
      approval: (cardId) => CardRuns.approvalFor(cardId).pipe(withDb, orElse<CardRuns.SavedApproval | null>(null)),
      changedFiles: (path, baseSha) => changedFiles(path, baseSha).pipe(orElse<ReadonlyArray<ChangedFile> | null>(null)),
      setMerge: (cardId, m) => Cards.setMerge(cardId, m).pipe(withDb),
      refuse: (cardId, reason) =>
        Effect.gen(function* () {
          yield* Cards.setMerge(cardId, { state: "failed", reason });
          yield* Cards.setAttention(cardId, "failed", `Not merged: ${reason}.`);
          yield* CardActivity.add(cardId, `Merge refused: ${reason}`);
        }).pipe(withDb),
      sendBack: board.mergeSendBack,
      projectEnv: board.projectRunEnv,
      harnessFailure: (cardId, failure) =>
        SqlClient.SqlClient.pipe(
          Effect.flatMap((sql) =>
            sql.withTransaction(
              Effect.gen(function* () {
                const card = yield* Cards.get(cardId);
                if (Option.isNone(card)) return { stopped: false, harnessCardId: null, message: failure.detail } as HarnessOutcome;
                return yield* harnessFailureWrite(card.value, failure);
              }),
            ),
          ),
          withDb,
          Effect.orDie,
          Effect.tap((out) => (out.harnessCardId === null ? Effect.void : board.requestDispatch())),
        ),
      // 2026-12-10: main's post-merge install failed: the owner fixes the checkout (no card goes back).
      mainInstallFailed: (cardId, reason) =>
        Effect.gen(function* () {
          yield* Cards.setAttention(cardId, "harness-error", reason);
          yield* CardActivity.add(cardId, "Main's dependency install failed after the merge (harness error, no round spent)");
        }).pipe(withDb, orElse<void>(undefined)),
      checksPassed: (cardId, skips) =>
        Effect.gen(function* () {
          const card = yield* Cards.get(cardId);
          if (Option.isNone(card)) return;
          yield* Cards.setSandboxSkips(cardId, skips);
          yield* clearHarnessStreak(card.value);
          // The harness failure is behind it: its flag goes with it.
          if (card.value.attention === "harness-error") yield* Cards.setAttention(cardId, null, null);
        }).pipe(withDb),
      // Harness 2026-12-14: the merge check's affected e2e results are main's baseline at the merge.
      mergedTestResults: (projectId, sha, results) =>
        MainTestResults.record(projectId, results, { sha, source: "merge-check", at: new Date().toISOString() }).pipe(withDb),
      // Harness 2026-12-23: main without a recent whole-suite result: the merge's e2e check adds the core set.
      mainUnverified: (projectId) =>
        ScheduledStore.lastMainVerifiedAt(projectId).pipe(
          Effect.map((at) => ScheduledStore.mainUnverifiedReason(at, Date.now())),
          withDb,
          orElse<string | null>(null),
        ),
      // 2026-12-11 (board steward): a merge held while main is red.
      mainRed: (projectId, cardId) => openMainRedTitle(projectId, cardId).pipe(withDb, orElse<string | null>(null)),
      held: (cardId, why, mainSha, errors) =>
        Effect.gen(function* () {
          // AFT-593: the line names main's failing errors when the check that fails on main printed them.
          yield* CardActivity.add(cardId, mainRedHoldLine(why, errors));
          yield* recordStewardStall(cardId, "merge", MAIN_RED_STALL);
          // 2026-12-12 (outcome metrics): a merge check that fails on main alone found main red
          // after a merge: traced to the card whose merge is main's commit, when one is.
          if (!whyIsOpenCard(why)) {
            const card = yield* Cards.get(cardId);
            if (Option.isSome(card)) {
              const projectId = card.value.projectId;
              yield* Outcomes.recordMainRed({
                projectId,
                source: "merge-check",
                sha: mainSha,
                mainRedCardId: null,
                cardTitle: null,
                opened: false,
                culprits: culpritsOf([mainSha], yield* Outcomes.mergedCards(projectId)),
              });
            }
          }
        }).pipe(withDb, orElse<void>(undefined)),
      // AFT-596: the project's Worktree files and Services (the merge tree's copy, the check before).
      environment: (projectId) =>
        readTestSettings(projectId).pipe(
          Effect.map((v) => ({ files: v.worktreeFiles, services: v.services })),
          withDb,
          orElse({ files: "", services: "" }),
        ),
      // AFT-562 / AFT-569: unset, the project's own default checks (from its profile), never Aftermath's.
      // On a DB or profile read failure, fall back to [] rather than Aftermath's `npx vp` defaults.
      checks: (projectId) =>
        Effect.gen(function* () {
          const state = yield* projectProfileState(projectId);
          return parseMergeChecks(yield* Settings.get(projectKey(MERGE_CHECKS_KEY_PREFIX, projectId)), state.defaultChecks);
        }).pipe(withDb, orElse<ReadonlyArray<string>>([])),
      packageManager: (projectId) =>
        projectProfileState(projectId).pipe(
          Effect.map((s) => s.profile.packageManager),
          withDb,
          orElse<ProjectPackageManager>("pnpm"),
        ),
      // AFT-580: `affected-unit-tests` follows the profile (never Aftermath's `npx vp test`).
      profile: (projectId) =>
        projectProfileState(projectId).pipe(
          Effect.map((s): ProjectProfile | null => s.profile),
          withDb,
          orElse<ProjectProfile | null>(null),
        ),
      checkSkipped: (cardId, note) => CardActivity.add(cardId, note).pipe(withDb, Effect.asVoid, orElse<void>(undefined)),
      sandbox: (projectId, cwd) => chat.harnessSandbox(projectId, cwd),
      ...(runner === undefined ? {} : { runner }),
      moves: {
        record: (move) => GitRefMoves.record(move).pipe(withDb),
        discard: (id) => GitRefMoves.discard(id).pipe(withDb),
        last: (projectId) => GitRefMoves.last(projectId).pipe(withDb),
        lastOnRef: (projectId, ref) => GitRefMoves.lastOnRef(projectId, ref).pipe(withDb),
      },
      merged: (cardId) =>
        Effect.gen(function* () {
          const card = yield* Cards.get(cardId).pipe(withDb, orElse<Option.Option<Cards.CardRow>>(Option.none()));
          // §2 step 7: the card's worktree and branch go (the branch is merged, so `-d` takes it).
          // A tree whose only uncommitted changes are generated e2e output (a test run's
          // `e2e/artifacts` churn, which the merge's dirty check skips) is removed with them;
          // any other change still makes git refuse.
          const w = yield* Worktrees.byCard(cardId).pipe(withDb, orElse<Option.Option<Worktrees.WorktreeRow>>(Option.none()));
          const force =
            Option.isSome(w) && w.value.state === "active"
              ? yield* uncommittedPaths(w.value.path).pipe(Effect.map(onlyGenerated), orElse(false))
              : false;
          yield* boardService
            .removeWorktree({ cardId, force, deleteBranch: true })
            .pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : Effect.logWarning("merge queue: worktree not removed"))));
          if (Option.isSome(card)) {
            yield* CardActivity.add(cardId, "Merged").pipe(withDb, Effect.asVoid, orElse<void>(undefined));
            // Harness 2026-12-15: a "Flaky: …" fix card's proof (its newest test run repeated its
            // test N times, every one passing first time) counts toward the release once merged.
            yield* flakyFixMergedWrite(cardId).pipe(withDb, Effect.asVoid, orElse<void>(undefined));
            // Board Workflow v2.1: release any stacked child links whose parent just landed on main.
            yield* StackDb.removeStackEntry(cardId).pipe(withDb, orElse<void>(undefined));
            const stackedChildren = yield* StackDb.listChildren(cardId).pipe(withDb, orElse<ReadonlyArray<{ readonly cardId: string }>>([]));
            for (const child of stackedChildren) {
              yield* StackDb.removeStackEntry(child.cardId).pipe(withDb, orElse<void>(undefined));
            }
            yield* board.reachabilityChanged(card.value.projectId);
            yield* board.changed(card.value.projectId);
            // Board Workflow v2.1: if the project opted into `optimisticPostMerge`, run deferred
            // heavy/post-merge checks asynchronously in an isolated warm slot after landing.
            if (card.value.mergedSha !== null) {
              const mergedSha = card.value.mergedSha;
              const mergedCard = card.value;
              yield* Effect.gen(function* () {
                const project = Option.getOrNull(yield* Projects.get(mergedCard.projectId).pipe(withDb));
                if (project === null) return;
                const pm = yield* projectProfileState(mergedCard.projectId).pipe(
                  withDb,
                  Effect.map((s) => s.profile.packageManager),
                  orElse<ProjectPackageManager>("pnpm"),
                );
                const projectEnv = yield* board.projectRunEnv(mergedCard.projectId);
                const postOutcome = yield* runPostMergeDeferredChecks({
                  projectId: mergedCard.projectId,
                  cardId: mergedCard.id,
                  repoRoot: project.path,
                  mergedSha,
                  mainRef: Option.isSome(w) ? (w.value.baseRef ?? "HEAD") : "HEAD",
                  changedFiles: [],
                  risk: effectiveRisk(cardRiskOfRow(mergedCard)),
                  packageManager: pm,
                  projectEnv,
                  sandboxFor: (treePath) => chat.harnessSandbox(mergedCard.projectId, treePath),
                }).pipe(withDb);
                if (postOutcome.ran && !postOutcome.passed) {
                  yield* CardActivity.add(
                    mergedCard.id,
                    `Post-merge verification failed (${postOutcome.failedCheck}): ${postOutcome.detail.slice(0, 300)}`,
                  ).pipe(withDb, Effect.asVoid, Effect.catchCause(() => Effect.void));
                  yield* board
                    .emitWakeNotice({
                      kind: "card-merge-held",
                      projectId: mergedCard.projectId,
                      cardId: mergedCard.id,
                      title: mergedCard.title,
                      summary: `Post-merge check "${postOutcome.failedCheck}" failed after merge.`,
                    })
                    .pipe(Effect.catchCause(() => Effect.void));
                  if (postOutcome.autoRevert && queueRef !== null) {
                    yield* queueRef
                      .revert(mergedCard.id, `Auto-reverted: post-merge check "${postOutcome.failedCheck}" failed`)
                      .pipe(Effect.catchCause(() => Effect.void));
                  }
                }
              }).pipe(Effect.catchCause(() => Effect.void), Effect.forkIn(scope));
            }
          }
        }),
      changed: (projectId) => board.changed(projectId),
      activity: (cardId, line) => CardActivity.add(cardId, line).pipe(withDb, Effect.asVoid, orElse<void>(undefined)),
      // 2026-12-07: Merge → Done once the merge landed (or nothing to merge); dependents may start.
      land: (cardId, how) =>
        landMergedWrite(cardId, how).pipe(
          withDb,
          Effect.orDie,
          // Harness 2026-12-15: a landed "main is red" card turns main green: the Test runs held for
          // it start now (the promotion reads main's state again, then dispatches).
          Effect.tap((moved) => (moved ? board.promoteQueued : Effect.void)),
        ),
      // 2026-12-07: a reverted card leaves Done for Backlog; dependents waiting on it stay waiting.
      parkReverted: (cardId) => parkRevertedWrite(cardId).pipe(withDb, Effect.orDie),
      projects: Projects.list().pipe(
        withDb,
        Effect.map((rows) => rows.map((p) => p.id)),
        orElse<ReadonlyArray<string>>([]),
      ),
      cards: (projectId) =>
        Effect.gen(function* () {
          const [rows, worktrees] = yield* Effect.all([
            Cards.listByProject(projectId),
            Worktrees.listByProject(projectId),
          ]);
          // One map for the whole project eliminates N+1 `Worktrees.byCard` queries over all Done cards.
          const byCard = new Map<string, Worktrees.WorktreeRow>();
          for (const w of worktrees) {
            if (w.cardId !== null && !byCard.has(w.cardId)) byCard.set(w.cardId, w);
          }
          const out: Array<MergeCard & { readonly mergeQueuedAt: number | null }> = [];
          for (const row of rows) {
            if (row.column !== "merge" && row.column !== "done") continue;
            const w = byCard.get(row.id);
            const active = w !== undefined && w.state === "active" ? w : null;
            // `done` cards are only ever inspected by `reconcileAtBoot` when `mergeState === "merged"`
            // and an active worktree still needs cleanup; skip all other historical `done` cards.
            if (row.column === "done" && (row.mergeState !== "merged" || active === null)) continue;
            out.push({
              id: row.id,
              projectId: row.projectId,
              title: row.title,
              ...(row.number > 0 ? { key: row.key } : {}),
              column: row.column,
              mergeState: row.mergeState,
              mergeReason: row.mergeReason,
              queuedBy: row.mergeQueuedBy,
              mergeQueuedAt: row.mergeQueuedAt,
              hadWorktree: w !== undefined,
              risk: effectiveRisk(cardRiskOfRow(row)),
              worktree:
                active === null
                  ? null
                  : { path: active.path, branch: active.branch, baseSha: active.baseSha, baseRef: active.baseRef },
            });
          }
          return out;
        }).pipe(withDb, orElse<ReadonlyArray<MergeCard & { readonly mergeQueuedAt: number | null }>>([])),
      lastMerge: (projectId, cardId, since) => GitRefMoves.lastMergeOf(projectId, cardId, since).pipe(withDb),
      revertCard: (cardId) =>
        Effect.gen(function* () {
          const row = yield* Cards.get(cardId);
          if (Option.isNone(row)) return null;
          // The worktree row stays after its removal (state `removed`): its branch names the merge.
          const w = yield* Worktrees.byCard(cardId);
          const card: RevertCard = {
            id: row.value.id,
            projectId: row.value.projectId,
            title: row.value.title,
            column: row.value.column,
            mergeState: row.value.mergeState,
            mergedSha: row.value.mergedSha,
            branch: Option.isSome(w) ? w.value.branch : null,
          };
          return card;
        }).pipe(withDb, orElse<RevertCard | null>(null)),
      mergeRef: (projectId, cardId) =>
        GitRefMoves.lastMergeOf(projectId, cardId, 0).pipe(
          withDb,
          Effect.map((move) => move?.ref ?? null),
          orElse<string | null>(null),
        ),
      openFixCard: (card, fix) =>
        Effect.gen(function* () {
          const made = yield* boardService.create({
            projectId: card.projectId,
            column: "todo",
            title: fix.title,
            description: fix.body,
            // Card fields: a reverted merge's fix is a bug (Metrics traces it to the reverted card).
            priority: "high",
            cardType: "bug",
          });
          yield* CardActivity.add(card.id, `Fix card opened: ${fix.title}`).pipe(withDb, Effect.asVoid, orElse<void>(undefined));
          yield* board.changed(card.projectId);
          return made.id;
        }).pipe(orElse<string | null>(null)),
      paused: (projectId) =>
        Settings.get(projectKey(MERGE_PAUSED_KEY_PREFIX, projectId)).pipe(withDb, Effect.map(parseMergePaused), orElse(true)),
      // Board Workflow v2.1: live Pass Reuse (merge-clean trust tier ONLY — never reuses
      // agent-writable worktree attestations), Step/CPU Telemetry, Stack Ordering, and Wake Notices.
      attestations: {
        canReuse: ({ projectId, cardId, treePath, baseSha, check }) =>
          Effect.gen(function* () {
            const clean = yield* Effect.promise(() => isGitWorktreeClean(treePath));
            if (!clean) return false;
            const treeSha = yield* Effect.promise(() => readGitTreeSha(treePath, "HEAD"));
            const blobs = yield* Effect.promise(() => readGitTreeBlobs(treePath, treeSha));
            const inputsHash = computeInputsHash({ command: check.command, dir: check.dir, inputs: undefined, blobs });
            const envFingerprint = computeEnvFingerprint({ extra: { trustTier: "merge-clean" } });
            const reuse = yield* lookupReusablePass({
              projectId,
              cardId,
              targetTreeSha: treeSha,
              check: { id: check.label, inputs: undefined },
              inputsHash,
              envFingerprint,
              worktreeClean: clean,
              mainHeadSha: baseSha,
            }).pipe(withDb);
            return reuse.reuse;
          }).pipe(orElse(false)),
        record: ({ projectId, cardId, treePath, baseSha, check, passed, durationMs }) =>
          Effect.gen(function* () {
            const clean = yield* Effect.promise(() => isGitWorktreeClean(treePath));
            if (!clean) return;
            const treeSha = yield* Effect.promise(() => readGitTreeSha(treePath, "HEAD"));
            const blobs = yield* Effect.promise(() => readGitTreeBlobs(treePath, treeSha));
            const inputsHash = computeInputsHash({ command: check.command, dir: check.dir, inputs: undefined, blobs });
            const envFingerprint = computeEnvFingerprint({ extra: { trustTier: "merge-clean" } });
            yield* saveCheckAttestation({
              projectId,
              cardId,
              treeSha,
              baseSha,
              checkId: check.label,
              inputsHash,
              envFingerprint,
              status: passed ? "passed" : "failed",
              durationMs,
            }).pipe(withDb);
          }).pipe(Effect.asVoid, orElse<void>(undefined)),
      },
      stepTelemetry: ({ projectId, cardId, stepName, wallMs, passed }) =>
        recordAndCompareStep({
          projectId,
          cardId,
          runKind: "merge",
          stepName,
          wallMs,
          status: passed ? "passed" : "failed",
        }).pipe(withDb, Effect.asVoid, orElse<void>(undefined)),
      stacks: (projectId) =>
        Effect.gen(function* () {
          const entries = yield* StackDb.listProjectStacks(projectId);
          if (entries.length === 0) return [];
          const rows = yield* Cards.listByProject(projectId);
          const rowById = new Map(rows.map((r) => [r.id, r]));
          const active: Array<{ readonly cardId: string; readonly parentCardId: string }> = [];
          for (const e of entries) {
            const parent = rowById.get(e.parentCardId);
            const child = rowById.get(e.cardId);
            const parentDone =
              parent === undefined ||
              parent.column === "done" ||
              parent.attention === "cancelled" ||
              parent.mergeState === "merged";
            const dependencyRemoved = child === undefined || !child.dependsOn.includes(e.parentCardId);
            if (parentDone || dependencyRemoved) {
              // Permanently clean up obsolete stack links so child cards never wait forever.
              yield* StackDb.removeStackEntry(e.cardId).pipe(Effect.catchCause(() => Effect.void));
              continue;
            }
            active.push(e);
          }
          return active;
        }).pipe(withDb, orElse<ReadonlyArray<{ readonly cardId: string; readonly parentCardId: string }>>([])),
      onWakeNotice: (notice) => board.emitWakeNotice(notice).pipe(orElse<void>(undefined)),
      // Board Workflow v2.1 (Phase 1): Fixed-Path Warm Worktree Slot Pool when enabled in aftermath.workflow.json.
      worktreePool: {
        acquire: ({ projectId, cardId, commitSha, mainRef }) =>
          Effect.gen(function* () {
            const project = Option.getOrNull(yield* Projects.get(projectId).pipe(withDb));
            if (project === null) return null;
            const slot = yield* acquireMergeWarmSlot({
              projectId,
              repoRoot: project.path,
              cardId,
              commitSha,
              mainRef,
            }).pipe(withDb);
            if (slot === null) return null;
            return {
              slotId: slot.slotId,
              path: slot.path,
              preserveOnReset: slot.preserveOnReset,
              release: (poisoned: boolean) => slot.release(poisoned).pipe(withDb, orElse<void>(undefined)),
            };
          }).pipe(
            orElse<{
              readonly slotId: string;
              readonly path: string;
              readonly preserveOnReset?: ReadonlyArray<string>;
              readonly release: (poisoned: boolean) => Effect.Effect<void>;
            } | null>(null),
          ),
      },
      // Board Workflow v2.1 (Phase 4, B5/B6): Detached-index C0-safe deterministic in-queue conflict fixer.
      resolveConflict: ({ projectId, baseSha, headSha, targetSha, cardRisk }) =>
        Effect.gen(function* () {
          const project = Option.getOrNull(yield* Projects.get(projectId).pipe(withDb));
          if (project === null) return { resolved: false as const, reason: "project not found" };
          return yield* resolveMechanicalConflictDetached({
            repoRoot: project.path,
            baseSha,
            headSha,
            targetSha,
            cardRisk,
          });
        }).pipe(
          orElse<Effect.Success<ReturnType<typeof resolveMechanicalConflictDetached>>>({
            resolved: false,
            reason: "conflict fixer failed",
          }),
        ),
      // Board Workflow v2.1: run `tier2PreMerge` heavy checks from `aftermath.workflow.json` pre-merge.
      workflowHeavyChecks: ({ projectId, treePath, targetSha, changedFiles: files, risk }) =>
        Effect.gen(function* () {
          const project = Option.getOrNull(yield* Projects.get(projectId).pipe(withDb));
          if (project === null) {
            return { kind: "error" as const, reason: "Project not found while resolving workflow heavy checks." };
          }
          return yield* resolvePreMergeHeavyChecks({
            repoRoot: project.path,
            treePath,
            targetSha,
            changedFiles: files,
            risk,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.succeed({
                  kind: "error" as const,
                  reason: `Workflow heavy checks failed: ${Cause.pretty(cause).split("\n")[0] ?? "internal error"}`,
                }),
          ),
        ),
      // Board Workflow v2.1 (Phase 5, B3): Repo-external Hidden Holdout Verification Checks (fail-closed).
      hiddenChecks: ({ projectId, treePath }) =>
        Effect.gen(function* () {
          const project = Option.getOrNull(yield* Projects.get(projectId).pipe(withDb));
          if (project === null) return { passed: false, label: "hidden-checks", sanitizedNote: "Project not found for hidden checks." };
          const policy = yield* chat.harnessSandbox(projectId, treePath);
          return yield* runHiddenHoldoutChecks({
            repoRoot: project.path,
            dataDir: dataDir ?? process.env.AFTERMATH_DATA_DIR,
            treePath,
            sandbox: policy,
          });
        }).pipe(
          orElse<{ readonly passed: boolean; readonly label?: string; readonly sanitizedNote?: string }>({
            passed: false,
            label: "hidden-checks",
            sanitizedNote: "Hidden verification checks encountered an unexpected error.",
          }),
        ),
      // Board Workflow v2.1 (Phase 4): Merge Train batching + binary-search bisect when batchSize > 1.
      mergeTrain: {
        batchSize: (projectId) =>
          Projects.get(projectId).pipe(
            withDb,
            Effect.flatMap((p) => (Option.isSome(p) ? mergeBatchSizeFor(p.value.path) : Effect.succeed(1))),
            orElse(1),
          ),
        verifyBatch: ({ projectId, cards }) =>
          Effect.gen(function* () {
            const project = Option.getOrNull(yield* Projects.get(projectId).pipe(withDb));
            if (project === null) return { passed: true };
            const git = Option.getOrNull(yield* harnessGit(project.path).pipe(Effect.option));
            if (git === null) return { passed: true };
            const head = Option.getOrNull(yield* readHeads(git.realRoot).pipe(Effect.option));
            if (head === null) return { passed: true };
            // Verify every card in the batch merges cleanly against current HEAD without conflicts.
            for (const c of cards) {
              if (c.worktree === null) continue;
              const cardHead = yield* git
                .run(c.worktree.path, ["rev-parse", "HEAD"], { readOnly: true })
                .pipe(Effect.map((s) => s.trim()), Effect.orElseSucceed(() => ""));
              if (cardHead === "") continue;
              const t = Option.getOrNull(yield* mergeTree(git, head.head, cardHead).pipe(Effect.option));
              if (t !== null && (t.kind === "conflict" || t.kind === "error")) {
                return { passed: false, reason: `Batch conflict on card ${c.id}` };
              }
            }
            return { passed: true };
          }).pipe(orElse<{ readonly passed: boolean; readonly reason?: string }>({ passed: true })),
      },
    };
    const queue = makeMergeQueue(deps, scope);
    queueRef = queue;
    // The owner's Merge, Revert and Pause RPCs reach the queue through the engine.
    board.setMergeHooks({
      kick: queue.kick,
      // AFT-561: the owner's "Mark merged and close"; the header's git line follows the fetch.
      closeMerged: (cardId) =>
        queue.closeMerged(cardId).pipe(
          Effect.tap((result) =>
            result.kind === "closed"
              ? deps.card(cardId).pipe(Effect.flatMap((c) => (c === null ? Effect.void : board.refreshGit(c.projectId))))
              : Effect.void,
          ),
        ),
      revert: (cardId, reason) =>
        queue.revert(cardId, reason).pipe(
          Effect.tap((result) =>
            result.kind === "reverted"
              ? CardActivity.add(cardId, `Merge reverted as ${result.sha.slice(0, 7)}`).pipe(withDb, Effect.asVoid, orElse<void>(undefined))
              : result.kind === "needs-card"
                ? CardActivity.add(cardId, `Revert needs a card: ${result.cause}`).pipe(withDb, Effect.asVoid, orElse<void>(undefined))
                : Effect.void,
          ),
          // The header's git line follows the moved branch.
          Effect.tap((result) =>
            result.kind === "reverted"
              ? deps.revertCard(cardId).pipe(Effect.flatMap((c) => (c === null ? Effect.void : board.refreshGit(c.projectId))))
              : Effect.void,
          ),
        ),
    });

    // Board changes: a pass of that project's queued cards (every project on `ALL_PROJECTS`).
    const subscription = yield* board.subscribe.pipe(Scope.provide(scope));
    yield* Stream.fromSubscription(subscription).pipe(
      Stream.runForEach((projectId) =>
        projectId === ALL_PROJECTS
          ? deps.projects.pipe(Effect.flatMap((ids) => Effect.forEach(ids, (id) => queue.kick(id, false), { discard: true })))
          : queue.kick(projectId, false),
      ),
      Effect.forkIn(scope),
    );
    yield* queue.start.pipe(Effect.forkIn(scope));
    return queue;
  });
