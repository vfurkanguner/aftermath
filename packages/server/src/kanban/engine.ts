import { maskSecretsDeep, NO_RUN_ENV, type ProjectRunEnv } from "../environments/environment.js";
import { maskSecretFiles } from "../environments/mask-files.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, join, relative, sep } from "node:path";
import {
  type Actor,
  type AgentId,
  type PermissionMode,
  type QuarantinedTest,
  type CardRisk,
  type CardPriority,
  DEFAULT_CARD_PRIORITY,
  priorityIndex,
  testQueuedLong,
  actorActivityLine,
  landingColumn,
  AGENT_RUN_DEPTH_DEFAULT,
  AGENT_RUN_DEPTH_MAX,
  AGENT_RUN_DEPTH_MIN,
  AGENTS_MANAGE_CARDS_DEFAULT,
  AUTO_PIPELINE_DEFAULT,
  AUTO_PULL_DEFAULT,
  MERGE_AUTO_KEY_PREFIX,
  type MergeQueuedBy,
  BOARD_AUTO_PULL_KEY_PREFIX,
  AUTO_ROUNDS_MAX,
  AUTO_ROUNDS_MIN,
  BOARD_AUTO_PIPELINE_KEY,
  BOARD_UPDATE_FROM_MAIN_KEY,
  UPDATE_FROM_MAIN_DEFAULT,
  BOARD_AUTO_ROUNDS_KEY,
  BOARD_WATCHDOG_KEY,
  ROUNDS_EXHAUSTED_COPY,
  isE2eSpecPath,
  type TestFailure,
  type TestReport,
  type TestTurnMode,
  REVIEW_NO_VERDICT_COPY,
  REVIEW_THREAD_TITLE_PREFIX,
  type ReviewReport,
  type TestInstruction,
  TITLE_MAX,
  type TurnToolResult,
  ASK_OWNER_TO_CONTINUE_COPY,
  ASK_OWNER_TO_START_MORE_COPY,
  type AgentStart,
  UNDONE_BY_OWNER_COPY,
  BOARD_AGENT_RUN_DEPTH_KEY,
  BOARD_AGENTS_MANAGE_CARDS_KEY,
  BOARD_STAGE_LABELS,
  BOARD_MAX_RUNNING_KEY,
  BOARD_MAX_TEST_RUNS_KEY,
  MAX_TEST_RUNS_DEFAULT,
  MAX_TEST_RUNS_MAX,
  MAX_TEST_RUNS_MIN,
  parseMaxTestRuns,
  BOARD_RESUME_AFTER_RESTART_KEY,
  RESUME_AFTER_RESTART_DEFAULT,
  type BoardColumn,
  type BoardColumnDef,
  type BoardRule,
  type BoardColumns,
  type BoardProjectSettingField,
  defaultBoardColumns,
  columnActionOf,
  resolveCardColumn,
  type BoardGit,
  CardBusy,
  CardInvalid,
  CardNotFound,
  type CardRunKind,
  type RateLimitStatus,
  type BoardCard,
  type TurnFailureReason,
  type WatchdogLimits,
  E2E_FOLDER_OUTSIDE_COPY,
  E2E_BASE_ENV,
  E2E_NIGHTLY_ENV,
  E2E_QUARANTINE_AUTO_ENV,
  E2E_MCP_SERVER_NAME,
  MAX_RUNNING_DEFAULT,
  MAX_RUNNING_MAX,
  MAX_RUNNING_MIN,
  SET_UP_E2E_COPY,
  NO_E2E_TEST_SKIPPED_LINE,
  UNIT_TESTS_STAND_IN_LINE,
  START_UNDO_MS,
  TESTS_FAILED_COPY,
  TEST_TURN_STAYS_COPY,
  type TurnMcpServer,
  UndoExpired,
  WorktreeError,
  DEFAULT_MODEL_ID,
  type BugProof,
  MERGE_CHECKS_KEY_PREFIX,
  runnerFallbackLine,
  runnerNoneCopy,
  runnerNoneLine,
  runnerStartLine,
} from "@aftermath/contracts";
import { readBoardAgents } from "./board-agents.js";
import {
  AttestationDb,
  WorkflowWakeBus,
  buildLocalReproCommand,
  buildPreReviewPacket,
  computeEnvFingerprint,
  computeInputsHash,
  evaluateStackEligibility,
  formatPreReviewPacketPrompt,
  isGitWorktreeClean,
  loadWorkflowConfig,
  isWorkflowConfigError,
  lookupReusablePass,
  readCardTimingReport,
  readGitTreeBlobs,
  readGitTreeSha,
  recordAndCompareStep,
  resolveCardChecks,
  resolveRoleAgent,
  saveCheckAttestation,
} from "./workflow-v2.js";
import { compareStepAgainstHistory } from "./ci-telemetry.js";
import { generateDiffMutants } from "./micro-mutation.js";
import { filterAndMergeFindings } from "./review-swarm.js";
import {
  acquireMergeWarmSlot,
  adaptiveReviewSectionFor,
  evaluateCardSteward,
  formatStewardFixGuidance,
  pinnedSlotEnv,
  prepareSlotDependencies,
  runParallelTier1Checks,
  shouldSkipE2eViaTestingTrophy,
  syncStackedChildrenForParent,
  syncStackedParentIntoChild,
  validateStewardFixOnWorktree,
} from "./workflow-v2-runtime.js";
import * as StackDb from "../db/card-stacks.js";
import * as SlotDb from "../db/worktree-slots.js";
import * as TelemetryDb from "../db/ci-step-telemetry.js";
import {
  NotFound,
  WORKFLOW_CONFIG_FILE,
  type BoardWorkflowStatus,
  type CardWorkflowView,
  type EcosystemKind,
  type WakeNoticeKind,
} from "@aftermath/contracts";
import {
  columnEffort,
  columnTurnAppend,
  columnWaits,
  dispatchCapacity,
  columnBackTo,
  inStageNext,
  landingColumnDefId,
  readAllBoardColumns,
  readBoardColumns,
  writeBoardColumns,
} from "./board-columns.js";
import {
  effectiveSettings,
  overriddenFields,
  type ProjectBoardOverrides,
  type ProjectBoardSettings,
  readAllOverrides,
  writeProjectOverrides,
} from "./board-project-settings.js";
import {
  Cause,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Option,
  PubSub,
  type Scope,
  Semaphore,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { AccountService } from "../accounts/account-service.js";
import { sweepThread } from "../agents/agent-pids.js";
import { ChatService, type TurnCaller, type TurnOrigin, WORKTREE_MISSING_MESSAGE } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as CardComments from "../db/card-comments.js";
import { mentionTargetFor, withComments } from "./card-comments.js";
import * as CardPrechecks from "../db/card-prechecks.js";
import * as Cards from "../db/cards.js";
import * as GoalPlans from "../db/goal-plans.js";
import type { CardAttention, CardRow } from "../db/cards.js";
import * as GitRefMoves from "../db/git-ref-moves.js";
import {
  branchVsMain,
  type CardSyncResult,
  cardSyncStep,
  cardSyncTurnFor,
  mainAheadOf,
  savedUncommittedLine,
  updateCardFromMain,
  withMainNote,
} from "../git/card-sync.js";
import * as MainTestResults from "../db/main-test-results.js";
import {
  BASELINE_LINES_MAX,
  E2E_RERUN_ENV,
  type FailedSuiteStep,
  failedSuiteStep,
  type FailureVerdict,
  failureVerdict,
  type MainTestResult,
  redOnMainFailures,
  NO_BRANCH_INFO,
  outcomeWithBaseline,
  redOnMainLine,
  type RerunSpec,
} from "./main-baseline.js";
import { DISPATCH_WAIT_MS } from "../git/sync.js";
import { judgeAgainstMain, type MainRunResult, prepareMainTree, removeMainTree } from "./main-check.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as ThreadMoves from "../db/thread-moves.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import * as Events from "../db/events.js";
import { asksOwnerKinds, completedRunPlace, DECISION_ANSWERED_LINE, needsDecisionLine, UNCOMMITTED_KEPT_LINE } from "./owner-decision.js";
import type { WorktreeRow } from "../db/worktrees.js";
import { type BugTestRunner, checkBugTestOnMain, readAlreadyOnMain } from "../git/already-on-main.js";
import { checkCacheEnv, runCheck } from "./merge-checks.js";
import {
  ALREADY_ON_MAIN_OWNER_COPY,
  ALREADY_ON_MAIN_RECHECK_COPY,
  ALREADY_ON_MAIN_RECORDED_COPY,
  type AlreadyOnMainOutcome,
  alreadyOnMainOutcome,
  type BugTestOnMain,
  namedShas,
  needsBugTestCheck,
} from "./already-on-main.js";
import {
  branchPoint,
  createWorktree,
  ensureExcluded,
  pickSlug,
  reattach,
  repoFacts,
  type RiskInputs,
  riskInputs,
  type ChangedFile,
  cardHasNoChange,
  changedFiles,
  commitWorktreeChanges,
  uncommittedPaths,
  worktreeChangeTouches,
  worktreeFingerprint,
  type WorktreeFingerprint,
  worktreeSlot,
  worktreeStatus,
  harnessGit,
} from "../git/worktree.js";
import { requireProjectGitDir } from "../git/project-git-dir.js";
import { makeCardThreadSync } from "./card-threads.js";
import { readDiffGates, withoutAcceptedRuleFiles } from "./diff-gates.js";
import {
  type CloseMergedResult,
  mergeButtonRefusal,
  parseMergeAuto,
  type RevertResult,
  type SendBack,
  defaultPinnedCheckEnv,
  PACKAGING_EXTERNALS,
  parseMergeChecks,
  resolveChecks,
  unitTestSourceAt,
  WORKTREE_GONE_REASON,
} from "./merge-queue.js";
import {
  bugBaseLine,
  bugTestAtBase,
  HAND_IN_REFUSALS_MAX,
  handInDecision,
  type HandInFailure,
  handInFixPrompt,
  handInMoveRefusal,
  type HandInOutcome,
  handInReviewSection,
  type HandInRunner,
  joinSections,
  needsBugBaseRun,
  refusalsInARow,
  runHandInChecks,
} from "./hand-in-checks.js";
import { projectProfileState } from "./project-profile-store.js";

/** AFT-608: the card's newest activity lines read to count its hand-in refusals in a row. */
const HAND_IN_ACTIVITY_SCAN = 200;
import { presetKindFor, presetTurnOptions, readPresets } from "./presets.js";
import type { PinContext } from "./package-manager-pin.js";
import { loginPathReady } from "../login-path.js";
import {
  doctorCommand,
  e2eMcpServer,
  e2ePresence,
  resolveSuite,
  projectKey,
  readTestSettings,
  safeProjectFolder,
  suiteSandboxPolicy,
  TEST_TURN_LINES,
  testSkipOf,
  testTurnDecision,
} from "./e2e-config.js";
import { openSuitePids } from "./suite-pids.js";
import { type CardWorktreeView, ownWorktrees, setLiveWorktrees } from "../agents/orphan-suites.js";
import { testRunEnded } from "./run-ended.js";
import {
  accountRateLimit,
  classifyFailure,
  type FailureClass,
  limitResetFromText,
  WATCHDOG_REASONS,
  type WatchdogReason,
} from "./failure-class.js";
import {
  noVerdictRetryDecision,
  type RetryDecision,
  STEWARD_REVIEW_RETRY_LINE,
  STEWARD_REVIEW_RETRY_NOTE,
  rateLimitDecision,
  rateLimitNotBefore,
  retryAllowed,
  retryDecision,
  retryKind,
  retryWaiting,
  runColumn,
} from "./retry.js";
import { accountWideWindow, observedAccountLimits, queuedAgentWhy } from "./account-limits.js";
import { type PowerWindow, restartKind, resumeOnBoot, retriesToWake, wakeRetryNotBefore } from "./resume.js";
import {
  earlierWatchdogHit,
  limitsMs,
  parseWatchdogLimits,
  stuckMessage,
  totalMs,
  WATCHDOG_TICK_MS,
  watchdogDue,
  watchdogInvalid,
  watchdogMessage,
  testRunOverdue,
  testRunStoppedMessage,
} from "./watchdog.js";
import * as Usage from "../db/usage.js";
import {
  type AccountBlock,
  autoPullable,
  type DispatchProject,
  dispatchCaller,
  pickNext,
  pickPriority,
  reachabilityKey,
  type RefreshStamp,
  refreshDue,
  startStillAllowed,
  type TodoWaiting,
  waitedOnIds,
} from "./dispatcher.js";
import { runDispatchPass } from "./dispatch-pass.js";
import { makeReachability } from "./reachable.js";
import {
  agentMoveGateRefusal,
  agentMoveTooDeep,
  approvalAfterCommit,
  approvalSnapshot,
  approveRefusal,
  COMMIT_BEFORE_DONE_COPY,
  COMMIT_BEFORE_DONE_LINE,
  committedBeforeDoneLine,
  doneCommitDecision,
  ownerResumeRestarts,
  reviewCommitRefusal,
  uncommittedResumeReport,
  DIFF_GATES_UNREAD_COPY,
  fixRunLine,
  carriesLastVerdict,
  reviewFixLine,
  type GateOutcome,
  gateOutcome,
  MAIN_CONFLICT_STEWARD_NOT_STARTED_LINE,
  mainConflictReport,
  resolveRunReport,
  mainConflictStep,
  mainConflictStewardLine,
  mergeConflictResolveLine,
  ROUNDS_CATCH_UP_RETRY_LINE,
  roundsWentOnMain,
  stewardTries,
  testCatchUpLine,
  testCatchUpStep,
  testCatchUpTries,
  mergeReport,
  mergeSentBackLine,
  nextRound,
  parseAutoRounds,
  pipelineStart,
  PRODUCT_CHANGED_LINE,
  productChangedReviewStarts,
  productChangeBounces,
  PRODUCT_CHANGE_BOUNCES_LINE,
  PRODUCT_CHANGE_BOUNCES_MAX,
  PRODUCT_CHANGES_UNREAD_COPY,
  REVIEW_APPROVED_LINE,
  retryReviewAllowed,
  reusedVerdict,
  reviewAnchorOf,
  notFixedCauseOf,
  testInstructionsOf,
  priorFindingsOf,
  UNCHANGED_SINCE_REVIEW_LINE,
  reviewDecision,
  reviewWouldStart,
  roundsExhaustedLine,
  moveChecks,
  ownerMoveGateRefusal,
  ownerRefusalAttention,
  RULE_FILES_ACCEPTED_LINE,
  type GateStop,
  type GateStopOutcome,
  SECRET_GATE_LABEL,
  gateStop,
  resumeReadsRuleFiles,
  reviewMoveGateStop,
  reviewStartGateStop,
  ruleFileResume,
  secretFixFailureAttention,
  secretFixStart,
  type SecretFixStep,
  secretFixStep,
  secretResumeReport,
  startFailureAttention,
  stepFailureAttention,
  suiteProductFinding,
  suiteSettleColumn,
  movesResetRounds,
  boardSettingsInvalid,
} from "./pipeline.js";
import {
  PRECHECK_BUSY,
  PRECHECK_NO_WORKTREE,
  PRECHECK_NOT_A_CARD_RUN,
  precheckActivityLine,
  precheckRunLabelOf,
  PRECHECK_RUN_LABEL_COPY,
  precheckCapOf,
  precheckDeadlineMs,
  precheckGateRefusal,
  precheckNoSlotResult,
  precheckRefusal,
  type PrecheckResult,
  precheckResultOf,
  precheckRowOf,
  precheckRunsLeft,
  precheckSlotWhy,
  type PrecheckStanding,
  precheckTimedOutResult,
  precheckTurnLeftMs,
  precheckWaitingLine,
  PRECHECK_SLOT_POLL_MS,
  PRECHECK_SLOT_WAIT_MS,
  PRECHECK_SUITE_STOP_MS,
} from "./precheck.js";
import {
  continuePrompt,
  firstPrompt,
  reviewFixPrompt,
  reviewFixRunPrompt,
  reviewPrompt,
  fenced,
  type ReviewAnchor,
  setupPrompt,
  withCarriedFindings,
  testFailurePrompt,
  testPrompt,
  runPromptText,
} from "./prompt.js";
import { NOT_LIVE_COPY, REVIEW_NOT_RECORDED_COPY, REVIEW_RECORDED_COPY, reviewToolServer, submitRefusal } from "./review-tool.js";
import {
  deleteKeptReports,
  E2E_PARALLEL_RUNS_ENV,
  KEEP_ALL_SCREENSHOTS,
  E2E_TEST_INSTRUCTIONS_ENV,
  runSuite,
  SUITE_HARNESS_WHERE,
  type SuiteGrant,
  type SuiteMainCheck,
  type SuiteOutcome,
  type SuitePlan,
  type SuiteSpec,
  type FlakyRepeat,
  suiteStopOf,
  wholeSuitePlanLine,
} from "./test-run.js";
import {
  appKeyOf,
  ExclusiveKeys,
  grantWaitingWholeSuite,
  LONE_RUN_WORKERS,
  promotable,
  refreshedAppKey,
  grantBudget,
  SUITE_HISTORY_MIN_RUNS,
  SUITE_HISTORY_RUNS,
  suiteRunSampleOf,
  type SuiteRunSample,
  suiteTimeoutOf,
  suitesSharing,
  suiteWorkers,
  suiteWorkersFor,
  WholeSuiteSlot,
  TestSlots,
  testClaimable,
  testWaitingFor,
  turnTakesSlotNow,
  dispatchFreeSlots,
  waitsForTestTurn,
  joinSlotLine,
  MAIN_RED_JUMP_LINE,
  type MainRedStanding,
  mainRedStanding,
  testQueueOrder,
  couldTakeSlot,
  MAIN_RED_READ_MS,
  leakedSlotHolders,
  type SlotHolderView,
  slotHolderLabel,
  holderViewOf,
  type SlotEvent,
  slotLogLine,
  type SlotState,
} from "./test-slots.js";
import { type MachineLoad, NO_MACHINE_LOAD } from "./machine-load.js";
import { needsRebalance, rankAt, rebalance } from "./ranks.js";
import {
  childrenOf,
  effectiveDependsOn,
  GOAL_MOVE_REFUSED,
  goalMoveRefused,
  goalStatusOf,
  isGoal,
  openChildrenOf,
} from "./goals.js";
import { goalContextSection } from "./goal-plan.js";
import { slugify } from "./slug.js";
import { type HarnessFailure, harnessFailureWrite } from "./harness-write.js";
import { RUNNER_HARNESS_WHERE, RUNNER_TROUBLE_PREFIX } from "../runner-runs/trouble.js";
import {
  DEPS_BUSY,
  DEPS_NO_WORKTREE,
  DEPS_NOT_A_CARD_RUN,
  DEPS_REVIEW_RUN,
  markMissingDeps,
  missingDependencyFailure,
  type ModulesSpec,
  type ModulesSync,
  modulesHarnessFailure,
  suiteHarnessFailure,
  syncWorktreeModules,
} from "./worktree-modules.js";
import {
  copyWorktreeFiles,
  notIgnoredLine,
  parseWorktreeFiles,
  SERVICE_RECHECK_MS,
  servicesDown,
  servicesDownReason,
  SERVICES_UP_LINE,
  servicesHeldLine,
} from "./worktree-env.js";
import { runSuiteRemotely } from "../runner/remote-suite.js";
import type { TestRunnerRouter } from "../runner/test-router.js";
import { runWorktreeSetup, worktreeSetupHarnessFailure } from "./worktree-setup.js";
import { clockMark, sleptMs, withHostSleep } from "./host-sleep.js";
import { flakyLedgerWrite } from "./flaky-tests.js";
import { autoQuarantineJson, flakyFixTests, mainQuarantineWrite, withoutFixedBy } from "./flaky-quarantine.js";
import * as TestQuarantine from "../db/test-quarantine.js";
import { approveFindingsWrite, archiveClearedLine, followUpsBatchWrite, isFollowUpCard, syncGoalFollowUp } from "./follow-ups.js";
import { startNotice } from "./main-health.js";
import { holdMainRedWhenAutoPullOff, releaseMainRedAutoPullHold, type MainRedInput, mainRedFromCardsWrite, mainRedWrite, openMainRedCardIds, SAME_FAILURE_WINDOW_HOURS } from "./main-red.js";
import {
  cardRiskOf,
  cardRiskOfRow,
  changeRiskFrom,
  effectiveRisk,
  isRiskPolicyFile,
  LIGHT_DONE_LINE,
  LIGHT_DONE_FALLBACK_LINE,
  RISK_POLICY_MAX_BYTES,
  riskLine,
  STRICT_OWNER_HOLD_LINE,
  STRICT_OWNER_HOLD_NO_E2E_LINE,
} from "./risk-policy.js";
import {
  acceptanceMoveRefusal,
  acceptanceWait,
  bugApproveRefusal,
  BUG_PROOF_MISSING_AT_DONE_LINE,
  bugProofMissingAtDone,
  bugTestLine,
  CARD_TYPE_HEADING,
  choreRisk,
  parseStoredAcceptance,
  parseStoredBugProof,
  reviewAcceptanceSection,
  reviewBugSection,
  reviewChoreSection,
  runAcceptanceSection,
  runTypeSection,
  testStageBugProof,
  testStageProofApplies,
} from "./card-fields.js";

/*
 * The kanban engine: the only thing that starts a card run. A run starts only from an owner
 * action (a move into In progress, Review or Test, Resume or Retry, the owner's reply, the e2e
 * set-up button) or a pipeline step (a completed implement run -> review; a verdict or a suite
 * outcome -> test or fix), or from a queue promotion of a run requested in THIS process, or from
 * the C1 dispatcher (a Todo card of a project whose owner turned "Auto-pull from Todo" on; no undo
 * window: the switch is the owner's go-ahead). Every other start sits behind the server-side undo
 * window. Boot interrupts every unfinished run
 * (`recoverCardRuns`) and this engine starts with no live run; once built, it requeues those runs
 * (`resumeAfterRestart`, C1 §5: `board.resumeAfterRestart`, default on, with a 10-min crash-loop
 * guard). With the setting off, a card caught mid-pipeline shows `interrupted`.
 *
 * Pipeline bounds: rounds are counted against `board.autoRounds` (`rounds-exhausted`: nothing
 * starts); any owner move cancels a pending step and resets the rounds. A reviewer is read-only:
 * its write tools are disallowed and a worktree fingerprint guard (taken before the turn, checked
 * at its end) marks a changed worktree as a failed review. A review run's thread is its own
 * (`card_runs.thread_id`) while its cwd is the card's worktree.
 *
 * Every transition runs under the project's `Semaphore(1)` (shared with the board service's
 * card mutations) and goes through `CardRuns.setState`'s compare-and-set, so two actors can
 * never both claim a run. Every reaction to a turn is idempotent by `(runId, turnId)`.
 *
 * Bound on DB failures at a run's end: the in-memory run (and so its slot) is always freed;
 * the card shows `failed` from memory while the end is re-written in the background; a DB row
 * still left `running` is closed by the next boot (`recoverCardRuns`).
 *
 * Logs carry ids, states and reason tags only: never a title, a path, a prompt or git output.
 *
 * A `test` run has two phases. While it waits (window, queued) it holds nothing. Then it holds a
 * test slot (`activeTests`, `test-slots.ts`: at most `board.maxTestRuns`, default 3, across every
 * project; the others show "Waiting for a test slot (N running)"). Its claim takes no agent slot:
 * its set-up and the test-turn decision run without one (`slotless`), so full agent slots never
 * hold back a suite.
 * 1. the agent phase (`starting`/`running`): the card's thread gets `testPrompt` with the turn's
 *    own `e2e mcp` server; it takes an agent slot like any run (ruling K-R2), waiting for one
 *    (its test slot given back, `wantsTurn`) when none is free;
 * 2. the suite phase (`suite`, the DB row stays `running`): Aftermath runs the project's suite
 *    (`test-run.ts`); it takes NO agent slot. Its exit code and report decide: pass → Done,
 *    fail → In progress with `tests-failed` (nothing starts), error → stays in Test, `test-error`.
 * A claim checks the card's worktree under the project lock: a tree being removed is never
 * tested, and a removal refuses a card whose test is past waiting (ruling K-R5). A move out of
 * Test, Stop or the app quitting interrupts the suite's fiber, which kills its process tree; the
 * run is forgotten first, so its outcome is never written and nothing moves the card afterwards.
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));
const logRun = (runId: string, state: string) => log(`card run ${runId} ${state}`);
/** C1: the dispatcher's fallback tick (rate limits resetting, merges made outside Aftermath). */
const DISPATCH_TICK_MS = 60_000;
/**
 * Follow-up 2026-12-14: the newest activity lines and runs read to count a card's product-change
 * bounces in a row (`productChangeBounces`); a chain longer than these windows is long past the limit.
 */
const PRODUCT_CHANGE_ACTIVITY_SCAN = 200;
const PRODUCT_CHANGE_RUN_SCAN = 50;
/** C1 §4: a watchdog tick this much later than due means the Mac slept. */
const WATCHDOG_SLEEP_GAP_MS = 60_000;
const logWorktree = (what: string) => log(`worktree ${what}`);

/** A broadcast to every board (slots or the limit changed). */
export const ALL_PROJECTS = "*";

/**
 * Whether a turn that started on a card thread is the owner replying there (which resets the
 * card's auto rounds and ends a live review for a reply run). Only the owner's own turn is: a
 * board run is not, and neither is an unprompted turn (`agent`: the agent answering its own
 * background subagents, which must never cancel its card's review).
 */
export const isOwnerReply = (origin: TurnOrigin): boolean => origin === "owner";

/** Fixed copy for a start that failed; the drawer and the run history show it. */
export const START_FAILURE_COPY: Partial<Record<WorktreeError["reason"], string>> = {
  "not-git": "The project is not a git repository.",
  "no-commits": "The project has no commits yet.",
  "git-timeout": "git took too long to respond.",
  "git-error": "git could not prepare the card's worktree.",
  "slug-exhausted": "No free branch name is left for this card.",
  "worktree-missing": "The worktree folder is missing.",
  "branch-missing": "The card's branch no longer exists.",
  "branch-checked-out": "The card's branch is checked out in another worktree.",
  "unsafe-input": "The card's worktree record is not valid.",
  "unsafe-repo": "The project's .git folder is not in a shape the app can trust.",
  unsupported: "This repository or git version can't host card worktrees safely; create the worktree with your own git.",
  "stale-folder": "A folder is in the way of the card's worktree. Move it away, then press Recreate.",
  "removal-failed":
    "Removing the card's worktree did not finish, so it may be half-deleted. Retry the removal or press Recreate.",
  removing: "The card's worktree is being removed. Start the card again once that finishes.",
};
const GENERIC_START_FAILURE = "The card's run could not start.";
/**
 * A start failure's copy: the fixed sentence, then (AFT-601) for `unsafe-repo` which check of the
 * project's `.git` failed and the command that fixes it.
 */
export const startFailureCopy = (e: WorktreeError): string => {
  const copy = START_FAILURE_COPY[e.reason] ?? GENERIC_START_FAILURE;
  return e.detail === undefined ? copy : `${copy} ${e.detail}`;
};
const MODEL_UNAVAILABLE = "The card's agent or model is not available.";
const ATTACHMENT_FAILURE = "An image of the card could not be sent.";
/** A run that failed `account-login-required`: the card's red badge (spec §10.6). */
export const ACCOUNT_LOGIN_LAST_ERROR = "Account needs login";
/** The account watch's first restart delay after a failure; doubled up to the max (review I2). */
const ACCOUNT_WATCH_RESTART_MS = 1_000;
const ACCOUNT_WATCH_RESTART_MAX_MS = 30_000;
/** The card's account is not of its agent's kind: no thread is made for it (permanent). */
const ACCOUNT_UNAVAILABLE = "The card's account is not available.";
/** The card's account was removed: no thread is made for it, and the run classifies `login`. */
const ACCOUNT_REMOVED_COPY = "The card's account was removed.";
/** A start failure's copy as an account error, from the tag of `chat`'s account errors. */
const accountStartFailure = (e: { readonly _tag: string }) =>
  e._tag === "AccountNotFound" ? ACCOUNT_REMOVED_COPY : e._tag === "AccountInvalid" ? ACCOUNT_UNAVAILABLE : null;
/** The typed reason of a start failure's copy, so a removed account classifies `login`, not `permanent`. */
const startFailureReason = (message: string): TurnFailureReason | null =>
  message === ACCOUNT_REMOVED_COPY ? "account-removed" : null;
/** Shown (from memory) while a run's end could not be saved yet. */
export const UNSAVED_END_MESSAGE = "The run ended, but its result could not be saved.";
/** Shown (from memory) when the undo window closed but the run could not be queued or started. */
export const WINDOW_FAILED_MESSAGE = "The run could not be started (database). Press Resume to try again.";
/** `card_runs.error` of a run the owner stopped from the chat or the card. */
const USER_INTERRUPT_REASON = "user";
/** Tries of `pickSlug` + `setSlug` when another card took the slug in between. */
const SLUG_ATTEMPTS = 3;
/** Background re-writes of a run end the DB refused; backoff n × this. */
const SETTLE_ATTEMPTS = 3;
const SETTLE_RETRY_MS = 1_000;
/**
 * C1 §2/§3: a wake-up timer (a retry's `not_before`, a rate limit lifting) sleeps this much past
 * its time: a timer firing a few ms early would find the run still waiting and promote nothing.
 */
const TIMER_MARGIN_MS = 250;
/** A reply on a thread no run ever started on: every card field counts as unsent. */
const NEVER_SENT_REV = -1;
/** Card fields: the runs of the implementer's thread that get the card's type section. */
const IMPLEMENT_KINDS: ReadonlySet<string> = new Set(["first", "continue", "resume", "fix"]);
/**
 * Where a suite run writes e2e's output, relative to the worktree (e2e refuses an output outside
 * the project root). Under `.aftermath/`, which the app's own exclude line keeps out of git.
 */
const SUITE_OUTPUT_DIR = ".aftermath/e2e";
/** 2026-12-11: a pre-review e2e run's id prefix, and where its newest report is kept in the card's worktree (out of git). */
const PRECHECK_ID_PREFIX = "precheck-";
export const PRECHECK_REPORT_DIR = ".aftermath/e2e-precheck";
/** Without a data dir (never in the app): kept reports stay under the output dir. */
const KEPT_FALLBACK_DIR = "kept";
/** 2026-12-10: the nightly's kept reports (`<dataDir>/test-reports/main-nightly-<runId>`), newest few kept. */
export const MAIN_REPORT_PREFIX = "main-nightly-";
const MAIN_REPORTS_KEPT = 7;
/**
 * Review 2026-12-14: a main batch's bisection probes keep their reports apart
 * (`main-probe-<runId>-bisect-<n>`), pruned on their own: a long bisection never evicts the whole-suite
 * reports the "main is red" cards link to.
 */
export const MAIN_PROBE_REPORT_PREFIX = "main-probe-";
const MAIN_PROBE_REPORTS_KEPT = 12;
export const MAIN_SUITE_SANDBOXED_COPY =
  "The nightly runs the suite only outside the sandbox: turn on “Run the test suite outside the sandbox” (Board → Tests).";
const MS_PER_MINUTE = 60_000;
/** Ruling K-R13: the test-writing turn's sandbox policy is not known, so the suite does not run. */
const SUITE_SANDBOX_UNKNOWN_COPY = "The test run's sandbox could not be set up.";

/** A test run's e2e setup, found when its agent phase claimed the worktree. */
export interface TestSetup {
  /** The e2e project folder in the worktree (the worktree itself unless the settings name one). */
  readonly worktree: string;
  /** The turn's `e2e mcp`; null when the project has no e2e config (only an E2E command). */
  readonly mcp: TurnMcpServer | null;
  readonly command: string;
  readonly app: { readonly command: string; readonly url: string } | null;
  readonly timeoutMs: number;
  /** The owner's "Run the test suite outside the sandbox": the suite gets no sandbox policy. */
  readonly unsandboxed: boolean;
  /** Whether the run first writes tests (`BOARD_TEST_TURN_KEY_PREFIX`). */
  readonly testTurn: TestTurnMode;
  /** C0 §4: the card's worktree root and base, to read its changes again when the suite settles. */
  readonly root: string;
  readonly baseSha: string;
  /**
   * Owner 2026-12-09: what the approving review asked the Test stage to run (`testInstructionsOf`):
   * told to the test-writing turn and to the suite (extra specs, a repeat count).
   */
  readonly testInstructions: ReadonlyArray<TestInstruction>;
  /**
   * C0 §4: the card's changes since its base when this run started, before its test turn (null:
   * could not be read; undefined: not read yet). An owner's run of an unapproved card is checked
   * against it: its test turn may change tests only.
   */
  readonly atStart?: ReadonlyArray<ChangedFile> | null;
}

export interface KanbanEngineOptions {
  /** E2E only (`ServerConfig.testSuiteTimeoutMs`): replaces the settings' test run timeout. */
  readonly suiteTimeoutMs?: number | undefined;
  /** The data dir: kept test reports (`test-reports/<runId>`) and the suite pid record. */
  readonly dataDir?: string | undefined;
  /**
   * "Run the pipeline automatically" while the setting is unset (E2E only:
   * `ServerConfig.testPipelineDefault`); absent: `AUTO_PIPELINE_DEFAULT`.
   */
  readonly pipelineDefault?: boolean | undefined;
  /** Tests only (AFT-608): replaces the hand-in checks of a completed implement or fix run's card. */
  readonly handInChecks?: ((cardId: string) => Effect.Effect<HandInOutcome>) | undefined;
  /** E2E only (`ServerConfig.testRetryDelayMs`): replaces every transient retry's wait (C1 §2). */
  readonly retryDelayMs?: number | undefined;
  /**
   * E2E only (`ServerConfig.testWatchdogIdleMs`): replaces the watchdog's idle limit (C1 §4); the
   * watchdog then ticks at a quarter of it.
   */
  readonly watchdogIdleMs?: number | undefined;
  /** E2E only (`ServerConfig.testSuiteIdleMs`): replaces the suite runner's silence limit (harness 2026-12-13). */
  readonly suiteIdleMs?: number | undefined;
  /** TEST only (AFT-596): replaces how often a Test run held for a service checks again (`SERVICE_RECHECK_MS`). */
  readonly serviceRecheckMs?: number | undefined;
  /**
   * Tests only: replace `PRECHECK_TURN_MARGIN_MS` and `PRECHECK_MIN_RUN_MS` (a pre-review run's
   * margin before its turn's limit, and the least time it needs) (harness 2026-12-14).
   */
  readonly precheckTimes?:
    | {
        readonly marginMs: number;
        readonly minRunMs: number;
        /** Replaces `PRECHECK_SLOT_WAIT_MS` and `PRECHECK_SLOT_POLL_MS` (harness 2026-12-16). */
        readonly slotWaitMs?: number;
        readonly slotPollMs?: number;
        /** Replaces `PRECHECK_SUITE_STOP_MS` (review of AFT-524). */
        readonly suiteStopMs?: number;
      }
    | undefined;
  /** Tests only: replaces `SLOT_LEAK_GRACE_MS` (harness 2026-12-16). */
  readonly slotLeakGraceMs?: number | undefined;
  /**
   * AFT-632: this machine, as the test slots see it. `testRunsDefault`: the test runs it allows while
   * the owner has set none (`machineTestRunsDefault`, from its memory); `load`: its memory pressure,
   * swap and load, read before a suite takes a slot. Absent (tests, e2e): `MAX_TEST_RUNS_DEFAULT`
   * and no machine check, as before.
   */
  readonly machine?: { readonly testRunsDefault: number; readonly load: MachineLoad } | undefined;
}

/** A review run's own state (pipeline), set when its start made its thread. */
export interface LiveReview {
  /** The commit the card's branch was made from: the review diffs against it. */
  readonly baseSha: string;
  readonly worktreePath: string;
  /** The verdict its turn submitted (`board_submit_review`); null until then. */
  report: ReviewReport | null;
  /** The worktree as the review found it, taken before its turn; null until recorded. */
  guard: WorktreeFingerprint | null;
  /** Set at the turn's end: the worktree differs from `guard` (or could not be read). */
  worktreeChanged: boolean;
  /**
   * C0 §4: set at the turn's end of an approve (git, outside the lock): what the approve covers,
   * saved on the run with its end. Null until then, or when it could not be taken.
   */
  approval: CardRuns.SavedApproval | null;
  /**
   * Review convergence: the card's last `changes` verdict this re-review checks first (its prompt
   * lists the findings, `board_submit_review` requires `previous` for them); null: a first review.
   */
  readonly anchor: ReviewAnchor | null;
  /** The worktree its verdict was given on (the guard read at the turn's end, unchanged); saved with the run's end. */
  reviewed: WorktreeFingerprint | null;
  /** Risk policy: the card's level as this review started (its prompt says it); null: not read. */
  readonly risk: CardRisk | null;
  /**
   * Risk policy: set at the turn's end of a light card's approve (git, outside the lock): its work
   * is committed and `approval` re-taken on the committed tree, so the approve may skip Test (e2e)
   * and go to Merge (`lightDoneStep`). False: the normal path (a commit or re-approval failed).
   */
  lightDone: boolean;
  /**
   * AFT-563: set with `lightDone` when the card is normal-risk and its project has no e2e (and the
   * owner did not require it): the approve skips Test with `NO_E2E_TEST_SKIPPED_LINE`. AFT-599:
   * also a strict (or normal) card when the owner let unit tests stand in for e2e
   * (`UNIT_TESTS_STAND_IN_LINE`). The level the skip was decided at and its line; null: none.
   */
  noE2e: { readonly level: "normal" | "strict"; readonly line: string } | null;
  /**
   * Harness 2026-12-14: the reviewer's approve found no change because the work is already on
   * main (`alreadyOnMainOutcome`, never `no`): the run's end closes the card (or tells the owner).
   */
  alreadyOnMain: Exclude<AlreadyOnMainOutcome, { readonly kind: "no" }> | { readonly kind: "recheck" } | null;
}

/** What a pipeline `fix` run is prompted with: the review's findings, or the failed suite's report. */
export type FixSource =
  | { readonly cause: "review"; readonly report: ReviewReport }
  | { readonly cause: "test"; readonly report: TestReport }
  /** AFT-608: the checks the harness ran at the hand-in failed (try `attempt` of `max`). */
  | { readonly cause: "checks"; readonly failures: ReadonlyArray<HandInFailure>; readonly attempt: number; readonly max: number };

/**
 * The pipeline step a run's end decided (inside its end transaction), started after `settle`
 * under the same project lock: the review approved (a test run), or a fix run (a round counted).
 */
type PipelineStep =
  | { readonly kind: "test" }
  /**
   * Harness 2026-12-13: a suite settle sent the card (with unreviewed product code) back to Code
   * Review: its review run is requested, as after an implement run (no round by itself).
   */
  | { readonly kind: "review" }
  /**
   * 2026-12-12: a suite that failed on an old main: the card, still in Test, is tested again (no
   * round). Harness 2026-12-13: `rerun`: only the failed tests (and the specs main's new commits
   * affect) run again.
   */
  | { readonly kind: "retest"; readonly rerun?: RerunSpec }
  /**
   * Risk policy: a light card's approve, its work committed: Review → Merge (or Done), no Test (e2e).
   * AFT-563: also a normal card's approve when its project has no e2e (`line`: `NO_E2E_TEST_SKIPPED_LINE`).
   */
  | { readonly kind: "light-done"; readonly line?: string }
  /** Harness 2026-12-14: the card's work is already on main: to Done (not merged), or the owner is told. */
  | { readonly kind: "already-on-main"; readonly outcome: Exclude<AlreadyOnMainOutcome, { readonly kind: "no" }> }
  | { readonly kind: "fix"; readonly source: Exclude<FixSource, { readonly cause: "checks" }>; readonly round: number; readonly limit: number }
  /** AFT-608: the hand-in checks failed: the card stays in In progress with a fix run (no round). */
  | { readonly kind: "hand-in-fix"; readonly source: Extract<FixSource, { readonly cause: "checks" }> }
  /**
   * C0 §3: the diff gates found a secret; the card is already in In progress (placed in the
   * stop's transaction), and a fix run gets the synthetic report. Undo puts `secret-found` back.
   */
  | SecretFixStep
  /**
   * C1 §2: the run failed transient (or overloaded) with retries left, the card still in its
   * column with no other live run; its end set no attention. A queued run of the same kind
   * waits for `notBefore`. `error` is the failed run's, for the card if the retry cannot be made.
   */
  | RetryStep;
interface RetryStep {
  readonly kind: "retry";
  readonly notBefore: number;
  readonly error: string;
  /** C1 §3: a rate-limit requeue (spends no `retry_count`; the chain's streak + 1). */
  readonly rateLimit: boolean;
  /** The failed run's class (C1 §5: only a `transient` one is let go early on a wake). */
  readonly cls: FailureClass;
}

/** Under the data dir: one folder per test run with its kept report and screenshots. */
export const TEST_REPORTS_DIR = "test-reports";
/**
 * K-R10: a card keeps the reports of its newest this-many test runs; an older run's folder is
 * deleted when a newer report is kept. Only the newest is ever served (Open report and its
 * screenshots), so a deleted folder never had a capability that still worked: `TestReportCaps`
 * refuses and revokes any capability whose report is no longer the card's newest.
 */
export const TEST_REPORTS_KEPT_PER_CARD = 5;

/**
 * A live run of this process. `window`: in its undo window (`pending` in the DB); `reserved`
 * says whether it holds a slot (decided at drop time, so the toast never changes underneath
 * the owner). `starting`: claimed, the worktree/thread/turn are being made (`pending` or
 * `queued` in the DB). `running`: a turn is in flight (`running` in the DB). `suite`: a `test`
 * run's suite runs (`running` in the DB; no agent slot).
 */
/**
 * What holds a test slot, an App URL key or the whole-suite slot (`test-slots.ts`): a card's test
 * run (`LiveRun`), or (2026-12-10) the nightly's suite on main (`MainSuiteHolder`).
 */
export interface SuiteHolder {
  readonly id: string;
  readonly projectId: string;
  workers?: number;
  wholeWait?: () => void;
  /** Harness 2026-12-16: when a suite outside the Test stage took its test slot (epoch ms). */
  slotSinceMs?: number;
  /**
   * Review of AFT-524: when the suite must have stopped itself (epoch ms). A pre-review run's turn
   * has a deadline: its suite's limit never passes it, so a suite that runs long (a hanging flaky
   * test) stops on its own budget and hands back what it ran, rather than being cut by the turn
   * with nothing to show.
   */
  stopByMs?: number;
  /**
   * Review of AFT-524 (finding: cutAtDeadline): whether the suite's limit in force now is the
   * `stopByMs` cap (it was shorter than the suite's own budget). Only then is a budget stop the
   * turn's deadline stop; a stop on the suite's own shorter budget stays its own (an error).
   */
  limitCapped?: boolean;
}

/**
 * A suite's time limit, never past its holder's `stopByMs` (at least 1 ms); records on the holder
 * whether the cap is the limit in force (`limitCapped`).
 */
export const cappedTimeoutMs = (holder: Pick<SuiteHolder, "stopByMs" | "limitCapped">, timeoutMs: number, nowMs: number): number => {
  if (holder.stopByMs === undefined) {
    holder.limitCapped = false;
    return timeoutMs;
  }
  const left = Math.max(1, holder.stopByMs - nowMs);
  holder.limitCapped = left < timeoutMs;
  return Math.min(timeoutMs, left);
};

/**
 * 2026-12-10: the nightly's suite on main while it waits for or holds its slots (`runMainSuite`);
 * 2026-12-11: also a card's pre-review e2e run (`runPrecheck`, kind `precheck`): the same slots,
 * the same line for a test slot.
 */
/** AFT-628 review: a runner fallback's wait for this Mac's test slot is checked this often. */
const RUNNER_FALLBACK_POLL_MS = 2_000;
const RUNNER_FALLBACK_WAIT_LINE = "Test (e2e): waits for a test slot on this Mac";

/** AFT-628: the project a runner job's slot holder names (the job's project is another board's). */
const RUNNER_JOB_PROJECT = "runner-job";

interface MainSuiteHolder extends SuiteHolder {
  /** `runner` (AFT-628): another board's Test job this machine runs as a runner. */
  readonly kind: "main" | "precheck" | "runner";
  readonly appKey: string | null;
  /** Set while it waits for a test slot: called once one is taken for it (`grantMainWaiting`). */
  slotGo?: () => void;
  /** Harness 2026-12-15: a pre-review run of its project's open "main is red" card: first in line. */
  readonly mainRed?: boolean;
  /** A pre-review run's card. */
  readonly cardId?: string;
  /** When it began to wait for a test slot (epoch ms), while it waits. */
  waitingSinceMs?: number;
}

export interface LiveRun {
  readonly id: string;
  readonly cardId: string;
  readonly projectId: string;
  readonly kind: CardRunKind;
  phase: "window" | "queued" | "starting" | "running" | "suite";
  /** A `test` run past its claim: what its suite runs. */
  test: TestSetup | null;
  /**
   * A `test` run claimed into `starting` without an agent slot (its set-up, git and the
   * test-turn decision take none). It takes one only if it then needs a test-writing turn
   * (`wantsTurn`); until then `usedSlots` does not count it.
   */
  slotless?: boolean;
  /**
   * A `test` run whose test-turn decision said "a turn": it needs an agent slot as well as a test
   * slot from then on (a requeue keeps it, so the next claim waits for both).
   */
  wantsTurn?: boolean;
  /**
   * Harness 2026-12-13: a `test` run's last claim (epoch ms; `testRunOverdue` times it from here),
   * and when that backstop interrupted its turn. Cleared while it waits again.
   */
  claimedAtMs?: number;
  overdueInterruptedAtMs?: number;
  /** Harness 2026-12-13: a queued `test` run past `TEST_QUEUED_LONG_MS` was signalled to the boards. */
  queuedLongSignalled?: boolean;
  /**
   * A `test` run's exclusive key (`app:<App URL>`, `test-slots.ts`), known once its set-up was
   * read; null: none (the project's settings start no app). Only runs of the same key wait.
   */
  appKey?: string | null;
  /**
   * A `test` run's Playwright workers once its suite started (its share then, or its plan's
   * grant): the board's worker budget counts them (`suiteWorkers`).
   */
  workers?: number;
  /**
   * A `test` run whose suite's plan waits for the whole-suite slot (owner 2026-12-08): its go,
   * called when the slot is granted (`grantWholeSuite`). Its test slot is given back meanwhile.
   */
  wholeWait?: () => void;
  /**
   * A `review` run past the making of its thread; null before (and for every other kind). Its
   * `threadId` is the card's own thread until then (so it waits for the implementer's turn, a
   * self-move's tail included), then its fresh review thread.
   */
  review: LiveReview | null;
  /** A pipeline `fix` run's prompt source; null for every other kind. */
  fix: FixSource | null;
  /**
   * Review convergence: a pipeline review (requested with its undo window: a completed run's, a
   * move's) that reuses the last `changes` verdict when the content is unchanged since it
   * (`reusedVerdict`). Unset: the owner's Retry review, a retry, a restored run: it always runs.
   */
  reuseVerdict?: boolean;
  reserved: boolean;
  readonly startsAtMs: number | null;
  readonly requestedAt: string;
  threadId: string | null;
  turnId: string | null;
  /**
   * The card's account: as requested, then as the run starts (a root chat's move changes its
   * cards' accounts, `Cards.followRootAccount`). Fixed from the start on.
   */
  accountId: string;
  /** The card's attention the drop cleared; Undo puts it back. */
  readonly clearedAttention: { readonly attention: CardAttention; readonly lastError: string | null } | null;
  /** UI v3 P8a: the board column the card left with this run's move (Undo puts it back there). */
  readonly fromColumnDefId?: string | null;
  /**
   * AFT-565: the question this implement or fix run asked the owner (`board_ask_owner`, or a `task`
   * problem report); at its end the card waits in In progress with `needs-decision` instead of
   * going to Review. The last one asked wins.
   */
  ownerQuestion?: string;
  /**
   * AFT-565: read as its turn completed (git and the DB, before the project lock): whether the
   * card has no change at all (null: unread) and the agent's last reply.
   */
  endFacts?: {
    readonly noChange: boolean | null;
    readonly lastMessage: string | null;
    /** AFT-604: the Review refusal for uncommitted work (`reviewCommitRefusal`), or null. */
    readonly uncommitted?: string | null;
  };
  /** AFT-608: the hand-in checks, run as its turn completed (git and the checks, before the lock). */
  handIn?: HandInOutcome;
  /**
   * 0 when the owner started it; an agent's board-tool move starts it at its caller's depth + 1; a
   * pipeline step (review, fix, the approve's test run) at the depth of the run whose end started it.
   */
  readonly depth: number;
  /**
   * Who started it (Task 5b fix round 3, R2-3): the move, resume or button's caller, or the
   * calling turn's for an agent's move. Its turn gets this caller (a non-owner's: no device tools,
   * sandboxed and asking).
   */
  readonly caller: TurnCaller;
  /**
   * Remote final wave M1: the remote account that started it (the mover, the Resume or Set-up
   * presser, or the calling turn's starter for an agent's move); undefined for this Mac. Its turn
   * records it, so only that person (or the owner) answers the run's asks.
   */
  readonly starterAccountId: string | undefined;
  /** The label of the agent whose board-tool move requested it (its toast names no one else); null: the owner. */
  readonly byAgent: string | null;
  /** C1 §2: retries its chain already spent (`card_runs.retry_count`); 0 for a fresh run. */
  readonly retryCount: number;
  /**
   * C1 §3: consecutive rate-limit requeues its chain already made (0 for a fresh run, or after
   * any other kind of retry); the 13th rate limit gives up. Stored as `card_runs.rate_limit_streak`.
   */
  readonly rateLimitStreak: number;
  /**
   * C1 §2: a queued retry's `card_runs.not_before` (epoch ms): `promoteQueue` and `queuedIdle`
   * skip it until then; null: no wait.
   */
  notBeforeMs: number | null;
  /**
   * AFT-596: a Test run held before its start because a service its tests need does not answer
   * (`servicesDownReason`); it waits until `notBeforeMs`, then checks again. Undefined: not held.
   * In memory only (a restart checks again at the next start).
   */
  serviceDown?: string;
  /** AFT-596: the hold whose timer checks the services again (a newer hold's timer replaces it). */
  serviceHold?: number;
  /** C1 §5: when a restart-resume made this run (`card_runs.resumed_at`); null for every other run. */
  readonly resumedAtMs: number | null;
  /** C1 §5: a retry's failed run: its class and when it failed (`onPower` reads them); null otherwise. */
  readonly retryClass: FailureClass | null;
  readonly retryFailedAtMs: number | null;
  /**
   * 2026-12-07 "Resume now": the owner let this paused run go before its account's rate-limit
   * reset. It no longer waits on that reset (a login block still holds); a new rate-limit failure
   * pauses its retry again with a fresh reset. In memory only.
   */
  limitBypass?: boolean;
  /**
   * 2026-12-07: an In progress run whose branch could not take main cleanly: its prompt starts
   * with this note (merge main, resolve the conflicts). Set by the start's update from main.
   */
  mainNote?: string;
  /**
   * Harness 2026-12-15: the start's update from main, when it began a conflicted merge for this
   * run (`started`): the steward's resolve report is then told as "finish that merge".
   */
  mainUpdate?: CardSyncResult;
}

/**
 * An agent's board-tool move (`agent-tools.ts`): who calls (the turn; its run's depth is the
 * parent depth), the column it saw the card in (the compare-and-set), and the agent's label.
 */
export interface AgentMove {
  readonly callerTurnId: string;
  /** The calling turn's thread: a card chat it belongs to is never "busy" against itself. */
  readonly callerThreadId: string;
  readonly expectFrom: BoardColumn;
  readonly label: string;
  /** Who started the calling turn (Task 5b fix round 3): the run it starts inherits it. */
  readonly caller: TurnCaller;
  /** Remote final wave M1: the calling turn's starter account (undefined: this Mac). */
  readonly starterAccountId: string | undefined;
  /**
   * C0 §5: called under the project lock when this move into Review will request a review run;
   * false refuses the move (`ASK_OWNER_TO_START_MORE_COPY`) before anything changes. The board
   * tools take one of the turn's start slots here, from the engine's own decision.
   */
  readonly reserveReviewStart?: (() => boolean) | undefined;
  /**
   * The move was made from the owner's own chat (`agent-tools.ts` `ownerChatMove`: an owner's
   * message in a chat that is not a card's, never a card run, an unprompted turn or a non-owner):
   * into a run column it resets the card's automatic rounds like the owner's drag. The caps
   * (start slots, depth) still apply to it as to any agent move.
   */
  readonly forOwner?: boolean | undefined;
  /** Called (under the project lock) when this move reset the card's automatic rounds. */
  readonly onRoundsReset?: (() => void) | undefined;
  /**
   * 2026-12-07: a move made for the owner (`forOwner` only) that may end the card's live run, as
   * the owner's confirmed drag does (a running turn stopped as `stopped`, never resumed after a
   * restart; a waiting run cancelled), where an agent's move is otherwise refused.
   */
  readonly stopsLive?: boolean | undefined;
  /** Called (under the project lock) when this move ended the card's live run or turn. */
  readonly onStopped?: (() => void) | undefined;
  /**
   * 2026-12-07: the owner's cancel (`board_stop_card` with `cancel`): the card is placed with the
   * `cancelled` attention (never pulled or merged until the owner moves it again).
   */
  readonly cancel?: boolean | undefined;
}

/** A move's or button's starter as a turn caller (Task 5b fix round 3): an actor without the owner flag is a non-owner. */
export const callerOf = (actor: Actor | undefined, actorIsOwner: boolean | undefined): TurnCaller =>
  actor === undefined ? "local" : actorIsOwner === true ? "remote-owner" : "remote-non-owner";

/** Review M4 (ruling K-R7): a start the owner requested is the owner's to cancel or undo. */
export const OWNER_START_COPY = "The owner started this card's run; only the owner can cancel or undo it.";
const AGENT_RUNNING_COPY = "The card's agent is running; it can be moved once its turn ends (or by the owner).";
/** 2026-12-07: the owner cancelled the card; only the owner's own move takes it on again. */
export const CANCELLED_CARD_COPY = "The owner cancelled this card; only the owner can move it again.";
/** The `cancelled` attention's message on the card. */
export const CANCELLED_MESSAGE = "Cancelled by the owner and archived: it is not started or merged until the owner restores it.";
/** The `cancelled` attention's message on a card the owner archived by hand (card menu → Archive). */
export const ARCHIVED_MESSAGE = "Archived by the owner: it is not started or merged until the owner restores it.";
/** An agent's move to Done never ends a live turn in one of the card's chats but its own. */
const AGENT_DONE_BUSY_COPY = "A thread of this card has a turn running; it can be moved to Done once that turn ends (or by the owner).";

/** P7f: the nightly opened the project's "main is red" card (`KanbanEngineShape.mainRedOpened`). */
export interface MainRedOpened {
  readonly projectId: string;
  readonly cardId: string;
}

/** An agent move the engine refuses; `message` is the tool error the agent gets. */
export class AgentMoveRefused extends Data.TaggedError("AgentMoveRefused")<{ readonly message: string }> {}

/** Internal to `move`: the card's landing column changed between the read and the project lock. */
class LandingChanged extends Data.TaggedError("LandingChanged") {}

export type MissingState = "missing" | "branch-missing";

export interface StartInfo {
  readonly runId: string;
  readonly queued: boolean;
  readonly undoMs: number;
}

/** C2 §5: the header's git line and, per card id, how far behind the checkout its base is (> 0 only). */
export interface BoardGitState {
  readonly git: BoardGit;
  readonly baseBehind: ReadonlyMap<string, number>;
}

/** C2 §5: what the git sync hands the engine at boot (`setGitHooks`). */
export interface GitHooks {
  readonly refresh: (projectId: string) => Effect.Effect<void>;
  readonly fetchNow: (projectId: string) => Effect.Effect<void>;
}

/** C3: what the merge queue hands the engine at boot (`setMergeHooks`), for the owner's RPCs. */
export interface MergeHooks {
  /** A pass of the project's queue (`MergeQueue.kick`). */
  readonly kick: (projectId: string, retryWaiting: boolean) => Effect.Effect<void>;
  /** §3: the owner's Revert (`MergeQueue.revert`). */
  readonly revert: (cardId: string, reason: string) => Effect.Effect<RevertResult>;
  /** AFT-561: the owner's "Mark merged and close" (`MergeQueue.closeMerged`). Absent (tests): refused. */
  readonly closeMerged?: (cardId: string) => Effect.Effect<CloseMergedResult>;
}

/**
 * AFT-561: a move of a card in Merge to Done that is not the owner's (or the queue is off): only
 * the queue moves it on, once its branch is on the base. What to do instead.
 */
export const MERGE_TO_DONE_REFUSED_COPY =
  "The card is in the merge queue: it moves to Done only once its branch is on the base. " +
  "To take it out, move it to Verify or Backlog (\"Remove from merge queue\"); if its branch is already on the base, " +
  "the owner can \"Mark merged and close\" (move it to Done from the owner's chat, or the card's menu).";

/** AFT-581: "Mark merged and close" on a card in Code Review or Test whose work is not in its base. */
export const alreadyMergedRefusal = (base: string): string =>
  `its work is not in ${base} yet (its branch is not merged there, and its commits are not on it). Let the pipeline review and merge it`;

/** AFT-561: the owner's "Mark merged and close" was refused: why, and what to do instead. */
export const closeMergedRefusedCopy = (reason: string): string => `Not closed as merged: ${reason}.`;

/** AFT-630: what the run placement hook answered (`setRunPlacement`). */
export type RunPlacementAnswer =
  | { readonly where: "local" }
  | { readonly where: "runner"; readonly release: () => void }
  | { readonly where: "wait"; readonly text: string };

export interface KanbanEngineShape {
  /** Runs `effect` under the project's card lock (every card mutation of that project). */
  readonly withProject: <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * Runs `effect` under the project's git lock: every create, re-attach and removal of that
   * project's worktrees, so a create never races a removal and a card never gets two worktrees.
   * Never taken while holding the project lock's long work: git runs here, not under the card lock.
   */
  readonly withGit: <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Signals the project's board watchers (`ALL_PROJECTS`: every board). */
  readonly changed: (projectId: string) => Effect.Effect<void>;
  /** Monotonic counter incremented on every `changed` call (for synchronous snapshot caches). */
  readonly signalGeneration: () => number;
  /** A subscription to board change signals (project ids, or `ALL_PROJECTS`). */
  readonly subscribe: Effect.Effect<PubSub.Subscription<string>, never, Scope.Scope>;
  /** P7f: each "main is red" card the nightly opens (`reportMainRed`), for the board's rules (`rules-watch.ts`). */
  readonly mainRedOpened: Effect.Effect<PubSub.Subscription<MainRedOpened>, never, Scope.Scope>;
  readonly liveRunOf: (cardId: string) => LiveRun | undefined;
  /**
   * The card's account changed (its root chat moved, `Cards.followRootAccount`): a run of it that
   * has not started yet waits on, and starts on, the new one. A started run keeps its own.
   */
  readonly followCardAccount: (cardId: string, accountId: string) => void;
  /**
   * The project's App start command or App URL changed (follow-ups B): its queued test runs wait
   * on the app key their next set-up takes (`refreshedAppKey`), not the one of an earlier claim, so
   * one whose project no longer starts an app is no longer held behind another run's App URL.
   */
  readonly testAppChanged: (projectId: string, app: { readonly url: string } | null) => Effect.Effect<void>;
  /**
   * Why a queued run of the card is not being started, or null: `account-login` while its
   * account needs login (T9 M1; the board shows it as `BoardCard.waitingFor`); `test-run` for a
   * test run while another test run of its project runs; `retry` (C1 §2) for a retry waiting for
   * its `not_before` (`retryAtOf`); `rate-limit` (C1 §3) while its account is rate limited
   * (`retryAtOf` says until when). AFT-527: a queued agent run always has a reason
   * (`queuedAgentWhy`): `dispatch-hold` (the release update's hold), `thread-busy` (its chat runs a
   * turn), `agent-slot` (every agent slot taken), else `dispatcher` (nothing holds it).
   */
  readonly waitingForOf: (cardId: string) => BoardCard["waitingFor"];
  /** C1 §2/§3: when the card's queued retry, or its account's rate limit, lets it start (ISO); else null. */
  readonly retryAtOf: (cardId: string) => string | null;
  /** AFT-596: why the card's Test run is held (a service its tests need is down; also while it checks again), or null. */
  readonly serviceDownOf: (cardId: string) => string | null;
  /** AFT-632: why the machine holds the next test slot (memory pressure, swapping, load), or null. */
  readonly machineLoadOf: () => string | null;
  /**
   * Harness 2026-12-15: while its project's main is red, the card's e2e run waiting for a test slot:
   * `first` (the red card's own Test run or `board_run_e2e`), `held` (another card's Test run, held
   * until main is green), and how long it has waited. Null: none waits, or main is green.
   */
  readonly mainRedSlotOf: (cardId: string) => { readonly standing: "first" | "held"; readonly waitingMs: number } | null;
  /** Starts what can start now (queued runs, waiting tests): after a removal ends, say. */
  readonly promoteQueued: Effect.Effect<void>;
  /** A suite of the card still runs or is still being killed (its tree is not dead yet). */
  readonly suiteRunningOf: (cardId: string) => boolean;
  /** Deletes the kept test reports of these runs (a deleted card's). */
  readonly dropReports: (runIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /** A run end the DB refused, still being re-written: the card shows `failed`. */
  readonly unsavedEndOf: (cardId: string) => string | undefined;
  readonly usedSlots: () => number;
  /** Test runs holding a test slot now, across every project. */
  readonly testRunsRunning: () => number;
  /** Owner 2026-12-16 (AFT-524): the test slots now, who holds and who waits (`board_slots`). */
  readonly slotState: () => SlotState;
  /** Board Workflow v2.1: live wake-notice bus (replaces polling for stalls/holds/completions). */
  readonly wakeBus: WorkflowWakeBus;
  readonly emitWakeNotice: (p: {
    readonly kind: WakeNoticeKind;
    readonly projectId: string;
    readonly cardId?: string | null;
    readonly goalId?: string | null;
    readonly title: string;
    readonly summary: string;
  }) => Effect.Effect<void>;
  /** Board Workflow v2.1: per-step wall/CPU timing report vs rolling 10-pass median (`board_ci_timing`). */
  readonly cardTimingReport: (cardId: string) => Effect.Effect<string>;
  /** Board Workflow v2.1: local exact repro commands for a card's workflow checks (`board_repro_check`). */
  readonly cardReproCommands: (cardId: string) => Effect.Effect<string>;
  /** Board Workflow v2.1: structured workflow view for CardDrawer (`GetCardWorkflow` RPC). */
  readonly cardWorkflowView: (cardId: string) => Effect.Effect<CardWorkflowView, CardNotFound>;
  /** Board Workflow v2.1: project workflow status for BoardToolbar (`GetBoardWorkflow` RPC). */
  readonly boardWorkflowStatus: (projectId: string) => Effect.Effect<BoardWorkflowStatus, NotFound>;
  /** Runs holding the one whole-suite slot now (0 or 1, owner 2026-12-08). */
  readonly wholeSuiteRunning: () => number;
  /** `board.maxTestRuns`: test runs at once (the owner's, else this machine's default from its memory, AFT-632). */
  readonly maxTestRuns: () => number;
  readonly setMaxTestRuns: (n: number) => Effect.Effect<number, CardInvalid>;
  /** AFT-632: drops the owner's "Test runs at once": the machine's own default applies again; the limit now. */
  readonly resetMaxTestRuns: Effect.Effect<number>;
  /** AFT-632: this machine's own default from its memory (`MAX_TEST_RUNS_DEFAULT` without a machine: tests, e2e). */
  readonly machineTestRuns: () => number;
  readonly maxRunning: () => number;
  /**
   * Scheduled tasks §3: a run slot for work outside the board (a scheduled chat run), by `key`.
   * True when it holds one now (already held, or a slot was free: never past a queued card that
   * could start, never while the dispatcher is held). Counted in `usedSlots` and `liveRunCount`
   * until `releaseExternalSlot`.
   */
  readonly acquireExternalSlot: (key: string) => Effect.Effect<boolean>;
  /** Frees `key`'s slot (a no-op when it holds none) and starts what can start now. */
  readonly releaseExternalSlot: (key: string) => Effect.Effect<void>;
  /** True while a release update holds the dispatcher (`setDispatchHold`). */
  readonly dispatchHeld: () => boolean;
  /**
   * 2026-12-13 (main batch): test runs waiting now: card test runs queued for a slot, suites on
   * main waiting for one, and runs waiting for the whole-suite slot. 0: the board's tests are idle.
   */
  readonly testRunsQueued: () => number;
  /**
   * Scheduled tasks §3: why the account cannot start work now (the board's rule: it needs login,
   * or it is rate limited until `untilMs`), or null.
   */
  readonly accountBlockOf: (
    accountId: string,
  ) => { readonly kind: "login" } | { readonly kind: "rate-limit"; readonly untilMs: number } | null;
  /**
   * Scheduled tasks §3: a failed turn's class by the board's own rule (C1 §2/§3). A rate limit
   * also pauses the account for the board's runs, as a card run's would.
   */
  readonly classifyRunFailure: (
    accountId: string,
    text: string | null,
    reason: TurnFailureReason | null,
  ) => Effect.Effect<FailureClass>;
  /**
   * Release updates: card runs going now (starting, running, in the undo window or stopping; agent,
   * review, set-up and test runs). Queued runs are not live: they wait, and a restart requeues them.
   */
  readonly liveRunCount: () => number;
  /**
   * Release updates: while held, nothing new starts (no promotion of queued runs, no auto-pull, no
   * free slot for an owner's move: it queues). In memory only, so a restart clears it.
   */
  readonly setDispatchHold: (on: boolean) => Effect.Effect<void>;
  readonly missingOf: (cardId: string) => MissingState | undefined;
  readonly setMissing: (cardId: string, state: MissingState | null) => void;
  /**
   * Re-attaches a removed or vanished worktree to its own branch (`ensureExcluded` first,
   * atomic per project with creates). A folder git does not list is `stale-folder`.
   */
  readonly reattachWorktree: (root: string, worktree: WorktreeRow) => Effect.Effect<void, WorktreeError>;
  readonly move: (p: {
    readonly cardId: string;
    readonly toColumn: BoardColumn;
    readonly toIndex: number;
    readonly confirmInterrupt: boolean;
    /**
     * Set for an agent's board-tool move: the same path as the owner's (undo window, max running,
     * one test per project), plus: refused (`AgentMoveRefused`) when the card left `expectFrom`
     * meanwhile, is already in `toColumn`, has another turn's run going, or the run it would start
     * is deeper than `board.agentRunDepth`. Its caller's own run ends as done (never interrupted:
     * its turn goes on to its end).
     * In Progress, Review and Test (e2e) are run columns (a move into one requests a run behind the
     * undo window); Backlog, To do and Done start nothing. Any owner move cancels a pending
     * pipeline step and resets the card's rounds.
     */
    readonly agent?: AgentMove;
    /**
     * A remote account's move (remote-access Task 11): the owner's path, plus a "Moved to {column}
     * by {name} (remote)" line on the card's activity when the column changed.
     */
    readonly actor?: Actor | undefined;
    /** With an `actor`: that account is the host's owner (Task 5b fix round 3; absent: not the owner). */
    readonly actorIsOwner?: boolean | undefined;
    /**
     * P7b: the board column to land in. It must count as `toColumn` (else `CardInvalid("board-columns")`);
     * absent: the card stays in its column on a reorder, else lands by the next steps or in the stage's first column.
     */
    readonly columnId?: string | undefined;
  }) => Effect.Effect<StartInfo | null, CardNotFound | CardBusy | CardInvalid | AgentMoveRefused>;
  /**
   * `actor`: a remote account's Undo (remote-access Task 11): an "Undone by {name} (remote)" line,
   * in place of the owner's "Undone by the owner" (which an agent's start gets).
   */
  readonly undo: (cardId: string, runId: string, actor?: Actor) => Effect.Effect<void, CardNotFound | UndoExpired>;
  /**
   * `caller`: who pressed Resume (Task 5b fix round 3); its run's turn inherits it. In Review,
   * Resume is "Retry review": a new `review` run on a fresh thread.
   */
  /**
   * Null: nothing started (C0 §3: the owner let a `rule-file` stop's rule files through while the
   * pipeline is off, so there is no review to run; the card stays in Review for the owner to move).
   */
  readonly resume: (
    cardId: string,
    caller: TurnCaller,
    starterAccountId?: string,
  ) => Effect.Effect<StartInfo | null, CardNotFound | CardBusy | WorktreeError>;
  /**
   * "Set up e2e for this project": a `setup` run (one agent turn, one slot) on a Test card whose
   * test errored for want of an e2e setup. The card stays in Test; no test starts afterwards.
   */
  readonly setUpE2e: (cardId: string, caller: TurnCaller, starterAccountId?: string) => Effect.Effect<StartInfo, CardNotFound | CardBusy>;
  /** `actor`: a remote account's Stop (remote-access Task 11): on the turn and a "Stopped" line. */
  readonly stop: (cardId: string, actor?: Actor) => Effect.Effect<void, CardNotFound>;
  /**
   * 2026-12-07 archive: `true` archives a Backlog card (the `cancelled` attention, the Backlog's
   * "Archived" group); `false` restores an archived card to Backlog. Nothing starts either way.
   * Outside Backlog: `CardInvalid("column")`; a live run: `CardBusy`. True when it changed.
   */
  readonly archive: (
    cardId: string,
    archived: boolean,
    actor?: Actor,
    /**
     * Goals: archiving a goal whose cards are not all Done or archived fails
     * `CardInvalid("goal-open-children")` (the owner is asked) unless this is true: then those
     * cards are archived with it (moved to Backlog first; any with a live run: `CardBusy`).
     */
    withChildren?: boolean,
  ) => Effect.Effect<boolean, CardNotFound | CardBusy | CardInvalid>;
  /**
   * 2026-12-08: the weekly follow-ups batch (a scheduled task's run, no agent turn), under the
   * project lock: `followUpsBatchWrite`, then the board changes and the dispatcher looks at To do.
   * Null: nothing to collect.
   */
  readonly batchFollowUps: (p: {
    readonly projectId: string;
    readonly date: string;
    readonly agent: AgentId;
    readonly model: string;
    readonly permissionMode: PermissionMode;
    readonly accountId: string;
    readonly createdByTask: { readonly label: string; readonly runId: string };
  }) => Effect.Effect<{ readonly id: string; readonly collected: number } | null>;
  /**
   * 2026-12-10: a red nightly on main (a scheduled `main-e2e` run, no agent turn), under the
   * project lock: opens or updates the project's one "main is red" card (`mainRedWrite`). Null:
   * the board is full.
   */
  readonly reportMainRed: (p: MainRedInput) => Effect.Effect<{ readonly id: string; readonly opened: boolean } | null>;
  /**
   * Automatic quarantine (owner 2026-12-13): a nightly's flaky tests are quarantined, each with
   * its fix card, and its quarantined tests' passes on main counted (released at the project's
   * `quarantineReleaseAfter`), under the project lock (`mainQuarantineWrite`).
   */
  readonly reportMainQuarantine: (p: {
    readonly projectId: string;
    readonly runId: string;
    readonly signal: { readonly flaky: ReadonlyArray<{ readonly name: string }>; readonly quarantine: ReadonlyArray<QuarantinedTest> };
    readonly agent: AgentId;
    readonly model: string;
    readonly permissionMode: PermissionMode;
    readonly accountId: string;
    readonly createdByTask: { readonly label: string; readonly runId: string };
  }) => Effect.Effect<{ readonly quarantined: ReadonlyArray<string>; readonly opened: ReadonlyArray<string>; readonly released: ReadonlyArray<string> }>;
  /**
   * 2026-12-10: the nightly's whole suite on main, in `dir` (a clean detached worktree the caller
   * made and removes): the project's e2e settings, the suite told `E2E_NIGHTLY_ENV`, on the same
   * test slots, App URL key and whole-suite slot as a card's run. `onWaiting(true)` while it waits
   * for a test slot, `(false)` once it has one. Interrupting it kills the suite's process tree.
   */
  /**
   * 2026-12-11 (`board_run_e2e`): the card run whose turn `threadId`/`turnId` is running asks for
   * the e2e tests its change affects, before review. The project's E2E command runs in the card's
   * worktree outside the sandbox (only with "Run the test suite outside the sandbox" on, and a
   * change the diff gates pass), on the shared test slots, App URL key and whole-suite slot, at
   * most `PRECHECK_RUNS_PER_ROUND` per run (a bug card's: `PRECHECK_BUG_RUNS_PER_ROUND`), one at
   * a time per card. Ends with the suite: its tree is dead. Stopped (every process closed) when the
   * card's run ends first, or (harness 2026-12-14) when the turn's watchdog limit, less
   * `PRECHECK_TURN_MARGIN_MS`, comes first: the tool then answers `timed-out` instead of hanging
   * until the watchdog cuts the turn. Never moves the card; the Test stage still runs after review.
   */
  readonly runPrecheck: (p: {
    readonly threadId: string;
    readonly turnId: string;
    readonly agentLabel: string;
    /** AFT-595: the tool's `run` input, what this run is (`precheckRunLabelOf`). */
    readonly runLabel?: unknown;
  }) => Effect.Effect<{ readonly refused: string } | { readonly result: PrecheckResult }>;
  /**
   * `runPrecheck` for a card run the caller already knows (the engine tests' entry; the tool always
   * resolves the run from its own turn). A run of that id live in this engine must be `cardId`'s,
   * and ending it stops the suite; the kind decides as for `runPrecheck` (the phase is `running`).
   */
  readonly runPrecheckFor: (p: {
    readonly runId: string;
    readonly cardId: string;
    readonly projectId: string;
    readonly kind: CardRunKind;
    readonly agentLabel: string;
    /** The turn's time left before its watchdog limit (absent or null: no limit, no deadline). */
    readonly turnLeftMs?: number | null;
    /** AFT-595: as `runPrecheck`'s. */
    readonly runLabel?: unknown;
  }) => Effect.Effect<{ readonly refused: string } | { readonly result: PrecheckResult }>;
  /**
   * AFT-628: one of this machine's own test slots for a job another board sent it (this machine
   * runs that card's suite as a runner): taken now or in line with every other suite here;
   * resolves with its release, or null when none came free within `maxMs`.
   */
  readonly holdRunnerSlot: (p: { readonly runId: string; readonly maxMs: number; readonly signal?: AbortSignal }) => Promise<(() => void) | null>;
  /**
   * AFT-600 (`board_install_dependencies`): the card run whose turn `threadId`/`turnId` is running
   * (implement, fix or test; never a review) has its worktree's `node_modules` synced now, as
   * before every run (`syncWorktreeModules`), its lockfile updated to its package.json: a card that
   * added a dependency gets its own install mid-run; one that did not keeps main's mirror.
   * `installDependenciesFor`: the same for a card run the caller knows (the engine tests' entry).
   */
  readonly installDependencies: (p: {
    readonly threadId: string;
    readonly turnId: string;
  }) => Effect.Effect<{ readonly refused: string } | { readonly sync: ModulesSync }>;
  readonly installDependenciesFor: (p: {
    readonly runId: string;
    readonly cardId: string;
    readonly projectId: string;
    readonly kind: CardRunKind;
    /** TEST seam: the card's own install (`ModulesSpec.install`). */
    readonly install?: ModulesSpec["install"];
  }) => Effect.Effect<{ readonly refused: string } | { readonly sync: ModulesSync }>;
  readonly runMainSuite: (p: {
    readonly projectId: string;
    readonly id: string;
    readonly dir: string;
    readonly onWaiting: (waiting: boolean) => Effect.Effect<void>;
    /**
     * 2026-12-13 (main batch bisection): not the whole suite but the affected tests of the merge
     * checked out in `dir` against its first parent `base`, plus `specs` (the batch's failing specs).
     */
    readonly probe?: { readonly base: string; readonly specs: ReadonlyArray<string> };
    /** Harness 2026-12-13: main's commit it runs at: its results become main's baseline. */
    readonly sha?: string;
  }) => Effect.Effect<SuiteOutcome>;
  /**
   * 2026-12-07: a stop made for the owner from their own chat (`board_stop_card` with no column).
   * The owner's Stop, plus: a run still waiting (its undo window, or queued for any reason) is
   * cancelled, and the owner's own turn in the card's thread is stopped. `starting`: the run is
   * being made; nothing was changed. `nothing`: no run or turn was live.
   */
  readonly stopForOwner: (cardId: string) => Effect.Effect<"stopped" | "nothing" | "starting", CardNotFound>;
  /**
   * 2026-12-07 "Resume now": the card's queued run that waits on its `not_before` (a retry's
   * backoff, a rate limit's reset) or on its account's rate limit starts as soon as a slot is
   * free. An account still limited fails it as a rate limit again: its retry is paused with a fresh
   * reset (no round spent). False: nothing of the card was waiting.
   */
  readonly resumeNow: (cardId: string) => Effect.Effect<boolean, CardNotFound>;
  /**
   * AFT-604 `board_resume_card` (the owner's own chat): `resumeNow` for a paused run; else, for a
   * card whose run ended in error (`RESUMABLE_ERRORS`, no run live), what the card's Resume button
   * does (`resume`). `nothing`: neither applied. `mayStart` is asked before a restart (an agent's
   * starts per turn); false: `capped`, nothing started.
   */
  readonly resumeForOwner: (
    cardId: string,
    caller: TurnCaller,
    starterAccountId: string | undefined,
    mayStart: () => boolean,
  ) => Effect.Effect<
    | { readonly kind: "resumed-now" }
    | { readonly kind: "restarted"; readonly start: StartInfo | null }
    | { readonly kind: "capped" }
    | { readonly kind: "nothing" },
    CardNotFound | CardBusy | WorktreeError
  >;
  /** "Resume all paused": `resumeNow` for every paused run of the project on `accountId`; their cards. */
  readonly resumeAllPaused: (projectId: string, accountId: string) => Effect.Effect<ReadonlyArray<string>>;
  /** The card's live `test` run while it only waits (window or queued), else undefined. */
  readonly waitingTestOf: (cardId: string) => LiveRun | undefined;
  /**
   * Cancels the card's waiting test run (an owner's delete or worktree removal goes first).
   * The caller holds the project lock. True when one was cancelled.
   */
  readonly cancelWaitingTest: (cardId: string) => Effect.Effect<boolean>;
  /**
   * Card sub-chats: a card about to be deleted hides its thread and review threads (before the
   * card row goes, which takes the review-thread links with it), interrupts their live turns and
   * sweeps their processes (forked: never awaited).
   */
  readonly hideCardThreads: (cardId: string) => Effect.Effect<void>;
  readonly setMaxRunning: (n: number) => Effect.Effect<number, CardInvalid>;
  /** Review I1: `projectIds`' agent-opened undo windows open now, then each new one as it opens. */
  readonly agentStarts: (projectIds: ReadonlyArray<string>) => Stream.Stream<AgentStart>;
  /** Review M1: true once an agent move from inside `turnId` ended that turn's own run. */
  readonly selfMoveEnded: (turnId: string) => boolean;
  /**
   * Pipeline: the thread is a review run's own thread, from the moment its start made it, and for
   * good after the run ends (a review thread never gets board tools: the reviewer only reads, and
   * an owner chat there later gets none either).
   */
  readonly isReviewThread: (threadId: string) => boolean;
  /** 2026-12-12: the card of the live review run on this thread (its `board_report_problem`), or null. */
  readonly reviewCardOf: (threadId: string) => string | null;
  /**
   * AFT-565: `board_ask_owner` (or a `task` problem report): the question is kept on the turn's
   * live implement or fix run, so its end stops the card for the owner (`needs-decision`). False:
   * the turn is no such run (a review, a test, an untracked owner turn).
   */
  readonly askOwner: (p: { readonly threadId: string; readonly turnId: string; readonly question: string }) => boolean;
  /**
   * "Let agents manage cards", "Agent-started run depth" and the pipeline settings: the global
   * values, or with `projectId` (P7a) that board's (its overrides over the global values).
   */
  readonly agentSettings: (projectId?: string) => {
    readonly agentsManageCards: boolean;
    readonly agentRunDepth: number;
    /** "Run the pipeline automatically". */
    readonly autoPipeline: boolean;
    /** `UPDATE_FROM_MAIN_COPY`: a card's branch takes main before a run. */
    readonly updateFromMain: boolean;
    /** "Automatic rounds per card". */
    readonly autoRounds: number;
    /** C1 §4: the watchdog's limits (minutes). */
    readonly watchdog: WatchdogLimits;
  };
  /** Out of `AGENT_RUN_DEPTH_MIN..AGENT_RUN_DEPTH_MAX` fails `CardInvalid("agent-run-depth")`. */
  readonly setAgentSettings: (p: {
    readonly agentsManageCards?: boolean;
    readonly agentRunDepth?: number;
  }) => Effect.Effect<void, CardInvalid>;
  /**
   * "Run the pipeline automatically" and "Automatic rounds per card". `autoRounds` out of
   * `AUTO_ROUNDS_MIN..AUTO_ROUNDS_MAX` fails `CardInvalid("auto-rounds")` and writes nothing.
   */
  readonly setPipelineSettings: (p: {
    readonly autoPipeline?: boolean;
    readonly updateFromMain?: boolean;
    readonly autoRounds?: number;
    /** C1 §4: out of `WATCHDOG_MIN_MIN..WATCHDOG_MIN_MAX` fails `CardInvalid("watchdog")`. */
    readonly watchdog?: WatchdogLimits;
  }) => Effect.Effect<void, CardInvalid>;
  /** P7a: the fields a board overrides (empty: it follows the global values). */
  readonly projectOverridden: (projectId: string) => ReadonlyArray<BoardProjectSettingField>;
  /**
   * P7a: drops the board's `reset` overrides, then writes `patch` as its overrides. Every value is
   * checked first (the same `CardInvalid` reasons as the global setters); one bad value writes nothing.
   */
  readonly setProjectBoardSettings: (
    projectId: string,
    patch: ProjectBoardOverrides,
    reset: ReadonlyArray<BoardProjectSettingField>,
  ) => Effect.Effect<void, CardInvalid>;
  /** P7b: the board's columns as the engine reads them (the fixed ones when none are stored). */
  readonly boardColumns: (projectId: string) => BoardColumns;
  /** P7b: replaces the board's columns (`writeBoardColumns`); invalid ones fail `CardInvalid("board-columns")`. */
  readonly setBoardColumns: (projectId: string, columns: ReadonlyArray<BoardColumnDef>) => Effect.Effect<BoardColumns, CardInvalid>;
  /**
   * UI v3 P8a: reads the board's stored overrides and columns again (after `DuplicateBoard`
   * wrote a new board's settings straight into the store).
   */
  readonly reloadBoardSettings: (projectId: string) => Effect.Effect<void>;
  /**
   * C1 dispatcher: starts Todo cards of auto-pull projects while slots are free (rank order, their
   * dependencies' code reachable; see `dispatcher.ts`). Idempotent; its own semaphore, so overlapping
   * calls never pick the same card; never called from inside `promote` (it runs after it returns).
   * Each start: no undo window, the bottom of In progress, "Started by the dispatcher".
   */
  readonly dispatch: () => Effect.Effect<void>;
  /** `dispatch` in the background (coalesced: one more pass at most while one runs). Never waits. */
  readonly requestDispatch: () => Effect.Effect<void>;
  /** Why a Todo card of an auto-pull project is not being started (the last dispatch's answer), or null. */
  readonly todoWaitingOf: (cardId: string) => TodoWaiting | null;
  /** Card fields: the priority aging raised a To do card to at the last dispatch (null: not raised). */
  readonly agedPriorityOf: (cardId: string) => CardPriority | null;
  /** The project's "Auto-pull from Todo" (`board.autoPull.<projectId>`, default off). */
  readonly autoPullOf: (projectId: string) => Effect.Effect<boolean>;
  /** Writes the switch; turning it on dispatches at once. */
  readonly setAutoPull: (projectId: string, on: boolean) => Effect.Effect<void>;
  /**
   * The dispatcher leaves this card alone until `releaseFromDispatch`: an agent's
   * `board_create_card` into In progress or Test (e2e) stages it in Todo, then moves it itself.
   * Called under the project lock that makes the card, so no dispatch ever sees it unheld.
   */
  readonly holdFromDispatch: (cardId: string) => void;
  /** Ends the hold (the agent's move is done, or failed) and dispatches. */
  readonly releaseFromDispatch: (cardId: string) => Effect.Effect<void>;
  /**
   * C1 §5, boot only, once the engine is built: requeues the runs `recoverCardRuns` interrupted
   * (same kind via `restartKind`, same caller, `retry_count` and rate-limit streak kept) when
   * `board.resumeAfterRestart` is on, unless a restart-resume made the run less than 10 min ago
   * (crash loop: it stays `interrupted`). A card no longer in the run's column, or already busy, is
   * left as it is. An owner-started run that was still in its undo window gets a full window again.
   * A run the owner had pressed Stop on ended as `user`, not `app-restart`: never resumed.
   */
  readonly resumeAfterRestart: (runs: ReadonlyArray<CardRuns.InterruptedAtBoot>) => Effect.Effect<void>;
  /**
   * C1 §5 follow-up: `ChatService.interruptTurn`, with the stop written first on a running card run
   * that owns the thread (a crash before the turn's end is recorded never resumes it). The board's
   * Stop and a chat's Stop both go through here.
   */
  readonly interruptWithStopIntent: (threadId: string, actor?: Actor) => Effect.Effect<boolean>;
  /**
   * C1 §5: the desktop's `powerMonitor` `suspend`/`resume`. On the wake, a waiting retry whose
   * failure fell in the suspend window starts now (`not_before = now`); the queue is promoted
   * (timers slept with the Mac, so a retry that came due meanwhile starts too).
   */
  readonly onPower: (event: "suspend" | "resume") => Effect.Effect<void>;
  /**
   * C2 §3: runs before the dispatcher starts a card of a project, outside every lock (the git
   * sync: fetch, then fast-forward under `withGit`). Set once at boot; a failure never stops a start.
   */
  readonly setBeforeDispatchStart: (hook: (projectId: string) => Effect.Effect<void>) => void;
  /**
   * AFT-630: where a card run's turn runs (its column's runner placement), asked right before its
   * send. `local`: here. `runner`: the hook routed the thread's turn to a runner; `release` undoes
   * that when the send does not happen. `wait`: no machine qualifies now (the start fails with
   * `text`). Set once at boot; until then every turn runs here.
   */
  readonly setRunPlacement: (
    hook: (p: { readonly projectId: string; readonly cardId: string; readonly kind: CardRunKind; readonly threadId: string; readonly columnDefId?: string | null }) => Effect.Effect<RunPlacementAnswer>,
  ) => void;
  /**
   * AFT-610: the project environment's vars and secrets (`EnvironmentsService.runEnv`) the
   * harness's own runs get: the Test stage's suite, main's runs and the merge checks. Agents never
   * get the secrets in their env. Set once at boot; until then none. Never fails.
   */
  readonly setProjectRunEnv: (provider: (projectId: string) => Effect.Effect<ProjectRunEnv>) => void;
  /**
   * AFT-628: where a project's suites run (its Test placement); none until boot sets it (every
   * suite on this Mac).
   */
  readonly setTestRunner: (router: TestRunnerRouter) => void;
  /**
   * AFT-610: the env `setProjectRunEnv` gives a project's harness runs (none before boot sets it),
   * and the secret values masked out of the run's outcome before a card or an agent sees it.
   */
  readonly projectRunEnv: (projectId: string) => Effect.Effect<ProjectRunEnv>;
  /**
   * AFT-581: the base sync (fetch, then fast-forward; `syncBeforeMerge`) run before a card is read
   * against its base: a Review or Test run's start, and the owner's "Mark merged and close". Set
   * once at boot; until then nothing is synced. Never fails.
   */
  readonly setSyncBase: (hook: (projectId: string) => Effect.Effect<void>) => void;
  /**
   * P7f: the rules' watch takes a board's first (silent) look when its rules are saved
   * (`rules-watch.ts`'s `baseline`), so a move right after the save fires. Set once at boot; until
   * then a save only signals the board.
   */
  readonly setRulesBaseline: (hook: (projectId: string, rules: ReadonlyArray<BoardRule>) => Effect.Effect<void>) => void;
  /** The board's rules were saved: the watch's baseline (`setRulesBaseline`), then a board signal. Never fails. */
  readonly rulesSaved: (projectId: string, rules: ReadonlyArray<BoardRule>) => Effect.Effect<void>;
  /**
   * C2 §5: the git sync's hooks, set once at boot. `refresh` re-reads the project's git status
   * line (and its cards' stale bases) and hands it to `setGit`; `fetchNow` is the owner's
   * "Fetch now". Until set: no git line, and Fetch now does nothing.
   */
  readonly setGitHooks: (hooks: GitHooks) => void;
  /** The project's last git status line (`setGit`), or undefined before the first read. */
  readonly gitOf: (projectId: string) => BoardGitState | undefined;
  /** Stores the project's git status line and signals its boards. */
  readonly setGit: (projectId: string, state: BoardGitState) => Effect.Effect<void>;
  /**
   * Re-reads the project's git status line in the background (after a fetch, a sync, an undo or a
   * card start). Refreshes of a project run one at a time; requests meanwhile coalesce into one more.
   */
  readonly refreshGit: (projectId: string) => Effect.Effect<void>;
  /** The owner's "Fetch now" (the git sync's `fetchNow`), then a refresh. */
  readonly fetchNow: (projectId: string) => Effect.Effect<void>;
  /**
   * C3 §2 step 5, §2a: the merge queue sends a card in Done back to In progress (see
   * `MergeDeps.sendBack`). MUST run under `withProject` (it does not take it).
   */
  readonly mergeSendBack: (cardId: string, back: SendBack) => Effect.Effect<boolean>;
  /**
   * C3 §2 step 7: a merge moved the project's branch: the dispatcher's reachability is read again
   * on its next pass (`lastRefresh` cleared), and a pass is requested so dependents start now.
   */
  readonly reachabilityChanged: (projectId: string) => Effect.Effect<void>;
  /** C3: the merge queue's hooks, set once at boot (never in e2e with the queue off). */
  readonly setMergeHooks: (hooks: MergeHooks) => void;
  /** The merge queue's hooks, or null while the queue is off. */
  readonly mergeHooks: () => MergeHooks | null;
  /**
   * AFT-581: the owner's "Mark merged and close": a card in Code Review or Test closes as already
   * merged when its work is already in its base (fetched first); a card in Merge goes to the merge
   * queue's close (AFT-561). Refused, with the reason, otherwise.
   */
  readonly closeAlreadyMerged: (cardId: string) => Effect.Effect<CloseMergedResult>;
  /** Diagnostics: live undo fibers and runs by phase. */
  readonly stats: () => {
    readonly timers: number;
    readonly pending: number;
    readonly queued: number;
    readonly running: number;
  };
}

export class KanbanEngine extends Context.Service<KanbanEngine, KanbanEngineShape>()(
  "aftermath/KanbanEngine",
) {}

/** A stored limit, clamped; the default when unset or unreadable. */
export const parseAgentRunDepth = (raw: Option.Option<string>): number => {
  if (Option.isNone(raw)) return AGENT_RUN_DEPTH_DEFAULT;
  const n = Number.parseInt(raw.value, 10);
  return Number.isInteger(n) && n >= AGENT_RUN_DEPTH_MIN && n <= AGENT_RUN_DEPTH_MAX ? n : AGENT_RUN_DEPTH_DEFAULT;
};
const parseFlag = (raw: Option.Option<string>, fallback: boolean): boolean =>
  Option.isNone(raw) ? fallback : raw.value === "true" ? true : raw.value === "false" ? false : fallback;

export const parseMaxRunning = (raw: Option.Option<string>): number => {
  if (Option.isNone(raw)) return MAX_RUNNING_DEFAULT;
  const n = Number.parseInt(raw.value, 10);
  if (!Number.isInteger(n)) return MAX_RUNNING_DEFAULT;
  return Math.min(MAX_RUNNING_MAX, Math.max(MAX_RUNNING_MIN, n));
};

const isTurnCaller = (raw: string | null): raw is TurnCaller =>
  raw === "local" || raw === "remote-owner" || raw === "remote-non-owner";

/** A rank no fractional-indexing key can equal (`~` sorts after every base-62 digit). */
const TEMP_RANK_PREFIX = "~";

/**
 * Puts the card at `index` of `column` (the card itself left out of the count, `index`
 * clamped). One row update; a key longer than `RANK_MAX_LENGTH` rebalances the whole column in
 * one transaction. Runs under the project lock, so a rank collision is a defect.
 * P7b: the card lands in board column `columnDefId` (null: the stage's first); absent, a reorder
 * keeps its column and a stage change follows the next steps of the column it left
 * (`landingColumnDefId`).
 */
export const placeCard = (
  card: Pick<CardRow, "id" | "projectId" | "column" | "rank" | "columnDefId">,
  column: BoardColumn,
  index: number,
  columnDefId?: string | null,
) =>
  Effect.gen(function* () {
    const rank = yield* placeRank(card, column, index);
    const fromDefId = card.columnDefId ?? null;
    const def =
      columnDefId !== undefined
        ? columnDefId
        : card.column === column
          ? fromDefId
          : landingColumnDefId(yield* readBoardColumns(card.projectId), card.column, fromDefId, column);
    // `Cards.move` cleared it on a stage change; a reorder keeps what it had.
    if (def !== null && (card.column !== column || def !== fromDefId)) yield* Cards.setColumnDef(card.id, def);
    else if (def === null && card.column === column && fromDefId !== null) yield* Cards.setColumnDef(card.id, null);
    return rank;
  });

const placeRank = (card: Pick<CardRow, "id" | "projectId" | "column" | "rank">, column: BoardColumn, index: number) =>
  Effect.gen(function* () {
    const ranks = yield* Cards.neighbours(card.projectId, column);
    const others = card.column === column ? ranks.filter((r) => r !== card.rank) : ranks;
    const rank = rankAt(others, index);
    if (!needsRebalance(rank)) {
      yield* Cards.move(card.id, column, rank).pipe(Effect.orDie);
      return rank;
    }
    const sql = yield* SqlClient.SqlClient;
    const rows = (yield* Cards.listByProject(card.projectId)).filter(
      (r) => r.column === column && r.id !== card.id,
    );
    const at = Math.min(Math.max(Math.trunc(index), 0), rows.length);
    const ids = rows.map((r) => r.id);
    ids.splice(at, 0, card.id);
    const keys = rebalance(ids.length);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const [i, id] of ids.entries()) yield* Cards.move(id, column, `${TEMP_RANK_PREFIX}${i}`);
          for (const [i, id] of ids.entries()) yield* Cards.move(id, column, keys[i] ?? `${TEMP_RANK_PREFIX}${i}`);
        }),
      )
      .pipe(Effect.orDie);
    return keys[at] ?? rank;
  });

/**
 * 2026-12-07 (Merge column): whether the project's merge queue takes the cards headed for Done: its
 * worker runs (`queueRuns`: the hooks are set; e2e specs written before the queue run without it)
 * and `merge.auto` is on (the default). Otherwise Merge is passed through: a move into Done lands in
 * Done as before the column, and a move into Merge lands in Done too, so it is never a dead end.
 */
export const mergeColumnInUse = (projectId: string, queueRuns: boolean) =>
  queueRuns
    ? Settings.get(projectKey(MERGE_AUTO_KEY_PREFIX, projectId)).pipe(Effect.map(parseMergeAuto))
    : Effect.succeed(false);

/** UI v3 P8a: the activity line of a within-stage step (the column name is the owner's, not a card's). */
export const inStageLine = (verdict: "approve" | "changes", column: string): string =>
  verdict === "approve" ? `Approved: on to ${column}` : `Changes requested: back to ${column}`;

/** 2026-12-07: where a move lands (`@aftermath/contracts`; the web client previews the same). */
export { landingColumn };

/**
 * Follow-ups A: whether `decided` (the landing worked out from the card read before the project
 * lock) is still where `asked` lands for the card as read under it. Not when the queue landed the
 * card Merge → Done meanwhile: the owner's drag to Done then is a reorder within Done, not a move
 * back into Merge.
 */
export const landingStillHolds = (
  asked: BoardColumn,
  inUse: boolean,
  decided: BoardColumn,
  now: Pick<CardRow, "column" | "mergeState">,
): boolean => landingColumn(asked, inUse, now.column, now.mergeState === "merged") === decided;

/**
 * C3 §1 (2026-12-07: on entering Merge): a card that just entered Merge joins its project's merge
 * queue (`placeCard`/`Cards.move` already cleared any older merge state on the way in). `by`:
 * `owner` for the owner's own move (skips the approval check later), else `pipeline`.
 * Risk policy: a strict change the policy holds for the owner is never queued by anyone else (an
 * agent's move, an Undo back into Merge): it waits in Merge for the owner's Merge, as
 * `placeHeadedDone`'s hold does.
 */
export const enqueueOnMerge = (card: Pick<CardRow, "id" | "projectId">, by: MergeQueuedBy) =>
  Effect.gen(function* () {
    if (by !== "owner") {
      const row = yield* Cards.get(card.id);
      if (Option.isSome(row) && strictHeldForOwner(row.value)) return;
    }
    yield* Cards.enqueueMerge(card.id, by);
  });

/** A strict change the risk policy holds for the owner's Approve & merge. */
export const strictHeldForOwner = (row: Pick<CardRow, "risk" | "riskRaised">): boolean => {
  const risk = cardRiskOfRow(row);
  return risk !== null && risk.level === "strict" && risk.ownerApproval;
};

/**
 * The pipeline's own route into Done (a passed suite): the card goes to Merge and joins the queue
 * when the queue is in use, else straight to Done. Returns the column it landed in.
 */
export const placeHeadedDone = (
  card: Pick<CardRow, "id" | "projectId" | "column" | "rank">,
  by: MergeQueuedBy,
  queueRuns: boolean,
  /**
   * Risk policy: a strict change the policy holds for the owner: in Merge it does not join the
   * queue; it waits there for the owner's Merge (`canMerge`). Without the queue (Done means not
   * merged yet) there is nothing to hold.
   */
  hold = false,
) =>
  Effect.gen(function* () {
    const into = landingColumn("done", yield* mergeColumnInUse(card.projectId, queueRuns), card.column);
    yield* placeCard(card, into, 0);
    if (into === "merge" && !hold) yield* enqueueOnMerge(card, by);
    return into;
  });

/**
 * Risk policy (and AFT-563): an approved card that skips Test (e2e): Review → Merge (or Done when
 * no merge column is in use), its attention cleared, `line` on its activity. Under the project lock.
 */
export const skipTestWrite = (
  card: Pick<CardRow, "id" | "projectId" | "column" | "rank" | "attention" | "risk" | "riskRaised">,
  line: string,
  queueRuns: boolean,
) =>
  Effect.gen(function* () {
    // AFT-615: a strict change the policy holds waits in Merge for the owner, and says so, as
    // after a passed suite (a strict card skips Test when unit tests stand in).
    const hold = strictHeldForOwner(card);
    const into = yield* placeHeadedDone(card, "pipeline", queueRuns, hold);
    if (card.attention !== null) yield* Cards.setAttention(card.id, null, null);
    yield* CardActivity.addAfter(card.id, line);
    if (hold && into === "merge") yield* CardActivity.add(card.id, STRICT_OWNER_HOLD_NO_E2E_LINE);
    return into;
  });

/**
 * AFT-563 / AFT-568 / AFT-599: decides the post-approve pipeline step in `reviewEndSteps`.
 * - Normal card with `lightDone` + `noE2e` matching its current risk level → `{ kind: "light-done", line }` (skips Test).
 * - Light card with `lightDone` and no `noE2e` → `{ kind: "light-done" }`.
 * - Card whose risk rose (e.g. became strict), missing `lightDone`, or needing `proofFromTest` → `{ kind: "test" }`.
 */
export const reviewApproveStep = (p: {
  readonly lightDone: boolean;
  readonly proofFromTest: boolean;
  readonly light: boolean;
  readonly noE2e: { readonly level: ReturnType<typeof effectiveRisk>; readonly line: string } | null;
  readonly levelNow: ReturnType<typeof effectiveRisk> | null;
}): { readonly kind: "test" } | { readonly kind: "light-done"; readonly line?: string } => {
  if (!p.lightDone || p.proofFromTest) return { kind: "test" };
  if (p.light && p.noE2e === null) return { kind: "light-done" };
  return p.noE2e !== null && p.levelNow === p.noE2e.level ? { kind: "light-done", line: p.noE2e.line } : { kind: "test" };
};

/**
 * 2026-12-07: the harness's move into Done, once the card's merge landed (`merged_sha` written) or
 * the queue found nothing to merge. Only from Merge (a card that left it meanwhile is left alone);
 * Merge → Done keeps the merge state (`Cards.move`), so Done shows "Merged as …". Under the project
 * lock. Returns whether it moved. Room left for C3's later post-merge step ("watch main, auto-revert
 * on red"): it would follow this landing, on Done cards, and leave Done by `parkRevertedWrite`.
 */
export const landMergedWrite = (cardId: string, how: "merged" | "nothing" | "already") =>
  Effect.gen(function* () {
    const found = yield* Cards.get(cardId);
    if (Option.isNone(found) || found.value.column !== "merge") return false;
    const card = found.value;
    if (how === "merged" && (card.mergeState !== "merged" || card.mergedSha === null)) return false;
    yield* placeCard(card, "done", 0);
    if (how === "nothing") {
      yield* Cards.clearMerge(card.id);
      yield* CardActivity.add(card.id, NOTHING_TO_MERGE_LINE);
    }
    // AFT-561: its branch was already on the base (merged by other means). The queue made no merge
    // commit, so no merge state is kept (as `alreadyOnMainWrite`): Revert, which undoes a queue
    // merge commit with `-m 1`, is never offered for it. Its earlier flag (a failed merge) goes too.
    if (how === "already") {
      yield* Cards.clearMerge(card.id);
      if (card.attention !== null) yield* Cards.setAttention(card.id, null, null);
    }
    return true;
  });

/**
 * Harness 2026-12-14: a card in Code Review or Test whose work is already on main. `close`: to
 * Done, its merge state cleared (this card merged nothing), its attention cleared. `owner`: it
 * stays where it is with the column's error attention and the message. Either way the activity
 * says so. A card that left Review and Test meanwhile is left alone. Returns what it did.
 */
export const alreadyOnMainWrite = (
  cardId: string,
  outcome: Exclude<AlreadyOnMainOutcome, { readonly kind: "no" }>,
  /** AFT-605: the columns the card may close from (the owner's close: every column before Merge). */
  columns: ReadonlyArray<BoardColumn> = PIPELINE_ON_MAIN_COLUMNS,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(alreadyOnMainCardWrite(cardId, outcome, columns)).pipe(Effect.orDie);
  });

/** Harness 2026-12-14: the columns a Review or Test run's start (or its reviewer) closes a card from. */
const PIPELINE_ON_MAIN_COLUMNS: ReadonlyArray<BoardColumn> = ["review", "test"];
/**
 * AFT-605: the columns the owner's "Mark merged and close" closes a card from (Merge has the merge
 * queue's own close). A cancelled card stays archived in Backlog until the owner restores it.
 */
export const OWNER_ON_MAIN_COLUMNS: ReadonlyArray<BoardColumn> = ["backlog", "todo", "in_progress", "review", "test"];

const alreadyOnMainCardWrite = (
  cardId: string,
  outcome: Exclude<AlreadyOnMainOutcome, { readonly kind: "no" }>,
  columns: ReadonlyArray<BoardColumn>,
) =>
  Effect.gen(function* () {
    const found = yield* Cards.get(cardId);
    if (Option.isNone(found)) return "skipped" as const;
    const card = found.value;
    if (!columns.includes(card.column) || card.attention === "cancelled") return "skipped" as const;
    if (outcome.kind === "owner") {
      yield* Cards.setAttention(card.id, card.column === "test" ? "test-error" : card.column === "review" ? "review-error" : "failed", outcome.message);
      yield* CardActivity.add(card.id, outcome.line);
      return "owner" as const;
    }
    yield* placeCard(card, "done", 0);
    yield* Cards.clearMerge(card.id);
    if (card.attention !== null) yield* Cards.setAttention(card.id, null, null);
    yield* CardActivity.add(card.id, outcome.line);
    return "closed" as const;
  });

/** `MergeCard` on a card the owner cancelled: it stays out of the queue until they move it. */
export const MERGE_CANCELLED_REASON = "the card was cancelled: move it first";

/** `MergeCard` on a card whose chat is moving to (or arriving from) another machine. */
export const MERGE_THREAD_MOVING_REASON = "the card's thread is moving to another machine";

/**
 * C3 `MergeCard` (the owner's Merge, "Merge now"), under the project lock: why it did nothing, or
 * null once the card is queued as the owner's. 2026-12-07: a card that passed Merge into Done (the
 * queue off then) goes back into Merge to be queued; if the queue does not take it after all, it
 * goes back to Done, so it never waits in Merge outside the queue.
 */
export const ownerMergeWrite = (cardId: string) =>
  Effect.gen(function* () {
    const now = yield* Cards.get(cardId);
    if (Option.isNone(now)) return "card gone";
    const why = mergeButtonRefusal(now.value);
    if (why !== null) return why;
    // The owner's cancel keeps a card out of the queue until they move it again.
    if (now.value.attention === "cancelled") return MERGE_CANCELLED_REASON;
    // A thread move captures the worktree and then deletes the card: no merge may run in it.
    if (yield* ThreadMoves.isFrozen(now.value.threadId)) return MERGE_THREAD_MOVING_REASON;
    const fromDone = now.value.column === "done";
    if (fromDone) yield* placeCard(now.value, "merge", 0);
    if (yield* Cards.enqueueMerge(cardId, "owner")) return null;
    if (fromDone) {
      const placed = yield* Cards.get(cardId);
      if (Option.isSome(placed) && placed.value.column === "merge") yield* placeCard(placed.value, "done", 0);
    }
    return "the card is already in the merge queue";
  });

/**
 * 2026-12-07 archive, under the project lock (the caller checked no run is live): `archived` sets
 * the `cancelled` attention on a Backlog card (its "Archived" group; any other flag it had is
 * replaced, and the engine's `archive` notes it in the card's activity: `archiveClearedLine`),
 * `!archived` clears it (restored to Backlog, nothing starts). `column`: the card is not
 * in Backlog; `unchanged`: it already was so; `gone`: no such card.
 */
export const archiveWrite = (cardId: string, archived: boolean) =>
  Effect.gen(function* () {
    const now = yield* Cards.get(cardId);
    if (Option.isNone(now)) return "gone" as const;
    if (now.value.column !== "backlog") return "column" as const;
    if (archived === (now.value.attention === "cancelled")) return "unchanged" as const;
    yield* archived ? Cards.setAttention(cardId, "cancelled", ARCHIVED_MESSAGE) : Cards.setAttention(cardId, null, null);
    // Follow-ups G: a follow-up card the weekly batch collected comes back as an ordinary card;
    // its findings already live in the weekly card, so the next batch never collects it again.
    if (!archived && now.value.followUpOf !== null) yield* Cards.clearFollowUp(cardId);
    return archived ? ("archived" as const) : ("restored" as const);
  });

/**
 * Goals, under the project lock, before the goal itself is archived: its open cards (neither Done
 * nor archived). `ask`: there are some and the owner has not confirmed (`withChildren`): nothing
 * is written, and the owner is asked (their titles). `busy`: one has a live run, or its chat is
 * frozen by a thread move (its bundle carries its column): nothing is written. Else each is moved
 * to the top of Backlog when elsewhere (`beforeArchive` first) and archived.
 */
export const archiveGoalCardsWrite = <R>(p: {
  readonly projectId: string;
  readonly goalId: string;
  readonly withChildren: boolean;
  readonly busy: (cardId: string) => boolean;
  readonly beforeArchive: (cardId: string) => Effect.Effect<void, never, R>;
}) =>
  Effect.gen(function* () {
    const open = openChildrenOf(yield* Cards.listByProject(p.projectId), p.goalId);
    if (open.length === 0) return { kind: "archived", archived: [] as ReadonlyArray<string> } as const;
    if (!p.withChildren) return { kind: "ask", titles: open.map((c) => c.title) } as const;
    if (open.some((c) => p.busy(c.id))) return { kind: "busy" } as const;
    for (const child of open) {
      if (yield* ThreadMoves.isFrozen(child.threadId)) return { kind: "busy" } as const;
    }
    for (const child of open) {
      yield* p.beforeArchive(child.id);
      if (child.column !== "backlog") {
        const rank = rankAt(yield* Cards.neighbours(p.projectId, "backlog"), 0);
        yield* Cards.move(child.id, "backlog", rank).pipe(Effect.orDie);
      }
      yield* archiveWrite(child.id, true);
    }
    return { kind: "archived", archived: open.map((c) => c.id) } as const;
  });

/** Follow-ups E (lives in follow-ups.ts so the weekly batch's archive writes it too). */
export { archiveClearedLine } from "./follow-ups.js";

/** An archived card: in Backlog with the `cancelled` attention (the Backlog's "Archived" group). */
export const isArchivedCard = (card: { readonly column: BoardColumn; readonly attention: string | null }): boolean =>
  card.column === "backlog" && card.attention === "cancelled";

/** An agent's move of an archived card out of Backlog, refused (the owner's chat included). */
export const ARCHIVED_MOVE_COPY =
  "The card is archived: it leaves Backlog only after the owner restores it (Backlog → Archived → Restore to Backlog). Nothing was changed.";

/** The activity line of a card the queue found nothing to merge for (no worktree, no commits). */
export const NOTHING_TO_MERGE_LINE = "Nothing to merge: moved to Done";

/**
 * C3 §3 (2026-12-07): a reverted card never stays in Done. It goes to Backlog (its fix card, linked
 * in its activity, carries the work), keeping `reverted` as its merge state so its badge says why.
 * Under the project lock. Returns whether it moved.
 */
export const parkRevertedWrite = (cardId: string) =>
  Effect.gen(function* () {
    const found = yield* Cards.get(cardId);
    if (Option.isNone(found) || found.value.mergeState !== "reverted") return false;
    const card = found.value;
    if (card.column === "done" || card.column === "merge") {
      yield* placeCard(card, "backlog", 0);
      // `Cards.move` cleared the merge state on the way out: the badge keeps saying "Reverted".
      yield* Cards.setMerge(card.id, { state: "reverted", reason: null });
    }
    return true;
  });

/**
 * C3 §2 step 5, §2a: the database side of the merge queue's send-back of a card in Done. For a
 * conflict the card's worktree `base_sha` becomes the target sha (the base branch is merged into
 * it, markers left), so its diffs and gates show only its own change. The card goes to In progress
 * and its merge state is written after the move (`Cards.move` clears it on the way out of Done).
 * The round counts against `auto_rounds`: with the pipeline on and a round left, the fix run's
 * prompt is returned (the caller starts it); otherwise the card waits for the owner with the note
 * as its attention (`failed`, or `rounds-exhausted`) and null is returned.
 */

/**
 * 2026-12-07: a Review or Test run whose card cannot take main cleanly (`card-sync.ts`), in one
 * transaction: the run (still pending or queued) ends `failed` with the message, never retried
 * (`permanent`), and the card waits for its owner with `main-conflict`. False: the run was no
 * longer waiting (nothing written).
 */
export const mainConflictWrite = (runId: string, cardId: string, message: string, endedAt: string, neverStarted: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const ok = yield* CardRuns.setState(runId, ["pending", "queued"], "failed", {
            error: message,
            failureClass: "permanent",
            endedAt,
            ...(neverStarted ? { startedAt: null } : {}),
          });
          if (!ok) return false;
          yield* Cards.setAttention(cardId, "main-conflict", message);
          return true;
        }),
      )
      .pipe(Effect.orDie);
  });

/**
 * 2026-12-11 (board steward): the writes before the steward's resolve run of a main conflict: the
 * card to In progress (its `main-conflict` stays until the run is made) and the activity line that
 * marks a try for this main commit. 2026-12-12: no round is counted (a conflict with main is not
 * the card's bug).
 */
export const mainConflictStewardWrite = (card: CardRow, line: string) =>
  Effect.gen(function* () {
    yield* placeCard(card, "in_progress", 0);
    yield* CardActivity.add(card.id, line);
  });

/** How many activity lines the steward reads back to count its tries since the owner acted. */
const STEWARD_LINES_READ = 300;

/**
 * The next fix round of a card (`nextRound`), inside the caller's transaction. 2026-12-12: a card
 * whose rounds are spent and whose spent rounds all went on catching up with main
 * (`roundsWentOnMain`) gets them back once: round 1, with `ROUNDS_CATCH_UP_RETRY_LINE`.
 */
export const nextRoundFor = (card: CardRow, limit: number) =>
  Effect.gen(function* () {
    const next = nextRound(card.autoRounds, limit);
    if (next.kind === "fix") return next;
    const lines = yield* CardActivity.list(card.id, STEWARD_LINES_READ);
    if (!roundsWentOnMain(lines, limit)) return next;
    yield* CardActivity.add(card.id, ROUNDS_CATCH_UP_RETRY_LINE);
    return nextRound(0, limit);
  });

/** A gate stop's log tag: a secret's reason (`secret`, `secret-in-test`), else its kind. */
const gateLogKind = (outcome: GateStopOutcome): string => (outcome.kind === "secret" ? outcome.reason : outcome.kind);

export const mergeSendBackWrite = (
  card: CardRow,
  back: SendBack,
  p: { readonly autoPipeline: boolean; readonly autoRounds: number },
) =>
  Effect.gen(function* () {
    if (back.kind === "conflict") {
      const worktree = yield* Worktrees.byCard(card.id);
      if (Option.isSome(worktree)) yield* Worktrees.setBaseSha(worktree.value.id, back.baseSha);
    }
    yield* placeCard(card, "in_progress", 0);
    yield* Cards.setMerge(card.id, {
      state: back.kind === "conflict" ? "conflict" : "failed",
      reason: back.kind === "conflict" ? back.note : back.check,
    });
    // 2026-12-12: a conflict with main is not the card's bug: the resolve run spends no round.
    // Bounded like the steward's other resolve runs: `MAIN_CONFLICT_RESOLVE_TRIES` since the owner
    // last acted, per main commit (the line names it); past them the card waits for the owner (a
    // resolve run that did not resolve it).
    if (back.kind === "conflict" && p.autoPipeline) {
      const lines = yield* CardActivity.list(card.id, STEWARD_LINES_READ);
      const line = mergeConflictResolveLine(back.baseSha);
      if (mainConflictStep({ autoPipeline: true, tries: stewardTries(lines, line) }).kind === "resolve") {
        yield* CardActivity.add(card.id, line);
        return { round: null, report: mergeReport(back.kind, back.note) };
      }
      yield* Cards.setAttention(card.id, "failed", back.note);
      yield* CardActivity.add(card.id, mergeSentBackLine(back.kind, null, p.autoRounds));
      return null;
    }
    const next = p.autoPipeline ? yield* nextRoundFor(card, p.autoRounds) : null;
    if (next === null || next.kind === "exhausted") {
      yield* Cards.setAttention(card.id, next === null ? "failed" : "rounds-exhausted", back.note);
      yield* CardActivity.add(card.id, next === null ? mergeSentBackLine(back.kind, null, p.autoRounds) : roundsExhaustedLine());
      return null;
    }
    yield* Cards.setAutoRounds(card.id, next.round);
    yield* CardActivity.add(card.id, mergeSentBackLine(back.kind, next.round, p.autoRounds));
    return { round: next.round, report: mergeReport(back.kind, back.note) };
  });

/**
 * Review convergence (same content, same review): the writes of a review run that is not run
 * because the card's content is exactly what its last `changes` verdict saw (`reusedVerdict`), in
 * the caller's transaction. The run (still `pending` or `queued`) ends `completed` with that
 * verdict and fingerprint, so it stays the card's last verdict. While the card is in Review: its
 * activity says so, its attention clears, and with the pipeline on the fix round is the next one
 * (the caller counts it and starts the fix with the same findings, `startStep`), or, with none
 * left, `rounds-exhausted`: unchanged content can never loop. Null: nothing starts.
 */
export const unchangedReviewWrite = (
  run: { readonly id: string; readonly cardId: string; readonly started: boolean },
  report: ReviewReport,
  fingerprint: CardRuns.ReviewedFingerprint,
  p: {
    readonly autoPipeline: boolean;
    readonly autoRounds: number;
    readonly endedAt: string;
    /** The thread of the review whose verdict is reused: the drawer's "open the review" goes there. */
    readonly threadId: string | null;
  },
) =>
  Effect.gen(function* () {
    const ok = yield* CardRuns.setState(run.id, ["pending", "queued"], "completed", {
      endedAt: p.endedAt,
      threadId: p.threadId,
      ...(run.started ? {} : { startedAt: null }),
    });
    if (!ok) return null;
    yield* CardRuns.setReviewReport(run.id, report);
    yield* CardRuns.setReviewedFingerprint(run.id, fingerprint);
    const current = yield* Cards.get(run.cardId);
    if (Option.isNone(current) || current.value.column !== "review") return null;
    const card = current.value;
    yield* CardActivity.add(card.id, UNCHANGED_SINCE_REVIEW_LINE);
    if (card.attention !== null) yield* Cards.setAttention(card.id, null, null);
    if (!p.autoPipeline) return null;
    const next = nextRound(card.autoRounds, p.autoRounds);
    if (next.kind === "fix") return { round: next.round, report };
    yield* Cards.setAttention(card.id, "rounds-exhausted", ROUNDS_EXHAUSTED_COPY);
    yield* CardActivity.add(card.id, roundsExhaustedLine());
    return null;
  });

/** Whether `dir` resolves (symlinks followed) to `root` or a folder inside it. */
const staysInside = async (root: string, dir: string): Promise<boolean> => {
  try {
    const [realRoot, realDir] = await Promise.all([realpath(root), realpath(dir)]);
    return realDir === realRoot || realDir.startsWith(`${realRoot}${sep}`);
  } catch {
    return false;
  }
};

/**
 * 2026-12-10: the nightly's kept reports beyond the newest `keep` are deleted (no card run stores
 * them, so the reports' own pruning never sees them). Best effort.
 */
export const pruneMainReports = async (reportsRoot: string, keep: number, prefix: string = MAIN_REPORT_PREFIX): Promise<void> => {
  try {
    const names = (await readdir(reportsRoot)).filter((n) => n.startsWith(prefix));
    const dated = await Promise.all(
      names.map(async (name) => ({ name, at: await lstat(join(reportsRoot, name)).then((s) => s.mtimeMs, () => 0) })),
    );
    dated.sort((a, b) => b.at - a.at);
    await Promise.all(dated.slice(Math.max(0, keep)).map((d) => rm(join(reportsRoot, d.name), { recursive: true, force: true })));
  } catch {
    // No reports folder yet.
  }
};

/** Whether anything (even a dangling symlink) is at `path`. */
const pathExists = (path: string) =>
  Effect.promise(() =>
    lstat(path).then(
      () => true,
      () => false,
    ),
  );

export const kanbanEngineLayer = (opts: KanbanEngineOptions = {}) => Layer.effect(
  KanbanEngine,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const chat = yield* ChatService;
    const accounts = yield* AccountService;
    const hub = yield* ThreadHub;
    const scope = yield* Effect.scope;

    let maxRunning = parseMaxRunning(yield* Settings.get(BOARD_MAX_RUNNING_KEY).pipe(withDb));
    /**
     * P7a: the global board settings, and each board's overrides (`board-project-settings.ts`).
     * Every run reads its own project's values (`cfg`).
     */
    let globalBoard: ProjectBoardSettings = {
      agentRunDepth: parseAgentRunDepth(yield* Settings.get(BOARD_AGENT_RUN_DEPTH_KEY).pipe(withDb)),
      agentsManageCards: parseFlag(yield* Settings.get(BOARD_AGENTS_MANAGE_CARDS_KEY).pipe(withDb), AGENTS_MANAGE_CARDS_DEFAULT),
      autoPipeline: parseFlag(
        yield* Settings.get(BOARD_AUTO_PIPELINE_KEY).pipe(withDb),
        opts.pipelineDefault ?? AUTO_PIPELINE_DEFAULT,
      ),
      autoRounds: parseAutoRounds(yield* Settings.get(BOARD_AUTO_ROUNDS_KEY).pipe(withDb)),
      updateFromMain: parseFlag(yield* Settings.get(BOARD_UPDATE_FROM_MAIN_KEY).pipe(withDb), UPDATE_FROM_MAIN_DEFAULT),
      watchdog: parseWatchdogLimits(yield* Settings.get(BOARD_WATCHDOG_KEY).pipe(withDb)),
    };
    const projectOverrides = yield* readAllOverrides.pipe(withDb);
    const cfg = (projectId: string): ProjectBoardSettings => effectiveSettings(globalBoard, projectOverrides.get(projectId));
    /** P7b: each board's stored columns (absent: the fixed columns), read at boot, written by `setBoardColumns`. */
    const columnsByProject = yield* readAllBoardColumns.pipe(withDb);
    const columnsOf = (projectId: string): ReadonlyArray<BoardColumnDef> => columnsByProject.get(projectId) ?? defaultBoardColumns();
    /** AFT-642: the card's column effort, when the column's agent is the card's own (else none). */
    const cardColumnEffort = (card: Pick<CardRow, "projectId" | "column" | "columnDefId" | "agent">) =>
      columnEffort(columnOfCard(card), card.agent);
    /** P7b: the board column a card sits in. */
    const columnOfCard = (card: Pick<CardRow, "projectId" | "column" | "columnDefId">) =>
      resolveCardColumn(columnsOf(card.projectId), card.column, card.columnDefId ?? null);
    /** P7b: the card sits in a column that waits for a person to move it on (`ask`). */
    const columnAsks = (card: Pick<CardRow, "projectId" | "column" | "columnDefId">) => {
      const def = columnOfCard(card);
      return def !== undefined && columnActionOf(def) === "ask";
    };
    /** C1 §5: the desktop's last `suspend` and the wake after it (`onPower`). */
    let power: PowerWindow = { suspendAtMs: null, resumeAtMs: null };
    /**
     * C1 §4: when the watchdog last ticked, and when a sleep was last taken off the running turns'
     * clocks (by the tick seeing a gap, or by the desktop's `resume`): a sleep is shifted once.
     */
    let lastWatchdogTickMs = Date.now();
    let sleepShiftedAtMs = 0;
    /** Harness 2026-12-13: a sleep is never a claimed test run's time (`testRunOverdue`), as for turns. */
    const shiftTestClaims = (sleptMs: number) => {
      if (!(sleptMs > 0)) return;
      for (const run of runs.values()) {
        if (run.claimedAtMs !== undefined) run.claimedAtMs += sleptMs;
        if (run.overdueInterruptedAtMs !== undefined) run.overdueInterruptedAtMs += sleptMs;
      }
    };
    /** C1 §4: the project's watchdog limits in ms (the e2e idle override replaces the setting's idle). */
    const watchdogLimits = (projectId: string) => {
      const l = limitsMs(cfg(projectId).watchdog);
      return {
        ...l,
        ...(opts.watchdogIdleMs === undefined ? {} : { idleMs: opts.watchdogIdleMs }),
        ...(opts.suiteIdleMs === undefined ? {} : { suiteIdleMs: opts.suiteIdleMs }),
      };
    };

    const runs = new Map<string, LiveRun>();
    /** Board Workflow v2.1: live wake-notice bus for stalls, merge holds, and landings. */
    const wakeBus = new WorkflowWakeBus();
    /**
     * Harness 2026-12-13: by test run id, the failed tests that run re-runs only (`E2E_RERUN_ENV`),
     * set when the old-main retest requests it. Taken at its suite's start; a run that never gets
     * there leaves an entry no other run can match (cleared with the engine).
     */
    const pendingRerun = new Map<string, RerunSpec>();
    /**
     * AFT-608: by card id, the hand-in checks' failures of a card handed in after its refusals ran
     * out: every review of it reads them (`handInReviewSection`) until its next hand-in. In memory:
     * after a restart its activity line still names the checks.
     */
    const handedInFailing = new Map<string, ReadonlyArray<HandInFailure>>();
    /** A live review run's own thread → that run (set once its start made the thread). */
    const reviewThreads = new Map<string, string>();
    /**
     * Every thread any review run was ever bound to (`card_runs.thread_id`, read at boot, then each
     * new binding): an owner chat in an ended review thread still gets no board tools.
     */
    const pastReviewThreads = new Set<string>(yield* CardRuns.reviewThreadIds().pipe(withDb));
    const turnIndex = new Map<string, string>();
    /**
     * A card run's turn → its run's depth, kept until the turn ends (also after an agent move
     * ended its run): every board-tool move of that turn starts at depth + 1.
     */
    const turnDepth = new Map<string, number>();
    /** Review M1: turns whose own run an agent move ended → that run, until the turn ends. */
    const selfMoved = new Map<string, { readonly runId: string; readonly cardId: string }>();
    /** Review I1: agent-opened windows by run id (forgotten with the run). */
    const agentWindows = new Map<string, AgentStart>();
    const agentStartHub = yield* PubSub.unbounded<AgentStart>();
    /** Turns of runs stopped by a confirmed move-out: they hold a slot until the turn ends. */
    const stopping = new Map<string, string>();
    const unsaved = new Map<string, string>();
    const undoFibers = new Map<string, Fiber.Fiber<void>>();
    const missing = new Map<string, MissingState>();
    /**
     * The test runs past waiting, across every project: at most `maxTestRuns` at once (owner rule
     * 2026-12-07). Each runs in its own worktree with its own output dir, data dirs and ports (the
     * suite's own isolation); what can truly run only once (a device) is the suite's own named
     * lock, not a whole-run slot.
     */
    const machineLoad = opts.machine?.load ?? NO_MACHINE_LOAD;
    const activeTests = new TestSlots<SuiteHolder>(
      parseMaxTestRuns(Option.getOrNull(yield* Settings.get(BOARD_MAX_TEST_RUNS_KEY).pipe(withDb)), opts.machine?.testRunsDefault),
      machineLoad.pressure,
      (active) => machineLoad.setActive?.(active),
    );
    const testSlotFree = () => activeTests.free();
    /** Review finding 1: a project's one App URL serves one test run at a time. */
    const testKeys = new ExclusiveKeys<SuiteHolder>();
    const appKeyHeld = (run: LiveRun) =>
      run.appKey !== undefined && run.appKey !== null && testKeys.heldByOther(run.appKey, run);
    /**
     * Owner 2026-12-08: at most one whole-suite run at a time, across every project (`test-slots.ts`).
     * A run learns it is one from its suite's plan (`requestSuiteSlot`).
     */
    const wholeSuite = new WholeSuiteSlot<SuiteHolder>();
    /**
     * 2026-12-10: the nightly's suites on main (`runMainSuite`), by id: they hold the same test
     * slots, App URL keys and whole-suite slot as card runs. `mainWaiting`: those waiting for a test
     * slot, first come first served, granted before any queued card run is claimed.
     */
    const mainSuites = new Map<string, MainSuiteHolder>();
    /** 2026-12-11: each card's pre-review e2e run (`runPrecheck`), by card: the card run that asked, and its suite's fiber once forked. */
    const prechecks = new Map<string, { readonly runId: string; fiber?: Fiber.Fiber<SuiteOutcome> }>();
    /** Board Workflow v2.1: parallel Tier 1 verification fibers forked during Read-Only Review (M2). */
    const parallelVerifyFibers = new Map<string, Fiber.Fiber<void>>();
    const stopParallelVerify = (runId: string) =>
      Effect.gen(function* () {
        const fiber = parallelVerifyFibers.get(runId);
        if (fiber === undefined) return;
        parallelVerifyFibers.delete(runId);
        yield* Fiber.interrupt(fiber).pipe(Effect.catchCause(() => Effect.void));
      });
    /** Board Workflow v2.1: tracks bounded In-Place Steward fix runs for C0 post-edit verification. */
    const stewardRuns = new Map<
      string,
      {
        readonly worktreePath: string;
        readonly beforeSha: string;
        readonly allowedFiles: ReadonlyArray<string>;
        readonly maxLines: number;
        readonly strictPaths?: ReadonlySet<string>;
      }
    >();
    /**
     * AFT-600: the cards whose `board_install_dependencies` install is running, by card: settles
     * when that install ends (not when its tool call does). One at a time per card, and a run's
     * own sync waits for it, so two installs never write the same node_modules.
     */
    const depsInstalls = new Map<string, Promise<void>>();
    const mainWaiting: MainSuiteHolder[] = [];
    /** A slot holder's view from its own fields (`holderViewOf`): a card's Test run or a suite outside the Test stage. */
    const slotHolderView = (h: SuiteHolder): SlotHolderView =>
      holderViewOf(h as SuiteHolder & { readonly kind?: string; readonly cardId?: string; readonly claimedAtMs?: number });
    /**
     * Owner 2026-12-16 (AFT-524): every test slot grant, release, wait and leak is a server log line
     * (`slotLogLine`, with its run and card ids), so the next stuck slot can be named from the log.
     */
    const slotEvent = (event: SlotEvent, h: SuiteHolder, why?: string) =>
      Effect.runFork(
        log(slotLogLine({ event, holder: slotHolderView(h), held: activeTests.size, limit: activeTests.limit, ...(why === undefined ? {} : { why }) })),
      );
    /** Gives `h`'s test slot back (when it holds one), logged. */
    const releaseSlot = (h: SuiteHolder) => {
      if (!activeTests.has(h)) return;
      activeTests.release(h);
      slotEvent("release", h);
    };
    const takeMainSlot = (h: MainSuiteHolder): boolean => {
      if (h.appKey !== null && testKeys.heldByOther(h.appKey, h)) return false;
      if (!activeTests.take(h)) return false;
      if (h.appKey !== null) testKeys.take(h.appKey, h);
      h.slotSinceMs = Date.now();
      slotEvent("grant", h);
      return true;
    };
    const grantMainWaiting = (only?: (h: MainSuiteHolder) => boolean) => {
      for (const h of [...mainWaiting]) {
        if (only !== undefined && !only(h)) continue;
        if (!takeMainSlot(h)) continue;
        mainWaiting.splice(mainWaiting.indexOf(h), 1);
        h.waitingSinceMs = undefined;
        h.slotGo?.();
      }
    };
    /**
     * Harness 2026-12-15: each project's open "main is red" cards, while main is red (a project
     * absent: green). Read again at each promotion that has a test run to claim, and at each
     * pre-review run's start; `mainRedOf` decides from it synchronously.
     */
    const mainRedCards = new Map<string, ReadonlySet<string>>();
    const mainRedOf = (run: { readonly projectId: string; readonly cardId: string }): MainRedStanding =>
      mainRedStanding(mainRedCards.get(run.projectId), run.cardId);
    /**
     * When each project's set was last read (epoch ms). Review 2026-12-15: a promotion reads it again
     * only once it is older than `MAIN_RED_READ_MS`, so a red main does not cost every promotion its
     * DB reads; a card move (an owner closing the red card), a landed merge (`promoteQueued`) and a
     * red card opened (`mainRedWrite`) drop the stamps, so those are seen at the next promotion.
     */
    const mainRedReadAt = new Map<string, number>();
    const mainRedStale = () => mainRedReadAt.clear();
    const refreshMainRed = (projectIds: Iterable<string>, force = false) =>
      Effect.gen(function* () {
        const nowMs = Date.now();
        for (const projectId of new Set(projectIds)) {
          const at = mainRedReadAt.get(projectId);
          if (!force && at !== undefined && nowMs - at < MAIN_RED_READ_MS) continue;
          const ids = yield* openMainRedCardIds(projectId).pipe(
            withDb,
            Effect.catchCause(() => Effect.succeed<ReadonlySet<string> | null>(null)),
          );
          // A failed read keeps what was known (and is tried again at the next promotion).
          if (ids === null) continue;
          mainRedReadAt.set(projectId, nowMs);
          if (ids.size === 0) mainRedCards.delete(projectId);
          else mainRedCards.set(projectId, ids);
        }
      });
    /**
     * A queued Test run the red card's run went ahead of: one that could have been claimed (review
     * 2026-12-15: not held for a red main, not waiting for its retry, not rate limited). Another
     * project's run on a green main counts: the test slots are shared by every project.
     */
    const passableTestRun = (r: LiveRun): boolean =>
      r.kind === "test" &&
      r.phase === "queued" &&
      couldTakeSlot({ standing: mainRedOf(r), retryWaiting: retryWaiting(r.notBeforeMs, Date.now()), limited: runLimited(r) });
    /** The red card's activity hears that its e2e run went ahead of others. */
    const noteMainRedJump = (cardId: string) =>
      CardActivity.add(cardId, MAIN_RED_JUMP_LINE).pipe(withDb, Effect.asVoid, Effect.catchCause(() => Effect.void));
    /**
     * Gives the free whole-suite slot to the earliest waiting run, with a test slot (it gave its own
     * back while it waited), and lets its suite go. Before any queued test run is claimed, and
     * whenever a test slot frees: a waiting whole-suite run is never starved by affected runs.
     */
    const grantWholeSuite = () => {
      for (;;) {
        const granted = grantWaitingWholeSuite(activeTests, wholeSuite);
        if (granted === null) return;
        slotEvent("grant", granted);
        const go = granted.wholeWait;
        granted.wholeWait = undefined;
        go?.();
        // Its card no longer waits: every board (the "(1 running)" of the others is global).
        Effect.runFork(changed(ALL_PROJECTS));
      }
    };
    /** The fiber of each test run's suite phase: interrupting it kills the suite's process tree. */
    const suiteFibers = new Map<string, { readonly fiber: Fiber.Fiber<void>; readonly cardId: string }>();
    /**
     * Harness 2026-12-16: a test slot's holder is live while it is a run of the engine (or its
     * suite's tree is still dying), or a suite outside the Test stage still running (`mainSuites`).
     */
    const slotHolderAlive = (h: SuiteHolder): boolean =>
      runs.get(h.id) === h || mainSuites.get(h.id) === h || suiteFibers.has(h.id);
    const slotDeadSince = new Map<SuiteHolder, number>();
    /**
     * Gives back every test slot (and the whole-suite slot, and App URL key) held by a run that is
     * gone (`leakedSlotHolders`: gone for longer than the grace), and logs whose it was. The number
     * released. Run at each promotion and while a pre-review run waits for a slot.
     */
    const sweepLeakedSlots = (): number => {
      const nowMs = Date.now();
      const whole = wholeSuite.current();
      const held = whole === null || activeTests.has(whole) ? activeTests.holders() : [...activeTests.holders(), whole];
      const leaked = leakedSlotHolders({
        held,
        alive: slotHolderAlive,
        deadSince: slotDeadSince,
        nowMs,
        ...(opts.slotLeakGraceMs === undefined ? {} : { graceMs: opts.slotLeakGraceMs }),
      });
      for (const h of leaked) {
        activeTests.release(h);
        slotEvent("leak", h);
        testKeys.release(h);
        wholeSuite.release(h);
        h.wholeWait = undefined;
      }
      if (leaked.length > 0) grantWholeSuite();
      return leaked.length;
    };
    /** Why `h` (waiting outside the Test stage) has no test slot now, in words. */
    const slotWaitWhy = (h: MainSuiteHolder): string => {
      const nowMs = Date.now();
      const label = (x: SuiteHolder) => slotHolderLabel(slotHolderView(x), nowMs);
      const keyHolder = h.appKey === null ? undefined : testKeys.holderOf(h.appKey);
      const at = mainWaiting.indexOf(h);
      return precheckSlotWhy({
        holders: activeTests.holders().map(label),
        limit: activeTests.limit,
        dispatchHeld,
        machine: activeTests.heldByMachine()?.text ?? null,
        appUrlHeldBy: keyHolder === undefined || keyHolder === h ? null : label(keyHolder),
        ahead: at === -1 ? mainWaiting.length : at,
      });
    };
    /** The suite phases sharing the machine as `self`'s starts (itself included), without those waiting for the whole-suite slot. */
    const suitesRunning = (self: LiveRun): number =>
      // A fiber whose run is gone (being stopped) still counts, as before: its tree may still run.
      suitesSharing([...suiteFibers.keys()], (id) => {
        const r = id === self.id ? self : runs.get(id);
        return r !== undefined && wholeSuite.waiting(r);
      });
    const reportsRoot = opts.dataDir === undefined ? null : join(opts.dataDir, TEST_REPORTS_DIR);
    // The suite pid record: sweeps a crashed server's leftovers before any test runs (review I1).
    if (opts.dataDir !== undefined) {
      const dataDir = opts.dataDir;
      yield* Effect.promise(() => openSuitePids(dataDir));
    }
    // 2026-12-11: pre-review e2e runs a stopped server left open never ended (their trees are the
    // boot sweep's): closed as stopped.
    yield* CardPrechecks.closeLeftovers(new Date().toISOString()).pipe(withDb, Effect.catchCause(() => Effect.void));
    // Hotfix 2026-12-09: the server's orphan sweep (`orphan-suites.ts`) kills an orphaned process
    // in an existing card worktree only when it is one of THIS server's card worktrees (review
    // round 3: another Aftermath, an e2e instance or a second dev server, knows nothing of the
    // owner's runs) and no live run of this server uses it; unknown (a failed read) kills none.
    // Follow-ups batch 4: a card worktree whose card's chat has a live turn (the owner's, not a run)
    // is live too; the reader is cleared when this engine's scope closes.
    const clearLiveWorktrees = setLiveWorktrees(() =>
      Effect.runPromise(
        Effect.gen(function* () {
          const all = yield* Worktrees.listCardWorktrees().pipe(withDb);
          const liveCards = new Set([...runs.values()].map((r) => r.cardId));
          const views: CardWorktreeView[] = [];
          for (const w of all) {
            const card = w.cardId === null || liveCards.has(w.cardId) ? Option.none() : yield* Cards.get(w.cardId).pipe(withDb);
            views.push({ path: w.path, cardId: w.cardId, chats: [Option.isSome(card) ? card.value.threadId : null, w.threadId] });
          }
          return ownWorktrees(views, liveCards, (threadId) => chat.turnActivity(threadId) !== null);
        }).pipe(Effect.catchCause(() => Effect.succeed(null))),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.sync(clearLiveWorktrees));
    const projectLocks = new Map<string, Semaphore.Semaphore>();
    const gitLocks = new Map<string, Semaphore.Semaphore>();
    const promoteLock = yield* Semaphore.make(1);
    const starts = yield* FiberSet.make();
    const signals = yield* PubSub.unbounded<string>();
    yield* Effect.addFinalizer(() => PubSub.shutdown(signals));
    const mainRedSignals = yield* PubSub.unbounded<MainRedOpened>();
    yield* Effect.addFinalizer(() => PubSub.shutdown(mainRedSignals));

    const lockOf = (locks: Map<string, Semaphore.Semaphore>, key: string) => {
      let lock = locks.get(key);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(key, lock);
      }
      return lock;
    };
    const withProject: KanbanEngineShape["withProject"] = (projectId, effect) =>
      Semaphore.withPermit(lockOf(projectLocks, projectId), effect);
    const withGit = <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) =>
      Semaphore.withPermit(lockOf(gitLocks, projectId), effect);
    /** Card sub-chats: parents for new card and review threads, and their sidebar visibility. */
    const cardThreads = makeCardThreadSync({ chat, hub, db, sweep: (threadId) => sweepThread(threadId), scope, withProject });

    const threadIdle = (threadId: string | null) => threadId === null || hub.status(threadId) === "idle";
    /**
     * A queued run on an account that needs login waits (T9 M1): starting it would only fail the
     * same way, so after a login failure no queued card of that account starts in its place. It
     * is promoted again once the account's status changes (a login check, or an owner turn that
     * completes on it). Read from the account service's memory: no disk read.
     */
    const accountNeedsLogin = (accountId: string) => {
      const account = Effect.runSyncExit(accounts.get(accountId));
      return Exit.isSuccess(account) && account.value.status === "needs-login";
    };
    /**
     * C1 §3: accounts rate limited until a future time (epoch ms), the same rule as
     * `accountBlocks` (a rejected status with a future `resetsAt`), also fed by a run's
     * rate-limit failure (its reset, from the status or the CLI's text, + 60 s; unknown: 30 min).
     * A past entry is ignored (and dropped on read).
     */
    const limitedUntil = new Map<string, number>();
    /** C1 §3: the reset a rate-limit failure of the account found (null: unknown), for its requeue. */
    const limitResets = new Map<string, number | null>();
    /**
     * AFT-527: the limits the rate-limit windows show now (`observedAccountLimits`), replaced by
     * every read (`setObservedLimits`): a window a later usage check reports allowed lifts its
     * account's limit. `limitedUntil` keeps only what a run's own rate-limit failure found.
     */
    const observedLimits = new Map<string, number>();
    const accountLimitedUntil = (accountId: string, nowMs = Date.now()): number | null => {
      let until = limitedUntil.get(accountId) ?? null;
      if (until !== null && until <= nowMs) {
        limitedUntil.delete(accountId);
        until = null;
      }
      const observed = observedLimits.get(accountId);
      if (observed !== undefined && observed > nowMs && (until === null || observed > until)) until = observed;
      return until;
    };
    /**
     * Queued runs of an account that needs login or is rate limited wait (T9 M1, C1 §3); a
     * rate-limit block lifts by itself at its time (`noteLimited`'s timer promotes).
     */
    const accountLimited = (accountId: string) => accountLimitedUntil(accountId) !== null;
    const accountBlocked = (accountId: string) => accountNeedsLogin(accountId) || accountLimited(accountId);
    /** A queued run waits on its account's rate limit, unless the owner pressed Resume now on it. */
    const runLimited = (run: LiveRun) => run.limitBypass !== true && accountLimited(run.accountId);
    /** A queued run waits on its account (login, or its rate limit as `runLimited` says). */
    const runBlocked = (run: LiveRun) => accountNeedsLogin(run.accountId) || runLimited(run);

    /** Scheduled tasks §3: slots held by work outside the board (`acquireExternalSlot`), by key. */
    const externalSlots = new Set<string>();
    const usedSlots = () => {
      let used = stopping.size + externalSlots.size;
      for (const run of runs.values()) {
        if (run.phase === "starting" && run.slotless === true) continue;
        if (run.phase === "starting" || run.phase === "running" || (run.phase === "window" && run.reserved)) {
          used += 1;
        }
      }
      return used;
    };

    /**
     * Queued runs that could start right now: a new request must not overtake them. A `test` run
     * is not an agent start (it never takes an agent slot from the queue). A retry waiting for its
     * `not_before` (C1 §2) holds no slot.
     */
    const queuedIdle = (except?: LiveRun) => {
      const nowMs = Date.now();
      let n = 0;
      for (const run of runs.values()) {
        if (
          run !== except &&
          run.kind !== "test" &&
          run.phase === "queued" &&
          !retryWaiting(run.notBeforeMs, nowMs) &&
          threadIdle(run.threadId) &&
          !runBlocked(run)
        ) {
          n += 1;
        }
      }
      return n;
    };
    /**
     * Harness 2026-12-13: the agent slots a new To do card may take (`dispatchFreeSlots`): what
     * queued agent runs and waiting test-writing turns leave.
     */
    const dispatchSlotsFree = () => {
      const nowMs = Date.now();
      let waitingTestTurns = 0;
      for (const run of runs.values()) {
        // Harness 2026-12-15: a Test run held for its project's red main reserves no agent slot either.
        const held = retryWaiting(run.notBeforeMs, nowMs) || runLimited(run) || (run.kind === "test" && mainRedOf(run) === "held");
        if (waitsForTestTurn({ kind: run.kind, phase: run.phase, wantsTurn: run.wantsTurn, slotless: run.slotless, held })) {
          waitingTestTurns += 1;
        }
      }
      return dispatchFreeSlots({
        maxRunning,
        used: usedSlots(),
        queuedAgentRuns: queuedIdle(),
        waitingTestTurns,
        testSlotLimit: activeTests.limit,
      });
    };
    /** The release update's hold (`setDispatchHold`): no slot is free while it is on. */
    let dispatchHeld = false;
    const slotFree = (except?: LiveRun) => !dispatchHeld && usedSlots() + queuedIdle(except) < maxRunning;
    /** AFT-527 (review): queued agent runs the last promotion left out (card not in the run's column). */
    const promoteSkipped = new Set<string>();
    /** AFT-527: what holds a queued agent run, in the order `promoteQueue` checks it. */
    const queuedWhy = (run: LiveRun) =>
      queuedAgentWhy({
        cardMoved: promoteSkipped.has(run.id),
        retryWaiting: retryWaiting(run.notBeforeMs, Date.now()),
        needsLogin: accountNeedsLogin(run.accountId),
        limited: runLimited(run),
        dispatchHeld,
        threadBusy: !threadIdle(run.threadId),
        agentSlotFree: usedSlots() < maxRunning,
      });
    const liveRunCount = () => {
      let live = stopping.size + externalSlots.size;
      for (const run of runs.values()) if (run.phase !== "queued") live += 1;
      return live;
    };

    let lastBroadcastSlots = 0;
    let lastBroadcastTestSlots = 0;
    let signalGen = 0;
    /**
     * The project's boards; every board too when the slots in use changed (`runningAll`), or the
     * test slots held (global: another project's waiting Test card now reads "(N running)").
     */
    const changed = (projectId: string) =>
      Effect.suspend(() => {
        signalGen += 1;
        const used = usedSlots();
        const tests = activeTests.size;
        const all = used !== lastBroadcastSlots || tests !== lastBroadcastTestSlots;
        lastBroadcastSlots = used;
        lastBroadcastTestSlots = tests;
        return PubSub.publish(signals, all ? ALL_PROJECTS : projectId).pipe(Effect.asVoid);
      });

    // C2 §5: the git status line per project, filled by the git sync's `refresh` hook.
    const gitStates = new Map<string, BoardGitState>();
    let gitHooks: GitHooks = { refresh: () => Effect.void, fetchNow: () => Effect.void };
    let mergeHooks: MergeHooks | null = null;
    /** Per project with a refresh running: whether another was requested meanwhile. */
    const gitRefreshing = new Map<string, boolean>();
    const setGit = (projectId: string, state: BoardGitState) =>
      Effect.suspend(() => {
        gitStates.set(projectId, state);
        return changed(projectId);
      });
    const refreshGit = (projectId: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (gitRefreshing.has(projectId)) {
          gitRefreshing.set(projectId, true);
          return Effect.void;
        }
        gitRefreshing.set(projectId, false);
        // One at a time, so an older read never overwrites a newer one; a failure is dropped (the
        // last line stays) and never stops the next.
        const once: Effect.Effect<void> = Effect.suspend(() => gitHooks.refresh(projectId)).pipe(
          Effect.exit,
          Effect.andThen(
            Effect.suspend(() => {
              if (gitRefreshing.get(projectId) === true) {
                gitRefreshing.set(projectId, false);
                return once;
              }
              gitRefreshing.delete(projectId);
              return Effect.void;
            }),
          ),
        );
        return once.pipe(
          Effect.onInterrupt(() => Effect.sync(() => gitRefreshing.delete(projectId))),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      });

    const liveRunOf = (cardId: string) => {
      for (const run of runs.values()) if (run.cardId === cardId) return run;
      return undefined;
    };

    /** A test run gives its test slot back (it ended, or went back to waiting). */
    const releaseTest = (run: LiveRun) => {
      releaseSlot(run);
      testKeys.release(run);
      wholeSuite.release(run);
      run.wholeWait = undefined;
      run.slotless = false;
      // A test slot (and maybe the whole-suite slot) freed: a waiting whole-suite run goes first.
      grantWholeSuite();
    };

    /**
     * A run leaves memory. A test run in its suite phase keeps the project's test slot until its
     * suite fiber has ended, i.e. until its process tree is dead (review I4a): `forkSuite`'s
     * `ensuring` releases it.
     */
    const forget = (run: LiveRun) =>
      Effect.suspend(() => {
        // Still listed: an agent-opened window that ends before its time (a passing window was
        // unlisted by `windowClosed`). Its toasts are told, so none offers an Undo that can only
        // fail (final review B-M2).
        const window = agentWindows.get(run.id);
        agentWindows.delete(run.id);
        if (runs.get(run.id) === run) runs.delete(run.id);
        if (run.turnId !== null && turnIndex.get(run.turnId) === run.id) turnIndex.delete(run.turnId);
        if (run.threadId !== null && reviewThreads.get(run.threadId) === run.id) reviewThreads.delete(run.threadId);
        if (run.phase !== "suite") releaseTest(run);
        // 2026-12-11: a pre-review e2e run its turn asked for ends with the run (its tree killed).
        const pre = prechecks.get(run.cardId);
        if (pre !== undefined && pre.runId === run.id && pre.fiber !== undefined) Effect.runFork(Fiber.interrupt(pre.fiber));
        // Board Workflow v2.1 (M2): interrupt any parallel Tier 1 verification fiber bound to this review run.
        const pv = parallelVerifyFibers.get(run.id);
        if (pv !== undefined) {
          parallelVerifyFibers.delete(run.id);
          Effect.runFork(Fiber.interrupt(pv));
        }
        stewardRuns.delete(run.id);
        // Hotfix 2026-12-09: a test run that ended closes what it opened (its chat's simulators).
        if (run.kind === "test" && run.threadId !== null) testRunEnded(run.threadId);
        return window === undefined
          ? Effect.void
          : PubSub.publish(agentStartHub, { ...window, undoRemainingMs: 0, closed: true }).pipe(Effect.asVoid);
      });

    /**
     * A test run whose suite runs, ended by the owner (a move out of Test, Stop): it is forgotten
     * at once (its outcome is never written), and its suite's fiber is interrupted in the
     * background, which kills the suite's whole process tree.
     */
    const abandonSuite = (run: LiveRun) =>
      Effect.gen(function* () {
        yield* forget(run);
        const entry = suiteFibers.get(run.id);
        if (entry !== undefined) yield* Fiber.interrupt(entry.fiber).pipe(Effect.forkIn(scope));
      });

    const now = () => new Date().toISOString();

    const getCard = (cardId: string) =>
      Cards.get(cardId).pipe(
        withDb,
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new CardNotFound({ cardId })),
            onSome: Effect.succeed,
          }),
        ),
      );

    /**
     * Writes a run's end. Whatever happens, the in-memory run is forgotten (its slot freed).
     * When the DB refuses, the card shows `failed` from memory and the write is retried in the
     * background, under the project lock each time.
     */
    const settle = (run: LiveRun, write: Effect.Effect<void>, retryWrite: Effect.Effect<void> = write) =>
      write.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.sync(() => unsaved.set(run.cardId, UNSAVED_END_MESSAGE)).pipe(
                Effect.andThen(log(`card run ${run.id} end not saved (database); retrying`)),
                Effect.andThen(FiberSet.run(starts, retrySettle(run, retryWrite))),
                Effect.asVoid,
              ),
        ),
        Effect.ensuring(forget(run)),
      );

    const retrySettle = (run: LiveRun, write: Effect.Effect<void>): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (let attempt = 1; attempt <= SETTLE_ATTEMPTS; attempt += 1) {
          yield* Effect.sleep(Duration.millis(SETTLE_RETRY_MS * attempt));
          const exit = yield* Effect.exit(withProject(run.projectId, write));
          if (Exit.isSuccess(exit)) {
            unsaved.delete(run.cardId);
            yield* changed(run.projectId);
            return;
          }
          if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause);
        }
        yield* log(`card run ${run.id} end still not saved; the next start closes it`);
      });

    /**
     * C1 §1: the class of a run failing now, written with its `failed` (`card_runs.failure_class`).
     * Reads the account's rate-limit rows (the same rule as `accountBlocks`); a refused read
     * classifies from the text and reason alone. Null account: no rate-limit status is read.
     */
    const failureClassOf = (
      accountId: string | null,
      text: string | null,
      reason: TurnFailureReason | WatchdogReason | null,
    ) =>
      Effect.gen(function* () {
        const nowMs = Date.now();
        const limits =
          accountId === null
            ? []
            : yield* Usage.rateLimits(accountId).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : Effect.succeed<ReadonlyArray<RateLimitStatus>>([]),
                ),
              );
        // AFT-527 (review): a model's own window never makes a failure the whole account's rate
        // limit (its reset would hold every run of the account); the CLI's text still may.
        const limit = accountRateLimit(
          limits.filter((l) => accountWideWindow(l.window)),
          nowMs,
        );
        const cls = classifyFailure(text, reason, limit, nowMs);
        if (cls === "rate-limit" && accountId !== null) {
          // C1 §3: the status's future reset, else the CLI's "resets 12:40am (Europe/Istanbul)".
          const fromStatus = limit?.resetsAt == null ? Number.NaN : Date.parse(limit.resetsAt);
          const reset = fromStatus > nowMs ? fromStatus : limitResetFromText(text, nowMs);
          // An unknown reset never replaces a known future one (two runs failing close together).
          const known = limitResets.get(accountId);
          if (reset !== null || known == null || known <= nowMs) limitResets.set(accountId, reset);
          yield* noteLimited(accountId, rateLimitNotBefore(reset, nowMs));
        }
        return cls;
      });

    /**
     * C1 §3: the account is rate limited until `untilMs`: its queued runs wait (`accountBlocked`).
     * Extending the block forks a timer that promotes the queue when it lifts.
     */
    const noteLimited = (accountId: string, untilMs: number): Effect.Effect<void> =>
      Effect.suspend(() => {
        const nowMs = Date.now();
        // Compared with the failures' own limit only: a window's limit is lifted apart (AFT-527).
        const held = limitedUntil.get(accountId);
        if (untilMs <= nowMs || (held !== undefined && untilMs <= held)) return Effect.void;
        limitedUntil.set(accountId, untilMs);
        return promoteAt(untilMs, nowMs);
      });
    /** A timer that tells the boards and promotes the queue once `untilMs` has passed. */
    const promoteAt = (untilMs: number, nowMs: number): Effect.Effect<void> =>
      Effect.sleep(Duration.millis(untilMs - nowMs + TIMER_MARGIN_MS)).pipe(
        Effect.andThen(PubSub.publish(signals, ALL_PROJECTS)),
        Effect.andThen(Effect.suspend(() => promote)),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    /**
     * AFT-527: the account limits the rate-limit windows show now replace the ones read before (a
     * window since reported allowed lifts its account at once, not at its old reset). A new or later
     * reset gets its own timer. The caller promotes when a limit was lifted. A failed read changes
     * nothing (`null`). True when any account's limit was lifted or shortened.
     */
    const setObservedLimits = (next: ReadonlyMap<string, number> | null): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        if (next === null) return Effect.succeed(false);
        const nowMs = Date.now();
        let lifted = false;
        const timers: number[] = [];
        for (const [accountId, until] of observedLimits) {
          const now = next.get(accountId);
          if (until > nowMs && (now === undefined || now < until)) lifted = true;
        }
        for (const [accountId, until] of next) if ((observedLimits.get(accountId) ?? 0) < until) timers.push(until);
        observedLimits.clear();
        for (const [accountId, until] of next) observedLimits.set(accountId, until);
        // A lifted limit changes what the boards' queued cards wait for.
        return Effect.forEach(timers, (until) => promoteAt(until, nowMs), { discard: true }).pipe(
          Effect.andThen(lifted ? PubSub.publish(signals, ALL_PROJECTS) : Effect.void),
          Effect.as(lifted),
        );
      });
    /** The windows' account limits, read now (`null`: unreadable, keep what is held). */
    const readObservedLimits = (nowMs: number) =>
      Usage.rateLimits().pipe(
        withDb,
        Effect.map((limits): ReadonlyMap<string, number> | null => observedAccountLimits(limits, nowMs)),
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(null))),
      );
    /** Suite (e2e command) results and gate stops are never retried (C1 §2): always permanent. */
    const NOT_RETRIED: FailureClass = "permanent";

    /**
     * C1 §2: what a failed run's end does about its class, inside its end transaction (the run is
     * still in memory). Only a first write (a background `settle` retry never starts a run), for a
     * kind that is retried, while the card is still in the run's column with no other live run;
     * otherwise nothing (today's failure).
     */
    const retryPlan = (
      run: LiveRun,
      cls: FailureClass,
      error: string,
      current: Option.Option<CardRow>,
      background: boolean,
      /** C1 §4: a second watchdog hit in the chain gives up with this (the stuck copy). */
      stuck?: string,
    ): RetryDecision => {
      if (background || retryKind(run.kind) === null) return { kind: "none" };
      let other = false;
      for (const r of runs.values()) if (r.cardId === run.cardId && r !== run) other = true;
      if (!retryAllowed(Option.getOrNull(current), runColumn(run.kind), other)) return { kind: "none" };
      if (stuck !== undefined) return { kind: "give-up", message: stuck };
      const nowMs = Date.now();
      if (cls === "rate-limit") {
        // C1 §3: requeued until the reset (never the e2e retry delay: the reset is the point).
        const known = limitResets.get(run.accountId) ?? null;
        const resetsAt = known !== null && known > nowMs ? known : null;
        return rateLimitDecision({ streak: run.rateLimitStreak, resetsAt, nowMs, error });
      }
      // 2026-12-11 (board steward): a review with no verdict is retried once, whatever its class.
      const decision =
        run.kind === "review" && error === REVIEW_NO_VERDICT_COPY
          ? noVerdictRetryDecision({ retryCount: run.retryCount, nowMs, error })
          : retryDecision({ cls, retryCount: run.retryCount, nowMs, error });
      return decision.kind === "retry" && opts.retryDelayMs !== undefined
        ? { kind: "retry", notBefore: nowMs + opts.retryDelayMs }
        : decision;
    };

    /**
     * Ends a run that failed before or at its start: `failed` with the fixed copy, attention
     * `failed`. A run that never got a turn has its `started_at` cleared, so the next run still
     * sends the full first prompt.
     *
     * `stillDue`, when given, is checked under the project lock: when it says no (the run moved
     * on while the caller decided, e.g. its turn ended and its suite started), nothing is written
     * and the run is kept. The result says whether the run was ended.
     */
    const failRun = (
      run: LiveRun,
      message: string,
      reason: TurnFailureReason | WatchdogReason | null = null,
      stillDue?: () => boolean,
    ) =>
      withProject(
        run.projectId,
        Effect.suspend(() =>
          stillDue !== undefined && !stillDue() ? Effect.succeed(false) : settle(
          run,
          Effect.gen(function* () {
            const failureClass = yield* failureClassOf(run.accountId, message, reason).pipe(withDb);
            const ok = yield* CardRuns.setState(run.id, ["pending", "queued", "running"], "failed", {
              error: message,
              failureClass,
              endedAt: now(),
              ...(run.turnId === null ? { startedAt: null } : {}),
            }).pipe(withDb);
            if (ok) {
              // A test (or e2e set-up) run that could not start its agent or find its e2e setup:
              // `test-error`, the card stays in Test.
              // A review that could not start: `review-error` (Retry review), only while the card
              // is still in Review; a card moved on keeps what it has.
              const column =
                run.kind === "review"
                  ? Option.match(yield* Cards.get(run.cardId).pipe(withDb), { onNone: () => null, onSome: (c) => c.column })
                  : null;
              const attention = startFailureAttention(run.kind, column);
              if (attention !== null) yield* Cards.setAttention(run.cardId, attention, message).pipe(withDb);
              yield* logRun(run.id, attention === null || attention === "failed" ? "failed" : `failed:${attention}`);
            }
          }),
        ).pipe(Effect.as(true)),
        ),
      ).pipe(Effect.tap((ended) => (ended ? changed(run.projectId) : Effect.void)));

    const serviceRecheckMs = opts.serviceRecheckMs ?? SERVICE_RECHECK_MS;
    /** AFT-596: the last service hold's number (each hold's timer knows its own). */
    let serviceHolds = 0;
    /**
     * AFT-596: a starting Test run whose services do not answer goes back to waiting (its test
     * slot given back, no round, no failure). Every `SERVICE_RECHECK_MS` its hold's timer probes
     * the services; once they answer the run starts again (and its start checks once more). The
     * card says which service is down (`waitingFor: "service"`), and its activity says so once per
     * reason.
     */
    const holdForServices = (run: LiveRun, reason: string) =>
      Effect.gen(function* () {
        const held = yield* withProject(
          run.projectId,
          Effect.gen(function* () {
            if (!stillStarting(run)) return false;
            run.phase = "queued";
            run.notBeforeMs = Date.now() + serviceRecheckMs + TIMER_MARGIN_MS;
            releaseTest(run);
            yield* logRun(run.id, "queued:service");
            return true;
          }),
        );
        if (!held) return;
        const first = run.serviceDown !== reason;
        run.serviceDown = reason;
        if (first) yield* CardActivity.add(run.cardId, servicesHeldLine(reason)).pipe(withDb, Effect.ignore);
        yield* changed(run.projectId);
        // AFT-596 (review): the timer probes the services itself and lets the run start again only
        // once they answer, so a long outage never repeats the start's fetch, update from main and
        // modules sync every minute. While they stay down the run's wait is pushed back each time.
        serviceHolds += 1;
        const hold = serviceHolds;
        run.serviceHold = hold;
        const mine = () => runs.get(run.id) === run && run.phase === "queued" && run.serviceHold === hold;
        const recheck = Effect.gen(function* () {
          for (;;) {
            yield* Effect.sleep(Duration.millis(serviceRecheckMs));
            if (!mine()) return;
            const text = yield* readTestSettings(run.projectId).pipe(
              withDb,
              Effect.map((v) => v.services),
              Effect.orElseSucceed(() => ""),
            );
            const down = yield* servicesDown(text);
            if (!mine()) return;
            if (down.length === 0) break;
            run.notBeforeMs = Date.now() + serviceRecheckMs + TIMER_MARGIN_MS;
            const now = servicesDownReason(down);
            if (now !== run.serviceDown) {
              run.serviceDown = now;
              yield* CardActivity.add(run.cardId, servicesHeldLine(now)).pipe(withDb, Effect.ignore);
              yield* changed(run.projectId);
            }
          }
          // Up again: the run starts at the next promotion (its start checks once more).
          run.notBeforeMs = Date.now();
          yield* changed(run.projectId);
          yield* promote;
        });
        yield* recheck.pipe(Effect.forkIn(scope));
        yield* promote;
      });

    /** AFT-630: a run on a runner machine that was lost or refused: the card's harness error. */
    const runnerTrouble = (card: CardRow, message: string) =>
      Effect.gen(function* () {
        const out = yield* harnessFailureWrite(card, {
          origin: "harness",
          where: RUNNER_HARNESS_WHERE,
          reason: "runner-lost",
          detail: message.slice(RUNNER_TROUBLE_PREFIX.length),
          retried: false,
        });
        if (out.harnessCardId !== null) yield* Effect.suspend(() => requestDispatch());
      });

    /**
     * 2026-12-10: a run whose worktree's `node_modules` could not be brought in step with main's
     * (`syncWorktreeModules`): failed before any turn, and the card gets a harness error (its
     * streak, a "Harness: …" card after repeats), never a round.
     */
    const failRunOnModules = (run: LiveRun, message: string, failure: HarnessFailure) =>
      withProject(
        run.projectId,
        settle(
          run,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const opened = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const ok = yield* CardRuns.setState(run.id, ["pending", "queued", "running"], "failed", {
                    error: message,
                    failureClass: NOT_RETRIED,
                    endedAt: now(),
                    ...(run.turnId === null ? { startedAt: null } : {}),
                  });
                  if (!ok) return false;
                  const card = yield* Cards.get(run.cardId);
                  if (Option.isNone(card)) return false;
                  const out = yield* harnessFailureWrite(card.value, failure);
                  return out.harnessCardId !== null;
                }),
              )
              .pipe(withDb, Effect.orDie);
            yield* logRun(run.id, "failed:harness-modules");
            if (opened) yield* Effect.suspend(() => requestDispatch());
          }).pipe(withDb),
        ),
      ).pipe(Effect.andThen(changed(run.projectId)));

    /** 2026-12-10: the suite's missing-dependency detail when main has the package (`missingDependencyFailure`), else null. */
    const suiteMissingDeps = (projectId: string, worktree: string, tail: string) =>
      Effect.gen(function* () {
        const project = yield* Projects.get(projectId).pipe(withDb, Effect.option, Effect.map(Option.flatten));
        if (Option.isNone(project)) return null;
        return yield* missingDependencyFailure({ tail, root: project.value.path, worktree });
      });

    /** Whether `run` is still this engine's claimed start (not cancelled meanwhile). */
    const stillStarting = (run: LiveRun) => runs.get(run.id) === run && run.phase === "starting";

    const reattachWorktree: KanbanEngineShape["reattachWorktree"] = (root, w) =>
      withGit(
        w.projectId,
        Effect.gen(function* () {
          // R9-8: never a git command on a project whose `.git` could redirect it elsewhere.
          yield* requireProjectGitDir(root);
          // An unregistered folder at the path is never reused or deleted (ruling 7).
          if (yield* pathExists(w.path)) {
            if (w.cardId !== null) missing.set(w.cardId, "missing");
            return yield* Effect.fail(new WorktreeError({ reason: "stale-folder" }));
          }
          const facts = yield* repoFacts(root);
          yield* ensureExcluded(facts.commonDir);
          yield* reattach(root, w.path, w.branch);
          yield* Worktrees.markActive(w.id).pipe(withDb);
          if (w.cardId !== null) missing.delete(w.cardId);
          yield* logWorktree("reattached");
        }),
      );

    /**
     * The card's create, under the git lock (so nothing else creates, re-attaches or removes
     * one of this project's worktrees meanwhile). The row is read HERE, inside the lock: an
     * earlier run of this card whose `worktree add` just finished has recorded its row by now,
     * so a card never gets a second worktree. The row is written `creating` BEFORE the add
     * (same critical section): a quit mid-checkout leaves a record that boot (or the next
     * start) reconciles against `git worktree list`.
     *
     * `existing`: the card already has a row (handled outside the lock); `created`: made now.
     */
    type Made = { readonly existing: WorktreeRow; readonly created?: undefined } | { readonly created: WorktreeRow };
    const createUnderLock = (card: CardRow, root: string, run: LiveRun): Effect.Effect<Made, WorktreeError> =>
      withGit(
        card.projectId,
        Effect.gen(function* () {
          // Cancelled while waiting for the lock: no worktree, no branch.
          if (!stillStarting(run)) return yield* Effect.interrupt;
          const existing = yield* Worktrees.byCard(card.id).pipe(withDb);
          if (Option.isSome(existing)) {
            const w = existing.value;
            if (w.state !== "creating" && w.state !== "stale") return { existing: w } as const;
            // An unfinished create (no create is in flight: they all hold this lock).
            const settled = yield* settleUnfinished(root, w);
            if (settled !== null) return { existing: settled } as const;
          }
          const facts = yield* repoFacts(root);
          if (facts.headSha === null) return yield* Effect.fail(new WorktreeError({ reason: "no-commits" }));
          const headSha = facts.headSha;
          if (card.slug !== null) {
            // The card's own slot from an earlier start whose row was lost: adopt the worktree
            // (or its branch), never make `<slug>-2` beside it.
            const own = yield* adoptOwnSlot(card, root, headSha, facts.headRef, facts.dirty);
            if (own !== null) return { existing: own } as const;
          }
          const others = (yield* Cards.listByProject(card.projectId).pipe(withDb)).filter((c) => c.id !== card.id);
          const taken = new Set(others.flatMap((c) => (c.slug === null ? [] : [c.slug])));
          // A path some row still holds (a removal mid-way, a deleted card's live tree) is taken
          // too, even when git no longer shows it.
          for (const held of yield* Worktrees.heldPaths(card.projectId).pipe(withDb)) taken.add(basename(held));
          let slug: string | null = null;
          for (let attempt = 0; attempt < SLUG_ATTEMPTS && slug === null; attempt += 1) {
            // Card keys: the branch starts with the card's key ("aftermath/aft-12-fix-the-login").
            const candidate = yield* pickSlug(root, card.slug ?? slugify(card.number > 0 ? `${card.key} ${card.title}` : card.title), taken);
            const set = yield* Cards.setSlug(card.id, candidate).pipe(
              withDb,
              Effect.as(true),
              Effect.catchTag("SlugTaken", () => Effect.succeed(false)),
              Effect.orDie,
            );
            if (set) slug = candidate;
            else taken.add(candidate);
          }
          if (slug === null) return yield* Effect.fail(new WorktreeError({ reason: "slug-exhausted" }));
          yield* ensureExcluded(facts.commonDir);
          if (!stillStarting(run)) return yield* Effect.interrupt;
          const id = randomUUID();
          let recorded = false;
          const record = (slot: { readonly path: string; readonly branch: string }) =>
            Effect.gen(function* () {
              // Belt and braces for a row that took the path after the slug pick: a typed
              // refusal, never a UNIQUE defect (released rows are taken over by `insert`).
              const held = yield* Worktrees.stateAtPath(slot.path).pipe(withDb);
              if (Option.isSome(held) && held.value !== "removed" && held.value !== "stale") {
                return yield* Effect.fail(new WorktreeError({ reason: "removing" }));
              }
            }).pipe(Effect.andThen(Worktrees.insert({
              id,
              projectId: card.projectId,
              cardId: card.id,
              threadId: card.threadId,
              path: slot.path,
              branch: slot.branch,
              baseRef: facts.headRef,
              baseSha: headSha,
              baseDirty: facts.dirty,
              state: "creating",
            }).pipe(
              withDb,
              Effect.tap(() =>
                Effect.sync(() => {
                  recorded = true;
                }),
              ),
              Effect.asVoid,
            )));
          // Interruptible only inside the git call: an add that finished is always recorded
          // `active`; an interrupted one (rolled back by the git layer) leaves its row `stale`
          // for the next start or boot to reconcile; a failed one (rolled back) leaves nothing.
          const row = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(restore(createWorktree(root, slug, headSha, record)));
              if (Exit.isSuccess(exit)) {
                yield* Worktrees.setState(id, "creating", "active").pipe(withDb);
                return yield* Effect.fromOption(yield* Worktrees.get(id).pipe(withDb)).pipe(Effect.orDie);
              }
              if (recorded) {
                if (Cause.hasInterruptsOnly(exit.cause)) {
                  yield* Worktrees.setState(id, "creating", "stale").pipe(withDb);
                } else {
                  yield* Worktrees.deleteCreating(id).pipe(withDb);
                }
              }
              return yield* Effect.failCause(exit.cause);
            }),
          );
          missing.delete(card.id);
          yield* logWorktree("created");
          // Board Workflow v2.1: if this card was dispatched stacked on a parent, merge the parent's
          // committed HEAD into the new worktree BEFORE turn 1 so it starts with the parent's code.
          const stackSync = yield* syncStackedParentIntoChild({
            projectId: card.projectId,
            childCardId: card.id,
            childWorktreePath: row.path,
            parentWorktreeOf: (pid) =>
              Worktrees.byCard(pid).pipe(
                withDb,
                Effect.map((w) => (Option.isSome(w) && w.value.state === "active" ? w.value.path : null)),
                Effect.catchCause(() => Effect.succeed(null)),
              ),
            childHasLiveRun: false,
            childTitle: card.title,
          }).pipe(withDb, Effect.catchCause(() => Effect.succeed({ synced: false, conflict: null })));
          if (stackSync.conflict !== null) wakeBus.emit(stackSync.conflict);
          // C2 §5: the new card's base (and the header) show up without waiting for a fetch.
          yield* refreshGit(card.projectId);
          return { created: row } as const;
        }),
      );

    /**
     * A `creating` or `stale` row with no create in flight (called under the git lock): the
     * worktree is adopted when git really lists it at its path on its branch; a row whose
     * branch and folder never came to be is dropped (`null`: create afresh, same slug);
     * otherwise the row is `stale` (its own branch is re-attached; a folder in the way is
     * surfaced, never reused).
     */
    const settleUnfinished = (root: string, w: WorktreeRow) =>
      Effect.gen(function* () {
        const status = yield* worktreeStatus(root, w.path, w.branch);
        if (status === "active") {
          yield* Worktrees.markActive(w.id).pipe(withDb);
          yield* logWorktree("adopted");
          return { ...w, state: "active" } as WorktreeRow;
        }
        if (status === "branch-missing" && !(yield* pathExists(w.path))) {
          yield* Worktrees.deleteCreating(w.id).pipe(withDb);
          return null;
        }
        if (w.state === "creating") yield* Worktrees.setState(w.id, "creating", "stale").pipe(withDb);
        if (status === "locked-initializing") {
          if (w.cardId !== null) missing.set(w.cardId, "missing");
          return yield* Effect.fail(new WorktreeError({ reason: "git-error" }));
        }
        return { ...w, state: "stale" } as WorktreeRow;
      });

    /**
     * A card with a slug but no row (a row lost before this fix, or a failed insert): its own
     * `aftermath/<slug>` at its own path is recorded rather than doubled. `null`: the slot is
     * free (no branch), so the normal slug pick runs.
     */
    const adoptOwnSlot = (card: CardRow, root: string, headSha: string, headRef: string | null, dirty: boolean) =>
      Effect.gen(function* () {
        if (card.slug === null) return null;
        const slot = yield* worktreeSlot(root, card.slug);
        const status = yield* worktreeStatus(root, slot.path, slot.branch);
        if (status === "branch-missing") return null;
        if (status === "locked-initializing") {
          missing.set(card.id, "missing");
          return yield* Effect.fail(new WorktreeError({ reason: "git-error" }));
        }
        const baseSha =
          status === "active" ? yield* branchPoint(slot.path, headSha).pipe(Effect.catch(() => Effect.succeed(headSha))) : headSha;
        const row = yield* Worktrees.insert({
          id: randomUUID(),
          projectId: card.projectId,
          cardId: card.id,
          threadId: card.threadId,
          path: slot.path,
          branch: slot.branch,
          baseRef: headRef,
          baseSha,
          baseDirty: dirty,
          state: status === "active" ? "active" : "stale",
        }).pipe(withDb);
        yield* logWorktree(status === "active" ? "adopted" : "recorded-stale");
        return row;
      });

    /** The card's worktree, created (first start) or re-attached (after a removal). */
    const ensureWorktree = (
      card: CardRow,
      root: string,
      run: LiveRun,
    ): Effect.Effect<WorktreeRow, WorktreeError> =>
      Effect.gen(function* () {
        // R9-8: the project's `.git` is checked on disk before any branch or worktree command.
        yield* requireProjectGitDir(root);
        const made = yield* createUnderLock(card, root, run);
        if (made.created !== undefined) return made.created;
        const w = made.existing;
        // A removal that stopped part-way (or is still running): never a run on that tree.
        if (w.state === "removing") return yield* Effect.fail(new WorktreeError({ reason: "removing" }));
        if (w.state === "removal-failed") return yield* Effect.fail(new WorktreeError({ reason: "removal-failed" }));
        const status = yield* worktreeStatus(root, w.path, w.branch);
        if (status === "active") {
          if (w.state !== "active") yield* Worktrees.markActive(w.id).pipe(withDb);
          missing.delete(card.id);
          return w;
        }
        if (status === "locked-initializing") {
          // git's own lock from a killed add: only the owner may unlock or prune it.
          missing.set(card.id, "missing");
          return yield* Effect.fail(new WorktreeError({ reason: "git-error" }));
        }
        if (status === "branch-missing") {
          missing.set(card.id, "branch-missing");
          return yield* Effect.fail(new WorktreeError({ reason: "branch-missing" }));
        }
        // The folder is gone. After the owner's "Remove worktree" (or an unfinished create) it
        // is re-attached to its own branch (never a second branch); gone otherwise, the owner
        // presses Recreate.
        if (w.state !== "removed" && w.state !== "stale") {
          missing.set(card.id, "missing");
          return yield* Effect.fail(
            new WorktreeError({ reason: (yield* pathExists(w.path)) ? "stale-folder" : "worktree-missing" }),
          );
        }
        yield* reattachWorktree(root, w);
        return w;
      }).pipe(Effect.tapError((e) => logWorktree(`failed:${e.reason}`)));

    /**
     * Spec decision 2: the worktree as the review finds it, taken before its turn (git, so never
     * under the project lock). A failed read fails the start: the guard cannot be left unset.
     */
    const recordGuard = (run: LiveRun) =>
      Effect.gen(function* () {
        const review = run.review;
        if (review === null) return;
        review.guard = yield* worktreeFingerprint(review.worktreePath).pipe(
          // Its own reason tag in the log; the card still shows the generic start failure.
          Effect.tapError(() => logRun(run.id, "start-failed:worktree-guard")),
          Effect.mapError(() => GENERIC_START_FAILURE),
        );
      });

    /**
     * Goals 3: a goal's card is told, with its task, which goal it belongs to and the goal plan's
     * reasons (the planning agent's text: fenced, as data). Best effort: a failed read sends the task alone.
     */
    const withGoalContext = (card: CardRow, text: string) =>
      Effect.gen(function* () {
        if (card.parentId === null) return text;
        const goal = yield* Cards.get(card.parentId).pipe(withDb);
        if (Option.isNone(goal) || !isGoal(goal.value)) return text;
        const plan = yield* GoalPlans.get(goal.value.id).pipe(withDb);
        // The plan last applied: a re-plan pending, in review or failed keeps its reasons apart.
        const reasons = Option.isSome(plan) ? (plan.value.state === "applied" ? plan.value.reasons : plan.value.appliedReasons) : "";
        return `${text}\n\n${goalContextSection(goal.value.title, reasons)}`;
      }).pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(text))));

    /** The send step, under the project lock. `requeue`: the thread is busy (an owner turn). */
    const send = (run: LiveRun, threadId: string) =>
      withProject(
        run.projectId,
        Effect.gen(function* () {
          if (!stillStarting(run)) return "gone" as const;
          if (!threadIdle(threadId)) {
            yield* CardRuns.setState(run.id, ["pending", "queued"], "queued").pipe(withDb);
            run.phase = "queued";
            releaseTest(run);
            yield* logRun(run.id, "queued");
            return "requeue" as const;
          }
          const card = yield* Cards.get(run.cardId).pipe(withDb);
          if (Option.isNone(card)) return "gone" as const;
          if (run.kind === "review" && run.review === null) return yield* Effect.fail(GENERIC_START_FAILURE);
          const lastStarted = yield* CardRuns.latestStarted(run.cardId).pipe(withDb);
          // Resume of an In progress card whose suite failed, or whose rounds ran out after a
          // failed suite (decision 5): the latest test run's stored report is the prompt.
          // Harness 2026-12-15: a red main's light tests-only bug fix with no proof yet: its review is
          // told the Test stage records the proof (the same check its approve passes).
          const testStageProof =
            run.kind === "review" && run.review !== null && card.value.cardType === "bug" && card.value.bugProof === null
              ? yield* Effect.gen(function* () {
                  yield* refreshMainRed([card.value.projectId], true);
                  const review = run.review!;
                  const paths = yield* changedFiles(review.worktreePath, review.baseSha).pipe(
                    Effect.map((files): ReadonlyArray<string> | null => files.map((f) => f.path)),
                    Effect.catchCause(() => Effect.succeed(null)),
                  );
                  return testStageProofApplies({
                    type: card.value.cardType,
                    proof: null,
                    mainRedCard: mainRedOf({ projectId: card.value.projectId, cardId: card.value.id }) === "first",
                    light: effectiveRisk(cardRiskOfRow(card.value)) === "light",
                    changedPaths: paths,
                  });
                })
              : false;
          const failedReport =
            run.kind === "resume" &&
            (run.clearedAttention?.attention === "tests-failed" || run.clearedAttention?.attention === "rounds-exhausted")
              ? yield* CardRuns.latestTestReport(run.cardId).pipe(withDb)
              : Option.none();
          const uncommittedReport =
            run.kind === "resume" && run.clearedAttention?.attention === "failed"
              ? uncommittedResumeReport(run.clearedAttention.lastError)
              : null;
          // Board Workflow v2.1: deterministic Pre-Review Packet (domain reading order, Public API
          // impact, round-delta context, and verified attestation receipts) for every review turn.
          const preReviewBriefing =
            run.kind === "review" && run.review !== null
              ? yield* Effect.gen(function* () {
                  const wt = Option.getOrNull(yield* Worktrees.byCard(run.cardId).pipe(withDb));
                  if (wt === null || wt.state !== "active") return null;
                  const diffFiles = (yield* changedFiles(wt.path, run.review!.baseSha)).map((f) => f.path);
                  if (diffFiles.length === 0) return null;
                  const diffInfo = yield* Effect.promise(
                    () =>
                      new Promise<{ readonly diff: string; readonly lines: number }>(async (resolve) => {
                        const { execFile } = await import("node:child_process");
                        const safeArgs = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
                        const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" };
                        const runGitDiff = (args: ReadonlyArray<string>) =>
                          new Promise<{ readonly ok: boolean; readonly stdout: string }>((res) => {
                            execFile(
                              "git",
                              ["-C", wt.path, ...safeArgs, ...args],
                              { env, maxBuffer: 4 * 1024 * 1024, timeout: 10_000 },
                              (err, stdout) => res({ ok: err === null, stdout: err === null ? stdout : "" }),
                            );
                          });
                        const [diffRes, numstatRes] = await Promise.all([
                          runGitDiff(["diff", "--no-ext-diff", "--ignore-submodules=dirty", "--unified=0", `${run.review!.baseSha}..HEAD`]),
                          runGitDiff(["diff", "--no-ext-diff", "--ignore-submodules=dirty", "--numstat", `${run.review!.baseSha}..HEAD`]),
                        ]);
                        if (!diffRes.ok) {
                          // Fail closed: diffs > 4 MB or git errors MUST get deepest multi-lane review, never fast-single.
                          resolve({ diff: "", lines: Number.MAX_SAFE_INTEGER });
                          return;
                        }
                        let lines = 0;
                        if (numstatRes.ok) {
                          for (const row of numstatRes.stdout.trim().split("\n").filter(Boolean)) {
                            const [a, r] = row.split("\t");
                            const ai = Number.parseInt(a ?? "0", 10);
                            const ri = Number.parseInt(r ?? "0", 10);
                            if (Number.isFinite(ai)) lines += ai;
                            if (Number.isFinite(ri)) lines += ri;
                          }
                        } else {
                          lines = Number.MAX_SAFE_INTEGER;
                        }
                        resolve({ diff: diffRes.stdout, lines });
                      }),
                  );
                  const diffOut = diffInfo.diff;
                  const currentTreeSha = yield* Effect.promise(() => readGitTreeSha(wt.path, "HEAD").catch(() => ""));
                  const attested = yield* AttestationDb.listForCard(run.cardId).pipe(withDb);
                  // Show ONLY passed attestations matching the exact current HEAD^{tree} (never stale prior-round passes).
                  const passedSummaries =
                    currentTreeSha === ""
                      ? []
                      : [
                          ...new Set(
                            attested
                              .filter((a) => a.status === "passed" && a.treeSha === currentTreeSha)
                              .map((a) => `${a.checkId} passed (${a.durationMs}ms)`),
                          ),
                        ].slice(0, 8);
                  const mutants = generateDiffMutants(diffOut, 6);
                  const mutationAdvisory =
                    mutants.length === 0
                      ? null
                      : `${mutants.length} mutable boundary/control-flow sites in diff: ${mutants
                          .slice(0, 4)
                          .map((m) => `${m.file}:${m.line} (${m.description})`)
                          .join(", ")}`;
                  const packet = buildPreReviewPacket({
                    round: (card.value.autoRounds ?? 0) + 1,
                    changedFiles: diffFiles,
                    unifiedDiff: diffOut,
                    mutationAdvisory,
                    attestationSummary: passedSummaries,
                  });
                  const project = Option.getOrNull(yield* Projects.get(card.value.projectId).pipe(withDb));
                  const adaptiveNote =
                    project === null
                      ? null
                      : yield* adaptiveReviewSectionFor({
                          repoRoot: project.path,
                          risk: run.review!.risk?.level ?? effectiveRisk(cardRiskOfRow(card.value)),
                          unifiedDiff: diffOut,
                          diffLinesOverride: diffInfo.lines,
                        });
                  return [formatPreReviewPacketPrompt(packet), adaptiveNote].filter((s): s is string => s !== null && s !== "").join("\n\n");
                }).pipe(Effect.catchCause(() => Effect.succeed(null)))
              : null;

          // Board Workflow v2.1: evaluate bounded In-Place Steward eligibility for `review` → `fix` runs.
          const reviewFix = run.kind === "fix" && run.fix !== null && run.fix.cause === "review" ? run.fix : null;
          const stewardSection =
            reviewFix !== null
              ? yield* Effect.gen(function* () {
                  const project = Option.getOrNull(yield* Projects.get(card.value.projectId).pipe(withDb));
                  const wt = Option.getOrNull(yield* Worktrees.byCard(run.cardId).pipe(withDb));
                  if (project === null || wt === null || wt.state !== "active") return null;
                  const evaluated = yield* evaluateCardSteward({
                    repoRoot: project.path,
                    risk: effectiveRisk(cardRiskOfRow(card.value)),
                    findings: reviewFix.report.findings,
                    baseRef: wt.baseSha,
                  });
                  if (evaluated === null || !evaluated.eligibility.eligible) return null;
                  const beforeSha = yield* Effect.promise(() =>
                    readGitTreeSha(wt.path, "HEAD").catch(() => wt.baseSha),
                  );
                  stewardRuns.set(run.id, {
                    worktreePath: wt.path,
                    beforeSha: beforeSha === "" ? wt.baseSha : beforeSha,
                    allowedFiles: evaluated.eligibility.allowedFiles,
                    maxLines: evaluated.maxLines,
                    strictPaths: evaluated.strictPaths,
                  });
                  return formatStewardFixGuidance(evaluated.eligibility, evaluated.maxLines);
                }).pipe(Effect.catchCause(() => Effect.succeed(null)))
              : null;

          // Never told the task (no started run, or only a reply on a never-told thread): the
          // task itself, not an "edited" notice. A review gets the card and the diff to read; a
          // pipeline fix the review's findings or the failed suite's report.
          const bodyText =
            run.kind === "review" && run.review !== null
              ? reviewPrompt(
                  card.value,
                  run.review.baseSha,
                  run.review.anchor,
                  isFollowUpCard(card.value),
                  run.review.risk,
                  // Card fields: a bug's review checks its recorded regression test; a chore's, that
                  // its light path (no e2e) is earned (its agent may have set the type itself).
                  // AFT-608: and the hand-in checks that still failed when the card was handed in.
                  joinSections(
                    preReviewBriefing,
                    card.value.cardType === "bug"
                      ? reviewBugSection(parseStoredBugProof(card.value.bugProof), fenced, testStageProof)
                      : reviewChoreSection(card.value.cardType, run.review.risk ?? null),
                    // AFT-609: the review checks the change against the card's acceptance tests.
                    reviewAcceptanceSection({
                      type: card.value.cardType,
                      kind: card.value.kind,
                      acceptance: parseStoredAcceptance(card.value.acceptance),
                      fence: fenced,
                    }),
                    handInReviewSection(handedInFailing.get(run.cardId) ?? null),
                  ),
                )
              : run.kind === "fix" && run.fix !== null
              ? run.fix.cause === "review"
                ? (() => {
                    const baseFix = reviewFixRunPrompt(run.mainUpdate === undefined ? run.fix.report : resolveRunReport(run.fix.report, run.mainUpdate));
                    return stewardSection === null ? baseFix : `${stewardSection}\n\n${baseFix}`;
                  })()
                : run.fix.cause === "checks"
                  ? handInFixPrompt(run.fix.failures, run.fix.attempt, run.fix.max)
                  : testFailurePrompt(run.fix.report)
              : run.kind === "test"
              ? testPrompt(card.value, run.test?.testInstructions ?? [], (run.test?.mcp ?? null) !== null)
              : run.kind === "setup"
                ? setupPrompt(card.value)
                : run.kind === "resume" && run.clearedAttention?.attention === "secret-found"
                  ? // C0 §3: Resume of a `secret-found` card tells the agent what the gate found.
                    reviewFixPrompt(secretResumeReport(run.clearedAttention.lastError))
                  : uncommittedReport !== null
                  ? // AFT-604: Resume of a card kept from Review for uncommitted work: commit it.
                    reviewFixPrompt(uncommittedReport)
                  : Option.isSome(failedReport)
                  ? testFailurePrompt(failedReport.value)
                  : Option.isNone(lastStarted) || lastStarted.value.contentRev === NEVER_SENT_REV
                    ? yield* withGoalContext(card.value, firstPrompt(card.value))
                    : continuePrompt(card.value, lastStarted.value);
          // Review convergence: an implement-thread run after a `changes` verdict that is not the
          // automatic fix (a Resume, the owner's restart or move, a move from the owner's chat)
          // still gets that verdict's findings, so it never goes back to review having fixed nothing.
          const carried = carriesLastVerdict(run.kind)
            ? withCarriedFindings(bodyText, (yield* CardRuns.lastVerdict(run.cardId).pipe(withDb))?.report ?? null)
            : bodyText;
          // Card fields: an implement-thread run is asked to set the card's type when it has none,
          // and told what a bug's done needs (its regression test) or what a chore is.
          const typeSection = IMPLEMENT_KINDS.has(run.kind)
            ? runTypeSection({
                type: card.value.cardType,
                kind: card.value.kind,
                bugProof: parseStoredBugProof(card.value.bugProof),
              })
            : null;
          // AFT-609: a feature or bug card's run writes its acceptance tests first (after the type
          // section, in the same trailing block; headed by the type when there is no type section).
          const acceptanceSection = IMPLEMENT_KINDS.has(run.kind)
            ? runAcceptanceSection({
                type: card.value.cardType,
                kind: card.value.kind,
                gate: (card.value.acceptanceGate ?? 0) === 1,
                acceptance: parseStoredAcceptance(card.value.acceptance),
              })
            : null;
          const trailing =
            acceptanceSection === null
              ? typeSection
              : typeSection === null
                ? `${CARD_TYPE_HEADING} ${card.value.cardType}. ${acceptanceSection}`
                : `${typeSection}\n\n${acceptanceSection}`;
          // Its own last paragraph, after the task (`CARD_TYPE_HEADING` marks it).
          const body = trailing === null ? carried : `${carried}\n\n${trailing}`;
          // C1 §7: every run but an e2e set-up starts with the card's progress note (never a review:
          // the implementer's claims stay out of the independent review) and, when the
          // previous run failed, its failure class and error; not when the prompt itself is that
          // failure's report (a review's or suite's fix, a Resume after failed tests or a secret).
          const bodyReportsFailure =
            (run.kind === "fix" && run.fix !== null) ||
            Option.isSome(failedReport) ||
            (run.kind === "resume" && run.clearedAttention?.attention === "secret-found");
          const text =
            run.kind === "setup"
              ? body
              : runPromptText(
                  run.kind,
                  body,
                  run.kind === "review" ? null : yield* Cards.progress(run.cardId).pipe(withDb),
                  bodyReportsFailure
                    ? null
                    : Option.getOrNull(yield* CardRuns.previousStarted(run.cardId, run.id).pipe(withDb)),
                );
          // 2026-12-07: a conflict with main the update left to this In progress run comes first.
          // 2026-12-13: the comments that mention this run's agent (the reviewer's, for a review)
          // and were not sent to it yet come first; marked sent once the turn started.
          const mentionTarget = mentionTargetFor(run.kind);
          const mentioned =
            mentionTarget === null ? [] : yield* CardComments.unsent(run.cardId, mentionTarget).pipe(withDb);
          const sentText = withComments(withMainNote(text, run.mainNote), mentioned);
          // A test-writing turn gets the e2e MCP server; no other turn ever does.
          const mcp =
            run.kind === "test" && run.test !== null && run.test.mcp !== null
              ? { [E2E_MCP_SERVER_NAME]: run.test.mcp }
              : undefined;
          // A review's thread is not the implementer's: the card's unsent images stay unsent.
          const images =
            run.kind === "review" ? [] : (yield* Cards.unsentImages(run.cardId).pipe(withDb)).map((i) => i.id);
          // The claim: only a run still pending or queued becomes running. The snapshots are
          // what this run actually sends, so the next continue compares against them.
          const claimed = yield* CardRuns.setState(run.id, ["pending", "queued"], "running", {
            startedAt: now(),
            titleSnapshot: card.value.title,
            descriptionSnapshot: card.value.description,
            contentRev: card.value.contentRev,
          }).pipe(withDb);
          if (!claimed) {
            yield* forget(run);
            return "gone" as const;
          }
          // AFT-630: its column may run on a runner machine (the chat then routes this turn there).
          const placed = yield* runPlacement({
            projectId: run.projectId,
            cardId: run.cardId,
            kind: run.kind,
            threadId,
            columnDefId: card.value.columnDefId ?? null,
          }).pipe(
            Effect.catchCause(() => Effect.succeed<RunPlacementAnswer>({ where: "local" })),
          );
          if (placed.where === "wait") return yield* Effect.fail(placed.text);
          // 0101: read last, after everything `sentText` holds: text from a remote person or a
          // sandboxed agent never reaches an unsandboxed turn (a review's or a test's included). A
          // goal's card is told the goal's title and its plan's reasons too (`withGoalContext`).
          const goalId = card.value.parentId;
          if ((yield* Cards.mustSandbox(run.cardId).pipe(withDb)) || (goalId !== null && (yield* Cards.anyConfined([goalId]).pipe(withDb)))) {
            yield* Threads.setSandbox(threadId, "on").pipe(withDb);
            yield* hub.workspaceChanged;
          }
          const sent = yield* chat.sendFromBoard(threadId, sentText, images, mcp, run.caller, run.starterAccountId).pipe(Effect.result);
          if (sent._tag === "Failure" && placed.where === "runner") placed.release();
          if (sent._tag === "Failure") {
            const error = sent.failure;
            if (error._tag === "ThreadBusy") {
              yield* CardRuns.setState(run.id, "running", "queued", { startedAt: null }).pipe(withDb);
              run.phase = "queued";
              releaseTest(run);
              yield* logRun(run.id, "queued");
              return "requeue" as const;
            }
            return yield* Effect.fail(error._tag === "AttachmentRejected" ? ATTACHMENT_FAILURE : GENERIC_START_FAILURE);
          }
          if (mentionTarget !== null && mentioned.length > 0) {
            yield* CardComments.markSent(mentioned.map((c) => c.id), mentionTarget, now()).pipe(
              withDb,
              Effect.catchCause(() => Effect.void),
            );
          }
          // Registered at once, still under the lock: a fast turn's end (handled under the same
          // lock) always finds its run. From here the turn is live, so a DB failure below only
          // loses bookkeeping: it never fails the run under a running agent.
          const { turnId } = sent.success;
          run.turnId = turnId;
          run.phase = "running";
          turnIndex.set(turnId, run.id);
          turnDepth.set(turnId, run.depth);
          yield* Effect.all([
            CardRuns.setState(run.id, "running", "running", { turnId }).pipe(withDb),
            Cards.markSent(images, run.id).pipe(withDb),
          ]).pipe(Effect.catchCause(() => log(`card run ${run.id} turn not recorded (database)`)));
          yield* logRun(run.id, "running");
          return "running" as const;
        }),
      );

    /**
     * A test run's e2e setup in its worktree: the project's own e2e config (or the owner's E2E
     * command), the turn's `e2e mcp` server, the suite command, the owner's app and the timeout.
     * Fails with the card's error copy when there is none: `SET_UP_E2E_COPY` when the project has
     * no e2e setup at all (no config file, no E2E command), `E2E_FOLDER_OUTSIDE_COPY` when the
     * project folder setting points out of the worktree.
     */
    const testSetup = (run: LiveRun, worktree: string, baseSha: string): Effect.Effect<TestSetup, string> =>
      Effect.gen(function* () {
        const settings = yield* readTestSettings(run.projectId).pipe(withDb);
        // Review M5: the e2e project may sit in a folder of the worktree (a monorepo package).
        const folder = safeProjectFolder(settings.projectFolder);
        if (folder === null) return yield* Effect.fail(E2E_FOLDER_OUTSIDE_COPY);
        // AFT-599: the E2E command, else the config's `e2e run`, else the package.json e2e script.
        const suite = yield* resolveSuite(settings, worktree, folder);
        // The drawer says what is missing (`setUpE2eMissingCopy`); the error itself stays the
        // set-up copy, which is what offers "Set up e2e for this project".
        if (suite === null) return yield* Effect.fail(SET_UP_E2E_COPY);
        const { dir, configFile } = suite;
        // Review N4: a folder the agent made a symlink must not move the suite out of the worktree.
        if (!(yield* Effect.promise(() => staysInside(worktree, dir)))) return yield* Effect.fail(E2E_FOLDER_OUTSIDE_COPY);
        // The children get the owner's login PATH (pnpm, node), as every other child does.
        yield* Effect.promise(loginPathReady);
        return {
          worktree: dir,
          mcp: yield* e2eMcpServer(dir, configFile, worktree),
          command: suite.command,
          app:
            settings.appStartCommand !== "" && settings.appUrl !== ""
              ? { command: settings.appStartCommand, url: settings.appUrl }
              : null,
          timeoutMs: opts.suiteTimeoutMs ?? settings.timeoutMin * MS_PER_MINUTE,
          unsandboxed: settings.suiteUnsandboxed,
          testTurn: settings.testTurn,
          root: worktree,
          baseSha,
          testInstructions: testInstructionsOf(yield* CardRuns.lastVerdict(run.cardId).pipe(withDb)),
        };
      });

    /**
     * C0 §3: the diff gates of a card's worktree (its root, against its base), with the rule files
     * the owner let through taken out; or why they could not be read (no worktree row, git failed,
     * a nested repository). Git, so never under the project lock.
     */
    type GateWorktree = {
      readonly projectId: string;
      readonly path: string;
      readonly baseSha: string;
      readonly baseRef: string | null;
    };

    /** The newest main commit the harness recorded for the card (`GitRefMoves.trustedMainOf`). */
    const trustedMainOf = (w: GateWorktree) => GitRefMoves.trustedMainOf(w.projectId, w.baseRef).pipe(withDb);

    const cardGates = (cardId: string, worktree?: GateWorktree) =>
      Effect.gen(function* () {
        const w = worktree ?? Option.getOrNull(yield* Worktrees.byCard(cardId).pipe(withDb));
        if (w === null) return { unread: DIFF_GATES_UNREAD_COPY } as const;
        const read = yield* readDiffGates(w.path, w.baseSha, yield* trustedMainOf(w), w.baseRef);
        if ("unread" in read) return read;
        return withoutAcceptedRuleFiles(read, yield* Cards.ruleFilesAccepted(cardId).pipe(withDb));
      });

    /**
     * C0 §3: what a passed suite's card meets on its way to Done: the diff gates (a secret, a rule
     * file). Whether it needs Code Review first is `suiteProductCheck`'s (C0 §4), read before the
     * suite. `unread`: the caller fails the run closed.
     */
    const suiteGate = (run: LiveRun): Effect.Effect<{ readonly unread: string } | { readonly gate: GateOutcome }> =>
      Effect.gen(function* () {
        const gates = yield* cardGates(run.cardId);
        if ("unread" in gates) return gates;
        const gate = gateOutcome(gates);
        if (gate.kind === "clean") yield* Cards.clearHarnessAt(run.cardId, SECRET_GATE_LABEL).pipe(withDb);
        return { gate };
      });

    /** C0 §4: the card's changes since its base (git, never under the lock); null: unread. */
    const readChangedFiles = (setup: Pick<TestSetup, "root" | "baseSha">) =>
      changedFiles(setup.root, setup.baseSha).pipe(
        Effect.map((f) => f as typeof f | null),
        Effect.catch(() => Effect.succeed(null)),
      );

    /**
     * Risk policy: the level the project's policy (its files at the card's base) gives the card's
     * change, stored on the card (`cards.risk`, with an activity line when it changed), and the
     * card's risk with the owner's raise on top. Git, so outside the project lock. Never fails the
     * run: a read that fails makes the change strict (`changeRiskFrom`), a write that fails is
     * logged and the run goes on at the level read.
     */
    const readCardRisk = (cardId: string, worktree: { readonly path: string; readonly baseSha: string }) =>
      Effect.gen(function* () {
        // Risk evaluation only needs changed paths, never SHA-256 content hashes of every file.
        const [paths, inputs] = yield* Effect.all(
          [
            changedFiles(worktree.path, worktree.baseSha, { hashFilter: () => false }).pipe(
              Effect.map((files): ReadonlyArray<string> | null => files.map((f) => f.path)),
              Effect.catch(() => Effect.succeed(null)),
            ),
            riskInputs(worktree.path, worktree.baseSha, isRiskPolicyFile, RISK_POLICY_MAX_BYTES).pipe(
              Effect.map((i): RiskInputs | null => i),
              Effect.catch(() => Effect.succeed(null)),
            ),
          ],
          { concurrency: 2 },
        );
        const row = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
        if (row === null) return null;
        // Card fields: a chore takes the light path unless its change touches strict paths.
        const computed = choreRisk(changeRiskFrom(inputs, paths), row.cardType);
        const json = JSON.stringify(computed);
        const risk = cardRiskOf(computed, row.riskRaised);
        if (row.risk !== json && risk !== null) {
          yield* Cards.setRisk(cardId, json).pipe(withDb);
          yield* CardActivity.add(cardId, riskLine(risk)).pipe(withDb);
        }
        return risk;
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log(`card ${cardId} risk level not read`).pipe(Effect.as(null as CardRisk | null)),
        ),
      );

    /**
     * Risk policy: at a light card's approve (its turn's end, git, outside the lock), the commit
     * before Done (`commitBeforeDone`) and the approval re-taken on the committed tree
     * (`approvalAfterCommit`). Sets `review.lightDone` when both worked; otherwise the card takes
     * the normal path (Test (e2e)), said on its activity. Only for a card in Review whose level
     * (with the owner's raise) is light.
     */
    const lightCommit = (cardId: string, review: LiveReview) =>
      Effect.gen(function* () {
        const row = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
        if (row === null || row.column !== "review") return;
        const level = effectiveRisk(cardRiskOfRow(row));
        // AFT-563: a normal card of a project with no e2e skips Test too (its worktree is read: a
        // config file the card's own change adds counts).
        // AFT-599: a strict card too, when the owner let unit tests stand in for e2e.
        const presence = level !== "light" ? yield* e2ePresence(row.projectId, review.worktreePath, review.baseSha).pipe(withDb) : null;
        const skip = testSkipOf({
          level,
          hasE2e: presence?.hasE2e ?? true,
          requireE2e: presence?.requireE2e ?? false,
          unitTestsStandIn: presence?.unitTestsStandIn ?? false,
        });
        // Board Workflow v2.1: when a project declares `aftermath.workflow.json`, Testing Trophy
        // (`planVerification`) may skip the per-card LLM E2E turn ONLY for non-strict cards when
        // `requireE2e` is false AND all planned Tier 0/1 checks have passing attestations on HEAD (B2).
        let trophySkipLine: string | null = null;
        if (skip === null && level !== "strict" && presence?.requireE2e !== true) {
          const project = Option.getOrNull(yield* Projects.get(row.projectId).pipe(withDb));
          if (project !== null) {
            const diffPaths = yield* changedFiles(review.worktreePath, review.baseSha).pipe(
              Effect.map((fs) => fs.map((f) => f.path)),
              Effect.catch(() => Effect.succeed([] as string[])),
            );
            const trophy = yield* shouldSkipE2eViaTestingTrophy({
              projectId: row.projectId,
              cardId,
              repoRoot: project.path,
              worktreePath: review.worktreePath,
              baseSha: review.baseSha,
              changedFiles: diffPaths,
              risk: level,
              requireE2e: presence?.requireE2e ?? false,
            }).pipe(withDb);
            if (trophy.skip) trophySkipLine = trophy.line;
          }
        }
        if (skip === null && trophySkipLine === null) return;
        const orNull = <A, E>(e: Effect.Effect<A, E>) =>
          e.pipe(
            Effect.map((a): A | null => a),
            Effect.catch(() => Effect.succeed(null)),
          );
        const committed = yield* commitBeforeDoneWithSnapshot(cardId, row.title, review.worktreePath, review.baseSha);
        const refusal = committed.refusal;
        const after =
          refusal !== null
            ? null
            : committed.after !== undefined
              ? committed.after
              : yield* orNull(worktreeFingerprint(review.worktreePath));
        const files =
          after === null
            ? null
            : committed.files !== undefined
              ? committed.files
              : yield* orNull(changedFiles(review.worktreePath, review.baseSha));
        const next = approvalAfterCommit({ approval: review.approval, after, files });
        if (next === null || after === null) {
          yield* log(`card ${cardId} ${skip === "light" ? "light change" : "no-e2e change"} not committed after review`);
          if (skip === "light") yield* CardActivity.add(cardId, LIGHT_DONE_FALLBACK_LINE).pipe(withDb);
          return;
        }
        review.approval = next;
        review.reviewed = after;
        review.lightDone = true;
        review.noE2e =
          level === "light" || skip === "light"
            ? null
            : trophySkipLine !== null
              ? { level, line: trophySkipLine }
              : { level, line: skip === "unit-tests" ? UNIT_TESTS_STAND_IN_LINE : NO_E2E_TEST_SKIPPED_LINE };
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card ${cardId} light commit failed`),
        ),
      );

    /**
     * C0 §4 (Done means committed): run right before a card enters Done. Uncommitted work in its
     * worktree (`uncommittedPaths`) is committed on the card's branch by the harness
     * (`doneCommitDecision`, `commitWorktreeChanges`); the work was already reviewed by content, so
     * the saved approval is re-saved for the committed tree when the committed change carries no
     * product change since it (`approvalAfterCommit`). Git, so never under the project lock or in
     * a transaction. Null: clean or committed, Done may go ahead. Else why Done is refused (fail
     * closed: a status that cannot be read, a commit that fails).
     */
    /**
     * 2026-12-12: main's commit a test run's card branch lacks when its suite failed (main moved
     * during the run, or its update before the run was skipped), or null (it has main, the update
     * from main is off, or it cannot be told). Git, outside the project lock.
     */
    const suiteBehindMain = (run: LiveRun): Effect.Effect<{ readonly main: string; readonly mainSha: string } | null> =>
      Effect.gen(function* () {
        const board = cfg(run.projectId);
        if (!board.updateFromMain || !board.autoPipeline) return null;
        const project = Option.getOrNull(yield* Projects.get(run.projectId).pipe(withDb));
        const worktree = Option.getOrNull(yield* Worktrees.byCard(run.cardId).pipe(withDb));
        if (project === null || worktree === null) return null;
        return yield* mainAheadOf({ root: project.path, worktreePath: worktree.path, baseRef: worktree.baseRef });
      }).pipe(
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(null))),
      );

    /**
     * Harness 2026-12-14: whether the card's work is already on main (`alreadyOnMainOutcome`). The
     * main commits are looked up among the shas named in `texts` (the reviewer's summary), the
     * card's comments and its progress note. A bug card's recorded test is run on main's code
     * first, sandboxed (`runCheck` under `harnessSandbox`, the merge queue's checks' runner: the
     * command is the agent's, so never in the harness's own process or env). `runTest` false (the
     * reviewer's tool call, which must answer fast): a card that needs that test answers `recheck`
     * instead. DB and git, outside the project lock; anything unreadable answers `no`.
     */
    const readCardAlreadyOnMain = (
      cardId: string,
      worktree: { readonly path: string; readonly baseRef: string | null },
      texts: ReadonlyArray<string> = [],
      runTest = true,
      /**
       * AFT-605: the reviewer approved the card on its empty diff (`alreadyOnMainOutcome`'s
       * `reviewerApproved`). Not for a bug card with a regression test to run on main: that test
       * runs at a fresh review's start, which has no approve to go by.
       */
      reviewerApproved = false,
    ): Effect.Effect<AlreadyOnMainOutcome | { readonly kind: "recheck" }> =>
      Effect.gen(function* () {
        const card = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
        const project = card === null ? null : Option.getOrNull(yield* Projects.get(card.projectId).pipe(withDb));
        if (card === null || project === null) return { kind: "no" } as const;
        const comments = yield* CardComments.list(cardId).pipe(withDb);
        const progress = yield* Cards.progress(cardId).pipe(withDb);
        const named = namedShas([...texts, ...comments.map((c) => c.body), ...(progress === null ? [] : [progress])]);
        const facts = yield* readAlreadyOnMain({
          root: project.path,
          worktreePath: worktree.path,
          baseRef: worktree.baseRef,
          named,
        });
        const proof = parseStoredBugProof(card.bugProof);
        const checked = needsBugTestCheck(card.cardType, proof) ? proof : null;
        const approved = reviewerApproved && checked === null;
        // Only a card that would close runs its test (it takes time).
        const needsTest = checked !== null && facts !== null && alreadyOnMainOutcome(facts, null, { kind: "none" }).kind !== "no";
        if (needsTest && !runTest) return { kind: "recheck" } as const;
        const run: BugTestRunner = (cwd, command, timeoutMs) =>
          Effect.gen(function* () {
            const policy = yield* chat.harnessSandbox(card.projectId, cwd);
            if (policy === undefined) return null;
            // AFT-610: the project's vars and secrets, its output masked of them.
            const bugEnv = yield* projectRunEnv(card.projectId);
            return maskSecretsDeep(yield* runCheck({ cwd, command, sandbox: policy, timeoutMs, env: bugEnv.env }), bugEnv.secretValues);
          });
        const test: BugTestOnMain =
          !needsTest || checked === null || facts === null
            ? { kind: "none" }
            : yield* checkBugTestOnMain({ root: project.path, worktreePath: worktree.path, facts, proof: checked, run });
        return alreadyOnMainOutcome(facts, checked, test, approved);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed({ kind: "no" } as const),
        ),
      );

    /**
     * Harness 2026-12-14: a Review or Test run whose card's work is already on main ends before any
     * turn (`cancelled`, the line as its reason), and the card closes (or the owner is told).
     */
    const stopAlreadyOnMain = (run: LiveRun, outcome: Exclude<AlreadyOnMainOutcome, { readonly kind: "no" }>) =>
      withProject(
        run.projectId,
        Effect.gen(function* () {
          if (!stillStarting(run)) return;
          let step: PipelineStep | null = null;
          yield* settle(
            run,
            Effect.gen(function* () {
              const ok = yield* CardRuns.setState(run.id, ["pending", "queued"], "cancelled", {
                error: outcome.line,
                endedAt: now(),
                ...(run.turnId === null ? { startedAt: null } : {}),
              });
              if (!ok) return;
              yield* logRun(run.id, `already-on-main:${outcome.kind}`);
              step = { kind: "already-on-main", outcome };
            }).pipe(withDb),
          );
          yield* startStep(run, step as PipelineStep | null);
        }),
      ).pipe(Effect.andThen(changed(run.projectId)), Effect.andThen(promote));

    /**
     * AFT-581: the owner's "Mark merged and close" (the card's menu, the owner's chat, the owner's
     * move to Done). A card in Code Review or Test closes as already merged only when the check a
     * Review or Test start makes holds (the base fetched and fast-forwarded first, then
     * `readCardAlreadyOnMain` from the card's recorded base, its regression test run on main for a
     * bug card): to Done, no review, no test, no round spent. Its change still passes the diff gates
     * (`ownerMoveGate`): held, the card is flagged with what was found. A card in Merge goes to the
     * merge queue's own close (AFT-561). Anything else is refused with the reason.
     */
    const closeAlreadyMerged = (cardId: string, opts?: { readonly runTest?: boolean }): Effect.Effect<CloseMergedResult> =>
      Effect.gen(function* () {
        const refused = (reason: string): CloseMergedResult => ({ kind: "refused", reason });
        const card = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
        if (card === null) return refused("card gone");
        if (card.column === "merge") {
          const close = mergeHooks?.closeMerged;
          return close === undefined ? refused("the merge queue is off") : yield* close(cardId);
        }
        // AFT-605: from any column before Merge (a hand-merged card in In progress or Test too).
        if (!OWNER_ON_MAIN_COLUMNS.includes(card.column)) return refused("the card is already in Done");
        if (card.attention === "cancelled") return refused("the card is cancelled: restore it first");
        if (liveRunOf(cardId) !== undefined) return refused("a run of the card is in progress: stop it first");
        const w = Option.getOrNull(yield* Worktrees.byCard(cardId).pipe(withDb));
        if (w === null || w.state !== "active") return refused(`${WORKTREE_GONE_REASON}: its branch cannot be checked`);
        yield* syncBase(card.projectId);
        const outcome = yield* readCardAlreadyOnMain(cardId, { path: w.path, baseRef: w.baseRef }, [], opts?.runTest ?? true);
        const base = w.baseRef === null ? "its base" : w.baseRef.replace(/^refs\/heads\//, "");
        if (outcome.kind === "no" || outcome.kind === "recheck") return refused(alreadyMergedRefusal(base));
        if (outcome.kind === "owner") return refused(outcome.message);
        // C0 §3: Done's diff gates hold here too. A card turn can move the live main ref onto its own
        // commit, so work "already on main" says nothing about the owner's go-ahead for its rule files.
        const held = yield* ownerMoveGate(cardId);
        if (held !== null) {
          yield* withProject(
            card.projectId,
            Effect.gen(function* () {
              const current = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
              if (current === null || current.column !== card.column || current.attention === "cancelled") return;
              const flag = ownerRefusalAttention(held, liveRunOf(cardId) !== undefined);
              if (flag !== null) yield* Cards.setAttention(cardId, flag, held.message).pipe(withDb);
            }),
          );
          yield* changed(card.projectId);
          return refused(held.message.replace(/\.$/, ""));
        }
        const did = yield* withProject(
          card.projectId,
          Effect.suspend(() =>
            liveRunOf(cardId) !== undefined
              ? Effect.succeed("skipped" as const)
              : alreadyOnMainWrite(cardId, outcome, OWNER_ON_MAIN_COLUMNS).pipe(withDb),
          ),
        );
        yield* changed(card.projectId);
        if (did !== "closed") return refused("the card moved meanwhile");
        // As after a passed suite: its sub-chats end, and dependents may start.
        yield* cardThreads.doneCard(cardId);
        yield* Effect.suspend(() => requestDispatch());
        return { kind: "closed", base } as const;
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed({ kind: "refused", reason: "git could not be read" } as const),
        ),
      );

    /**
     * Harness 2026-12-13 (main's baseline): a failed suite's failures against the latest result of
     * each test on main (`failureVerdict`), and the branch's merge base with main (the re-run's
     * `sinceSha`). First keeps what the adapter's main check saw (`mainCheck`: passes and same-way
     * failures, at the sha it ran at), so a fix on main clears an older failure. DB and git, outside
     * the project lock. Nothing readable: every failure unknown.
     */
    /**
     * Harness 2026-12-14: what the adapter's main check saw (`mainCheck`: passes and same-way
     * failures, at main's sha) becomes main's baseline, whether the run failed or passed (every
     * failure main's). Best effort: a failed write keeps the older baseline.
     */
    const recordMainCheck = (projectId: string, checked: SuiteMainCheck | undefined): Effect.Effect<void> =>
      checked === undefined || checked.passed.length + checked.failed.length === 0
        ? Effect.void
        : MainTestResults.record(
            projectId,
            [...checked.passed.map((name) => ({ name, failed: false })), ...checked.failed.map((name) => ({ name, failed: true }))],
            { sha: checked.sha, source: "main-check", at: new Date(now()).toISOString() },
          ).pipe(withDb, Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)));

    /**
     * Harness 2026-12-14 (step 3): a failure red on main (main's check failed it too) that another
     * card's test run hit the same way within `SAME_FAILURE_WINDOW_HOURS`: the project's one "main
     * is red" card is opened or updated, naming the tests and the cards. The cards themselves pass
     * (red on main is not theirs). Best effort, forked in the engine's scope once the run's own
     * report is stored (review 2026-12-14: forked before it, two cards' runs ending together could
     * each read before the other's report was written, and neither would open the card).
     */
    const reportRedOnCards = (
      run: LiveRun,
      red: ReadonlyArray<{ readonly failure: TestFailure; readonly mainSha: string }>,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (red.length === 0) return;
        const self = Option.getOrNull(yield* Cards.get(run.cardId).pipe(withDb));
        if (self === null) return;
        const sinceIso = new Date(Date.parse(now()) - SAME_FAILURE_WINDOW_HOURS * 3_600_000).toISOString();
        const failures: Array<TestFailure> = [];
        const cards = new Map<string, { readonly id: string; readonly title: string }>([[self.id, { id: self.id, title: self.title }]]);
        let sha = red[0]!.mainSha;
        for (const { failure, mainSha } of red.slice(0, 10)) {
          const others = yield* CardRuns.cardsWithSameFailure({
            projectId: run.projectId,
            exceptCardId: run.cardId,
            name: failure.name,
            message: failure.message,
            sinceIso,
          }).pipe(withDb);
          if (others.length === 0) continue;
          failures.push(failure);
          sha = mainSha;
          for (const c of others) cards.set(c.cardId, { id: c.cardId, title: c.title });
        }
        if (failures.length === 0) return;
        // Card keys: the card says which cards it was seen on by their keys ("AFT-12").
        const seenOn: Array<{ readonly id: string; readonly title: string; readonly key?: string; readonly number?: number }> = [];
        for (const c of [...cards.values()].slice(0, 10)) {
          const row = Option.getOrNull(yield* Cards.get(c.id).pipe(withDb));
          seenOn.push(row === null ? c : { ...c, key: row.key, number: row.number });
        }
        for (const c of [...cards.values()].slice(10)) seenOn.push(c);
        const made = yield* withProject(
          run.projectId,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql
              .withTransaction(
                mainRedFromCardsWrite({
                  projectId: run.projectId,
                  sha,
                  failures,
                  cards: seenOn,
                  at: now(),
                  agent: self.agent,
                  model: self.model,
                  permissionMode: self.permissionMode,
                  accountId: self.accountId,
                  label: `the board (red on main on ${cards.size} cards)`,
                }),
              )
              .pipe(Effect.orDie);
          }).pipe(withDb),
        );
        // A red card opened or updated: the next promotion reads the project's red cards again.
        mainRedReadAt.delete(run.projectId);
        yield* log(`run ${run.id}: ${failures.length} test(s) red on main on ${cards.size} cards → main is red card ${made?.id ?? "(board full)"}`);
        if (made !== null) {
          // Auto-pull off: nothing would start it, so it waits in Needs you.
          yield* withProject(run.projectId, holdMainRedWhenAutoPullOff(made.id, yield* autoPullOf(run.projectId)).pipe(Effect.orDie, withDb));
          yield* changed(run.projectId);
          // Opened, or an open one updated (its old `tests-failed` attention cleared): either way it
          // may start now, as the nightly path does.
          yield* requestDispatch();
        }
      }).pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)));

    const suiteBaseline = (
      run: LiveRun,
      outcome: Extract<SuiteOutcome, { readonly kind: "failed" }>,
    ): Effect.Effect<{ readonly verdicts: ReadonlyArray<FailureVerdict>; readonly mergeBase: string | null }> => {
      const unknown = () => ({
        verdicts: outcome.report.failures.map((f) => failureVerdict(f.name, undefined, NO_BRANCH_INFO)),
        mergeBase: null,
      });
      return Effect.gen(function* () {
        const project = Option.getOrNull(yield* Projects.get(run.projectId).pipe(withDb));
        const worktree = Option.getOrNull(yield* Worktrees.byCard(run.cardId).pipe(withDb));
        if (project === null || worktree === null) return unknown();
        yield* recordMainCheck(run.projectId, outcome.mainCheck);
        const names = outcome.report.failures.map((f) => f.name);
        const onMain = yield* MainTestResults.latest(run.projectId, names).pipe(withDb);
        const results = [...onMain.values()];
        // Harness 2026-12-23: a failure is main's only at a main the branch holds (failed results
        // too are asked whether the branch holds them), judged first by how the test fared at the
        // branch's merge base itself (the history), and only when it fails the same way.
        const git = yield* branchVsMain({
          root: project.path,
          worktreePath: worktree.path,
          baseRef: worktree.baseRef,
          holds: results.map((r) => r.sha),
          afterBase: results.filter((r) => r.failed).map((r) => r.sha),
        });
        const atBase = git.mergeBase === null ? new Map<string, MainTestResult>() : yield* MainTestResults.atSha(run.projectId, names, git.mergeBase).pipe(withDb);
        const branch = {
          holds: (sha: string) => git.holds.has(sha) || sha === git.mergeBase,
          atOrAfterBase: (sha: string) => git.afterBase.has(sha) || sha === git.mergeBase,
        };
        const messages = new Map(outcome.report.failures.map((f) => [f.name, f.message] as const));
        return {
          verdicts: names.map((name) => failureVerdict(name, onMain.get(name), branch, { atBase: atBase.get(name), cardMessage: messages.get(name) })),
          mergeBase: git.mergeBase,
        };
      }).pipe(
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(unknown()))),
      );
    };

    /**
     * AFT-592: main commits the board ran main's suite at (`judgeAgainstMain`), per project: once
     * each, so cards on the same base read its results instead of running it again. Bounded.
     */
    const boardMainChecked = new Map<string, Set<string>>();
    /** AFT-613: per project and main commit, the tests main's suite there was asked about. */
    const boardMainCheckedTests = (projectId: string, sha: string): ReadonlySet<string> =>
      boardMainChecked.get(`${projectId}\0${sha}`) ?? new Set<string>();
    const markBoardMainChecked = (projectId: string, sha: string, tests: ReadonlyArray<string>): void => {
      const key = `${projectId}\0${sha}`;
      let names = boardMainChecked.get(key);
      if (names === undefined) {
        if (boardMainChecked.size >= 500) {
          const oldest = boardMainChecked.keys().next();
          if (oldest.done !== true) boardMainChecked.delete(oldest.value);
        }
        names = new Set<string>();
        boardMainChecked.set(key, names);
      }
      for (const name of tests) names.add(name);
    };
    /** AFT-613: the run ids whose main-check tree is in use now (any other tree there is a leftover). */
    const liveMainTrees = new Set<string>();
    /** AFT-613: one board main check per project and commit at a time (a later card waits for it). */
    const boardMainCheckLocks = new Map<string, Semaphore.Semaphore>();
    const serializeBoardMainCheck = <A>(projectId: string, sha: string, effect: Effect.Effect<A>): Effect.Effect<A> => {
      const key = `${projectId}\0${sha}`;
      let lock = boardMainCheckLocks.get(key);
      if (lock === undefined) {
        if (boardMainCheckLocks.size >= 500) {
          const oldest = boardMainCheckLocks.keys().next();
          if (oldest.done !== true) boardMainCheckLocks.delete(oldest.value);
        }
        lock = Semaphore.makeUnsafe(1);
        boardMainCheckLocks.set(key, lock);
      }
      return Semaphore.withPermit(lock, effect);
    };

    /**
     * AFT-592: the project's e2e command on main at `sha`, in a fresh detached worktree with its
     * dependencies as a card worktree's (main's mirror, the project's worktree setup), in the
     * card's own test slot (its suite has ended), unsandboxed (only an unsandboxed suite is checked
     * this way). Its report goes with the tree. Anything that cannot be prepared: an error outcome.
     */
    const boardMainRun = (run: LiveRun, setup: TestSetup, sha: string, tests: ReadonlyArray<string>): Effect.Effect<SuiteOutcome> =>
      Effect.gen(function* () {
        const project = Option.getOrNull(yield* Projects.get(run.projectId).pipe(withDb));
        if (project === null) return { kind: "error", message: "the project is gone" } as SuiteOutcome;
        const git = yield* harnessGit(project.path).pipe(Effect.mapError(() => "git"));
        const folder = relative(setup.root, setup.worktree);
        // AFT-613: the trees of main checks running now are kept; any other one there is a leftover.
        liveMainTrees.add(run.id);
        return yield* Effect.acquireUseRelease(
          prepareMainTree(git, run.id, sha, liveMainTrees),
          (tree) =>
            Effect.gen(function* () {
              const modules = yield* syncWorktreeModules({
                root: project.path,
                worktree: tree,
                baseSha: sha,
                mainLock: (read) => Effect.runPromise(withGit(run.projectId, Effect.promise(read))),
              });
              const modulesFailure = modulesHarnessFailure(modules);
              if (modulesFailure !== null) return { kind: "error", message: modulesFailure.detail } as SuiteOutcome;
              const command = (yield* readTestSettings(run.projectId).pipe(
                withDb,
                Effect.map((s) => s.worktreeSetup),
                Effect.catch(() => Effect.succeed("")),
              )).trim();
              if (command !== "") {
                const failure = worktreeSetupHarnessFailure(yield* runWorktreeSetup({ worktree: tree, command, baseSha: sha }));
                if (failure !== null) return { kind: "error", message: failure.detail } as SuiteOutcome;
              }
              const cwd = folder === "" ? tree : join(tree, folder);
              // AFT-610: main's run gets the project's vars and secrets as the card's suite did
              // (without them an env-dependent test fails on main and would excuse the card's own
              // failure); its outcome is masked of them.
              const runEnv = yield* projectRunEnv(run.projectId);
              // AFT-605: a run the host slept through tells nothing about main.
              const asleepFrom = clockMark();
              const unmasked = yield* runSuite({
                cwd,
                command: setup.command,
                outputRel: `${SUITE_OUTPUT_DIR}/main-${run.id}`,
                reportDir: join(tree, SUITE_OUTPUT_DIR, KEPT_FALLBACK_DIR, `main-${run.id}`),
                timeoutMs: setup.timeoutMs,
                app: setup.app,
                sandbox: null,
                extraEnv: {
                  [E2E_PARALLEL_RUNS_ENV]: "1",
                  // A command that can narrow runs only the card's failed tests on main.
                  [E2E_RERUN_ENV]: JSON.stringify({ tests, sinceSha: null } satisfies RerunSpec),
                  ...(yield* quarantineEnv(run.projectId)),
                },
                projectEnv: runEnv.env,
                workers: run.workers,
                idleMs: watchdogLimits(run.projectId).suiteIdleMs,
              });
              const outcome = maskSecretsDeep(unmasked, runEnv.secretValues);
              return withHostSleep(outcome, sleptMs(asleepFrom, clockMark()));
            }),
          (tree) => removeMainTree(git, tree),
        ).pipe(Effect.ensuring(Effect.sync(() => liveMainTrees.delete(run.id))));
      }).pipe(
        Effect.catch(() => Effect.succeed<SuiteOutcome>({ kind: "error", message: "main's worktree could not be made" })),
        Effect.catchDefect(() => Effect.succeed<SuiteOutcome>({ kind: "error", message: "main's suite could not run" })),
      );

    /**
     * Harness 2026-12-13 / AFT-592: a failed suite's failures against main's baseline; when it
     * cannot tell (a project with its own e2e command: no adapter main check) and the suite ran
     * unsandboxed, after the board ran main's suite at the card's merge base (`judgeAgainstMain`).
     */
    const judgeFailedSuite = (
      run: LiveRun,
      setup: TestSetup,
      outcome: Extract<SuiteOutcome, { readonly kind: "failed" }>,
      unsandboxed: boolean,
    ) =>
      judgeAgainstMain(
        {
          judge: () => suiteBaseline(run, outcome),
          runOnMain: (sha, tests) =>
            log(`card run ${run.id}: main check at ${sha.slice(0, 7)}`).pipe(Effect.andThen(boardMainRun(run, setup, sha, tests))),
          record: (sha, results: ReadonlyArray<MainRunResult>) =>
            MainTestResults.record(run.projectId, results, { sha, source: "main-check", at: new Date(now()).toISOString() }).pipe(
              withDb,
              Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)),
            ),
          serialize: (sha, effect) => serializeBoardMainCheck(run.projectId, sha, effect),
          checked: (sha) => boardMainCheckedTests(run.projectId, sha),
          markChecked: (sha, tests) => markBoardMainChecked(run.projectId, sha, tests),
          note: (line) =>
            CardActivity.add(run.cardId, line).pipe(
              withDb,
              Effect.andThen(changed(run.projectId)),
              Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)),
            ),
        },
        { adapterChecked: outcome.mainCheck !== undefined, unsandboxed },
      );

    const commitBeforeDoneWithSnapshot = (
      cardId: string,
      title: string,
      path: string,
      baseSha: string,
    ): Effect.Effect<{
      readonly refusal: string | null;
      readonly after?: WorktreeFingerprint | null;
      readonly files?: ReadonlyArray<ChangedFile> | null;
    }> =>
      Effect.gen(function* () {
        const orNull = <A, E>(e: Effect.Effect<A, E>) =>
          e.pipe(
            Effect.map((a): A | null => a),
            Effect.catch(() => Effect.succeed(null)),
          );
        const uncommitted = yield* orNull(uncommittedPaths(path));
        const decision = doneCommitDecision({ uncommitted, title, cardId });
        if (decision.kind === "refuse") {
          yield* log(`card ${cardId} uncommitted work unread before done`);
          return { refusal: decision.message };
        }
        if (decision.kind === "none") return { refusal: null };
        const head = yield* orNull(commitWorktreeChanges(path, decision.message));
        if (head === null) {
          yield* log(`card ${cardId} commit before done failed`);
          return { refusal: COMMIT_BEFORE_DONE_COPY };
        }
        yield* log(`card ${cardId} work committed before done`);
        yield* CardActivity.add(cardId, committedBeforeDoneLine(head)).pipe(withDb);
        const [after, files] = yield* Effect.all(
          [orNull(worktreeFingerprint(path)), orNull(changedFiles(path, baseSha))],
          { concurrency: 2 },
        );
        const approval = yield* CardRuns.approvalFor(cardId).pipe(withDb);
        const next = approvalAfterCommit({ approval, after, files });
        if (approval !== null && next !== null) yield* CardRuns.replaceApproval(cardId, approval, next).pipe(withDb);
        return { refusal: null, after, files };
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed({ refusal: COMMIT_BEFORE_DONE_COPY }),
        ),
      );

    const commitBeforeDone = (cardId: string, title: string, path: string, baseSha: string): Effect.Effect<string | null> =>
      commitBeforeDoneWithSnapshot(cardId, title, path, baseSha).pipe(Effect.map((r) => r.refusal));

    /**
     * C0 §3/§4: the finding that sends a settling suite's card to Code Review
     * (`suiteProductFinding`), or null. Reads the card's saved approval and its changes since the
     * base again; run outside the project lock and any transaction. An agent's run with no saved
     * approval, an owner's whose test turn changed product code (against `setup.atStart`), a change
     * list that cannot be read, or an approval read that fails, all fail closed.
     */
    const suiteProductCheck = (run: LiveRun, setup: TestSetup): Effect.Effect<string | null> =>
      Effect.gen(function* () {
        const approval = yield* CardRuns.approvalFor(run.cardId).pipe(withDb);
        const files = yield* readChangedFiles(setup);
        return suiteProductFinding({ approval, files, byAgent: run.byAgent !== null, atStart: setup.atStart ?? null });
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(PRODUCT_CHANGES_UNREAD_COPY),
        ),
      );

    /**
     * Owner 2026-12-08: a suite's plan asks for its slot. An affected-tests run goes at once (it holds
     * its test slot); a whole-suite run takes the whole-suite slot when it is free and nobody waits
     * before it, else gives its test slot back and waits (its card says "Waiting for the whole-suite
     * slot (1 running)") until `grantWholeSuite` lets it go. The grant's workers come from the
     * machine's parallelism and the suites running now (`suiteWorkers`: fewer beside a whole-suite
     * run), its time limit from the project's measured whole-suite runs (their `runMs`), the
     * selection's size and the workers, with the main check's reserve (`suiteBudgetMs`); the limit
     * starts at the go, so queue time never counts. The run joins the whole-suite queue at once, in
     * the order the plans asked; the history is read at its go (review of 2026-12-10: read first,
     * two runs joined in the order their reads finished).
     */
    const requestSuiteSlot = (run: SuiteHolder, plan: SuitePlan, baseMs: number, queued: () => void = () => undefined): Promise<SuiteGrant> =>
      grantSuiteSlot(run, plan, baseMs, queued, () =>
        Effect.runPromise(
          CardRuns.wholeSuiteReports(run.projectId, SUITE_HISTORY_RUNS * 2).pipe(
            withDb,
            Effect.map((reports) => reports.flatMap((r) => suiteRunSampleOf(r) ?? [])),
            // No history readable: as with too few runs.
            Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<SuiteRunSample>)),
          ),
        ),
      );

    const grantSuiteSlot = (
      run: SuiteHolder,
      plan: SuitePlan,
      baseMs: number,
      /** Harness 2026-12-13: told when the run waits for the whole-suite slot (its limit stops until the go). */
      queued: () => void,
      readHistory: () => Promise<ReadonlyArray<SuiteRunSample>>,
    ): Promise<SuiteGrant> =>
      new Promise<SuiteGrant>((resolve, reject) => {
        const go = () => {
          let othersWorkers = 0;
          for (const r of runs.values()) {
            if (r !== run && r.kind === "test" && r.phase === "suite" && activeTests.has(r)) othersWorkers += r.workers ?? 0;
          }
          for (const h of mainSuites.values()) if (h !== run && activeTests.has(h)) othersWorkers += h.workers ?? 0;
          const workers = suiteWorkers({
            cpus: availableParallelism(),
            othersWorkers,
            // Follow-ups G: a waiting whole-suite run counts for an affected run (its workers are
            // fixed at its go, and the waiting run goes beside it).
            wholeSuiteLive: (wholeSuite.running > 0 && !wholeSuite.holds(run)) || (!plan.wholeSuite && wholeSuite.queued > 0),
            whole: plan.wholeSuite,
          });
          run.workers = workers;
          // Follow-ups G: only a run that holds the slot reports it (a run being stopped goes
          // without it). Read at the go, before the history is.
          const slot = plan.wholeSuite && wholeSuite.holds(run) ? "whole-suite" : "test";
          // `grantBudget` never fails on the history (a bad read or shape counts as none), so the
          // grant settles; a throw with no history at all rejects, as before the history moved here.
          grantBudget(readHistory, {
            baseMs,
            workers,
            wholeSuite: plan.wholeSuite,
            tests: plan.tests,
            suiteTests: plan.suiteTests,
            reserveMs: plan.reserveMs,
          }).then(({ timeoutMs, unmeasured }) => {
            // Review of 2026-12-10: say why a whole-suite run may hold its slot this long (a hung
            // suite holds it up to the ceiling while nothing is measured yet).
            if (unmeasured) {
              Effect.runFork(
                log(`suite run ${run.id} gets the ${Math.round(timeoutMs / 60_000)} min ceiling: fewer than ${SUITE_HISTORY_MIN_RUNS} measured whole-suite runs`),
              );
            }
            resolve({ slot, workers, timeoutMs: cappedTimeoutMs(run, timeoutMs, Date.now()) });
          }, reject);
        };
        // A run no longer live is being stopped (its suite fiber interrupted): it goes, never hangs.
        const alive = runs.get(run.id) === run || mainSuites.get(run.id) === run;
        // Harness 2026-12-15: the red main's card's run (its Test run or its pre-review run) goes
        // first in the whole-suite slot's line too.
        const live = runs.get(run.id);
        const redFirst =
          (live !== undefined && live.kind === "test" && mainRedOf(live) === "first") || mainSuites.get(run.id)?.mainRed === true;
        if (!alive || !plan.wholeSuite || wholeSuite.request(run, redFirst)) return go();
        run.wholeWait = go;
        // The queue wait's own limit is in force now, not the cap (review of AFT-524).
        run.limitCapped = false;
        queued();
        releaseSlot(run);
        Effect.runFork(log(`suite run ${run.id} waits for the whole-suite slot`).pipe(Effect.andThen(changed(run.projectId)), Effect.andThen(promote)));
      });

    /**
     * Review of AFT-628 (finding 4): a card's run a runner handed back (it gave this Mac's test slot
     * up as it left) takes one again before its suite runs here, waiting while every slot is held
     * (the board's leaked-slot sweep runs meanwhile), never running over the cap. Its card says it
     * waits. Interruptible: a move out of Test or a Stop ends the wait with the run.
     */
    const waitLocalSlot = (run: LiveRun): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (activeTests.has(run)) return;
        if (!dispatchHeld && activeTests.take(run)) {
          slotEvent("grant", run);
          return;
        }
        yield* CardActivity.add(run.cardId, RUNNER_FALLBACK_WAIT_LINE).pipe(withDb, Effect.ignore, Effect.andThen(changed(run.projectId)));
        yield* log(`card run ${run.id} waits for a test slot here (runner fallback)`);
        while (dispatchHeld || !activeTests.take(run)) {
          yield* Effect.sleep(Duration.millis(RUNNER_FALLBACK_POLL_MS));
          sweepLeakedSlots();
        }
        slotEvent("grant", run);
        yield* changed(run.projectId);
      });

    /**
     * The suite phase of a test run whose agent turn completed: runs the suite (no agent slot)
     * and writes the outcome. Forked into the engine's fiber set; interrupting it (a move out of
     * Test, Stop, the app quitting) kills the suite's process tree.
     */
    const forkSuite = (run: LiveRun) =>
      Effect.gen(function* () {
        const setup = run.test;
        if (setup === null) return;
        // The fiber is registered before its body runs, so its own `ensuring` always removes it.
        const registered = yield* Deferred.make<void>();
        // Final review A-M2: set once this run's end write is under way. Until then the suite's
        // report folder is nobody's: an abandoned or moved-out run's folder is deleted below
        // (K-R10's pruning only sees reports that were stored).
        let handedOver = false;
        const fiber = yield* FiberSet.run(
          starts,
          Effect.gen(function* () {
            yield* Deferred.await(registered);
            // C0 §4: what the test turn changed since the card's approval, read when the turn has
            // ended and before the suite runs: the suite's own output (a dev server's cache,
            // reports) is not the turn's change. Git and the approval read run here, outside the
            // project lock and the end transaction; the result is passed into the end write.
            const productFinding = yield* suiteProductCheck(run, setup);
            if (productFinding !== null) yield* log(`card run ${run.id} needs review before done`);
            // Ruling K-R13: the suite runs under the test-writing turn's own sandbox policy (null:
            // that turn ran unsandboxed). Unknown (never expected: the turn just ended on this
            // thread) runs nothing: a sandboxed card must never get an unsandboxed suite, unless
            // the owner let this project's suite run outside the sandbox (an Electron app's
            // cannot run in a seatbelt): then only the suite leaves it, never the agent's turn.
            const policy = suiteSandboxPolicy(setup.unsandboxed, () =>
              run.threadId === null || run.turnId === null ? undefined : chat.turnSandbox(run.threadId, run.turnId),
            );
            /** The suites running as this one starts, itself included (see `extraEnv` below). */
            const parallelSuites = Math.max(1, suitesRunning(run));
            // Harness 2026-12-13: the catch-up's re-run of the failed tests, taken by this run only.
            const rerun = pendingRerun.get(run.id);
            pendingRerun.delete(run.id);
            // Harness 2026-12-15: a "Flaky: …" fix card's own test, repeated alone.
            const flakyRepeat = yield* flakyRepeatOf(run.projectId, run.cardId);
            // Its share until its plan's grant says otherwise (a suite that writes no plan keeps it).
            run.workers = policy === null ? suiteWorkersFor(parallelSuites) : LONE_RUN_WORKERS;
            // AFT-605: both clocks before the suite, to see whether the host slept through it.
            const asleepFrom = clockMark();
            // AFT-610: the project's vars and secrets for the suite; its outcome is masked of them.
            const runEnv = yield* projectRunEnv(run.projectId);
            const suiteSpec: SuiteSpec | null =
              policy === undefined
                ? null
                : {
              cwd: setup.worktree,
              command: setup.command,
              outputRel: `${SUITE_OUTPUT_DIR}/${run.id}`,
              reportDir:
                reportsRoot === null ? join(setup.worktree, SUITE_OUTPUT_DIR, KEPT_FALLBACK_DIR, run.id) : join(reportsRoot, run.id),
              // Fewer workers when it shares the machine, so a longer timeout; only a suite told its
              // share (unsandboxed: `extraEnv` below) takes fewer (`suiteTimeoutOf`).
              timeoutMs: suiteTimeoutOf(setup.timeoutMs, parallelSuites, policy === null),
              app: setup.app,
              sandbox: policy === null ? null : { policy, doctorCommand: yield* doctorCommand(setup.worktree) },
              // The suite takes its share of the machine: the suites running as it starts, itself
              // included (`suiteFibers`; a run still writing its tests starts no app, so it does
              // not count) (`E2E_PARALLEL_RUNS_ENV`). Read once: a suite already running keeps its
              // workers when others start (at most 4 + 2 + 1 apps with three), and a lone run
              // keeps every worker.
              extraEnv: {
                [E2E_PARALLEL_RUNS_ENV]: String(parallelSuites),
                // Harness 2026-12-13: a catch-up re-runs only the failed tests (scripts/board-e2e).
                ...(rerun === undefined ? {} : { [E2E_RERUN_ENV]: JSON.stringify(rerun) }),
                // Automatic quarantine (2026-12-13): the board's quarantine list.
                ...(yield* quarantineEnv(run.projectId, run.cardId)),
              },
              // AFT-610: the project's vars and secrets (a sandboxed suite gets them too).
              projectEnv: runEnv.env,
              // Owner 2026-12-09: the approving review's extra specs and repeat count.
              testInstructions: setup.testInstructions,
              // Harness 2026-12-15: a flaky test's card repeats that test alone, not the selection.
              ...(flakyRepeat === undefined ? {} : { repeatTests: flakyRepeat }),
              // Harness 2026-12-13: a runner silent (no output, no CPU use) this long is hung.
              idleMs: watchdogLimits(run.projectId).suiteIdleMs,
              ...(policy === null
                ? {
                    workers: run.workers,
                    plan: (plan: SuitePlan, queued: () => void) => {
                      // 2026-12-13: the card says why its run takes the whole-suite slot (which
                      // changed file), so a long wait for it is never a mystery.
                      const line = wholeSuitePlanLine(plan);
                      if (line !== null)
                        Effect.runFork(
                          CardActivity.add(run.cardId, line).pipe(
                            withDb,
                            Effect.andThen(changed(run.projectId)),
                            Effect.catchCause(() => Effect.void),
                          ),
                        );
                      return requestSuiteSlot(run, plan, setup.timeoutMs, queued);
                    },
                  }
                : {}),
            };
            // AFT-628: the project's Test placement may send the suite to a runner machine (its
            // own slots run it: this Mac's test slot goes back as it leaves), else it runs here.
            const suiteUnmasked: SuiteOutcome =
              suiteSpec === null
                ? { kind: "error", message: SUITE_SANDBOX_UNKNOWN_COPY }
                : ((yield* placedSuite({
                    runId: run.id,
                    cardId: run.cardId,
                    projectId: run.projectId,
                    root: setup.root,
                    baseSha: setup.baseSha,
                    byChange: run.cardId !== null,
                    spec: suiteSpec,
                    before: () => {
                      releaseTest(run);
                      Effect.runFork(changed(run.projectId).pipe(Effect.andThen(promote)));
                    },
                  })) ?? (yield* waitLocalSlot(run).pipe(Effect.andThen(runSuite(suiteSpec)))));
            // AFT-610: no secret value in what reaches the card's note, the board or a fix agent.
            const suiteRan = maskSecretsDeep(suiteUnmasked, runEnv.secretValues);
            // AFT-615: nor in the text the suite left on disk (error-context.md, records, the kept
            // report), which a fix agent is pointed at.
            if (suiteSpec !== null) {
              yield* maskSecretFiles([join(suiteSpec.cwd, suiteSpec.outputRel), suiteSpec.reportDir], runEnv.secretValues);
            }
            // AFT-605: a suite that did not pass while the host slept is the harness's, not the card's.
            const suiteOutcome = withHostSleep(suiteRan, sleptMs(asleepFrom, clockMark()));
            if (suiteOutcome !== suiteRan) yield* log(`card run ${run.id} host slept during the suite`);
            // C0 §3: a passed suite puts the card in Done only through the diff gates, read here
            // (git, outside the project lock) and passed in. Unread: the run errors (fail closed).
            // Harness 2026-12-13: a failed suite's failures against main's baseline: every one red on
            // main is a pass (listed, not counted); the verdicts decide catch-up or fix below.
            if (suiteOutcome.kind === "passed") yield* recordMainCheck(run.projectId, suiteOutcome.mainCheck);
            // AFT-592: a project whose own e2e command gives no main check gets one from the board.
            const baseline = suiteOutcome.kind === "failed" ? yield* judgeFailedSuite(run, setup, suiteOutcome, policy === null) : null;
            const judged = baseline === null ? suiteOutcome : outcomeWithBaseline(suiteOutcome, baseline.verdicts);
            const checked = judged.kind === "passed" ? yield* suiteGate(run) : null;
            // 2026-12-10: a build that could not find a package main has (or the card declares)
            // is the worktree's missing install: the harness's, never a round.
            const missingDeps =
              suiteOutcome.kind === "error" && suiteOutcome.tail !== undefined
                ? yield* suiteMissingDeps(run.projectId, setup.worktree, suiteOutcome.tail)
                : null;
            const outcome: SuiteOutcome =
              checked !== null && "unread" in checked
                ? { kind: "error", message: checked.unread }
                : markMissingDeps(judged, missingDeps);
            const gate = checked !== null && "gate" in checked ? checked.gate : null;
            // C0 §4: a pass headed for Done commits the card's uncommitted work first (git, here,
            // outside the project lock); a commit that cannot be made refuses Done.
            const headedDone =
              outcome.kind === "passed" &&
              suiteSettleColumn({ outcome: "passed", gateStop: gate !== null && gate.kind !== "clean", productFinding }) === "done";
            const placed = headedDone ? Option.getOrNull(yield* Cards.get(run.cardId).pipe(withDb)) : null;
            const doneCommit =
              placed !== null && placed.column === "test"
                ? { refusal: yield* commitBeforeDone(run.cardId, placed.title, setup.root, setup.baseSha) }
                : null;
            // 2026-12-12: a failed suite on a branch that lacks main's newest commit catches up
            // with main and tests again (no round): main's commit it lacks (git, outside the lock).
            const behind = outcome.kind === "failed" ? yield* suiteBehindMain(run) : null;
            yield* withProject(
              run.projectId,
              Effect.suspend(() => {
                if (runs.get(run.id) !== run || run.phase !== "suite") return Effect.void;
                handedOver = true;
                let step: PipelineStep | null = null;
                const write = testEndWrite(run, outcome, gate, productFinding, false, (s) => {
                  step = s;
                }, doneCommit, behind, baseline);
                // Pipeline: the fix the failure asked for starts once the run is forgotten, under
                // this same lock, so no owner move can slip in between.
                return settle(run, write, testEndWrite(run, outcome, gate, productFinding, true, undefined, doneCommit, behind, baseline)).pipe(
                  Effect.andThen(Effect.suspend(() => startStep(run, step as PipelineStep | null))),
                );
              }),
            );
            // Harness 2026-12-14: red on main on two or more cards → one "main is red" card. Only
            // now (review 2026-12-14), after this run's own report is stored: a card whose run
            // ends at the same time then finds this one, whichever reads second. In the engine's
            // scope: a shutdown interrupts it with the rest.
            if (suiteOutcome.kind === "failed" || suiteOutcome.kind === "passed")
              yield* Effect.forkIn(reportRedOnCards(run, redOnMainFailures(suiteOutcome, baseline?.verdicts ?? [])), scope);
            yield* changed(run.projectId);
            yield* promote;
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} suite failed internally`),
            ),
            // The tree is dead here (runSuite returns only then): the project's test slot, and the
            // removal guard (`suiteRunningOf`), are released now, not when the run was forgotten.
            Effect.ensuring(
              Effect.sync(() => {
                suiteFibers.delete(run.id);
                releaseTest(run);
              }).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    handedOver || reportsRoot === null ? Effect.void : deleteKeptReports(reportsRoot, [run.id]),
                  ),
                ),
                Effect.andThen(changed(run.projectId)),
                Effect.andThen(Effect.forkIn(promote, scope)),
              ),
            ),
          ),
        );
        suiteFibers.set(run.id, { fiber, cardId: run.cardId });
        yield* Deferred.succeed(registered, undefined);
      });

    /**
     * C0 §3: a diff gate's stop, inside the caller's transaction (the gates were read before it,
     * outside the project lock). A rule file: the card stops in Review with `rule-file`, for the
     * owner. A secret: the card goes to In progress with `secret-found` and, while the pipeline is
     * on, a round is left and `mayStart` (never a background retry), the secret's fix step, which
     * the caller starts after `settle`.
     */
    const gateStopWrite = (card: CardRow, outcome: GateStopOutcome, mayStart: boolean) =>
      Effect.gen(function* () {
        const { autoPipeline, autoRounds } = cfg(card.projectId);
        const stop = gateStop({ outcome, autoPipeline, mayStart, usedRounds: card.autoRounds, limit: autoRounds });
        yield* applyGateStop(card, stop);
        for (const line of stop.activity) yield* CardActivity.add(card.id, line);
        const step: PipelineStep | null = secretFixStep(stop, outcome, autoRounds);
        return step;
      });

    /**
     * A `GateStop`'s card writes (column, attention, a secret fix's round), inside the caller's
     * transaction or lock. Its activity lines are the caller's to add (a move adds them after its
     * own "moved" line).
     */
    const applyGateStop = (card: CardRow, stop: GateStop) =>
      Effect.gen(function* () {
        if (card.column !== stop.column) yield* placeCard(card, stop.column, 0);
        if (stop.harness !== undefined) {
          // The harness's (a gate on generated output): its attention and streak, never a round.
          const out = yield* harnessFailureWrite(card, stop.harness);
          if (out.harnessCardId !== null) yield* Effect.suspend(() => requestDispatch());
          return;
        }
        yield* Cards.setAttention(card.id, stop.attention, stop.message);
        if (stop.fixRound !== null) yield* Cards.setAutoRounds(card.id, stop.fixRound);
      });

    /**
     * C0 §3: a review run whose card failed the diff gates on its way into Review. Its run ends
     * (`failed`, the gate's message) before any review turn, and the card is stopped
     * (`gateStopWrite`) while it is still in Review; a secret's fix starts after `settle`.
     */
    const stopAtGate = (run: LiveRun, outcome: GateStopOutcome) =>
      withProject(
        run.projectId,
        Effect.gen(function* () {
          if (!stillStarting(run)) return;
          const { autoPipeline, autoRounds } = cfg(run.projectId);
          let step: PipelineStep | null = null;
          yield* settle(
            run,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              step = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const ok = yield* CardRuns.setState(run.id, ["pending", "queued"], "failed", {
                      error: outcome.message,
                      failureClass: NOT_RETRIED,
                      endedAt: now(),
                      ...(run.turnId === null ? { startedAt: null } : {}),
                    });
                    if (!ok) return null;
                    yield* logRun(run.id, `gate:${gateLogKind(outcome)}`);
                    const current = yield* Cards.get(run.cardId);
                    if (Option.isNone(current)) return null;
                    const card = current.value;
                    const stop = reviewStartGateStop({
                      column: card.column,
                      outcome,
                      autoPipeline,
                      usedRounds: card.autoRounds,
                      limit: autoRounds,
                    });
                    if (stop === null) return null;
                    yield* applyGateStop(card, stop);
                    for (const line of stop.activity) yield* CardActivity.add(card.id, line);
                    return secretFixStep(stop, outcome, autoRounds);
                  }),
                )
                .pipe(Effect.orDie);
            }).pipe(withDb),
          );
          yield* startStep(run, step as PipelineStep | null);
        }),
      ).pipe(Effect.andThen(changed(run.projectId)), Effect.andThen(promote));

    /**
     * Review convergence (same content, same review): a pipeline review whose card's content is
     * exactly what the last `changes` verdict saw. No review turn runs: the run ends `completed`
     * carrying that verdict and fingerprint (so it stays the card's last verdict), and the card
     * goes back to its fix run with the findings like after a `changes` verdict: a round counted,
     * or `rounds-exhausted` when none is left (so unchanged content can never loop). Only while the
     * card is still in Review and the pipeline is on.
     */
    const reuseChangesVerdict = (
      run: LiveRun,
      report: ReviewReport,
      fingerprint: WorktreeFingerprint,
      reviewThreadId: string | null,
    ) =>
      withProject(
        run.projectId,
        Effect.gen(function* () {
          if (!stillStarting(run)) return;
          const { autoPipeline, autoRounds } = cfg(run.projectId);
          let step: PipelineStep | null = null;
          yield* settle(
            run,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              step = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const next = yield* unchangedReviewWrite(
                      { id: run.id, cardId: run.cardId, started: run.turnId !== null },
                      report,
                      fingerprint,
                      { autoPipeline, autoRounds, endedAt: now(), threadId: reviewThreadId },
                    );
                    yield* logRun(run.id, next === null ? "review:unchanged" : `review:unchanged:fix:${next.round}`);
                    if (next === null) return null;
                    const fix: PipelineStep = {
                      kind: "fix",
                      source: { cause: "review", report: next.report },
                      round: next.round,
                      limit: autoRounds,
                    };
                    return fix;
                  }),
                )
                .pipe(Effect.orDie);
            }).pipe(withDb),
          );
          yield* startStep(run, step as PipelineStep | null);
        }),
      ).pipe(Effect.andThen(changed(run.projectId)), Effect.andThen(promote));

    /**
     * A suite's outcome, in one transaction. Pass: `completed`, the card to Done. Fail: `failed`
     * ("Tests failed"), the card back to In progress with `tests-failed` (no run starts). Error:
     * `failed` with the reason, the card stays in Test with `test-error`. The report is stored with
     * the run. The card is touched only while it is still in Test (a background retry never moves
     * a card the owner moved since).
     *
     * Pipeline (on, and not a background retry): a failure counts a round and asks for a fix run
     * (`onStep`, once the transaction committed; the caller starts it after `settle`), or, with no
     * round left, leaves the card in In progress with `rounds-exhausted` and no run (decision 5).
     */
    const testEndWrite = (
      run: LiveRun,
      outcome: SuiteOutcome,
      /** C0 §3: the diff gates' result for a passed suite (null: none read, i.e. not passed). */
      gate: GateOutcome | null,
      /** C0 §3/§4: why the card needs Code Review before Done (`suiteProductCheck`), or null. */
      productFinding: string | null,
      retry: boolean,
      onStep: (step: PipelineStep) => void = () => undefined,
      /**
       * C0 §4: the commit before Done (`commitBeforeDone`), run outside the lock for a pass headed
       * for Done: its refusal, or null when the worktree is committed. Null: none ran, so a pass
       * never places the card in Done (fail closed).
       */
      doneCommit: { readonly refusal: string | null } | null = null,
      /** 2026-12-12: main's commit the card's branch lacked when the suite failed (`suiteBehindMain`), or null. */
      behind: { readonly main: string; readonly mainSha: string } | null = null,
      /** Harness 2026-12-13: the failures against main's baseline (`suiteBaseline`), or null (none read). */
      baseline: { readonly verdicts: ReadonlyArray<FailureVerdict>; readonly mergeBase: string | null } | null = null,
    ) =>
      Effect.gen(function* () {
        const { autoPipeline, autoRounds, updateFromMain } = cfg(run.projectId);
        const sql = yield* SqlClient.SqlClient;
        // Harness 2026-12-15: a passed Test run of the red main's card reads its change (outside the
        // transaction): a tests-only fix records its bug proof from this run.
        const redChange =
          outcome.kind === "passed" && run.test !== null && mainRedOf(run) === "first"
            ? yield* changedFiles(run.test.root, run.test.baseSha).pipe(
                Effect.map((files): ReadonlyArray<string> | null => files.map((f) => f.path)),
                // Follow-up 2026-12-16: a failed read is tried once more before the proof is lost.
                Effect.retry({ times: 1 }),
                Effect.catchCause(() => Effect.succeed(null)),
              )
            : null;
        const decided: { step: PipelineStep | null; done: boolean; flakyCard: string | null } = {
          step: null,
          done: false,
          flakyCard: null,
        };
        const stored = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              decided.step = null;
              decided.done = false;
              decided.flakyCard = null;
              const endedAt = now();
              const error = outcome.kind === "passed" ? null : outcome.kind === "failed" ? TESTS_FAILED_COPY : outcome.message;
              const ok = yield* CardRuns.setState(run.id, "running", outcome.kind === "passed" ? "completed" : "failed", {
                endedAt,
                ...(error === null ? {} : { error, failureClass: NOT_RETRIED }),
              });
              if (!ok) return false;
              if (outcome.kind !== "error") yield* CardRuns.setTestReport(run.id, outcome.report);
              const current = yield* Cards.get(run.cardId);
              // Owner 2026-12-09: the run's flaky tests (passed on their retry) go into the flaky
              // ledger, whatever the outcome; enough of them open the "Flaky tests" Todo card.
              decided.flakyCard =
                outcome.kind !== "error" && Option.isSome(current)
                  ? yield* flakyLedgerWrite(current.value, run.id, outcome.report, new Date(), outcome.flakyAll)
                  : null;
              const card =
                Option.isSome(current) && current.value.column === "test" && (!retry || liveRunOf(run.cardId) === undefined)
                  ? current.value
                  : null;
              const gateStop = gate !== null && gate.kind !== "clean" ? gate : null;
              const depsFailure = suiteHarnessFailure(outcome);
              // Harness 2026-12-13: the board stopped the runner (time limit, or hung).
              const stop = suiteStopOf(outcome);
              const stopMessage = outcome.kind === "incomplete" || outcome.kind === "error" ? outcome.message : "";
              const to =
                card === null ? null : suiteSettleColumn({ outcome: outcome.kind, gateStop: gateStop !== null, productFinding });
              // Harness 2026-12-13: each failure red on main is named, with main's sha, whatever
              // the card's outcome (it never blocks: the report lists it as pre-existing on main).
              let failedStep: FailedSuiteStep | null = null;
              const verdictsOf = (report: TestReport): ReadonlyArray<FailureVerdict> =>
                baseline?.verdicts ??
                report.failures.map((f) => failureVerdict(f.name, undefined, NO_BRANCH_INFO));
              if (card !== null && !retry) {
                const red = (baseline?.verdicts ?? []).filter((v) => v.kind === "red-on-main");
                for (const v of red.slice(0, BASELINE_LINES_MAX)) {
                  if (v.kind === "red-on-main") yield* CardActivity.add(card.id, redOnMainLine(v.name, v.mainSha));
                }
                if (red.length > 0) yield* logRun(run.id, `baseline:red-on-main:${red.length}`);
              }
              if (card !== null && to === "gate" && gateStop !== null) {
                // C0 §3: passed, but a rule file or a secret: never Done (a background retry
                // never starts the secret's fix).
                const step = yield* gateStopWrite(card, gateStop, !retry);
                if (step !== null) decided.step = step;
                yield* logRun(run.id, `gate:${gateLogKind(gateStop)}`);
              } else if (card !== null && to === "review") {
                // C0 §3/§4: unreviewed product code (changed after the approval, or no approval at
                // all): to Code Review with the finding, whatever the suite said. No fix run starts.
                // Harness 2026-12-13: with the pipeline on, its review run is requested now (the
                // step, once the run is forgotten), so the card goes on by itself; the review's
                // start clears the attention, so the finding is kept in the activity too. Else the
                // card waits with `review-error` (Retry review starts the review).
                // Follow-up 2026-12-14: only a few such bounces in a row start the review by
                // themselves (counted before this one's line); then the card stops on review-error.
                const bounces = productChangeBounces(
                  yield* CardActivity.list(card.id, PRODUCT_CHANGE_ACTIVITY_SCAN),
                  yield* CardRuns.listForCard(card.id, PRODUCT_CHANGE_RUN_SCAN),
                );
                yield* placeCard(card, "review", 0);
                yield* Cards.setAttention(card.id, "review-error", productFinding);
                yield* CardActivity.add(card.id, PRODUCT_CHANGED_LINE);
                if (productChangedReviewStarts({ autoPipeline, cardThreadId: card.threadId, retry, bounces })) {
                  yield* CardActivity.add(card.id, productFinding!);
                  decided.step = { kind: "review" };
                } else if (!retry && bounces >= PRODUCT_CHANGE_BOUNCES_MAX && reviewWouldStart({ autoPipeline, cardThreadId: card.threadId })) {
                  yield* CardActivity.add(card.id, PRODUCT_CHANGE_BOUNCES_LINE);
                }
                yield* logRun(run.id, "needs-review");
              } else if (card !== null) {
                const commitRefusal = doneCommit === null ? COMMIT_BEFORE_DONE_COPY : doneCommit.refusal;
                if (outcome.kind === "passed" && commitRefusal !== null) {
                  // C0 §4: Done means committed. The work could not be committed: back to In
                  // progress for the agent (or the owner) to commit it. No fix run starts.
                  yield* placeCard(card, "in_progress", 0);
                  yield* Cards.setAttention(card.id, "failed", commitRefusal);
                  yield* CardActivity.add(card.id, COMMIT_BEFORE_DONE_LINE);
                  yield* logRun(run.id, "commit-refused");
                } else if (outcome.kind === "passed") {
                  // Harness 2026-12-15: a red main's tests-only fix: this pass is its bug proof.
                  let proofWritten = false;
                  if (
                    testStageProofApplies({
                      type: card.cardType,
                      proof: parseStoredBugProof(card.bugProof),
                      mainRedCard: true,
                      light: effectiveRisk(cardRiskOfRow(card)) === "light",
                      changedPaths: redChange,
                    }) &&
                    redChange !== null
                  ) {
                    const proof = testStageBugProof({
                      changedPaths: redChange,
                      description: card.description,
                      runId: run.id,
                      passed: outcome.report.passed,
                      nowIso: now(),
                    });
                    if (proof !== null) {
                      yield* Cards.setBugProof(card.id, JSON.stringify(proof));
                      yield* CardActivity.add(card.id, bugTestLine(proof));
                      proofWritten = true;
                    }
                  }
                  // Follow-up 2026-12-16: a bug going on with no proof (approved on the shortcut, but
                  // its change was unread here or the card is no longer the red main's) is said so.
                  if (
                    !retry &&
                    bugProofMissingAtDone({
                      type: card.cardType,
                      proof: parseStoredBugProof(card.bugProof),
                      written: proofWritten,
                    })
                  ) {
                    yield* CardActivity.add(card.id, BUG_PROOF_MISSING_AT_DONE_LINE);
                    yield* logRun(run.id, "bug-proof:missing");
                  }
                  // 2026-12-07: Done goes through Merge (the queue) when the project uses it.
                  // Risk policy: a strict change the policy holds waits in Merge for the owner.
                  const hold = strictHeldForOwner(card);
                  const into = yield* placeHeadedDone(card, "pipeline", mergeHooks !== null, hold);
                  if (hold && into === "merge") yield* CardActivity.add(card.id, STRICT_OWNER_HOLD_LINE);
                  decided.done = true;
                  if (card.attention !== null) yield* Cards.setAttention(card.id, null, null);
                } else if (
                  outcome.kind === "failed" &&
                  (failedStep = failedSuiteStep({
                    verdicts: verdictsOf(outcome.report),
                    omitted: outcome.report.failuresOmitted ?? 0,
                    catchUp:
                      !retry &&
                      testCatchUpStep({
                        autoPipeline,
                        updateFromMain,
                        behind,
                        tried: behind !== null && (yield* CardActivity.hasLine(card.id, testCatchUpLine(behind.main, behind.mainSha))),
                        tries: behind !== null ? testCatchUpTries(yield* CardActivity.list(card.id, STEWARD_LINES_READ)) : 0,
                      }),
                    main: behind?.main ?? "main",
                    mergeBase: baseline?.mergeBase ?? null,
                  })).kind === "retest"
                ) {
                  // 2026-12-12: failed on an old main: the card stays in Test and is tested again
                  // on main as it is now (the next run's update merges it). No round.
                  // Harness 2026-12-13: only when no failure is the card's own (it passes on main),
                  // and only the failed tests (and the specs main's new commits affect) run again.
                  if (card.attention !== null) yield* Cards.setAttention(card.id, null, null);
                  yield* CardActivity.add(card.id, testCatchUpLine(behind!.main, behind!.mainSha));
                  for (const line of failedStep.lines) yield* CardActivity.add(card.id, line);
                  yield* logRun(run.id, "catch-up:retest");
                  decided.step =
                    failedStep.kind === "retest" && failedStep.rerun !== null ? { kind: "retest", rerun: failedStep.rerun } : { kind: "retest" };
                } else if (outcome.kind === "failed") {
                  // Harness 2026-12-13: a failure that passes on main is the card's own: a fix round
                  // now, never an "old main" retest (the lines name the test and main's sha).
                  if (!retry && failedStep !== null) for (const line of failedStep.lines) yield* CardActivity.add(card.id, line);
                  if (failedStep !== null && failedStep.lines.length > 0) yield* logRun(run.id, "baseline:own-failure");
                  yield* placeCard(card, "in_progress", 0);
                  // Pipeline (not a background retry, which never starts a run): a fix run starts
                  // with the report while a round is left; else `rounds-exhausted` and no run.
                  const next = autoPipeline && !retry ? yield* nextRoundFor(card, autoRounds) : null;
                  if (next === null) {
                    yield* Cards.setAttention(card.id, "tests-failed", TESTS_FAILED_COPY);
                  } else if (next.kind === "exhausted") {
                    yield* Cards.setAttention(card.id, "rounds-exhausted", ROUNDS_EXHAUSTED_COPY);
                    yield* CardActivity.add(card.id, roundsExhaustedLine());
                    yield* logRun(run.id, "rounds-exhausted");
                  } else {
                    if (card.attention !== null) yield* Cards.setAttention(card.id, null, null);
                    yield* Cards.setAutoRounds(card.id, next.round);
                    decided.step = {
                      kind: "fix",
                      source: { cause: "test", report: outcome.report },
                      round: next.round,
                      limit: autoRounds,
                    };
                  }
                } else if (stop === "host-sleep") {
                  // AFT-605: the host slept during the run (its tests timed out on wake): the
                  // harness's, never a round, never "Tests failed". The card stays in Test and is
                  // tested again by itself; a second in a row stops it for the owner, as a hang.
                  const out = yield* harnessFailureWrite(card, {
                    origin: "harness",
                    where: SUITE_HARNESS_WHERE,
                    reason: "host-sleep",
                    detail: stopMessage,
                    retried: !retry,
                  });
                  if (out.harnessCardId !== null) yield* Effect.suspend(() => requestDispatch());
                  if (!out.stopped && !retry) {
                    yield* logRun(run.id, "host-sleep:retest");
                    decided.step = { kind: "retest" };
                  }
                } else if (stop === "hung") {
                  // Harness 2026-12-13: the runner hung and was stopped with every process it
                  // started (a partial report kept): the harness's, never a round. The card stays
                  // in Test and is tested once more by itself; a second hang in a row stops it with
                  // its "Harness: …" card (`HARNESS_REPEAT_LIMIT`), for the owner.
                  const out = yield* harnessFailureWrite(card, {
                    origin: "harness",
                    where: SUITE_HARNESS_WHERE,
                    reason: "hung",
                    detail: stopMessage,
                    retried: !retry,
                  });
                  if (out.harnessCardId !== null) yield* Effect.suspend(() => requestDispatch());
                  if (!out.stopped && !retry) {
                    yield* logRun(run.id, "hung:retest");
                    decided.step = { kind: "retest" };
                  }
                } else if (outcome.kind === "incomplete" || stop === "time-budget") {
                  // Stopped near (or at) its time limit: the harness's (its attention and streak,
                  // a "Harness: …" card after repeats), never a round. The card stays in Test.
                  // Harness 2026-12-23: tested once more by itself, as a hang is (13 of these in a
                  // week each waited ~2 h for the owner): the stopped run is recorded as a lower
                  // bound of the suite's time (`test-slots.ts`), so the retest gets a larger
                  // budget. A second stop in a row waits for the owner, as before.
                  const out = yield* harnessFailureWrite(card, {
                    origin: "harness",
                    where: SUITE_HARNESS_WHERE,
                    reason: "time-budget",
                    detail: stopMessage,
                    retried: !retry,
                  });
                  if (out.harnessCardId !== null) yield* Effect.suspend(() => requestDispatch());
                  if (!out.stopped && !retry) {
                    yield* logRun(run.id, "time-budget:retest");
                    decided.step = { kind: "retest" };
                  }
                } else if (depsFailure !== null) {
                  // 2026-12-10: the worktree lacked a dependency: the harness's, never a round.
                  const out = yield* harnessFailureWrite(card, depsFailure);
                  if (out.harnessCardId !== null) yield* Effect.suspend(() => requestDispatch());
                } else {
                  yield* Cards.setAttention(card.id, "test-error", outcome.message);
                }
              }
              yield* logRun(run.id, outcome.kind === "passed" ? "completed" : `failed:${outcome.kind}`);
              return outcome.kind !== "error";
            }),
          )
          .pipe(Effect.orDie);
        if (decided.step !== null) onStep(decided.step);
        // A "Flaky tests" card opened or joined in Todo: the dispatcher may pull it.
        if (decided.flakyCard !== null) yield* Effect.suspend(() => requestDispatch());
        // Card sub-chats: its agents end with the work (forked; re-checked under the lock).
        if (decided.done) yield* cardThreads.doneCard(run.cardId);
        // Final review A-M2: a report this run will never store (the run had already ended, or the
        // outcome is an error) leaves no folder behind.
        if (!stored && reportsRoot !== null) yield* deleteKeptReports(reportsRoot, [run.id]);
        // K-R10: the card's older kept reports go once this one is stored (best effort).
        if (outcome.kind !== "error" && reportsRoot !== null) {
          const past = yield* CardRuns.testRunIdsPastNewest(run.cardId, TEST_REPORTS_KEPT_PER_CARD);
          if (past.length > 0) yield* deleteKeptReports(reportsRoot, past);
        }
      }).pipe(withDb);

    /**
     * A test run's agent turn ended (under the project lock). Completed: the suite phase starts
     * (the agent slot is free from here). Failed: `test-error` with the turn's message. Stopped:
     * `interrupted` (the card offers "Run tests again").
     */
    const testTurnEnded = (run: LiveRun, activity: RunEnd) =>
      Effect.gen(function* () {
        if (activity.outcome === "completed") {
          run.phase = "suite";
          if (run.turnId !== null && turnIndex.get(run.turnId) === run.id) turnIndex.delete(run.turnId);
          yield* logRun(run.id, "suite");
          yield* forkSuite(run);
          return;
        }
        const decided: { retry: RetryStep | null } = { retry: null };
        // The first write only: a background `settle` retry never starts a run (`retryPlan`).
        let background = false;
        const write = Effect.gen(function* () {
          const failed = activity.outcome === "failed";
          const message = failed ? (activity.message ?? GENERIC_START_FAILURE) : null;
          const failureClass = failed
            ? yield* failureClassOf(run.accountId, message, activity.reason ?? null).pipe(withDb)
            : undefined;
          const ok = yield* CardRuns.setState(run.id, "running", failed ? "failed" : "interrupted", {
            endedAt: now(),
            error: message ?? USER_INTERRUPT_REASON,
            ...(failureClass === undefined ? {} : { failureClass }),
          }).pipe(withDb);
          if (!ok) return;
          const card = yield* Cards.get(run.cardId).pipe(withDb);
          // C1 §2: a transient test-writing failure is retried (a new test run) after a wait.
          const plan =
            failed && failureClass !== undefined && message !== null
              ? retryPlan(run, failureClass, message, card, background, activity.stuck)
              : ({ kind: "none" } as const);
          if (plan.kind === "retry" && message !== null && failureClass !== undefined) {
            decided.retry = {
              kind: "retry",
              notBefore: plan.notBefore,
              error: message,
              rateLimit: plan.rateLimit === true,
              cls: failureClass,
            };
            yield* logRun(run.id, "failed:retry");
            return;
          }
          if (Option.isSome(card) && card.value.column === "test") {
            const shown = plan.kind === "give-up" ? plan.message : message;
            yield* Cards.setAttention(run.cardId, failed ? "test-error" : "interrupted", shown).pipe(withDb);
          }
          yield* logRun(run.id, plan.kind === "give-up" ? "failed:gave-up" : failed ? "failed" : "interrupted");
        });
        yield* settle(
          run,
          write,
          Effect.suspend(() => {
            background = true;
            return write;
          }),
        );
        if (decided.retry !== null) yield* startRetry(run, decided.retry);
      });

    /**
     * A test run with no test-writing turn (the project's "Test-writing turn" said so): claimed
     * as `running` and straight into its suite phase, under the project lock. The run row keeps
     * the snapshots of the card's last started run (none: never sent), since no agent was told
     * anything. A run cancelled meanwhile, or whose card is gone, is forgotten instead.
     */
    const beginSuiteOnly = (run: LiveRun) =>
      withProject(
        run.projectId,
        Effect.gen(function* () {
          if (!stillStarting(run)) return;
          const card = yield* Cards.get(run.cardId).pipe(withDb);
          if (Option.isNone(card)) {
            // Deleted meanwhile: as `start` does for a card that is gone.
            yield* CardRuns.setState(run.id, ["pending", "queued"], "cancelled", { endedAt: now() }).pipe(withDb);
            yield* forget(run);
            return;
          }
          const last = yield* CardRuns.latestStarted(run.cardId).pipe(withDb);
          const claimed = yield* CardRuns.setState(run.id, ["pending", "queued"], "running", {
            startedAt: now(),
            titleSnapshot: Option.isSome(last) ? last.value.titleSnapshot : card.value.title,
            descriptionSnapshot: Option.isSome(last) ? last.value.descriptionSnapshot : card.value.description,
            contentRev: Option.isSome(last) ? last.value.contentRev : NEVER_SENT_REV,
          }).pipe(withDb);
          if (!claimed) {
            yield* forget(run);
            return;
          }
          run.phase = "suite";
          yield* logRun(run.id, "suite-only");
          yield* forkSuite(run);
        }),
      );

    /** The ref-move log (C2 §4), for a card's update from main. */
    const refMoves = {
      record: (move: GitRefMoves.GitRefMove) => GitRefMoves.record(move).pipe(withDb),
      discard: (id: number) => GitRefMoves.discard(id).pipe(withDb),
      last: (projectId: string) => GitRefMoves.last(projectId).pipe(withDb),
      lastOnRef: (projectId: string, ref: string) => GitRefMoves.lastOnRef(projectId, ref).pipe(withDb),
    };

    /**
     * 2026-12-07: before a run of a card whose branch exists, main is merged into it when it is
     * behind (`card-sync.ts`): outside every lock (the branch moves under `withGit`), waiting at
     * most `DISPATCH_WAIT_MS` (past it the run goes on with its old base). The worktree row as the
     * run uses it (its base moved to main after a merge), or null when the run does not start: a
     * Review or Test run whose merge conflicts leaves the card waiting for its owner.
     */
    const updateFromMainBeforeRun = (run: LiveRun, root: string, w: WorktreeRow): Effect.Effect<WorktreeRow | null> =>
      Effect.gen(function* () {
        // A requeued run decides again: an old note never outlives the conflict it was for.
        delete run.mainNote;
        delete run.mainUpdate;
        const turn = cardSyncTurnFor(cfg(run.projectId).updateFromMain, run.kind);
        if (turn === null) return w;
        /** The new base, written in the move's own uninterruptible step (a timeout never loses it). */
        const recordBase = (baseSha: string) =>
          Worktrees.setBaseSha(w.id, baseSha).pipe(
            withDb,
            Effect.andThen(refreshGit(run.projectId)),
            Effect.catchCause(() => log(`card run ${run.id} main-update base not recorded (database)`)),
          );
        // The update is interrupted past the wait only outside the move: the move and its base write
        // run to their end once begun.
        const result = yield* updateCardFromMain({
          projectId: run.projectId,
          cardId: run.cardId,
          root,
          worktree: { path: w.path, branch: w.branch, baseRef: w.baseRef, baseSha: w.baseSha },
          moves: refMoves,
          withGit: (effect) => withGit(run.projectId, effect),
          // Harness 2026-12-15: a sandboxed agent cannot write main's .github/workflows, so an
          // In progress run gets the conflicted merge begun for it, outside the sandbox.
          startConflictedMerge: turn === "work",
          onMoved: recordBase,
          // 2026-12-12: the agent's leftovers saved as a commit before the update: said on the card.
          onSaved: (saved, files) =>
            CardActivity.add(run.cardId, savedUncommittedLine(saved, files)).pipe(
              withDb,
              Effect.andThen(logRun(run.id, "main-update:saved-uncommitted")),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} saved-uncommitted line not recorded`),
              ),
            ),
        }).pipe(
          Effect.timeoutOption(Duration.millis(DISPATCH_WAIT_MS)),
          Effect.map((r) => Option.getOrElse(r, () => ({ kind: "skipped", reason: "timed out" }) as const)),
        );
        yield* logRun(run.id, `main-update:${result.kind}${result.kind === "skipped" ? `:${result.reason}` : ""}`);
        const step = cardSyncStep(turn, result);
        if (step.activity !== null) {
          yield* CardActivity.add(run.cardId, step.activity).pipe(
            withDb,
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} main-update line not recorded`),
            ),
          );
        }
        // The card's diff now starts at main: the stale-base badge goes.
        if (step.recordBase && step.base !== null) yield* recordBase(step.base);
        if (step.base !== null) return { ...w, baseSha: step.base };
        if (step.note !== null) {
          run.mainNote = step.note;
          run.mainUpdate = result;
        }
        if (step.wait !== null) {
          yield* stopAtMainConflict(run, step.wait, step.conflict);
          return null;
        }
        return w;
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log(`card run ${run.id} main-update failed (database)`).pipe(Effect.as(w)),
        ),
      );

    /**
     * A Review or Test run whose card cannot take main cleanly: the run ends `failed` (never
     * retried) and the card stays in its column with `main-conflict`, waiting for its owner.
     * 2026-12-11 (board steward): unless `mainConflictStep` gives it one automatic run: then the
     * card goes to In progress with a fix run that merges main and resolves the conflicts (the
     * attention clears when that run is made, so Metrics counts the stall with no owner action).
     */
    const stopAtMainConflict = (
      run: LiveRun,
      message: string,
      conflict: { readonly main: string; readonly mainSha: string } | null,
    ) =>
      withProject(
        run.projectId,
        Effect.gen(function* () {
          if (!stillStarting(run)) return;
          yield* settle(
            run,
            mainConflictWrite(run.id, run.cardId, message, now(), run.turnId === null).pipe(Effect.asVoid, withDb),
          );
          yield* logRun(run.id, "main-conflict");
          if (conflict === null) return;
          const current = Option.getOrNull(yield* Cards.get(run.cardId).pipe(withDb));
          if (current === null || current.attention !== "main-conflict" || liveRunOf(run.cardId) !== undefined) return;
          const line = mainConflictStewardLine(conflict.main, conflict.mainSha);
          const lines = yield* CardActivity.list(run.cardId, STEWARD_LINES_READ).pipe(withDb);
          const next = mainConflictStep({ autoPipeline: cfg(run.projectId).autoPipeline, tries: stewardTries(lines, line) });
          if (next.kind === "owner") return;
          yield* mainConflictStewardWrite(current, line).pipe(withDb);
          // Undo of this run leaves the card waiting in In progress with the conflict's message.
          yield* requestFix(
            { ...current, column: "in_progress", attention: "main-conflict", lastError: message },
            { cause: "review", report: mainConflictReport(conflict.main, conflict.mainSha, message) },
            "local",
            undefined,
            { depth: 0 },
          ).pipe(
            Effect.tap(() => logRun(run.id, "main-conflict:steward")),
            // The run could not be made: the card waits for its owner in In progress, and says so.
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.gen(function* () {
                    yield* Cards.setAttention(run.cardId, "main-conflict", message);
                    yield* CardActivity.add(run.cardId, MAIN_CONFLICT_STEWARD_NOT_STARTED_LINE);
                  }).pipe(withDb, Effect.andThen(log(`card run ${run.id} main-conflict steward run not started`))),
            ),
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} main-conflict steward run not started`),
          ),
        ),
      ).pipe(Effect.andThen(changed(run.projectId)), Effect.andThen(promote));

    /** A claimed run: worktree, thread, then the turn. Forked; never awaited by an RPC. */
    const start = (run: LiveRun): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!stillStarting(run)) return;
        const card = yield* Cards.get(run.cardId).pipe(withDb);
        const project = Option.isSome(card) ? yield* Projects.get(card.value.projectId).pipe(withDb) : Option.none();
        if (Option.isNone(card) || Option.isNone(project)) {
          yield* withProject(
            run.projectId,
            CardRuns.setState(run.id, ["pending", "queued"], "cancelled", { endedAt: now() }).pipe(withDb),
          );
          yield* forget(run);
          return;
        }
        // The card's account follows its root chat's (`Cards.followRootAccount`): the run takes the
        // card's account as it is now, and a chat it reuses moves there first. A chat busy right
        // now (a turn ending, another move) is left to the send: it moves the chat to its card's
        // account itself, or finds it busy and queues the run.
        run.accountId = card.value.accountId;
        const onCardAccount = (threadId: string) =>
          chat.moveCardThreadAccount(threadId, card.value.accountId).pipe(
            Effect.asVoid,
            Effect.catch((e) =>
              e._tag === "ThreadBusy" ? Effect.void : Effect.fail(accountStartFailure(e) ?? GENERIC_START_FAILURE),
            ),
          );
        if (run.kind === "test") {
          // Ruling K-R5: never a test on a tree being removed. Checked under the project lock,
          // where a removal marks the row `removing`; from here on that removal is refused
          // (the run is past waiting), so the two never overlap.
          const removing = yield* withProject(
            run.projectId,
            Effect.gen(function* () {
              if (!stillStarting(run)) return true;
              const row = yield* Worktrees.byCard(run.cardId).pipe(withDb);
              if (Option.isNone(row) || row.value.state !== "removing") return false;
              run.phase = "queued";
              releaseTest(run);
              yield* logRun(run.id, "queued");
              return true;
            }),
          );
          if (removing) return;
        }
        // AFT-598: the project and card a package-manager message names (it can reach another chat).
        const pinWhere: PinContext = {
          project: project.value.name,
          card: card.value.key === "" ? `"${card.value.title}"` : `${card.value.key} "${card.value.title}"`,
        };
        const ensured = yield* ensureWorktree(card.value, project.value.path, run).pipe(
          Effect.mapError(startFailureCopy),
        );
        // Cancelled during git: no thread is made.
        if (!stillStarting(run)) return;
        // AFT-581: a Review or Test run reads the card against the base as it is upstream: fetched
        // and fast-forwarded first (as the merge queue does), so a branch merged by hand is seen.
        if (run.kind === "review" || run.kind === "test") {
          yield* syncBase(run.projectId);
          if (!stillStarting(run)) return;
        }
        // A branch that exists takes what landed on main first (outside every lock, bounded).
        const updated = yield* updateFromMainBeforeRun(run, project.value.path, ensured);
        if (updated === null || !stillStarting(run)) return;
        let worktree: WorktreeRow = updated;
        // Harness 2026-12-14: a Review or Test run of a card whose work is already on main (it
        // landed through another card): no turn, the card closes as already on main. AFT-581: its
        // own commits are read from git alone (`ownCommits`), never from the base the update moved.
        if (run.kind === "review" || run.kind === "test") {
          const onMain = yield* readCardAlreadyOnMain(run.cardId, worktree);
          // C0 §3: only a change that passes the diff gates closes without the owner. They are read
          // from the base the card had before the update above: that one moved it onto the live main,
          // which a card turn can put on its own commit, leaving nothing to see. Held: the card keeps
          // that earlier base (its go-ahead and its later moves read it too), and the run goes on to
          // its own gate: a review stops there, a test before the card leaves Test.
          const before: WorktreeRow = { ...worktree, baseSha: ensured.baseSha };
          const held = onMain.kind === "close" && ownerMoveGateRefusal(yield* cardGates(run.cardId, before)) !== null;
          if (held) {
            yield* logRun(run.id, "already-on-main:held-by-gates");
            if (worktree.baseSha !== before.baseSha) yield* Worktrees.setBaseSha(worktree.id, before.baseSha).pipe(withDb);
            worktree = before;
          }
          if ((onMain.kind === "close" && !held) || onMain.kind === "owner") {
            yield* stopAlreadyOnMain(run, onMain);
            return;
          }
          if (!stillStarting(run)) return;
        }
        // AFT-593: a run starting while main is red (the merge queue's check of main's head) says
        // so on the card, naming main's failing errors: once per card, main commit and run kind.
        {
          const notice = startNotice(run.projectId, run.cardId, run.kind);
          if (notice !== null) {
            yield* CardActivity.add(run.cardId, notice).pipe(
              withDb,
              Effect.andThen(logRun(run.id, "main-red-notice")),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} main-red notice not recorded`),
              ),
            );
          }
        }
        // 2026-12-10: the worktree's node_modules in step with main's before an implement, fix or
        // test run (a stamp makes an unchanged one cheap). Harness 2026-12-14: a review too (its
        // reviewer runs the unit tests and the typecheck), but a sync that fails does not stop a
        // review: it reviews with what the worktree has.
        {
          // Main's checkout is read under the git lock: main's post-merge install
          // (`afterMergeInstall`) takes it, so a mirror is never read from a half-installed
          // checkout. A card's own install runs after the lock is released (it reads nothing of main's).
          // AFT-600 review: a `board_install_dependencies` install of an earlier turn still running
          // (its turn stopped mid-install) ends first: never two pnpm runs in one node_modules.
          const pendingDeps = depsInstalls.get(run.cardId);
          if (pendingDeps !== undefined) {
            yield* logRun(run.id, "modules:waiting-for-deps-tool");
            yield* Effect.promise(() => pendingDeps);
            if (!stillStarting(run)) return;
          }
          const modules = yield* syncWorktreeModules({
            root: project.value.path,
            worktree: worktree.path,
            baseSha: worktree.baseSha,
            mainLock: (read) => Effect.runPromise(withGit(run.projectId, Effect.promise(read))),
            where: pinWhere,
          });
          yield* logRun(run.id, `modules:${modules.kind}`);
          const modulesFailure = run.kind === "review" ? null : modulesHarnessFailure(modules);
          if (modulesFailure !== null) {
            yield* failRunOnModules(run, modulesFailure.detail, modulesFailure);
            yield* promote;
            return;
          }
          if (!stillStarting(run)) return;
          const env = yield* readTestSettings(run.projectId).pipe(
            withDb,
            Effect.map((s) => ({ setup: s.worktreeSetup, files: s.worktreeFiles, services: s.services })),
            Effect.catch(() => Effect.succeed({ setup: "", files: "", services: "" })),
          );
          // AFT-596: the gitignored files the project declared, copied from its checkout into the
          // worktree when it lacks them (never overwritten), before the setup that may read them.
          const files = parseWorktreeFiles(env.files);
          if (files.length > 0) {
            const copied = yield* copyWorktreeFiles({ root: project.value.path, tree: worktree.path, files });
            if (copied.copied.length > 0) yield* logRun(run.id, `worktree-files:${copied.copied.length}`);
            // AFT-596 (review): a declared path git does not ignore is never copied; the card says so once.
            if (copied.notIgnored.length > 0) {
              yield* logRun(run.id, `worktree-files-not-ignored:${copied.notIgnored.length}`);
              const line = notIgnoredLine(copied.notIgnored);
              const recent = yield* CardActivity.list(run.cardId, 50).pipe(withDb, Effect.orElseSucceed(() => []));
              if (!recent.some((a) => a.text === line)) yield* CardActivity.add(run.cardId, line).pipe(withDb, Effect.ignore);
            }
            if (!stillStarting(run)) return;
          }
          // AFT-564: the project's worktree setup command, once, in a tree still at its base (an
          // implement, fix or test run; a review reviews what the worktree has). A failure stops the
          // run as a harness error with the command's output: never a turn on a half-built tree.
          if (run.kind !== "review") {
            const command = env.setup.trim();
            if (command !== "") {
              const hadAgentRun = Option.isSome(yield* CardRuns.previousStarted(run.cardId, run.id).pipe(withDb));
              const setup = yield* runWorktreeSetup({
                worktree: worktree.path,
                command,
                baseSha: worktree.baseSha,
                hadAgentRun,
                where: pinWhere,
              });
              yield* logRun(run.id, `worktree-setup:${setup.kind}`);
              const setupFailure = worktreeSetupHarnessFailure(setup);
              if (setupFailure !== null) {
                yield* failRunOnModules(run, setupFailure.detail, setupFailure);
                yield* promote;
                return;
              }
              if (!stillStarting(run)) return;
            }
          }
        }
        /** Review convergence: the last `changes` verdict this review checks first (set below). */
        let anchor: ReviewAnchor | null = null;
        /** Risk policy: the card's level as this review starts (set below). */
        let reviewRisk: CardRisk | null = null;
        if (run.kind === "review") {
          // C0 §3: the diff gates on the way into Review, before any review thread or turn (git,
          // so outside the project lock). Unread: the start fails closed (`review-error`).
          const gates = yield* cardGates(run.cardId, worktree);
          if ("unread" in gates) {
            yield* logRun(run.id, "start-failed:diff-gates");
            return yield* Effect.fail(gates.unread);
          }
          const gate = gateOutcome(gates);
          if (gate.kind !== "clean") {
            yield* stopAtGate(run, gate);
            return;
          }
          // The gate passed: a harness failure it had before is no longer "in a row".
          yield* Cards.clearHarnessAt(run.cardId, SECRET_GATE_LABEL).pipe(withDb);
          if (!stillStarting(run)) return;
          // Risk policy: the level the project's policy gives this change (git, outside the lock).
          reviewRisk = yield* readCardRisk(run.cardId, worktree);
          if (!stillStarting(run)) return;
          // Review convergence: the card's last verdict. A `changes` one given on exactly this
          // worktree is not reviewed again (git read outside the lock; unreadable: the review
          // runs); otherwise it anchors this review.
          const last = yield* CardRuns.lastVerdict(run.cardId, run.id).pipe(withDb);
          if (run.reuseVerdict === true && last?.report.verdict === "changes" && last.fingerprint !== null) {
            const fingerprint = yield* worktreeFingerprint(worktree.path).pipe(
              Effect.map((f) => f as typeof f | null),
              Effect.catch(() => Effect.succeed(null)),
            );
            const reused = reusedVerdict({ eligible: true, last, fingerprint });
            if (reused !== null && fingerprint !== null) {
              yield* reuseChangesVerdict(run, reused, fingerprint, last.threadId);
              return;
            }
          }
          anchor = reviewAnchorOf(last, isFollowUpCard(card.value));
        }
        if (run.kind === "test") {
          // AFT-596: the services the project's tests need, before any turn or suite: one that does
          // not answer holds the run (an environment problem, never a test failure); it checks
          // again every `SERVICE_RECHECK_MS` and goes on once every service answers.
          const servicesText = yield* readTestSettings(run.projectId).pipe(
            withDb,
            Effect.map((s) => s.services),
            Effect.catch(() => Effect.succeed("")),
          );
          const down = yield* servicesDown(servicesText);
          if (down.length > 0) {
            yield* holdForServices(run, servicesDownReason(down));
            return;
          }
          if (run.serviceDown !== undefined) {
            delete run.serviceDown;
            yield* CardActivity.add(run.cardId, SERVICES_UP_LINE).pipe(withDb, Effect.ignore);
          }
          if (!stillStarting(run)) return;
          // No e2e setup: `test-error` with the set-up copy, before any agent turn is spent.
          const setup = yield* testSetup(run, worktree.path, worktree.baseSha);
          // Review finding 1: a project that starts its app at one App URL tests one card at a
          // time there; a run of another project, or one with no app, never waits for it.
          const appKey = appKeyOf(setup.app);
          const appBusy = yield* withProject(
            run.projectId,
            Effect.gen(function* () {
              if (!stillStarting(run)) return true;
              run.appKey = appKey;
              if (appKey === null || testKeys.take(appKey, run)) return false;
              run.phase = "queued";
              releaseTest(run);
              yield* logRun(run.id, "queued:app-url");
              return true;
            }),
          );
          if (appBusy) {
            yield* changed(run.projectId);
            yield* promote;
            return;
          }
          // C0 §4: the card's changes before its test turn (git, outside the lock), so an owner's
          // run of an unapproved card can tell what the test turn itself changed (spec §3: the
          // owner may skip review, never let a test turn change product code).
          run.test = { ...setup, atStart: yield* readChangedFiles(setup) };
          // The test-writing turn, or straight to the suite (the project's "Test-writing turn";
          // `auto`: skipped when the change already touches an e2e spec). A git failure here
          // only means the turn runs.
          // Risk policy: a strict change keeps the full path, its test-writing turn included.
          const turnMode = effectiveRisk(cardRiskOfRow(card.value)) === "strict" ? "always" : setup.testTurn;
          const touchesSpecs =
            turnMode === "auto" && setup.unsandboxed
              ? yield* worktreeChangeTouches(worktree.path, worktree.baseSha, isE2eSpecPath).pipe(
                  Effect.catch(() => Effect.succeed(null)),
                )
              : null;
          const path = testTurnDecision(turnMode, setup.unsandboxed, touchesSpecs);
          // The card's activity says which path this run took (once: a run requeued for an agent
          // slot decides again, and says nothing new).
          if (run.wantsTurn !== true) {
            yield* CardActivity.add(run.cardId, TEST_TURN_LINES[path.reason]).pipe(
              withDb,
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} test path line not recorded`),
              ),
            );
          }
          if (!path.skip && run.slotless === true) {
            // The test-writing turn takes an agent slot (ruling K-R2). None free: back to waiting,
            // its test slot given back, until both are free (`promoteQueue`).
            const waits = yield* withProject(
              run.projectId,
              Effect.gen(function* () {
                if (!stillStarting(run)) return true;
                run.wantsTurn = true;
                if (turnTakesSlotNow({ agentSlotFree: !dispatchHeld && usedSlots() < maxRunning })) {
                  run.slotless = false;
                  return false;
                }
                run.phase = "queued";
                releaseTest(run);
                yield* logRun(run.id, "queued:agent-slot");
                return true;
              }),
            );
            if (waits) {
              yield* changed(run.projectId);
              yield* promote;
              return;
            }
          }
          if (path.skip) {
            yield* beginSuiteOnly(run);
            yield* changed(run.projectId);
            // Past `starting` (in its suite, or forgotten): its agent slot is free now.
            yield* promote;
            return;
          }
        }
        if (run.kind === "review" && run.review !== null && run.threadId !== null) {
          // Requeued after its thread was made: the same thread, never a second one.
          yield* onCardAccount(run.threadId);
          yield* recordGuard(run);
          const outcome = yield* send(run, run.threadId);
          yield* changed(run.projectId);
          if (outcome === "requeue") yield* promote;
          return;
        }
        if (run.kind === "review") {
          // Cancelled meanwhile (a move out, an owner reply): no thread is made. Checked right
          // before the create, the last point a cancel can still prevent an empty review thread.
          if (!stillStarting(run)) return;
          // Under the card thread's parent (none: no parent), and hidden from its insert: a review
          // thread never reaches the sidebar, not even before it is bound to its run.
          const cardThread =
            card.value.threadId === null ? Option.none() : yield* Threads.get(card.value.threadId).pipe(withDb);
          const reviewParent = Option.isSome(cardThread) ? cardThread.value.parentThreadId : null;
          // A fresh thread (never a self-review), on the card's agent, model, mode and account; or,
          // when the project reviews with the other agent (cross-model review), on that agent's
          // default model and default account.
          const reviewMode = (yield* readBoardAgents(card.value.projectId, []).pipe(withDb)).reviewAgent;
          // P7b: the card's Review column may name the agent its reviews run with (when registered).
          const registered = chat.getAgents().map((a) => a.id);
          const columnAgent = columnOfCard(card.value)?.agent;
          const columnPick = columnAgent !== undefined && registered.includes(columnAgent.provider) ? columnAgent : undefined;
          const reviewAgent =
            columnPick !== undefined
              ? columnPick.provider
              : resolveRoleAgent({
                  role: "review-bug",
                  policy: reviewMode === "same" ? "default" : "different-from-author",
                  authorAgent: card.value.agent,
                  defaultAgent: card.value.agent,
                  registeredAgents: registered,
                }).agent;
          const ownAgent = reviewAgent === card.value.agent;
          const reviewAccountId = ownAgent
            ? card.value.accountId
            : yield* accounts.defaultFor(reviewAgent).pipe(
                Effect.map((a) => a.id),
                Effect.mapError((e) => accountStartFailure(e) ?? MODEL_UNAVAILABLE),
              );
          const thread = yield* chat
            .createThreadInternal({
              projectId: card.value.projectId,
              agent: reviewAgent,
              model: columnPick !== undefined ? columnPick.model : ownAgent ? card.value.model : DEFAULT_MODEL_ID,
              // AFT-642: the column's effort, when it names one (its agent is the review's).
              ...(columnPick === undefined ? {} : columnEffort(columnOfCard(card.value), reviewAgent)),
              permissionMode: card.value.permissionMode,
              title: `${REVIEW_THREAD_TITLE_PREFIX}${card.value.title}`.slice(0, TITLE_MAX),
              accountId: reviewAccountId,
              parentThreadId: reviewParent,
              hidden: true,
              shared: true,
              // As confined as the card's own thread.
              boardAgent: {
                from: [card.value.threadId, card.value.createdByThreadId],
                nonOwner: card.value.nonOwnerAuthor !== null,
              },
            })
            .pipe(
              Effect.mapError((e) => accountStartFailure(e) ?? MODEL_UNAVAILABLE),
            );
          // Recorded on the run before its turn: `Worktrees.byThread` then finds the card's
          // worktree for the review thread (its turn's cwd).
          const bound = yield* withProject(
            run.projectId,
            Effect.gen(function* () {
              if (!stillStarting(run)) return false;
              const recorded =
                (yield* CardRuns.setState(run.id, "pending", "pending", { threadId: thread.id })) ||
                (yield* CardRuns.setState(run.id, "queued", "queued", { threadId: thread.id }));
              if (!recorded) return false;
              run.threadId = thread.id;
              run.review = {
                baseSha: worktree.baseSha,
                worktreePath: worktree.path,
                report: null,
                guard: null,
                worktreeChanged: false,
                approval: null,
                anchor,
                reviewed: null,
                risk: reviewRisk,
                lightDone: false,
                noE2e: null,
                alreadyOnMain: null,
              };
              reviewThreads.set(thread.id, run.id);
              pastReviewThreads.add(thread.id);
              return true;
            }).pipe(withDb),
          );
          yield* hub.workspaceChanged;
          if (!bound) {
            // Cancelled while its thread was made: the empty thread goes (idle, bound to no card,
            // so the delete rules allow it). A failed delete leaves it hidden.
            const deleted = yield* Effect.exit(chat.deleteThread(thread.id));
            if (Exit.isFailure(deleted)) {
              if (Cause.hasInterruptsOnly(deleted.cause)) return yield* Effect.interrupt;
              yield* log(`card run ${run.id} unbound review thread ${thread.id} not deleted; left hidden`);
            }
            return;
          }
          yield* CardActivity.add(run.cardId, CardActivity.REVIEW_STARTED_LINE).pipe(
            withDb,
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} review line not recorded`),
            ),
          );
          yield* recordGuard(run);
          // Board Workflow v2.1 (Phase 2): launch Tier 0/1 verification in parallel with Read-Only
          // Review ONLY when the project opts in via `aftermath.workflow.json`, inside a dedicated
          // warm slot so the review worktree is NEVER dirtied and tools (Vitest `.vite-temp`,
          // Cargo `target/`, macOS seatbelt realpaths) run with normal writable slot permissions.
          const project = Option.getOrNull(yield* Projects.get(card.value.projectId).pipe(withDb));
          if (project !== null && existsSync(join(project.path, WORKFLOW_CONFIG_FILE))) {
            const verifyPaths = yield* changedFiles(worktree.path, worktree.baseSha).pipe(
              Effect.map((fs) => fs.map((f) => f.path)),
              Effect.catch(() => Effect.succeed([] as string[])),
            );
            const cardHeadSha = yield* Effect.promise(async () => {
              try {
                const { execFile } = await import("node:child_process");
                const { promisify } = await import("node:util");
                const { stdout } = await promisify(execFile)(
                  "git",
                  ["-C", worktree.path, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "rev-parse", "HEAD"],
                  { timeout: 5_000, encoding: "utf8" },
                );
                return stdout.trim();
              } catch {
                return "";
              }
            });
            if (cardHeadSha !== "") {
              const verifyFiber = yield* Effect.gen(function* () {
                const slot = yield* acquireMergeWarmSlot({
                  projectId: card.value.projectId,
                  repoRoot: project.path,
                  cardId: card.value.id,
                  commitSha: cardHeadSha,
                  mainRef: worktree.baseRef ?? "HEAD",
                });
                if (slot === null) return;
                yield* Effect.gen(function* () {
                  const pm = yield* projectProfileState(card.value.projectId).pipe(
                    Effect.map((s) => s.profile.packageManager),
                    Effect.catchCause(() => Effect.succeed(undefined)),
                  );
                  const depsReady = yield* prepareSlotDependencies({
                    repoRoot: project.path,
                    slotPath: slot.path,
                    ...(pm === undefined ? {} : { packageManager: pm }),
                  });
                  if (!depsReady.ok) return;
                  const pin = yield* Effect.promise(() => pinnedSlotEnv(project.path, slot.path));
                  if (!pin.ok) return;
                  const slotPolicy = yield* chat.harnessSandbox(card.value.projectId, slot.path);
                  if (slotPolicy === undefined) return;
                  const runEnv = yield* projectRunEnv(card.value.projectId);
                  yield* runParallelTier1Checks({
                    projectId: card.value.projectId,
                    cardId: card.value.id,
                    repoRoot: project.path,
                    worktreePath: slot.path,
                    baseSha: worktree.baseSha,
                    changedFiles: verifyPaths,
                    risk: reviewRisk?.level ?? effectiveRisk(cardRiskOfRow(card.value)),
                    sandbox: slotPolicy,
                    env: { ...runEnv.env, ...checkCacheEnv(slot.path), ...pin.env },
                  });
                }).pipe(Effect.ensuring(slot.release(true)));
              }).pipe(
                withDb,
                Effect.catchCause(() => Effect.void),
                Effect.ensuring(Effect.sync(() => parallelVerifyFibers.delete(run.id))),
                Effect.forkIn(scope),
              );
              parallelVerifyFibers.set(run.id, verifyFiber);
            }
          }
          const outcome = yield* send(run, thread.id);
          yield* changed(run.projectId);
          if (outcome === "requeue") yield* promote;
          return;
        }
        let threadId = card.value.threadId;
        let made = false;
        if (threadId === null) {
          // Under the root of the chat that made the card; hidden when it has none (or is done).
          const placement = yield* cardThreads.parentForCard(card.value);
          const thread = yield* chat
            .createThreadInternal({
              projectId: card.value.projectId,
              agent: card.value.agent,
              model: card.value.model,
              // AFT-642: the column's effort, when its agent is the card's own.
              ...cardColumnEffort(card.value),
              permissionMode: card.value.permissionMode,
              title: card.value.title,
              // The card's own account, never the default one.
              accountId: card.value.accountId,
              parentThreadId: placement.parentThreadId,
              hidden: placement.hidden,
              shared: true,
              boardAgent: { from: [card.value.createdByThreadId], nonOwner: card.value.nonOwnerAuthor !== null },
            })
            .pipe(
              Effect.mapError((e) => accountStartFailure(e) ?? MODEL_UNAVAILABLE),
            );
          const sql = yield* SqlClient.SqlClient;
          const bound = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* Worktrees.bindThread(worktree.id, thread.id);
                return yield* Cards.setThread(card.value.id, thread.id);
              }),
            )
            .pipe(withDb, Effect.orDie);
          if (!bound) return yield* Effect.fail(GENERIC_START_FAILURE);
          threadId = thread.id;
          made = true;
          yield* hub.workspaceChanged;
        } else if (worktree.threadId === null) {
          yield* Worktrees.bindThread(worktree.id, threadId).pipe(withDb);
          yield* hub.workspaceChanged;
        }
        if (!made) yield* onCardAccount(threadId);
        run.threadId = threadId;
        const outcome = yield* send(run, threadId);
        if (made) {
          // A sub-chat made under its parent is activity there: the parent moves up the sidebar.
          yield* Threads.touchParentOf(threadId).pipe(withDb);
          yield* hub.workspaceChanged;
        }
        yield* changed(run.projectId);
        if (outcome === "requeue") yield* promote;
      }).pipe(
        Effect.catch((message: string) => failRun(run, message, startFailureReason(message)).pipe(Effect.andThen(promote))),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log(`card run ${run.id} start failed internally`).pipe(
                Effect.andThen(failRun(run, GENERIC_START_FAILURE)),
                Effect.andThen(promote),
                Effect.catchCause(() => Effect.void),
              ),
        ),
        withDb,
      );

    const forkStart = (run: LiveRun) => FiberSet.run(starts, start(run)).pipe(Effect.asVoid);

    /**
     * Fills free slots with queued runs, in queue order: per project the In Progress rank,
     * across projects the earlier request first. A queued run whose thread is busy waits.
     * A waiting test run is a candidate too, the earliest request of its project first, while a
     * test slot is free (`activeTests`); it needs no agent slot unless it is already known to need
     * its test-writing turn (`testClaimable`), so it is claimed even while every agent slot is
     * taken. A test
     * run does not wait for its account's login (review M9): its claim goes ahead and a login
     * failure ends it as `test-error`, which the owner retries.
     * Claiming is synchronous, so no run is claimed twice.
     */
    const promoteQueue: Effect.Effect<void> = Semaphore.withPermit(
      promoteLock,
      Effect.gen(function* () {
        // Harness 2026-12-16: a slot held by a run that is gone is given back first.
        sweepLeakedSlots();
        // A whole-suite run waiting for its slot takes a freed test slot before any claim.
        // Harness 2026-12-15: whose main is red, read again while a test run waits (and while a
        // main is red, so a green one releases its held runs).
        const testProjects: string[] = [...mainRedCards.keys()];
        for (const run of runs.values()) if (run.kind === "test" && run.phase === "queued") testProjects.push(run.projectId);
        if (testProjects.length > 0) yield* refreshMainRed(testProjects);
        // The red card's pre-review run takes a freed test slot before anything else.
        if (!dispatchHeld) grantMainWaiting((h) => h.mainRed === true);
        grantWholeSuite();
        // A test run's claim needs a test slot, not an agent slot (its suite takes none): full
        // agent slots stop only the agent queue.
        if (dispatchHeld) return;
        // The red card's own Test run is claimed before the other waiting suites are granted.
        const redTestQueued = [...runs.values()].some((r) => r.kind === "test" && r.phase === "queued" && mainRedOf(r) === "first");
        // 2026-12-10: the nightly's suite on main waits only for a test slot (no agent, no card).
        if (!redTestQueued) grantMainWaiting();
        const agentFull = usedSlots() >= maxRunning;
        if (agentFull && !testSlotFree()) return;
        // Something to claim: any queued run while an agent slot is free; with every agent slot
        // taken, only a queued test run that needs no agent slot (`promotable`). Otherwise no DB
        // read: an agent-only queue at full slots returns here, as before test slots.
        let anyQueued = false;
        for (const run of runs.values()) {
          if (promotable(run, agentFull)) anyQueued = true;
        }
        if (!anyQueued) {
          if (redTestQueued) grantMainWaiting();
          return;
        }
        // AFT-527: a queued run's account limit is what the windows say now, not what an earlier
        // read held (a usage check that reported the window allowed since lifts it here).
        yield* setObservedLimits(yield* readObservedLimits(Date.now()));
        const order = yield* CardRuns.live().pipe(withDb);
        const queues = new Map<string, LiveRun[]>();
        const tests = new Map<string, LiveRun[]>();
        // AFT-527 (review): the queued agent runs this pass leaves out (no live row, or their card
        // is not in their run's column) wait as `card-moved`, never as `dispatcher`.
        promoteSkipped.clear();
        const placed = new Set<string>();
        for (const row of order) {
          const run = runs.get(row.id);
          if (run === undefined) continue;
          if (run.kind === "test") {
            if (row.column !== "test") continue;
            const list = tests.get(row.projectId) ?? [];
            list.push(run);
            tests.set(row.projectId, list);
            continue;
          }
          // An e2e set-up run waits in Test (its card never leaves it), a review in Review; every
          // other agent run in In Progress. All go through the agent queue (a set-up is no test:
          // one-per-project does not apply).
          if (row.column !== (run.kind === "setup" ? "test" : run.kind === "review" ? "review" : "in_progress")) continue;
          placed.add(run.id);
          const list = queues.get(row.projectId) ?? [];
          list.push(run);
          queues.set(row.projectId, list);
        }
        for (const run of runs.values()) {
          if (run.kind !== "test" && run.phase === "queued" && !placed.has(run.id)) promoteSkipped.add(run.id);
        }
        // Card fields: the test queue serves higher priority first, then the oldest request.
        const priorityOfRun = new Map<string, number>();
        for (const row of order) priorityOfRun.set(row.id, priorityIndex(row.priority ?? DEFAULT_CARD_PRIORITY));
        // Harness 2026-12-15: while main is red, its red card's Test run goes before all of them.
        const queueKey = (r: LiveRun) => ({
          standing: r.kind === "test" ? mainRedOf(r) : null,
          priority: priorityOfRun.get(r.id) ?? 2,
          requestedAt: r.requestedAt,
        });
        const testBefore = (a: LiveRun, b: LiveRun): number => testQueueOrder(queueKey(a), queueKey(b));
        for (const list of tests.values()) list.sort(testBefore);
        const jumped: string[] = [];
        const claimed: LiveRun[] = [];
        // C1 §2: a retry waiting for its `not_before` is passed over (its timer promotes again).
        const nowMs = Date.now();
        for (;;) {
          const agentFree = usedSlots() < maxRunning;
          if (!agentFree && !testSlotFree()) break;
          let best: LiveRun | undefined;
          for (const list of agentFree ? queues.values() : []) {
            const head = list.find(
              (r) =>
                r.phase === "queued" &&
                runs.get(r.id) === r &&
                !retryWaiting(r.notBeforeMs, nowMs) &&
                threadIdle(r.threadId) &&
                !runBlocked(r),
            );
            if (head !== undefined && (best === undefined || head.requestedAt < best.requestedAt)) best = head;
          }
          for (const list of testSlotFree() ? tests.values() : []) {
            const head = list.find(
              (r) =>
                r.phase === "queued" &&
                // A run that needs its test-writing turn waits for an agent slot too.
                testClaimable({
                  testSlotFree: true,
                  agentSlotFree: agentFree,
                  wantsTurn: r.wantsTurn === true,
                  keyHeld: appKeyHeld(r),
                  // Another card's Test run waits while its project's main is red.
                  mainRedHeld: mainRedOf(r) === "held",
                }) &&
                runs.get(r.id) === r &&
                !retryWaiting(r.notBeforeMs, nowMs) &&
                threadIdle(r.threadId) &&
                // C1 §3: a test run's agent writes tests on the card's account (login stays exempt).
                !runLimited(r),
            );
            if (head !== undefined && (best === undefined || testBefore(head, best) < 0)) best = head;
          }
          if (best === undefined) break;
          best.phase = "starting";
          if (best.kind === "test") {
            best.claimedAtMs = nowMs;
            best.overdueInterruptedAtMs = undefined;
            activeTests.take(best);
            slotEvent("grant", best);
            // Its set-up takes no agent slot; a run already known to need its turn takes one now.
            best.slotless = best.wantsTurn !== true;
            // The red card's run went ahead of other waiting suites or Test runs: its activity says so.
            const self = best;
            if (
              mainRedOf(self) === "first" &&
              (mainWaiting.some((h) => h.mainRed !== true) ||
                [...runs.values()].some((r) => r !== self && passableTestRun(r)))
            ) {
              jumped.push(self.cardId);
            }
          }
          claimed.push(best);
        }
        // The other suites waiting for a slot, once the red card's Test run took its own.
        if (redTestQueued) grantMainWaiting();
        for (const cardId of jumped) yield* noteMainRedJump(cardId);
        for (const run of claimed) {
          yield* logRun(run.id, "starting");
          yield* forkStart(run);
          yield* changed(run.projectId);
        }
      }),
    ).pipe(Effect.catchCause(() => log("card queue promotion failed (database)")));

    /**
     * Every promotion is followed by a dispatch (C1): queued runs fill the slots first, then Todo
     * cards take what is left. The dispatch is requested only once `promoteQueue` has returned (its
     * permit released), in the background: a caller holding a project lock never waits on it.
     */
    const promote: Effect.Effect<void> = promoteQueue.pipe(Effect.andThen(Effect.suspend(() => requestDispatch())));

    // ---------------------------------------------------------------- C1 dispatcher

    /** `board.autoPull.<projectId>`, read once per project, then kept in step by `setAutoPull`. */
    const autoPullCache = new Map<string, boolean>();
    const autoPullOf = (projectId: string): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        const cached = autoPullCache.get(projectId);
        if (cached !== undefined) return Effect.succeed(cached);
        return Settings.get(projectKey(BOARD_AUTO_PULL_KEY_PREFIX, projectId)).pipe(
          withDb,
          Effect.map((raw) => parseFlag(raw, AUTO_PULL_DEFAULT)),
          Effect.tap((on) => Effect.sync(() => autoPullCache.set(projectId, on))),
          // Unreadable: off this time (fail closed), read again next time.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(false),
          ),
        );
      });
    /** Card fields: the To do cards aging raised at the last dispatch (card id → the raised priority). */
    const agedPriorities = new Map<string, CardPriority>();
    /** The last dispatch's waiting reasons, per auto-pull project (card id → why). */
    const todoWaiting = new Map<string, ReadonlyMap<string, TodoWaiting>>();
    /** Epoch ms of each project's last dispatched start (across projects, the longest idle goes first). */
    const lastDispatchedAt = new Map<string, number>();
    const dispatchLock = yield* Semaphore.make(1);
    /** A background dispatch is waiting for the lock: further requests ride on it. */
    let dispatchWaiting = false;
    /** Per project: when git last ran for reachability, and the dependency picture it ran for. */
    const lastRefresh = new Map<string, RefreshStamp>();
    /** Cards staged in Todo by an agent's create that it moves on itself (`holdFromDispatch`). */
    const heldFromDispatch = new Set<string>();
    /** C2 §3: the git sync's pre-start hook (`setBeforeDispatchStart`); none until boot sets it. */
    let beforeDispatchStart: (projectId: string) => Effect.Effect<void> = () => Effect.void;
    let runPlacement: Parameters<KanbanEngineShape["setRunPlacement"]>[0] = () => Effect.succeed({ where: "local" });
    /** AFT-610: the project env's vars and secrets for the harness's runs (`setProjectRunEnv`). */
    let projectRunEnvOf: (projectId: string) => Effect.Effect<ProjectRunEnv> = () => Effect.succeed(NO_RUN_ENV);
    const projectRunEnv = (projectId: string): Effect.Effect<ProjectRunEnv> =>
      projectRunEnvOf(projectId).pipe(Effect.orElseSucceed((): ProjectRunEnv => NO_RUN_ENV));
    /** AFT-628: where a project's suites run (`setTestRunner`); none: this Mac. */
    let testRunner: TestRunnerRouter | null = null;
    /**
     * AFT-628: a suite the project's Test placement sends to a runner machine: its outcome there
     * (the report kept in `spec.reportDir`, as a local run's), or null to run it on this Mac (this
     * Mac is the placement's, or the runner could not run it and this Mac may: the card says so).
     * A runner that could not run it when this Mac may not is the harness's error (no round).
     * `before` runs once the suite is known to go to a runner (the caller gives back its local
     * test slot there: the runner's own slots run it).
     */
    const placedSuite = (p: {
      readonly runId: string;
      readonly cardId: string | null;
      readonly projectId: string;
      /** The tree's root (its repository) and its base commit. */
      readonly root: string;
      readonly baseSha: string;
      /**
       * AFT-631: a card's own run, whose change decides the OS it needs (`osFor`). Main's whole
       * suite and its probes never: they run everything, so the project's fixed OS stands.
       */
      readonly byChange?: boolean;
      readonly spec: SuiteSpec;
      readonly before?: () => void;
    }): Effect.Effect<SuiteOutcome | null> =>
      Effect.gen(function* () {
        const router = testRunner;
        if (router === null) return null;
        const project = yield* Projects.get(p.projectId).pipe(withDb, Effect.option, Effect.map(Option.flatten));
        if (Option.isNone(project)) return null;
        const cardColumnDefId =
          p.cardId === null
            ? null
            : yield* Cards.get(p.cardId).pipe(
                withDb,
                Effect.map((c) => (Option.isSome(c) ? (c.value.columnDefId ?? null) : null)),
                Effect.orElseSucceed(() => null),
              );
        // AFT-631: what this change's run needs (its selected specs and checks), not only the project's fixed OS.
        const route = yield* router.route(
          p.projectId,
          project.value.path,
          p.byChange === true ? { tree: p.root, baseSha: p.baseSha } : undefined,
          cardColumnDefId,
        );
        if (route.kind === "this-mac") return null;
        const note = (line: string) =>
          p.cardId === null
            ? log(`run ${p.runId}: ${line}`)
            : CardActivity.add(p.cardId, line).pipe(withDb, Effect.ignore, Effect.andThen(changed(p.projectId)));
        if (route.kind === "none") {
          if (route.fallsBack) {
            yield* note(runnerNoneLine(route.why));
            return null;
          }
          return { kind: "error", message: runnerNoneCopy(route.why), harness: "runner slot" } satisfies SuiteOutcome;
        }
        const settings = yield* readTestSettings(p.projectId).pipe(
          withDb,
          Effect.map((s) => ({ setup: s.worktreeSetup, files: s.worktreeFiles, services: s.services })),
          Effect.orElseSucceed(() => ({ setup: "", files: "", services: "" })),
        );
        p.before?.();
        yield* note(runnerStartLine(route.name));
        yield* log(`run ${p.runId} suite on runner ${route.machineId}`);
        const result = yield* runSuiteRemotely({
          route,
          worktree: p.root,
          runId: p.runId,
          projectId: p.projectId,
          projectName: project.value.name,
          baseSha: p.baseSha,
          projectRoot: project.value.path,
          worktreeFiles: parseWorktreeFiles(settings.files),
          services: settings.services,
          setupCommand: settings.setup,
          spec: p.spec,
        });
        yield* log(`run ${p.runId} runner ${route.machineId}: ${result.refused === null ? result.outcome.kind : `refused at ${result.refused}`}`);
        if (result.refused !== null && route.fallsBack) {
          yield* note(runnerFallbackLine(route.name, result.refused));
          return null;
        }
        return result.outcome;
      });
    /** AFT-581: the base sync before a card is read against its base (`setSyncBase`); none until boot sets it. */
    let syncBaseHook: (projectId: string) => Effect.Effect<void> = () => Effect.void;
    /** P7f: the rules' watch's baseline on a save (`setRulesBaseline`); none until boot sets it. */
    let rulesBaselineHook: (projectId: string, rules: ReadonlyArray<BoardRule>) => Effect.Effect<void> = () => Effect.void;
    const syncBase = (projectId: string): Effect.Effect<void> =>
      syncBaseHook(projectId).pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)));

    /** Git runs here outside every project and git lock (`dispatchPick`, under `dispatchLock` only). */
    const reachability = makeReachability({
      autoPull: autoPullOf,
      root: (projectId) =>
        Projects.get(projectId).pipe(
          withDb,
          Effect.flatMap((project) =>
            Option.isNone(project)
              ? Effect.succeed(null)
              : // R9-8: never a git command on a project whose `.git` could redirect it elsewhere.
                requireProjectGitDir(project.value.path).pipe(
                  Effect.as(project.value.path as string | null),
                  Effect.catch(() => Effect.succeed(null)),
                ),
          ),
        ),
      cards: (projectId) => Cards.listByProject(projectId).pipe(withDb),
      worktrees: (projectId) => Worktrees.listByProject(projectId).pipe(withDb),
    });

    /**
     * A card an agent made with the board tools starts at its creating run's depth + 1, as the
     * agent's own move would; past `agentRunDepth` the dispatcher leaves it (C0 §5 caps hold).
     */
    const startDepthOf = (card: CardRow) =>
      Effect.gen(function* () {
        if (card.createdByAgent === null) return 0;
        if (card.createdByRunId === null) return 1;
        const run = yield* CardRuns.get(card.createdByRunId).pipe(withDb);
        // The creating run is gone (deleted with its card): counted as deep as allowed + 1 (fail closed).
        return Option.isSome(run) ? run.value.depth + 1 : cfg(card.projectId).agentRunDepth + 1;
      });

    /** Account blocks: needs login (memory), or a rejected rate limit until a future `resetsAt` (DB). */
    const accountBlocks = (nowMs: number) =>
      Effect.gen(function* () {
        // C1 §3: queued runs of the account wait for the same reset (`accountBlocked`). AFT-527: the
        // windows read now replace the limits read before, so a window reported allowed since lifts.
        if (yield* setObservedLimits(yield* readObservedLimits(nowMs))) yield* Effect.forkIn(promoteQueue, scope);
        return (accountId: string): AccountBlock | null => {
          if (accountNeedsLogin(accountId)) return { kind: "login" };
          const until = accountLimitedUntil(accountId, nowMs);
          return until === null ? null : { kind: "rate-limit", resetsAt: new Date(until).toISOString() };
        };
      });

    /** What `waiting` says, comparable: a board is signalled only when its cards' reasons changed. */
    const waitingKey = (waiting: ReadonlyMap<string, TodoWaiting>) =>
      JSON.stringify([...waiting.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

    /**
     * Starts one pick, under the project lock, after re-checking it: still in Todo, no attention,
     * no live run, auto-pull still on, and a slot free. Placed at the bottom of In progress (it never
     * jumps queued work), a `first`/`continue` run with no undo window. True when it started (or queued).
     */
    /** P7b: whether the board's first Started column has room (no WIP limit: always). */
    const wipFreeOf = (projectId: string) =>
      Effect.gen(function* () {
        const columns = columnsOf(projectId);
        if (columns.find((c) => c.countsAs === "in_progress")?.wip === undefined) return true;
        return (dispatchCapacity(columns, yield* Cards.listByProject(projectId).pipe(withDb)) ?? 1) > 0;
      });

    const dispatchStart = (
      cardId: string,
      projectId: string,
      depth: number,
      pickedDependsOn: ReadonlyArray<string>,
      stackedParent?: { readonly parentId: string; readonly parentSha: string },
    ) =>
      withProject(
        projectId,
        Effect.gen(function* () {
          const row = yield* Cards.get(cardId).pipe(withDb);
          // AFT-606: re-read as the picker read it: a goal's card with its goal's list, and
          // whether an open card waits on it (a loose follow-up is then pulled).
          const projectCards = yield* Cards.listByProject(projectId).pipe(withDb);
          const rowById = new Map(projectCards.map((c) => [c.id, c]));
          const effective = Option.isNone(row)
            ? null
            : { ...row.value, dependsOn: effectiveDependsOn(row.value, (id) => rowById.get(id)) };
          const wanted = waitedOnIds(
            projectCards.map((c) => ({ ...c, dependsOn: effectiveDependsOn(c, (id) => rowById.get(id)) })),
          ).has(cardId);
          const allowed = startStillAllowed({
            card: effective,
            projectId,
            pickedDependsOn,
            wanted,
            held: heldFromDispatch.has(cardId) || (Option.isSome(row) && columnAsks(row.value)),
            hasLiveRun: liveRunOf(cardId) !== undefined,
            // Harness 2026-12-13: re-checked as the pick counted it (a test turn that started
            // waiting meanwhile keeps its slot).
            slotFree: !dispatchHeld && dispatchSlotsFree() > 0,
            autoPull: yield* autoPullOf(projectId),
            wipFree: yield* wipFreeOf(projectId),
            satisfied: reachability.satisfied,
            ...(stackedParent === undefined ? {} : { canStack: (id, depId) => id === cardId && depId === stackedParent.parentId }),
          });
          if (!allowed || Option.isNone(row)) return false;
          const card = row.value;
          if (stackedParent !== undefined) {
            const parentStack = yield* StackDb.getStackEntry(stackedParent.parentId).pipe(withDb, Effect.catchCause(() => Effect.succeed(null)));
            // Leave `parentSyncedSha` empty until `createWorktree` actually merges `parentSha` into the child worktree.
            yield* StackDb.upsertStackEntry({
              cardId: card.id,
              projectId,
              parentCardId: stackedParent.parentId,
              parentSyncedSha: "",
              stackRootId: parentStack?.stackRootId ?? stackedParent.parentId,
              updatedAt: new Date().toISOString(),
            }).pipe(withDb, Effect.catchCause(() => Effect.void));
          }
          const bottom = (yield* Cards.neighbours(projectId, "in_progress").pipe(withDb)).length;
          // P7b: a pulled card lands in the first Started column (the one whose WIP the pull counts).
          yield* placeCard(card, "in_progress", bottom, null).pipe(withDb);
          // Owner ruling "only me": a card a non-owner wrote runs as them, never as this Mac.
          const starter = dispatchCaller(card.nonOwnerAuthor);
          const run = yield* insertLive(card, card.threadId === null ? "first" : "continue", "queued", {
            caller: starter.caller,
            starterAccountId: starter.starterAccountId,
            reserved: false,
            fromColumn: card.column,
            fromRank: card.rank,
            startsAtMs: null,
            inherited: { depth },
          });
          // `insertLive` published the run as queued: a promotion may have claimed it meanwhile
          // (it is then `starting` and started); only a run still queued is admitted here.
          const admitted = run.phase === "queued" && slotFree(run) && threadIdle(run.threadId) && !accountLimited(run.accountId);
          if (admitted) {
            run.phase = "starting";
            yield* logRun(run.id, "starting");
            yield* forkStart(run);
          } else if (run.phase === "queued") {
            yield* logRun(run.id, "queued");
          }
          yield* CardActivity.add(card.id, CardActivity.DISPATCHER_STARTED_LINE).pipe(withDb);
          return true;
        }),
      );

    /** A card the picker chose, with what its start re-checks. */
    type DispatchPicked = {
      readonly cardId: string;
      readonly projectId: string;
      readonly depth: number;
      readonly dependsOn: ReadonlyArray<string>;
      readonly stackedParent?: { readonly parentId: string; readonly parentSha: string };
    };

    /**
     * A pass's pick (under `dispatchLock`): read settings and the DB, refresh reachability (git),
     * pick. Only auto-pull projects with Todo cards are looked at. The starts come later
     * (`dispatchStarts`), after the pre-start git sync ran with no lock held (`runDispatchPass`).
     */
    const dispatchPick = Effect.gen(function* () {
      const nowMs = Date.now();
      const projects = yield* Projects.list().pipe(withDb);
      const inputs: DispatchProject[] = [];
      const titles = new Map<string, string>();
      const doneCards = new Set<string>();
      const depths = new Map<string, number>();
      /** Each Todo card's `dependsOn` as the picker sees it (re-checked at its start). */
      const pickedDeps = new Map<string, ReadonlyArray<string>>();
      const projectOfCard = new Map<string, string>();
      // A card whose chat a thread move holds waits: its run would fail ThreadBusy (and requeue)
      // until the move ends, and a committed move deletes the card under it.
      const moveFrozen = yield* ThreadMoves.frozenThreadIds().pipe(withDb);
      // UI v3 P8a: an archived board's cards are never pulled (its auto-pull reads as off).
      const archived = yield* Projects.archivedIds.pipe(withDb);
      for (const project of projects) {
        const autoPull = !archived.has(project.id) && (yield* autoPullOf(project.id));
        const listed = yield* Cards.listByProject(project.id).pipe(withDb);
        // AFT-606: each card's dependencies as the dispatcher reads them: a goal's card waits on
        // its goal's list too (a phase 2 goal on phase 1).
        const rowById = new Map(listed.map((c) => [c.id, c]));
        const cards = listed.map((c) => {
          const deps = effectiveDependsOn(c, (id) => rowById.get(id));
          return deps === c.dependsOn ? c : { ...c, dependsOn: deps };
        });
        // AFT-606: what an open card waits on: a loose follow-up among it is pulled.
        const wanted = waitedOnIds(cards);
        // 2026-12-08: a follow-up card is never auto-pulled (the weekly batch collects it), even
        // when the owner moved it into To do, unless an open card waits on it (AFT-606); the
        // weekly card (`follow-up-batch`) is.
        const todo = cards.filter(
          (c) =>
            autoPullable(c, wanted.has(c.id)) &&
            !heldFromDispatch.has(c.id) &&
            // P7b: a To do column that asks a person is never pulled from.
            !columnAsks(c) &&
            (c.threadId === null || !moveFrozen.has(c.threadId)),
        );
        // AFT-564: auto-pull off, the pass still reads the dependencies of Todo cards that have
        // some, so the board can say which are ready ("Ready, auto-pull is off: start"); it never
        // starts them (`pickNext` skips a project with auto-pull off).
        if (todo.length === 0 || (!autoPull && !todo.some((c) => c.dependsOn.length > 0))) {
          if (todoWaiting.delete(project.id)) yield* changed(project.id);
          continue;
        }
        for (const c of cards) {
          titles.set(c.id, c.title);
          if (c.column === "done") doneCards.add(c.id);
          // AFT-606: a goal counts as Done once its cards are (its stored column is Backlog).
          if (c.kind === "goal" && goalStatusOf(childrenOf(cards, c.id)).column === "done") doneCards.add(c.id);
        }
        if (todo.some((c) => c.dependsOn.length > 0)) {
          // AFT-606: a goal dependency changes with its cards' columns (its own stays Backlog).
          const keyed = cards.map((c) =>
            c.kind === "goal" ? { id: c.id, column: childrenOf(cards, c.id).map((k) => k.column).join("+") } : c,
          );
          const key = `${autoPull ? "on" : "off"}|${reachabilityKey(todo, keyed)}`;
          const last = lastRefresh.get(project.id);
          if (refreshDue(last, key, nowMs)) {
            // A failed git call is not stamped: the next dispatch retries it.
            if (yield* reachability.refresh(project.id, { whenOff: !autoPull })) lastRefresh.set(project.id, { atMs: nowMs, key });
            else lastRefresh.delete(project.id);
          }
        }
        const entries = [];
        // Card fields (aging): when each Todo card last entered To do.
        const since = yield* Cards.todoSince(todo.map((c) => c.id)).pipe(withDb);
        for (const c of todo) {
          const depth = yield* startDepthOf(c);
          depths.set(c.id, depth);
          pickedDeps.set(c.id, c.dependsOn);
          projectOfCard.set(c.id, project.id);
          entries.push({
            id: c.id,
            title: c.title,
            attention: c.attention,
            accountId: c.accountId,
            dependsOn: c.dependsOn,
            overDepth: agentMoveTooDeep({
              toColumn: "in_progress",
              depth,
              agentRunDepth: cfg(project.id).agentRunDepth,
              ownCard: false,
              reviewStarts: false,
            }),
            priority: c.priority,
            waitingSinceMs: since.get(c.id) ?? null,
          });
        }
        inputs.push({
          id: project.id,
          autoPull,
          lastDispatchedAt: lastDispatchedAt.get(project.id) ?? null,
          todo: entries,
          capacity: dispatchCapacity(columnsOf(project.id), cards),
        });
      }
      // Card fields: what aging raised, for the board (only a change is signalled).
      const aged = new Map<string, CardPriority>();
      for (const project of inputs) {
        // Aging raises only what the dispatcher picks from (an auto-pull project's To do).
        if (!project.autoPull) continue;
        for (const t of project.todo) {
          const p = pickPriority(t, nowMs);
          if (p !== (t.priority ?? DEFAULT_CARD_PRIORITY)) aged.set(t.id, p);
        }
      }
      const agedChanged =
        aged.size !== agedPriorities.size || [...aged].some(([id, p]) => agedPriorities.get(id) !== p);
      agedPriorities.clear();
      for (const [id, p] of aged) agedPriorities.set(id, p);
      if (agedChanged) for (const project of inputs) yield* changed(project.id);
      if (inputs.length === 0) return [];
      const accountBlock = yield* accountBlocks(nowMs);
      // Board Workflow v2.1: allow single-parent `dependsOn` stacking when project opts in via `aftermath.workflow.json`.
      const stackableParents = new Map<string, { readonly parentId: string; readonly parentSha: string }>();
      for (const project of projects) {
        if (!existsSync(join(project.path, WORKFLOW_CONFIG_FILE))) continue;
        const wf = yield* loadWorkflowConfig(project.path).pipe(Effect.catchCause(() => Effect.succeed(null)));
        if (wf === null || isWorkflowConfigError(wf) || !wf.merge.allowStackedDeps) continue;
        const projCards = yield* Cards.listByProject(project.id).pipe(withDb);
        const projWts = yield* Worktrees.listByProject(project.id).pipe(withDb);
        const byId = new Map(projCards.map((c) => [c.id, c]));
        const wtByCard = new Map(projWts.filter((w) => w.cardId !== null && w.state === "active").map((w) => [w.cardId!, w]));
        for (const c of projCards) {
          if (c.column !== "todo" || c.dependsOn.length !== 1) continue;
          const parent = byId.get(c.dependsOn[0]!);
          const parentWt = parent === undefined ? undefined : wtByCard.get(parent.id);
          if (parent === undefined || parentWt === undefined) continue;
          const parentSha = yield* Effect.promise(
            () =>
              new Promise<string | null>((resolve) => {
                import("node:child_process").then(({ execFile }) => {
                  execFile("git", ["-C", parentWt.path, "rev-parse", "HEAD"], { timeout: 5_000 }, (err, out) =>
                    resolve(err === null ? out.trim() : null),
                  );
                });
              }),
          );
          const elig = evaluateStackEligibility({
            card: { id: c.id, column: c.column, dependsOn: c.dependsOn, attention: c.attention },
            parent: { id: parent.id, column: parent.column, attention: parent.attention, branchSha: parentSha },
            config: wf.merge,
          });
          if (elig.eligible) stackableParents.set(c.id, { parentId: elig.parentId, parentSha: elig.parentSha });
        }
      }
      const pick = pickNext({
        freeSlots: dispatchSlotsFree(),
        nowMs,
        projects: inputs,
        satisfied: reachability.satisfied,
        canStack: (cardId, depId) => stackableParents.get(cardId)?.parentId === depId,
        titleOf: (id) => titles.get(id) ?? id,
        isDone: (id) => doneCards.has(id),
        accountBlock,
      });
      for (const project of inputs) {
        const waiting = new Map<string, TodoWaiting>();
        for (const todo of project.todo) {
          const why = pick.waiting.get(todo.id);
          if (why !== undefined) waiting.set(todo.id, why);
        }
        const before = todoWaiting.get(project.id);
        todoWaiting.set(project.id, waiting);
        if (before === undefined || waitingKey(before) !== waitingKey(waiting)) yield* changed(project.id);
      }
      return pick.start.flatMap((cardId): DispatchPicked[] => {
        const projectId = projectOfCard.get(cardId);
        if (projectId === undefined) return [];
        const stackedParent = stackableParents.get(cardId);
        return [
          {
            cardId,
            projectId,
            depth: depths.get(cardId) ?? 0,
            dependsOn: pickedDeps.get(cardId) ?? [],
            ...(stackedParent === undefined ? {} : { stackedParent }),
          },
        ];
      });
    });

    /** Starts a pass's picks (under `dispatchLock`), each re-checked under its project's lock. */
    const dispatchStarts = (picks: ReadonlyArray<DispatchPicked>) =>
      Effect.gen(function* () {
        for (const p of picks) {
          const started = yield* dispatchStart(p.cardId, p.projectId, p.depth, p.dependsOn, p.stackedParent);
          if (!started) continue;
          lastDispatchedAt.set(p.projectId, Date.now());
          yield* changed(p.projectId);
        }
      });

    /**
     * One pass: pick under `dispatchLock`, then (C2 §3) each picked project's checkout synced with
     * the lock RELEASED, so a slow fetch (the hook waits up to `DISPATCH_WAIT_MS`) never stalls
     * another pass, then the starts under the lock again, each re-checked (`dispatchStart`). The
     * hook bounds its own wait; a failure never stops a start.
     */
    const dispatch = (): Effect.Effect<void> =>
      runDispatchPass({
        lock: dispatchLock,
        pick: Effect.suspend(() => {
          dispatchWaiting = false;
          return dispatchHeld ? Effect.succeed([]) : dispatchPick;
        }),
        projectOf: (p: DispatchPicked) => p.projectId,
        beforeStart: (projectId) => beforeDispatchStart(projectId),
        start: dispatchStarts,
        onHookFailure: log("git sync before a start failed"),
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("card dispatch failed"),
        ),
      );

    const requestDispatch = (): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (dispatchWaiting) return Effect.void;
        dispatchWaiting = true;
        return dispatch().pipe(Effect.forkIn(scope), Effect.asVoid);
      });

    const setAutoPull = (projectId: string, on: boolean) =>
      Effect.gen(function* () {
        yield* Settings.set(projectKey(BOARD_AUTO_PULL_KEY_PREFIX, projectId), on ? "true" : "false").pipe(
          withDb,
          Effect.orDie,
        );
        autoPullCache.set(projectId, on);
        // Review 2026-12-21: the red cards parked in Needs you only because auto-pull was off go back
        // to the dispatcher.
        if (on) yield* withProject(projectId, releaseMainRedAutoPullHold(projectId).pipe(Effect.orDie, withDb));
        yield* changed(projectId);
        // Off too (AFT-564): the pass works out which Todo cards are ready while auto-pull is off.
        yield* requestDispatch();
      });

    /** The undo window closed: start (a reserved slot, idle thread) or queue. */
    const windowClosed = (runId: string) =>
      Effect.gen(function* () {
        const run = runs.get(runId);
        if (run === undefined || run.phase !== "window") return;
        agentWindows.delete(run.id);
        if (run.kind === "test") {
          // A test always queues: the promotion that follows claims it when a test slot is free.
          const ok = yield* CardRuns.setState(run.id, "pending", "queued").pipe(withDb);
          if (!ok) {
            yield* forget(run);
            return;
          }
          run.phase = "queued";
          yield* logRun(run.id, "queued");
          return;
        }
        if (run.reserved && threadIdle(run.threadId) && !accountLimited(run.accountId)) {
          run.phase = "starting";
          yield* logRun(run.id, "starting");
          yield* forkStart(run);
          return;
        }
        const ok = yield* CardRuns.setState(run.id, "pending", "queued").pipe(withDb);
        if (!ok) {
          yield* forget(run);
          return;
        }
        run.phase = "queued";
        run.reserved = false;
        yield* logRun(run.id, "queued");
      }).pipe(
        // The DB refused: the run must never stay in `window` (a reserved one would hold a slot
        // forever, an unreserved one would show Queued forever). It is forgotten (the slot is
        // freed) and the card shows `failed` from memory; the row is closed best effort (a row
        // left `pending` is interrupted by the next boot).
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.gen(function* () {
                const run = runs.get(runId);
                if (run === undefined) return;
                yield* forget(run);
                unsaved.set(run.cardId, WINDOW_FAILED_MESSAGE);
                yield* log(`card run ${run.id} window close not saved (database)`);
                yield* CardRuns.setState(run.id, ["pending", "queued"], "failed", {
                  error: WINDOW_FAILED_MESSAGE,
                  failureClass: classifyFailure(WINDOW_FAILED_MESSAGE, null, null, Date.now()),
                  endedAt: now(),
                }).pipe(
                  withDb,
                  Effect.andThen(Cards.setAttention(run.cardId, "failed", WINDOW_FAILED_MESSAGE).pipe(withDb)),
                  Effect.andThen(Effect.sync(() => unsaved.delete(run.cardId))),
                  Effect.catchCause(() => Effect.void),
                );
              }),
        ),
      );

    const forkUndo = (run: LiveRun) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.sleep(Duration.millis(START_UNDO_MS)).pipe(
          Effect.andThen(withProject(run.projectId, windowClosed(run.id))),
          Effect.andThen(changed(run.projectId)),
          Effect.andThen(promote),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} window failed`),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (undoFibers.get(run.id) === fiber) undoFibers.delete(run.id);
            }),
          ),
          Effect.forkIn(scope),
        );
        undoFibers.set(run.id, fiber);
      });

    interface Snapshot {
      readonly title: string;
      readonly description: string;
      readonly contentRev: number;
    }

    const insertLive = (
      card: CardRow,
      kind: CardRunKind,
      phase: LiveRun["phase"],
      opts: {
        reserved: boolean;
        fromColumn: BoardColumn | null;
        fromRank: string | null;
        startsAtMs: number | null;
        /** Default: the card now (a board run re-writes it when it actually starts). */
        snapshot?: Snapshot;
        /** An agent's board-tool move: the run's depth and the agent's label. Default: the owner's (0). */
        agent?: { readonly depth: number; readonly label: string };
        /**
         * A pipeline step's run (`pipelineStart`): the ended run's depth, with no agent label.
         * Ignored when `agent` is given.
         */
        inherited?: { readonly depth: number };
        /** Who started it (Task 5b fix round 3). */
        caller: TurnCaller;
        /** Remote final wave M1: the remote account that started it (absent: this Mac). */
        starterAccountId?: string | undefined;
        /**
         * C1 §2: a retry: its chain's count (the failed run's + 1) and its `not_before`. C1 §3: a
         * rate-limit requeue keeps the count and carries the streak + 1. C1 §5: a restart-resume
         * keeps the interrupted run's count, streak (and a `not_before` still ahead).
         */
        retry?: {
          readonly count: number;
          readonly notBeforeMs: number | null;
          readonly rateLimitStreak: number;
          /** A retry's failed run (absent for a restart-resume). */
          readonly failed?: { readonly cls: FailureClass; readonly atMs: number };
        };
        /** C1 §5: made by a restart-resume at this epoch ms (the crash-loop guard reads it). */
        resumedAtMs?: number;
      },
    ) =>
      Effect.gen(function* () {
        const requestedAt = now();
        const depth = opts.agent?.depth ?? opts.inherited?.depth ?? 0;
        const retryCount = opts.retry?.count ?? 0;
        const rateLimitStreak = opts.retry?.rateLimitStreak ?? 0;
        const notBeforeMs = opts.retry?.notBeforeMs ?? null;
        const resumedAtMs = opts.resumedAtMs ?? null;
        const snapshot = opts.snapshot ?? {
          title: card.title,
          description: card.description,
          contentRev: card.contentRev,
        };
        const row = yield* CardRuns.insert({
          id: randomUUID(),
          cardId: card.id,
          kind,
          state: phase === "window" ? "pending" : "queued",
          fromColumn: opts.fromColumn,
          fromRank: opts.fromRank,
          titleSnapshot: snapshot.title,
          descriptionSnapshot: snapshot.description,
          contentRev: snapshot.contentRev,
          requestedAt,
          startsAt: opts.startsAtMs === null ? null : new Date(opts.startsAtMs).toISOString(),
          depth,
          retryCount,
          notBefore: notBeforeMs,
          caller: opts.caller,
          starterAccountId: opts.starterAccountId ?? null,
          resumedAt: resumedAtMs,
          rateLimitStreak,
        }).pipe(withDb);
        if (card.attention !== null) yield* Cards.setAttention(card.id, null, null).pipe(withDb);
        unsaved.delete(card.id);
        const run: LiveRun = {
          id: row.id,
          cardId: card.id,
          projectId: card.projectId,
          kind,
          phase,
          test: null,
          review: null,
          fix: null,
          reserved: opts.reserved,
          startsAtMs: opts.startsAtMs,
          requestedAt,
          threadId: card.threadId,
          turnId: null,
          accountId: card.accountId,
          clearedAttention: card.attention === null ? null : { attention: card.attention, lastError: card.lastError },
          fromColumnDefId: opts.fromColumn === null ? null : (card.columnDefId ?? null),
          depth,
          byAgent: opts.agent?.label ?? null,
          caller: opts.caller,
          starterAccountId: opts.starterAccountId,
          retryCount,
          rateLimitStreak,
          notBeforeMs,
          resumedAtMs,
          retryClass: opts.retry?.failed?.cls ?? null,
          retryFailedAtMs: opts.retry?.failed?.atMs ?? null,
        };
        runs.set(run.id, run);
        return run;
      });

    /**
     * A move into Test (e2e): the card is placed and a `test` run records the intent behind the
     * same undo window as a move into In progress. It reserves no agent slot; Undo puts the card
     * back where it was (`fromColumn`/`fromRank`). Called under the project lock.
     */
    const requestTest = (
      card: CardRow,
      toIndex: number,
      caller: TurnCaller,
      starterAccountId: string | undefined,
      agent?: { readonly depth: number; readonly label: string },
      inherited?: { readonly depth: number },
    ) =>
      Effect.gen(function* () {
        yield* placeCard(card, "test", toIndex).pipe(withDb);
        const run = yield* insertLive(card, "test", "window", {
          caller,
          starterAccountId,
          reserved: false,
          fromColumn: card.column,
          fromRank: card.rank,
          startsAtMs: Date.now() + START_UNDO_MS,
          ...(agent === undefined ? {} : { agent }),
          ...(inherited === undefined ? {} : { inherited }),
        });
        yield* forkUndo(run);
        yield* logRun(run.id, "pending");
        return { runId: run.id, queued: false, undoMs: START_UNDO_MS };
      });

    /**
     * Pipeline: a card in Review gets a `review` run (called under the project lock, the card
     * already placed). Null, and nothing starts, while "Run the pipeline automatically" is off or
     * the card never ran (no thread: nothing to review, Review Focus 3; `reviewWouldStart`), or a
     * run is live. With
     * `window`, the same undo window as a move into In progress; Undo only cancels the review (the
     * card stays in Review). Without (Retry review), admitted at once like `resume`. Its
     * `threadId` is the card's own thread until its start makes the review thread, so it waits for
     * the implementer's turn (a self-move's tail included).
     */
    const requestReview = (
      card: CardRow,
      p: {
        readonly window: boolean;
        readonly caller: TurnCaller;
        readonly starterAccountId: string | undefined;
        readonly agent?: { readonly depth: number; readonly label: string } | undefined;
        /** After a completed run: that run's depth (`pipelineStart`). */
        readonly inherited?: { readonly depth: number } | undefined;
        /** A move's own read of the pipeline switch (`move`); else the switch as it is now. */
        readonly pipelineOn?: boolean | undefined;
      },
    ): Effect.Effect<StartInfo | null> =>
      Effect.gen(function* () {
        const pipelineOn = p.pipelineOn ?? cfg(card.projectId).autoPipeline;
        if (!reviewWouldStart({ autoPipeline: pipelineOn, cardThreadId: card.threadId }) || liveRunOf(card.id) !== undefined) return null;
        // P7b: a Review column that waits for a person (`ask`, `none`) starts no review there; the
        // card as stored now (a caller's row may predate the move that placed it).
        const placed = Option.getOrElse(yield* Cards.get(card.id).pipe(withDb), () => card);
        if (placed.column === "review" && columnWaits(columnOfCard(placed))) return null;
        const common = {
          caller: p.caller,
          starterAccountId: p.starterAccountId,
          fromColumn: null,
          fromRank: null,
          ...(p.agent === undefined ? {} : { agent: p.agent }),
          ...(p.inherited === undefined ? {} : { inherited: p.inherited }),
        };
        if (p.window) {
          const reserved = slotFree();
          const run = yield* insertLive(card, "review", "window", {
            ...common,
            reserved,
            startsAtMs: Date.now() + START_UNDO_MS,
          });
          // A pipeline review: unchanged content reuses the last `changes` verdict (`reusedVerdict`).
          run.reuseVerdict = true;
          yield* forkUndo(run);
          yield* logRun(run.id, "pending");
          return { runId: run.id, queued: !reserved, undoMs: START_UNDO_MS };
        }
        const run = yield* insertLive(card, "review", "queued", { ...common, reserved: false, startsAtMs: null });
        const admitted = slotFree(run) && threadIdle(run.threadId) && !accountLimited(run.accountId);
        if (admitted) {
          run.phase = "starting";
          yield* logRun(run.id, "starting");
          yield* forkStart(run);
        } else {
          yield* logRun(run.id, "queued");
        }
        return { runId: run.id, queued: !admitted, undoMs: 0 };
      });

    /**
     * Pipeline: a `fix` run on the card's implement thread, prompted with `source` (called under
     * the project lock, the card already in In progress). The same undo window and slot rules as a
     * move into In progress. `card` is the card as the step found it: a card coming from Review is
     * put back there by Undo; one already in In progress stays, and Undo puts back the attention
     * `card` carries (the test failure, so Resume still sends the report).
     */
    const requestFix = (
      card: CardRow,
      source: FixSource,
      caller: TurnCaller,
      starterAccountId: string | undefined,
      inherited: { readonly depth: number },
    ): Effect.Effect<StartInfo> =>
      Effect.gen(function* () {
        const reserved = slotFree();
        const back = card.column !== "in_progress";
        const run = yield* insertLive(card, "fix", "window", {
          caller,
          starterAccountId,
          reserved,
          fromColumn: back ? card.column : null,
          fromRank: back ? card.rank : null,
          startsAtMs: Date.now() + START_UNDO_MS,
          inherited,
        });
        run.fix = source;
        yield* forkUndo(run);
        yield* logRun(run.id, "pending");
        return { runId: run.id, queued: !reserved, undoMs: START_UNDO_MS };
      });

    /**
     * C3 §2 step 5, §2a: the merge queue sends a Done card back to work (called under the project
     * lock; the writes are `mergeSendBackWrite`). With a round left a fix run starts with the note.
     * False (nothing changed) when the card is no longer in Done or a run of it is live.
     */
    const mergeSendBack: KanbanEngineShape["mergeSendBack"] = (cardId, back) =>
      Effect.gen(function* () {
        const found = yield* Cards.get(cardId).pipe(withDb);
        if (Option.isNone(found) || found.value.column !== "merge" || liveRunOf(cardId) !== undefined) return false;
        const card = found.value;
        const fix = yield* mergeSendBackWrite(card, back, cfg(card.projectId)).pipe(withDb);
        if (fix !== null) {
          // Undo of this fix leaves the note on the card (Resume then has it).
          yield* requestFix(
            { ...card, column: "in_progress", attention: "failed", lastError: back.note },
            { cause: "review", report: fix.report },
            "local",
            undefined,
            { depth: 0 },
          );
        }
        return true;
      });

    /**
     * Pipeline: starts the step `ended`'s end decided, under the project lock, after `settle` (so
     * `ended` is forgotten): only while the card is still where that end left it, with no live run.
     * Approved: Review → Test (e2e) with its test run. Changes: the round is counted, the card goes
     * to In progress with a fix run. Tests failed (the card already in In progress, its round
     * counted): a fix run. A step that fails with no run live leaves the card for the owner with an
     * attention by where it now is (`stepFailureAttention`: a test failure gets its `tests-failed`
     * back), never idle with no Resume.
     */
    /** The attention a failed run of `kind` leaves on its card (the column's own failure badge). */
    const failedAttentionOf = (kind: CardRunKind): CardAttention =>
      kind === "review" ? "review-error" : kind === "test" || kind === "setup" ? "test-error" : "failed";

    /**
     * C1 §2: the failed run's retry, under the project lock after `settle` (so `ended` is
     * forgotten): a `queued` run of the same kind (`retryKind`) carrying the chain's count + 1 and
     * `not_before`, made only while the card is still in the run's column with no other live run
     * (`retryAllowed`). It spends no auto round, sets no attention, and keeps the ended run's
     * caller and depth; a fix keeps its prompt source. A timer promotes once `not_before` passes.
     * When it cannot be made, the card gets the failure the end skipped (never idle with no Resume).
     */
    const startRetry = (ended: LiveRun, step: RetryStep): Effect.Effect<void> =>
      Effect.gen(function* () {
        const current = yield* Cards.get(ended.cardId).pipe(withDb);
        const kind = retryKind(ended.kind);
        const card = Option.getOrNull(current);
        if (kind === null || card === null || !retryAllowed(card, runColumn(ended.kind), liveRunOf(ended.cardId) !== undefined)) {
          if (card !== null && liveRunOf(ended.cardId) === undefined && card.column === runColumn(ended.kind)) {
            yield* Cards.setAttention(ended.cardId, failedAttentionOf(ended.kind), step.error).pipe(withDb);
          }
          return;
        }
        // C1 §5: a transient failure the Mac's sleep caused, reported after the wake: no backoff
        // (once per chain and wake, `wakeRetryNotBefore`).
        const failedAtMs = Date.now();
        const notBefore = wakeRetryNotBefore({
          cls: step.cls,
          notBefore: step.notBefore,
          failedAtMs,
          failedRunNotBeforeMs: ended.notBeforeMs,
          power,
        });
        const run = yield* insertLive(card, kind, "queued", {
          caller: ended.caller,
          starterAccountId: ended.starterAccountId,
          reserved: false,
          fromColumn: null,
          fromRank: null,
          startsAtMs: null,
          inherited: { depth: ended.depth },
          retry: step.rateLimit
            ? {
                count: ended.retryCount,
                notBeforeMs: notBefore,
                rateLimitStreak: ended.rateLimitStreak + 1,
                failed: { cls: step.cls, atMs: failedAtMs },
              }
            : { count: ended.retryCount + 1, notBeforeMs: notBefore, rateLimitStreak: 0, failed: { cls: step.cls, atMs: failedAtMs } },
        });
        if (kind === "fix") run.fix = ended.fix;
        yield* logRun(
          run.id,
          step.rateLimit ? `queued:rate-limit:${run.rateLimitStreak}` : `queued:retry:${run.retryCount}`,
        );
        yield* Effect.sleep(Duration.millis(Math.max(0, notBefore - Date.now()) + TIMER_MARGIN_MS)).pipe(
          Effect.andThen(changed(run.projectId)),
          Effect.andThen(promote),
          Effect.forkIn(scope),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log(`card run ${ended.id} retry not queued`).pipe(
                Effect.andThen(
                  liveRunOf(ended.cardId) !== undefined
                    ? Effect.void
                    : Cards.setAttention(ended.cardId, failedAttentionOf(ended.kind), step.error).pipe(withDb),
                ),
                Effect.catchCause(() => Effect.void),
              ),
        ),
      );

    const startStep = (ended: LiveRun, step: PipelineStep | null): Effect.Effect<void> =>
      step === null
        ? Effect.void
        : step.kind === "retry"
        ? startRetry(ended, step)
        : Effect.gen(function* () {
            const current = yield* Cards.get(ended.cardId).pipe(withDb);
            if (Option.isNone(current) || liveRunOf(ended.cardId) !== undefined) return;
            const card = current.value;
            // The step's run keeps the ended run's depth (an agent's chain never restarts at 0).
            const inherited = pipelineStart(ended);
            if (step.kind === "already-on-main") {
              const did = yield* alreadyOnMainWrite(card.id, step.outcome).pipe(withDb);
              yield* logRun(ended.id, `already-on-main:${did}`);
              if (did !== "closed") return;
              // As after a passed suite: its sub-chats end, and dependents may start.
              yield* cardThreads.doneCard(card.id);
              yield* Effect.suspend(() => requestDispatch());
              return;
            }
            if (step.kind === "light-done") {
              if (card.column !== "review") return;
              yield* skipTestWrite(card, step.line ?? LIGHT_DONE_LINE, mergeHooks !== null).pipe(withDb);
              yield* logRun(ended.id, step.line === undefined ? "pipeline:light-done" : "pipeline:no-e2e");
              // Card sub-chats: its agents end with the work, as after a passed suite.
              yield* cardThreads.doneCard(card.id);
              return;
            }
            if (step.kind === "retest") {
              if (card.column !== "test") return;
              const requested = yield* requestTest(card, 0, ended.caller, ended.starterAccountId, undefined, inherited);
              // Review 2026-12-13: the re-run belongs to this one run only (an undone or replaced
              // run never hands it to a later test run of the card, which runs its full selection).
              if (step.rerun !== undefined) pendingRerun.set(requested.runId, step.rerun);
              yield* logRun(ended.id, "pipeline:retest");
              return;
            }
            if (step.kind === "review") {
              // Harness 2026-12-13: the review of the product code a suite settle found
              // unreviewed, behind the same undo window as any pipeline review. None starts
              // (the pipeline turned off meanwhile): the card keeps `review-error` and the finding.
              if (card.column !== "review") return;
              const review = yield* requestReview(card, {
                window: true,
                caller: ended.caller,
                starterAccountId: ended.starterAccountId,
                inherited,
              });
              yield* logRun(ended.id, review === null ? "pipeline:review:none" : "pipeline:review");
              return;
            }
            if (step.kind === "test") {
              if (card.column !== "review") return;
              yield* requestTest(card, 0, ended.caller, ended.starterAccountId, undefined, inherited);
              yield* logRun(ended.id, "pipeline:test");
              yield* CardActivity.addAfter(card.id, REVIEW_APPROVED_LINE).pipe(withDb);
              return;
            }
            if (step.kind === "secret-fix") {
              const start = secretFixStart(step, card.column);
              if (start === null) return;
              // Undo of this fix puts `secret-found` back (the card stays in In progress).
              yield* requestFix(
                { ...card, ...start.undoAttention },
                start.source,
                ended.caller,
                ended.starterAccountId,
                inherited,
              );
              yield* logRun(ended.id, "pipeline:fix:secret");
              yield* CardActivity.addAfter(card.id, start.line).pipe(withDb);
              return;
            }
            if (step.kind === "hand-in-fix") {
              // AFT-608: the card stayed in In progress at its hand-in; its agent gets the checks'
              // output (no round: the refusals have their own cap). Undo leaves the card there.
              if (card.column !== "in_progress") return;
              yield* requestFix(card, step.source, ended.caller, ended.starterAccountId, inherited);
              yield* logRun(ended.id, "pipeline:fix:checks");
              return;
            }
            if (step.source.cause === "review") {
              if (card.column !== "review") return;
              yield* Cards.setAutoRounds(card.id, step.round).pipe(withDb);
              yield* placeCard(card, "in_progress", 0).pipe(withDb);
              yield* requestFix(card, step.source, ended.caller, ended.starterAccountId, inherited);
            } else {
              if (card.column !== "in_progress") return;
              // Undo of this fix puts the failure back (Resume then sends the report).
              yield* requestFix(
                { ...card, attention: "tests-failed", lastError: TESTS_FAILED_COPY },
                step.source,
                ended.caller,
                ended.starterAccountId,
                inherited,
              );
            }
            yield* logRun(ended.id, `pipeline:fix:${step.source.cause}`);
            yield* CardActivity.addAfter(
              card.id,
              step.source.cause === "review"
                ? reviewFixLine(step.source.report, step.round, step.limit)
                : fixRunLine(step.source.cause, step.round, step.limit),
            ).pipe(withDb);
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : log(`card run ${ended.id} pipeline step not started`).pipe(
                    // The card may already have moved (Review → In progress / Test): with no run
                    // live it gets an attention by where it is now, never idle with no way on. Both
                    // callers hold the project lock; the live-run check still sits right before the
                    // write (after the read), so a run started meanwhile is never flagged.
                    Effect.andThen(
                      liveRunOf(ended.cardId) !== undefined
                        ? Effect.void
                        : Cards.get(ended.cardId).pipe(
                            withDb,
                            Effect.flatMap((latest) => {
                              if (Option.isNone(latest) || liveRunOf(ended.cardId) !== undefined) return Effect.void;
                              // A secret's fix that did not start: the finding stays on the card.
                              if (step.kind === "secret-fix") {
                                const { attention, message } = secretFixFailureAttention(step);
                                return Cards.setAttention(ended.cardId, attention, message).pipe(withDb);
                              }
                              const { attention, message } = stepFailureAttention(
                                step.kind === "fix" ? step.source.cause : null,
                                latest.value.column,
                              );
                              return Cards.setAttention(ended.cardId, attention, message).pipe(withDb);
                            }),
                          ),
                    ),
                    Effect.catchCause(() => Effect.void),
                  ),
            ),
          );

    /** A test intent still waiting (its window, or queued for the suite runner): nothing runs yet. */
    const waitingTestOf: KanbanEngineShape["waitingTestOf"] = (cardId) => {
      const live = liveRunOf(cardId);
      return live !== undefined && live.kind === "test" && (live.phase === "window" || live.phase === "queued")
        ? live
        : undefined;
    };

    const cancelWaitingTest: KanbanEngineShape["cancelWaitingTest"] = (cardId) =>
      Effect.gen(function* () {
        const live = waitingTestOf(cardId);
        if (live === undefined) return false;
        const fiber = live.phase === "window" ? undoFibers.get(live.id) : undefined;
        if (fiber !== undefined) yield* Fiber.interrupt(fiber);
        const cancelled = yield* CardRuns.setState(live.id, ["pending", "queued"], "cancelled", { endedAt: now() }).pipe(
          withDb,
        );
        yield* forget(live);
        if (cancelled) yield* logRun(live.id, "cancelled");
        return true;
      });

    /**
     * C0 §3: why an agent may not move the card into `toColumn` (Test (e2e) or Done), or null. Git
     * work (the worktree fingerprint and the diff gates), so run before the project lock; an
     * unreadable worktree refuses (fail closed). A card with no worktree never ran: nothing to check.
     */
    const agentMoveGate = (cardId: string, toColumn: BoardColumn) =>
      Effect.gen(function* () {
        const row = yield* Worktrees.byCard(cardId).pipe(withDb);
        if (Option.isNone(row)) {
          return agentMoveGateRefusal({ toColumn, hasWorktree: false, fingerprint: null, gates: null, approval: null });
        }
        const w = row.value;
        const fingerprint = yield* worktreeFingerprint(w.path).pipe(Effect.catch(() => Effect.succeed(null)));
        const gates = yield* cardGates(cardId, w);
        const approval = yield* CardRuns.approvalFor(cardId).pipe(withDb);
        return agentMoveGateRefusal({ toColumn, hasWorktree: true, fingerprint, gates, approval });
      });

    /**
     * C0 §3: an owner's move into Test (e2e) or Done, refused by the diff gates, or null. A card
     * with no active worktree has no change on disk to check (never ran, or its tree was removed).
     * Git, so run before the project lock.
     */
    const ownerMoveGate = (cardId: string) =>
      Effect.gen(function* () {
        const w = Option.getOrNull(yield* Worktrees.byCard(cardId).pipe(withDb));
        if (w === null || w.state !== "active") return null;
        return ownerMoveGateRefusal(yield* cardGates(cardId, w));
      });

    /**
     * C0 §4: the commit before a move into Done (`commitBeforeDone`), or null when there is no
     * change on disk to commit (no active worktree: never ran, or its tree was removed).
     */
    const moveCommitBeforeDone = (card: CardRow) =>
      Effect.gen(function* () {
        const w = Option.getOrNull(yield* Worktrees.byCard(card.id).pipe(withDb));
        if (w === null || w.state !== "active") return null;
        return yield* commitBeforeDone(card.id, card.title, w.path, w.baseSha);
      });

    /**
     * AFT-604: a move into Review refused while the card's worktree has uncommitted work (a review
     * of it would only fail to start): the refusal text, or null (clean, no active worktree, or
     * unread: the review's start reads the worktree again). Git, so run before the project lock.
     */
    const reviewMoveCommit = (cardId: string) =>
      Effect.gen(function* () {
        const w = Option.getOrNull(yield* Worktrees.byCard(cardId).pipe(withDb));
        if (w === null || w.state !== "active") return null;
        const paths = yield* uncommittedPaths(w.path).pipe(
          Effect.map((p): ReadonlyArray<string> | null => p),
          Effect.catch(() => Effect.succeed(null)),
        );
        return reviewCommitRefusal(paths);
      });

    /**
     * C0 §3: the diff gates of a card moved into Review while the pipeline is off (no review run
     * reads them then), or null when there is no change on disk to check (no active worktree).
     * Git, so run before the project lock.
     */
    const reviewMoveGates = (cardId: string) =>
      Effect.gen(function* () {
        const w = Option.getOrNull(yield* Worktrees.byCard(cardId).pipe(withDb));
        if (w === null || w.state !== "active") return null;
        return yield* cardGates(cardId, w);
      });

    /**
     * C0 §3: the rule files (path and content hash) the owner lets through with "Let rule files
     * through & review" on a `rule-file` stop; null when they cannot be read (nothing is recorded).
     */
    const ownerRuleFiles = (cardId: string) =>
      Effect.gen(function* () {
        const w = Option.getOrNull(yield* Worktrees.byCard(cardId).pipe(withDb));
        if (w === null) return null;
        const read = yield* readDiffGates(w.path, w.baseSha, yield* trustedMainOf(w));
        return "unread" in read ? null : read.ruleFileStates;
      });

    /**
     * Follow-ups A (Merge column, finding 3): the landing column is worked out before the project
     * lock (the gates and the commit before Done depend on it) and checked again under it. When the
     * card changed column or merge state in between (the queue landed it Merge → Done while the
     * owner's drag to Done was in flight), the move starts over from the card as it is now, so a
     * card is never pulled from Done back into Merge. Twice at most; then the move is refused.
     */
    const move: KanbanEngineShape["move"] = (args) =>
      moveOnce(args).pipe(
        Effect.retry({ times: 2, while: (e) => e instanceof LandingChanged }),
        Effect.catchIf(
          (e): e is LandingChanged => e instanceof LandingChanged,
          (): Effect.Effect<never, AgentMoveRefused | CardInvalid> =>
            args.agent !== undefined
              ? Effect.fail(new AgentMoveRefused({ message: "The card kept moving meanwhile. Nothing was changed." }))
              : Effect.fail(new CardInvalid({ reason: "column" })),
        ),
      );

    const moveOnce = ({
      cardId,
      toColumn: asked,
      toIndex,
      confirmInterrupt,
      agent,
      actor,
      actorIsOwner,
      columnId,
    }: Parameters<KanbanEngineShape["move"]>[0]) =>
      Effect.gen(function* () {
        // Task 5b fix round 3: who starts any run this move queues (an agent's: its calling turn's).
        const startCaller: TurnCaller = agent !== undefined ? agent.caller : callerOf(actor, actorIsOwner);
        // Remote final wave M1: and the account behind it (an agent's: its calling turn's starter).
        const startAccountId = agent !== undefined ? agent.starterAccountId : actor?.accountId;
        const first = yield* getCard(cardId);
        // Goals: a goal's column follows its cards; it is never moved (archive/restore only), and
        // so it never reaches a run column, a review, a test or the merge queue.
        if (goalMoveRefused(first, asked)) {
          return yield* Effect.fail(
            agent === undefined ? new CardInvalid({ reason: "goal" }) : new AgentMoveRefused({ message: GOAL_MOVE_REFUSED }),
          );
        }
        // Thread move follow-up (2026-12-07): while its chat moves to another machine (or arrives
        // here), the card stays put. The bundle carries its column, the move captures its worktree,
        // and a committed move deletes it: a run, a merge or a new column now would be lost or race.
        if (yield* ThreadMoves.isFrozen(first.threadId).pipe(withDb)) return yield* Effect.fail(new CardBusy({ reason: "moving" }));
        // 2026-12-07 (Merge column): Done is reached only through Merge when the project's merge
        // queue is in use (the owner's drag, an agent's move and the pipeline's alike); without
        // it, Merge is passed through. Everything below decides from where the card really goes.
        // A reorder within Done (or Merge) stays put: a merged card is never re-queued by it.
        // A merged card (on main) moved to Merge or Done lands in Done: never stuck in Merge.
        const mergeInUse = yield* mergeColumnInUse(first.projectId, mergeHooks !== null).pipe(withDb);
        const toColumn = landingColumn(asked, mergeInUse, first.column, first.mergeState === "merged");
        // P7b: the board column the card lands in. An explicit column must count as the stage
        // asked for; when the landing differs (Done through Merge) it lands in that stage's first.
        const boardColumns = columnsOf(first.projectId);
        if (columnId !== undefined) {
          const def = boardColumns.find((c) => c.id === columnId);
          if (def === undefined || def.countsAs !== asked) return yield* Effect.fail(new CardInvalid({ reason: "board-columns" }));
        }
        const landingDefId = landingColumnDefId(boardColumns, first.column, first.columnDefId ?? null, toColumn, columnId);
        /** Under the lock: the landing again, from the card and the columns as they are now. */
        const landingNow = (now: CardRow) =>
          landingColumnDefId(columnsOf(now.projectId), now.column, now.columnDefId ?? null, toColumn, columnId);
        /** The pipeline switch for this move: the board's, off while the landing column waits for a person. */
        const movePipelineOn = (projectId: string) =>
          cfg(projectId).autoPipeline && !columnWaits(resolveCardColumn(boardColumns, toColumn, landingDefId));
        // AFT-561: an agent's move of a card in Merge to Done (which lands back in Merge) was
        // refused as "already in Merge", leaving the owner no way out. For the owner's own chat it
        // is "Mark merged and close" (only when the branch is on its base); anyone else is told
        // what to do instead. Moving it to Code Review or Backlog takes it out of the queue.
        if (agent !== undefined && first.column === "merge" && asked === "done" && toColumn === "merge" && agent.expectFrom === "merge") {
          const close = mergeHooks?.closeMerged;
          if (agent.forOwner !== true || close === undefined) {
            return yield* Effect.fail(new AgentMoveRefused({ message: MERGE_TO_DONE_REFUSED_COPY }));
          }
          const closed = yield* close(cardId);
          if (closed.kind === "refused") return yield* Effect.fail(new AgentMoveRefused({ message: closeMergedRefusedCopy(closed.reason) }));
          return null;
        }
        // AFT-581: the owner's move of a card in Code Review or Test to Done (a drag, or the owner's
        // chat) closes it as already merged when its work is already in the base: no review or
        // approval is needed for work the base already holds, but the diff gates still are (a rule
        // file needs the owner's go-ahead). Otherwise the move goes on as before.
        // The board's own drag comes as `local` (no actor); a remote viewer's only when it is the owner.
        const ownerAsks =
          agent !== undefined
            ? agent.forOwner === true && agent.expectFrom === first.column
            : callerOf(actor, actorIsOwner) !== "remote-non-owner";
        // AFT-605 / AFT-583: from any column before Merge (In progress, Test, Todo, Backlog alike).
        // Interactive drags (`agent === undefined`) skip inline bug regression tests so dragging a
        // bug card to Done never blocks the move RPC for minutes; `recheck` falls through cleanly.
        if (asked === "done" && OWNER_ON_MAIN_COLUMNS.includes(first.column) && ownerAsks && liveRunOf(cardId) === undefined) {
          const closed = yield* closeAlreadyMerged(cardId, { runTest: agent !== undefined });
          if (closed.kind === "closed") return null;
        }
        /** Merge or Done: the agent's work is handed in (its chats end, its work is committed). */
        const handedIn = (c: BoardColumn) => c === "merge" || c === "done";
        /** The column the card left, as read under the project lock. */
        let movedFrom: BoardColumn | undefined;
        /** The thread of an agent's own turn that moved its own card (its Done cleanup waits for it). */
        let selfMoverThread: string | undefined;
        /** Set when this move stopped the card's running turn or suite (a "Stopped" line for a remote move). */
        let stoppedTurn = false;
        let resetRounds = false;
        // 2026-12-07: a move made for the owner from their own chat ends the live run as the
        // owner's confirmed drag does (`AgentMove.stopsLive`).
        const ownerStops = agent?.forOwner === true && agent.stopsLive === true;
        const confirmed = confirmInterrupt || ownerStops;
        /** The card's `cancelled` attention as read under the lock (the owner's move clears it). */
        let wasCancelled = false;
        /** This move ended the card's live run (or its owner's turn). */
        let endedLive = false;
        // C0 §3 (`moveChecks`): every move into Test (e2e) or Done passes the diff gates; an agent's
        // also needs an approval of the worktree as it is now (In progress → Done included). Read
        // before the lock (git); refused under it, after the compare-and-set.
        //
        // The window: the worktree fingerprint and the gates describe the worktree as it was when
        // read, not as it is when the lock is taken. A write landing in between (a turn still live
        // on the card, which a move out of its column then stops; or the owner letting rule files
        // through) is not seen by this move. Accepted because git work under the project lock would
        // stall every board operation of the project for as long as git takes, and because nothing
        // written in the window reaches Done unchecked on the pipeline's own path: a review run reads
        // the gates again at its start, a passed suite reads them again before Done, and an agent's
        // later move needs an approval whose fingerprint matches the worktree then. What remains is
        // a move by the owner, who sees the card and can move it back.
        const checks = moveChecks({ toColumn, byAgent: agent !== undefined });
        const gateRefusal = checks.approval ? yield* agentMoveGate(cardId, toColumn) : null;
        const ownerRefusal = checks.gates && agent === undefined ? yield* ownerMoveGate(cardId) : null;
        // C0 §4: Done means committed. A move into Done the gates let through commits the card's
        // uncommitted work first (git, so before the lock; the same window as above); a commit
        // that cannot be made refuses the move under the lock. An agent's move gets here only with
        // an approval matching the worktree, so the commit takes exactly the reviewed content.
        const commitRefusal =
          handedIn(toColumn) &&
          !handedIn(first.column) &&
          gateRefusal === null &&
          ownerRefusal === null &&
          (agent === undefined || first.column === agent.expectFrom)
            ? yield* moveCommitBeforeDone(first)
            : null;
        // With the pipeline off a move into Review starts no review, so its gates are read here (the
        // same window as above; re-checked under the lock: the pipeline may have been turned on).
        // A reorder within Review never reaches `intoReview`: no git read for it (as read before the
        // lock; a card that entered Review meanwhile is a reorder under the lock too).
        const reviewGates =
          toColumn === "review" && first.column !== "review" && !movePipelineOn(first.projectId) ? yield* reviewMoveGates(cardId) : null;
        // AFT-604: Review reads the card's commits, so uncommitted work keeps the card out with a
        // named reason (the same window as above), never a review that fails to start.
        const reviewCommit = toColumn === "review" && first.column !== "review" ? yield* reviewMoveCommit(cardId) : null;
        // AFT-608: the card's own agent handing its card in from its implement or fix run's turn
        // gets the same checks as a run that ends: they run here (before the lock: they take
        // minutes, and the tool call waits for them). Failed, the move is refused with their output
        // and the turn goes on (capped in a row, as at a run's end).
        const selfLive = liveRunOf(cardId);
        if (
          agent !== undefined &&
          toColumn === "review" &&
          first.column === "in_progress" &&
          reviewCommit === null &&
          selfLive !== undefined &&
          selfLive.turnId !== null &&
          selfLive.turnId === agent.callerTurnId &&
          asksOwnerKinds.has(selfLive.kind)
        ) {
          const max = movePipelineOn(first.projectId) ? HAND_IN_REFUSALS_MAX : 0;
          const outcome = yield* (opts.handInChecks ?? readHandIn)(cardId);
          const recent = yield* CardActivity.list(cardId, HAND_IN_ACTIVITY_SCAN).pipe(withDb);
          const decision = handInDecision(outcome, refusalsInARow(recent.map((a) => a.text)), max);
          if (decision.line !== null) yield* CardActivity.add(cardId, decision.line).pipe(withDb);
          if (decision.kind === "refuse") {
            const attempt = refusalsInARow([...recent.map((a) => a.text), decision.line]);
            return yield* Effect.fail(new AgentMoveRefused({ message: handInMoveRefusal(decision.failures, attempt, max) }));
          }
          if (decision.kind === "hand-in-failing") handedInFailing.set(cardId, decision.failures);
          else handedInFailing.delete(cardId);
        }
        /** The activity lines of a gate stop on a move into Review (added after the move's own line). */
        let gateLines: ReadonlyArray<string> = [];
        const outcome = yield* withProject(
          first.projectId,
          Effect.gen(function* () {
            // The pipeline switch as this move reads it, once: the depth check, the agent's start
            // slot, the gate stop and the review request all decide from the same value, so the
            // owner turning it on meanwhile never starts a review nobody reserved a slot for.
            const pipelineOn = movePipelineOn(first.projectId);
            const { agentRunDepth } = cfg(first.projectId);
            let card = yield* getCard(cardId);
            const live = liveRunOf(card.id);
            const from = card.column;
            // The landing as decided before the lock must still hold for the card as it is now.
            if (!landingStillHolds(asked, mergeInUse, toColumn, card)) {
              return yield* Effect.fail(new LandingChanged());
            }
            movedFrom = from;
            // Follow-ups E: an archived card (Backlog, `cancelled`) leaves Backlog only by "Restore
            // to Backlog" first (`archive`), whoever moves it: the owner's drag or API call, or a
            // move made for them from their chat. A reorder within Backlog keeps it archived.
            if (isArchivedCard(card)) {
              if (toColumn !== from && agent?.cancel !== true) {
                return yield* Effect.fail(
                  agent === undefined
                    ? new CardInvalid({ reason: "archived" })
                    : new AgentMoveRefused({ message: ARCHIVED_MOVE_COPY }),
                );
              }
            } else {
              wasCancelled = card.attention === "cancelled";
            }
            if (ownerRefusal !== null && toColumn !== from) {
              // The card shows what was found (its badge and message); the move error says why. Not
              // over a live run: its own end decides the card's attention.
              const flag = ownerRefusalAttention(ownerRefusal, live !== undefined);
              if (flag !== null) {
                yield* Cards.setAttention(card.id, flag, ownerRefusal.message).pipe(withDb);
                yield* changed(card.projectId);
              }
              return yield* Effect.fail(new CardInvalid({ reason: ownerRefusal.reason }));
            }
            if (agent === undefined && commitRefusal !== null && toColumn !== from) {
              return yield* Effect.fail(new CardInvalid({ reason: "uncommitted" }));
            }
            if (reviewCommit !== null && toColumn !== from) {
              return yield* Effect.fail(
                agent === undefined ? new CardInvalid({ reason: "uncommitted-review" }) : new AgentMoveRefused({ message: reviewCommit }),
              );
            }
            // AFT-609: an agent never moves a card past the owner's acceptance gate (only the
            // owner, or a move made for the owner from their own chat, does).
            const acceptanceRefusal = acceptanceMoveRefusal({
              byAgent: agent !== undefined && agent.forOwner !== true,
              from,
              toColumn,
              type: card.cardType,
              kind: card.kind,
              gate: (card.acceptanceGate ?? 0) === 1,
              acceptance: parseStoredAcceptance(card.acceptance),
            });
            if (acceptanceRefusal !== null) return yield* Effect.fail(new AgentMoveRefused({ message: acceptanceRefusal }));
            // Pipeline: the owner's move to another column hands the card a fresh set of rounds
            // (written once the move succeeded, still under the lock). So does an agent's move made
            // for the owner from their own chat, into a run column (`movesResetRounds`).
            resetRounds = movesResetRounds({
              byAgent: agent !== undefined,
              forOwner: agent?.forOwner === true,
              from,
              toColumn,
              usedRounds: card.autoRounds,
            });
            const freed = live !== undefined;
            // An agent's move (Review Focus 3, 4): checked before anything changes.
            let agentStart: { readonly depth: number; readonly label: string } | undefined;
            if (agent !== undefined) {
              // Owner ruling 2026-12-04: an agent may move any card of the project to any column,
              // Done included. The guards below (compare-and-set, never cutting another turn's
              // run, a test-writing turn keeping its card in Test) still apply. Done ends every
              // turn in the card's chats: an agent never does that to a turn but its own.
              // The compare-and-set: the card must still be where the agent saw it. Of two agents
              // racing for one card, the second finds it moved (both take this lock in turn).
              if (from !== agent.expectFrom) {
                return yield* Effect.fail(
                  new AgentMoveRefused({
                    message: `The card moved meanwhile: it is now in ${BOARD_STAGE_LABELS[from]}. Nothing was changed.`,
                  }),
                );
              }
              if (toColumn === from) {
                return yield* Effect.fail(
                  new AgentMoveRefused({
                    message: from === "merge" ? MERGE_TO_DONE_REFUSED_COPY : `The card is already in ${BOARD_STAGE_LABELS[from]}.`,
                  }),
                );
              }
              // 2026-12-07: a card the owner cancelled waits for the owner's own move.
              if (wasCancelled && agent.forOwner !== true) {
                return yield* Effect.fail(new AgentMoveRefused({ message: CANCELLED_CARD_COPY }));
              }
              if (handedIn(toColumn) && !ownerStops) {
                const threads = yield* Threads.cardThreadIds(cardId).pipe(withDb);
                const busy = threads.filter((threadId) => hub.status(threadId) !== "idle");
                if (busy.some((threadId) => threadId !== agent.callerThreadId)) {
                  return yield* Effect.fail(new AgentMoveRefused({ message: AGENT_DONE_BUSY_COPY }));
                }
                // The caller's own chat of this card (its run's, or a plain turn in it): its Done
                // cleanup waits for this turn to end instead of interrupting it.
                if (threads.includes(agent.callerThreadId)) selfMoverThread = agent.callerThreadId;
              }
              // Another turn's run on the card is never cut by an agent, and a start the owner
              // requested (any phase, its undo window included) is never cancelled by one (K-R7).
              // The caller's own run is the exception: it ends below without cutting the turn.
              const self = live !== undefined && live.turnId !== null && live.turnId === agent.callerTurnId;
              // Final review C1: a test-writing turn never moves its own card out of Test. Its run
              // stays live (the suite runs after the turn and decides), and the project's one test
              // slot is not freed while that turn, with its `e2e mcp`, still runs.
              if (self && live.kind === "test" && from === "test") {
                return yield* Effect.fail(new AgentMoveRefused({ message: TEST_TURN_STAYS_COPY }));
              }
              if (live !== undefined && !self && !ownerStops) {
                if (live.byAgent === null) return yield* Effect.fail(new AgentMoveRefused({ message: OWNER_START_COPY }));
                if (live.phase === "running" || live.phase === "suite" || live.phase === "starting") {
                  return yield* Effect.fail(new AgentMoveRefused({ message: AGENT_RUNNING_COPY }));
                }
              }
              // C0 §3: no route around review (read before the lock, above).
              if (gateRefusal !== null) return yield* Effect.fail(new AgentMoveRefused({ message: gateRefusal }));
              // C0 §4: Done means committed (committed before the lock, above).
              if (commitRefusal !== null) return yield* Effect.fail(new AgentMoveRefused({ message: commitRefusal }));
              if (toColumn === "in_progress" || toColumn === "test" || toColumn === "review") {
                const depth = (turnDepth.get(agent.callerTurnId) ?? 0) + 1;
                // C0 §5: a review counts against the depth limit too, except an agent handing in
                // its own card (its run's turn, or a turn in one of the card's chats). A move into
                // Review that requests no review (`requestReview` below) starts nothing to limit.
                const reviewStarts = reviewWouldStart({ autoPipeline: pipelineOn, cardThreadId: card.threadId });
                // The card's chats are read only when the answer matters (past the limit).
                const ownCard =
                  toColumn === "review" &&
                  reviewStarts &&
                  depth > agentRunDepth &&
                  (self || (yield* Threads.cardThreadIds(cardId).pipe(withDb)).includes(agent.callerThreadId));
                if (agentMoveTooDeep({ toColumn, depth, agentRunDepth, ownCard, reviewStarts })) {
                  return yield* Effect.fail(new AgentMoveRefused({ message: ASK_OWNER_TO_CONTINUE_COPY }));
                }
                // C0 §5: the review this move will request takes one of the turn's start slots,
                // reserved here from the same decision (`pipelineOn`) the request below uses.
                if (toColumn === "review" && reviewStarts && agent.reserveReviewStart !== undefined && !agent.reserveReviewStart()) {
                  return yield* Effect.fail(new AgentMoveRefused({ message: ASK_OWNER_TO_START_MORE_COPY }));
                }
                if (toColumn !== "review") agentStart = { depth, label: agent.label };
              }
            }
            // Pipeline: a move into Review requests its review (an agent's own move included,
            // decision 8). An agent's review start is labelled like its other starts; past the
            // depth limit only an agent's move of its own card gets here (checked above).
            const reviewAgent =
              agent === undefined ? undefined : { depth: (turnDepth.get(agent.callerTurnId) ?? 0) + 1, label: agent.label };
            // Read again once placed: the review run records the card as it is now. With the
            // pipeline off no review starts, and the gates read before the lock stop the card here
            // instead (a secret back to In progress, a rule file in Review, each with its badge).
            const intoReview = () =>
              getCard(cardId).pipe(
                Effect.flatMap((placed) =>
                  Effect.gen(function* () {
                    const stop = reviewMoveGateStop({ autoPipeline: pipelineOn, gates: reviewGates });
                    if (stop !== null && liveRunOf(placed.id) === undefined) {
                      yield* applyGateStop(placed, stop).pipe(withDb);
                      gateLines = stop.activity;
                      return null;
                    }
                    return yield* requestReview(placed, {
                      window: true,
                      caller: startCaller,
                      starterAccountId: startAccountId,
                      agent: reviewAgent,
                      pipelineOn,
                    });
                  }),
                ),
              );
            // Out of a column a run belongs to (In progress, Review, or Test (e2e)): its live run
            // ends. A move on into another run column then starts that column's own run below.
            if ((from === "in_progress" || from === "review" || from === "test") && toColumn !== from) {
              if (live !== undefined) {
                if (agent !== undefined && live.turnId !== null && live.turnId === agent.callerTurnId) {
                  // The agent moves its own card from inside its run's turn: the run is done (a test
                  // run's suite never runs), the turn is NOT interrupted (the tool call returns), and
                  // its slot is held until that turn really ends.
                  const ended = yield* CardRuns.setState(live.id, "running", live.kind === "test" ? "cancelled" : "completed", {
                    endedAt: now(),
                  }).pipe(withDb);
                  stopping.set(live.turnId, live.projectId);
                  selfMoved.set(live.turnId, { runId: live.id, cardId: live.cardId });
                  if (live.threadId !== null) selfMoverThread = live.threadId;
                  yield* forget(live);
                  if (ended) yield* logRun(live.id, live.kind === "test" ? "cancelled" : "completed");
                } else if (live.phase === "suite") {
                  // The suite runs (Review Focus 1): stopped, forgotten (its outcome is never
                  // written), and its process tree killed in the background.
                  if (!confirmed) return yield* Effect.fail(new CardBusy({ reason: "running" }));
                  const stopped = yield* CardRuns.setState(live.id, "running", "stopped", { endedAt: now() }).pipe(withDb);
                  yield* abandonSuite(live);
                  if (stopped) yield* logRun(live.id, "stopped");
                  stoppedTurn = stopped;
                  endedLive = stopped;
                } else if (live.phase === "running") {
                  if (!confirmed) return yield* Effect.fail(new CardBusy({ reason: "running" }));
                  const stopped = yield* CardRuns.setState(live.id, "running", "stopped", { endedAt: now() }).pipe(withDb);
                  // The slot is held until the interrupted turn really ends.
                  if (live.turnId !== null) stopping.set(live.turnId, live.projectId);
                  yield* forget(live);
                  if (stopped) yield* logRun(live.id, "stopped");
                  if (live.threadId !== null) stoppedTurn = yield* chat.interruptTurn(live.threadId, actor);
                  endedLive = stopped || stoppedTurn;
                } else {
                  // Only a window's fiber is interrupted: past the window it may be promoting.
                  const fiber = live.phase === "window" ? undoFibers.get(live.id) : undefined;
                  if (fiber !== undefined) yield* Fiber.interrupt(fiber);
                  const cancelled = yield* CardRuns.setState(live.id, ["pending", "queued"], "cancelled", {
                    endedAt: now(),
                  }).pipe(withDb);
                  yield* forget(live);
                  if (cancelled) yield* logRun(live.id, "cancelled");
                  endedLive = cancelled;
                }
              } else if (
                from !== "review" &&
                confirmed &&
                card.threadId !== null &&
                hub.status(card.threadId) !== "idle"
              ) {
                // The badge said running / needs approval because of the owner's own turn (no
                // run): the confirmed "Stop the agent?" stops that turn too. (Out of Review nothing
                // is stopped that was not a review run: as before the pipeline.)
                stoppedTurn = yield* chat.interruptTurn(card.threadId, actor);
                endedLive = stoppedTurn;
                yield* log(`card ${card.id} owner turn stopped`);
              }
              if (toColumn !== "in_progress" && toColumn !== "test") {
                yield* placeCard(card, toColumn, toIndex, landingNow(card)).pipe(withDb);
                if (card.attention !== null) yield* Cards.setAttention(card.id, null, null).pipe(withDb);
                unsaved.delete(card.id);
                if (toColumn === "review") return { start: yield* intoReview(), freed };
                return { start: null, freed };
              }
              card = yield* getCard(cardId);
            }
            if (toColumn === "test" && from !== "test") {
              if (liveRunOf(card.id) !== undefined) return yield* Effect.fail(new CardInvalid({ reason: "column" }));
              return { start: yield* requestTest(card, toIndex, startCaller, startAccountId, agentStart), freed };
            }
            if (toColumn === "in_progress" && from !== "in_progress") {
              if (liveRunOf(card.id) !== undefined) return yield* Effect.fail(new CardInvalid({ reason: "column" }));
              yield* placeCard(card, toColumn, toIndex, landingNow(card)).pipe(withDb);
              // Queued runs that could start now go first: board order stays strict.
              const reserved = slotFree();
              const run = yield* insertLive(card, card.threadId === null ? "first" : "continue", "window", {
                caller: startCaller,
                starterAccountId: startAccountId,
                reserved,
                fromColumn: from,
                fromRank: card.rank,
                startsAtMs: Date.now() + START_UNDO_MS,
                ...(agentStart === undefined ? {} : { agent: agentStart }),
              });
              yield* forkUndo(run);
              yield* logRun(run.id, "pending");
              return { start: { runId: run.id, queued: !reserved, undoMs: START_UNDO_MS }, freed };
            }
            // Into Review from a column without a run (To do, Done): placed, then its review (a
            // card that never ran gets none and parks there).
            if (toColumn === "review" && from !== "review") {
              yield* placeCard(card, toColumn, toIndex, landingNow(card)).pipe(withDb);
              return { start: yield* intoReview(), freed: false };
            }
            // Within a column, or between two columns that are not In Progress. Within In
            // Progress (or Review) this changes the queue order.
            yield* placeCard(card, toColumn, toIndex, landingNow(card)).pipe(withDb);
            return { start: null, freed: false };
          }).pipe(
            // 2026-12-07: the owner's cancel parks the card with `cancelled`; any other move by the
            // owner (a drag, a move made for them from their chat, never a non-owner's) clears it.
            Effect.tap(() =>
              agent?.cancel === true
                ? Cards.setAttention(cardId, "cancelled", CANCELLED_MESSAGE).pipe(withDb)
                : wasCancelled && (agent === undefined ? startCaller !== "remote-non-owner" : agent.forOwner === true)
                  ? Cards.get(cardId).pipe(
                      withDb,
                      // Only `cancelled` itself: a flag this move set (a gate stop) stays.
                      Effect.flatMap((now) =>
                        Option.isSome(now) && now.value.attention === "cancelled"
                          ? Cards.setAttention(cardId, null, null).pipe(withDb)
                          : Effect.void,
                      ),
                    )
                  : Effect.void,
            ),
            Effect.tap(() => (endedLive ? Effect.sync(() => agent?.onStopped?.()) : Effect.void)),
            Effect.tap(() =>
              resetRounds
                ? Cards.setAutoRounds(cardId, 0).pipe(
                    withDb,
                    Effect.tap(() => Effect.sync(() => agent?.onRoundsReset?.())),
                  )
                : Effect.void,
            ),
            // C3 §1 (2026-12-07: Merge): entering Merge joins the merge queue (still under the
            // lock). The owner's own move skips the approval check later; an agent's or a
            // non-owner's does not.
            Effect.tap(() =>
              toColumn === "merge" && movedFrom !== undefined && movedFrom !== "merge"
                ? enqueueOnMerge(first, agent === undefined && startCaller !== "remote-non-owner" ? "owner" : "pipeline").pipe(
                    withDb,
                  )
                : Effect.void,
            ),
          ),
        );
        if (actor !== undefined && stoppedTurn) {
          yield* CardActivity.addAfter(cardId, actorActivityLine(CardActivity.STOPPED_LINE, actor), actor).pipe(withDb);
        }
        if (actor !== undefined && movedFrom !== undefined && movedFrom !== toColumn) {
          yield* CardActivity.addAfter(cardId, actorActivityLine(CardActivity.movedLine(toColumn), actor), actor).pipe(withDb);
        }
        for (const line of gateLines) yield* CardActivity.addAfter(cardId, line).pipe(withDb);
        // Card sub-chats: a card moved into Merge or Done ends its threads' turns and processes
        // (forked; re-checked under the lock, so a card that left them meanwhile is left alone).
        if (handedIn(toColumn) && movedFrom !== undefined && !handedIn(movedFrom)) {
          yield* cardThreads.doneCard(cardId, selfMoverThread);
        }
        yield* changed(first.projectId);
        if (agent !== undefined && outcome.start !== null) {
          const opened: AgentStart = {
            cardId,
            projectId: first.projectId,
            runId: outcome.start.runId,
            title: first.title,
            test: toColumn === "test",
            queued: outcome.start.queued,
            undoRemainingMs: outcome.start.undoMs,
            agent: agent.label,
          };
          if (runs.has(opened.runId)) agentWindows.set(opened.runId, opened);
          yield* PubSub.publish(agentStartHub, opened);
        }
        // Harness 2026-12-15: the red main's card moved (closed by the owner, say): the promotion reads
        // main's state again, so the Test runs held for it start once main is green.
        // Any move may open or close one (a card moved out of Done, archived): the next promotion reads again.
        mainRedReadAt.delete(first.projectId);
        if (outcome.freed || mainRedCards.get(first.projectId)?.has(cardId) === true) yield* promote;
        // C1: a card entering Todo may start; one reaching Done may unblock its dependents (and one
        // leaving Done may block them again).
        if (toColumn === "todo" || toColumn === "done" || movedFrom === "done") yield* requestDispatch();
        return outcome.start;
      });

    const undo: KanbanEngineShape["undo"] = (cardId, runId, actor) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        const byAgent = yield* withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            const run = runs.get(runId);
            if (run === undefined || run.cardId !== card.id || run.phase !== "window") {
              return yield* Effect.fail(new UndoExpired({ runId }));
            }
            const fiber = undoFibers.get(run.id);
            if (fiber !== undefined) yield* Fiber.interrupt(fiber);
            const row = yield* CardRuns.get(run.id).pipe(withDb);
            const cancelled = yield* CardRuns.setState(run.id, "pending", "cancelled", { endedAt: now() }).pipe(withDb);
            yield* forget(run);
            if (!cancelled) return yield* Effect.fail(new UndoExpired({ runId }));
            yield* logRun(run.id, "cancelled");
            // The drop cleared the card's attention: Undo puts it back.
            if (run.clearedAttention !== null) {
              yield* Cards.setAttention(card.id, run.clearedAttention.attention, run.clearedAttention.lastError).pipe(
                withDb,
              );
            }
            const fromColumn = Option.isSome(row) ? row.value.fromColumn : null;
            const fromRank = Option.isSome(row) ? row.value.fromRank : null;
            if (fromColumn === null) return run.byAgent !== null;
            const back =
              fromRank === null
                ? false
                : yield* Cards.move(card.id, fromColumn, fromRank).pipe(
                    withDb,
                    Effect.as(true),
                    Effect.catchTag("RankTaken", () => Effect.succeed(false)),
                    Effect.orDie,
                  );
            // UI v3 P8a: back in the board column it left (when that column still counts as the stage).
            const fromDef = columnBackTo(columnsOf(card.projectId), fromColumn, run.fromColumnDefId ?? null);
            if (!back) yield* placeCard(card, fromColumn, 0, fromDef).pipe(withDb);
            else if (fromDef !== null) yield* Cards.setColumnDef(card.id, fromDef).pipe(withDb);
            // C3 §1: back into Merge joins the merge queue again (approval checked: not an owner move).
            if (fromColumn === "merge") yield* enqueueOnMerge(card, "pipeline").pipe(withDb);
            return run.byAgent !== null;
          }),
        );
        // Review M6, re-review 4: after the card is back, best effort — the line is a record,
        // never a reason for the Undo itself to fail.
        if (actor !== undefined) {
          yield* CardActivity.addAfter(cardId, actorActivityLine(CardActivity.UNDONE_LINE, actor), actor).pipe(withDb);
        } else if (byAgent) {
          yield* CardActivity.add(cardId, UNDONE_BY_OWNER_COPY).pipe(
            withDb,
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card ${cardId} undo line not recorded`),
            ),
          );
        }
        yield* changed(first.projectId);
        yield* promote;
      });

    const resume: KanbanEngineShape["resume"] = (cardId, caller, starterAccountId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        /** Pipeline: Resume and Retry review give the card a fresh set of rounds once they start. */
        let resetRounds = false;
        // C0 §3: Retry review on a `rule-file` stop is the owner's explicit go-ahead for the rule
        // files as they are now (read before the lock: git), then the review runs over the whole change.
        const accepting = resumeReadsRuleFiles(first) ? yield* ownerRuleFiles(cardId) : null;
        const start = yield* withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            resetRounds = card.autoRounds !== 0;
            if (card.column !== "in_progress" && card.column !== "test" && card.column !== "review") {
              return yield* Effect.fail(new CardBusy({ reason: "not-in-progress" }));
            }
            const live = liveRunOf(card.id);
            if (live !== undefined) {
              return yield* Effect.fail(
                new CardBusy({
                  reason: live.phase === "running" || live.phase === "suite" ? "running" : live.phase === "queued" ? "queued" : "starting",
                }),
              );
            }
            if (card.column === "review") {
              // Pipeline "Retry review": only after a review that errored, was stopped, or ran out
              // of rounds. No undo window (the owner pressed a button); a new review thread.
              const newest = yield* CardRuns.latest(card.id).pipe(withDb);
              const allowed = retryReviewAllowed({
                attention: card.attention,
                hasThread: card.threadId !== null,
                newest: Option.isSome(newest) ? { kind: newest.value.kind, state: newest.value.state } : null,
              });
              if (!allowed) return yield* Effect.fail(new CardBusy({ reason: "not-interrupted" }));
              const ruleFiles = ruleFileResume({ attention: card.attention, accepting, autoPipeline: cfg(card.projectId).autoPipeline });
              // Unreadable: nothing is let through (fail closed).
              if (ruleFiles.kind === "unread") return yield* Effect.fail(new WorktreeError({ reason: "git-error" }));
              if (ruleFiles.kind === "accept") {
                yield* Cards.setRuleFilesAccepted(card.id, ruleFiles.files).pipe(withDb);
                yield* CardActivity.add(card.id, RULE_FILES_ACCEPTED_LINE).pipe(withDb);
                if (!ruleFiles.review) {
                  // No review to run: the go-ahead alone; the owner moves the card on.
                  yield* Cards.setAttention(card.id, null, null).pipe(withDb);
                  return null;
                }
              }
              const review = yield* requestReview(card, { window: false, caller, starterAccountId });
              if (review === null) return yield* Effect.fail(new CardBusy({ reason: "not-in-progress" }));
              return review;
            }
            // A Test card with no live run may always run its tests again (after "Set up e2e for
            // this project", say, it has no attention and nothing else would start them).
            if (card.attention === null && !unsaved.has(card.id) && card.column !== "test") {
              return yield* Effect.fail(new CardBusy({ reason: "not-interrupted" }));
            }
            if (card.column === "test") {
              // "Run tests again" (an interrupted or errored Test card), ruling K-R4: the test is
              // requested again behind the same undo window as a move into Test. The card stays
              // where it is (no `fromColumn`), so Undo only cancels the run and puts back the
              // attention it cleared.
              const test = yield* insertLive(card, "test", "window", {
                caller,
                starterAccountId,
                reserved: false,
                fromColumn: null,
                fromRank: null,
                startsAtMs: Date.now() + START_UNDO_MS,
              });
              yield* forkUndo(test);
              yield* logRun(test.id, "pending");
              return { runId: test.id, queued: false, undoMs: START_UNDO_MS };
            }
            // No undo window: the owner pressed a button. Admitted at once when a slot is free
            // and no queued run that could start is ahead of it.
            const run = yield* insertLive(card, "resume", "queued", {
              caller,
              starterAccountId,
              reserved: false,
              fromColumn: null,
              fromRank: null,
              startsAtMs: null,
            });
            const admitted = slotFree(run) && threadIdle(run.threadId) && !accountLimited(run.accountId);
            if (admitted) {
              run.phase = "starting";
              yield* logRun(run.id, "starting");
              yield* forkStart(run);
            } else {
              yield* logRun(run.id, "queued");
            }
            return { runId: run.id, queued: !admitted, undoMs: 0 };
          }).pipe(Effect.tap(() => (resetRounds ? Cards.setAutoRounds(cardId, 0).pipe(withDb) : Effect.void))),
        );
        yield* changed(first.projectId);
        if (start === null) return null;
        if (start.queued) yield* promote;
        return start;
      });

    const setUpE2e: KanbanEngineShape["setUpE2e"] = (cardId, caller, starterAccountId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        const start = yield* withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            const live = liveRunOf(card.id);
            if (live !== undefined) {
              return yield* Effect.fail(
                new CardBusy({
                  reason: live.phase === "running" || live.phase === "suite" ? "running" : live.phase === "queued" ? "queued" : "starting",
                }),
              );
            }
            // Only where the drawer offers it: a Test card whose test found no e2e setup.
            if (card.column !== "test") return yield* Effect.fail(new CardBusy({ reason: "not-in-progress" }));
            if (card.attention !== "test-error" || card.lastError !== SET_UP_E2E_COPY) {
              return yield* Effect.fail(new CardBusy({ reason: "not-interrupted" }));
            }
            // The owner pressed a button: no undo window. An agent turn, so it takes an agent
            // slot like any run (ruling K-R2), queued when none is free.
            const run = yield* insertLive(card, "setup", "queued", {
              caller,
              starterAccountId,
              reserved: false,
              fromColumn: null,
              fromRank: null,
              startsAtMs: null,
            });
            const admitted = slotFree(run) && threadIdle(run.threadId) && !accountLimited(run.accountId);
            if (admitted) {
              run.phase = "starting";
              yield* logRun(run.id, "starting");
              yield* forkStart(run);
            } else {
              yield* logRun(run.id, "queued");
            }
            return { runId: run.id, queued: !admitted, undoMs: 0 };
          }),
        );
        yield* changed(first.projectId);
        if (start.queued) yield* promote;
        return start;
      });

    const resumeAfterRestart: KanbanEngineShape["resumeAfterRestart"] = (interrupted) =>
      Effect.gen(function* () {
        if (interrupted.length === 0) return;
        const on = parseFlag(yield* Settings.get(BOARD_RESUME_AFTER_RESTART_KEY).pipe(withDb), RESUME_AFTER_RESTART_DEFAULT);
        const pending = new Set(interrupted.filter((r) => r.pending).map((r) => r.id));
        const rows = new Map<string, CardRuns.RestartedRun>();
        let unknownCaller = 0;
        for (const { id } of interrupted) {
          const row = Option.getOrNull(yield* CardRuns.restarted(id).pipe(withDb));
          if (row === null || row.state !== "interrupted" || row.error !== "app-restart") continue;
          // Who started a run from before 0032 is unknown: never resumed as anyone (owner's Resume).
          if (!isTurnCaller(row.caller)) unknownCaller += 1;
          else rows.set(row.id, row);
        }
        const nowMs = Date.now();
        const decision = resumeOnBoot(
          [...rows.values()].map((r) => ({ id: r.id, kind: r.kind, resumedAfterRestartAtMs: r.resumedAt })),
          nowMs,
          on,
        );
        const projects = new Set<string>();
        let resumed = 0;
        for (const id of decision.requeue) {
          const row = rows.get(id);
          const kind = row === undefined ? null : restartKind(row.kind);
          if (row === undefined || kind === null || !isTurnCaller(row.caller)) continue;
          const caller = row.caller;
          const first = Option.getOrNull(yield* Cards.get(row.cardId).pipe(withDb));
          if (first === null) continue;
          const made = yield* withProject(
            first.projectId,
            Effect.gen(function* () {
              const card = Option.getOrNull(yield* Cards.get(row.cardId).pipe(withDb));
              // Same rule as a retry: still in the run's column, nothing else live on it.
              if (card === null || !retryAllowed(card, runColumn(row.kind), liveRunOf(card.id) !== undefined)) return false;
              // An owner-started run (depth 0, a pipeline step of an owner's chain included) the
              // restart caught in its undo window gets a full window again (its Undo still returns
              // the card to where it came from). An agent's run (depth >= 1) is queued at once: its
              // window toast named the agent, which is gone with the old process.
              const windowed = pending.has(row.id) && row.depth === 0;
              const run = yield* insertLive(card, kind, windowed ? "window" : "queued", {
                caller,
                starterAccountId: row.starterAccountId ?? undefined,
                reserved: false,
                fromColumn: windowed ? row.fromColumn : null,
                fromRank: windowed ? row.fromRank : null,
                startsAtMs: windowed ? Date.now() + START_UNDO_MS : null,
                inherited: { depth: row.depth },
                // A wait still ahead (a retry's backoff, a rate limit's reset) is kept, and so is the
                // chain's rate-limit streak (a restart never resets the 12-requeue cap).
                retry: {
                  count: row.retryCount,
                  notBeforeMs: retryWaiting(row.notBefore, nowMs) ? row.notBefore : null,
                  rateLimitStreak: row.rateLimitStreak,
                },
                resumedAtMs: nowMs,
              });
              if (windowed) {
                yield* forkUndo(run);
                yield* logRun(run.id, `pending:resumed-after-restart:${row.id}`);
              } else {
                yield* logRun(run.id, `queued:resumed-after-restart:${row.id}`);
              }
              const waitUntil = run.notBeforeMs;
              if (waitUntil !== null) {
                yield* Effect.sleep(Duration.millis(Math.max(0, waitUntil - Date.now()) + TIMER_MARGIN_MS)).pipe(
                  Effect.andThen(changed(run.projectId)),
                  Effect.andThen(promote),
                  Effect.forkIn(scope),
                );
              }
              return true;
            }),
          );
          if (made) {
            resumed += 1;
            projects.add(first.projectId);
          }
        }
        yield* log(
          `resumed ${resumed} of ${interrupted.length} card run(s) after restart` +
            ` (${decision.interrupted.length} crash-loop/off/kind, ${unknownCaller} unknown caller)`,
        );
        for (const projectId of projects) yield* changed(projectId);
        yield* promote;
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("card runs not resumed after restart"),
        ),
      );

    const onPower: KanbanEngineShape["onPower"] = (event) =>
      Effect.gen(function* () {
        const nowMs = Date.now();
        if (event === "suspend") {
          power = { suspendAtMs: nowMs, resumeAtMs: null };
          yield* log("power suspend");
          return;
        }
        power = { suspendAtMs: power.suspendAtMs, resumeAtMs: nowMs };
        // C1 §4: a turn that lived through the sleep is not idle for it (unless the watchdog's own
        // tick already saw the gap and shifted it).
        if (power.suspendAtMs !== null && sleepShiftedAtMs < power.suspendAtMs) {
          chat.shiftTurnClocks(nowMs - power.suspendAtMs);
          shiftTestClaims(nowMs - power.suspendAtMs);
        }
        sleepShiftedAtMs = nowMs;
        lastWatchdogTickMs = nowMs;
        const projects = new Set<string>();
        const queued = [...runs.values()].filter((run) => run.phase === "queued");
        const wake = new Set(
          retriesToWake(
            queued.map((run) => ({ id: run.id, notBeforeMs: run.notBeforeMs, failedAtMs: run.retryFailedAtMs, cls: run.retryClass })),
            power,
            nowMs,
          ),
        );
        for (const run of queued) {
          if (!wake.has(run.id)) continue;
          yield* withProject(
            run.projectId,
            Effect.gen(function* () {
              if (runs.get(run.id) !== run || run.phase !== "queued") return;
              const ok = yield* CardRuns.setState(run.id, "queued", "queued", { notBefore: nowMs }).pipe(withDb);
              if (!ok) return;
              run.notBeforeMs = nowMs;
              projects.add(run.projectId);
              yield* logRun(run.id, "retry:woke");
            }),
          );
        }
        yield* log(`power resume: ${projects.size} project(s) with retries started now`);
        for (const projectId of projects) yield* changed(projectId);
        // Timers slept with the Mac: a retry that came due meanwhile starts now too.
        yield* promote;
      }).pipe(
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("power event not handled"))),
      );

    /**
     * Stops the thread's turn. When a running card run owns that thread, the stop is written on the
     * run first (`stop_requested_at`): if the app dies before the turn's end is recorded, the next
     * boot ends the run as the stop (`user`) instead of resuming paid work that was stopped. When
     * the interrupt stops nothing, the mark is taken back.
     */
    const interruptWithStopIntent: KanbanEngineShape["interruptWithStopIntent"] = (threadId, actor) =>
      Effect.gen(function* () {
        let marked: string | null = null;
        for (const run of runs.values()) {
          if (run.phase !== "running" || run.threadId !== threadId) continue;
          if (yield* CardRuns.markStopRequested(run.id, Date.now()).pipe(withDb)) marked = run.id;
          break;
        }
        const stopped = yield* chat.interruptTurn(threadId, actor);
        if (!stopped && marked !== null) yield* CardRuns.clearStopRequested(marked).pipe(withDb);
        return stopped;
      });

    /** The owner's Stop; true when it stopped (or cancelled) something. */
    const stopCore = (cardId: string, actor?: Actor) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        const stopped = yield* withProject(
          first.projectId,
          Effect.suspend(() => {
            const live = liveRunOf(cardId);
            if (live !== undefined && live.phase === "suite") {
              // A suite stopped in place: `interrupted`, the card stays in Test ("Run tests again").
              return Effect.gen(function* () {
                const ok = yield* CardRuns.setState(live.id, "running", "interrupted", {
                  endedAt: now(),
                  error: USER_INTERRUPT_REASON,
                }).pipe(withDb);
                yield* abandonSuite(live);
                if (ok) {
                  yield* Cards.setAttention(cardId, "interrupted", null).pipe(withDb);
                  yield* logRun(live.id, "interrupted");
                }
                yield* changed(live.projectId);
                return ok;
              });
            }
            const retryWaitingRun =
              live !== undefined && (live.retryCount > 0 || live.rateLimitStreak > 0 || live.resumedAtMs !== null);
            if (
              live !== undefined &&
              live.phase === "queued" &&
              (retryWaitingRun || accountBlocked(live.accountId))
            ) {
              // C1 §2: Stop cancels a retry still waiting (C1 §3: or a rate-limit pause, or a fresh
              // queued run held by its account's rate limit or login; C1 §5: or a restart-resume not
              // yet started); the card shows `interrupted` (Resume).
              return Effect.gen(function* () {
                const ok = yield* CardRuns.setState(live.id, ["pending", "queued"], "cancelled", { endedAt: now() }).pipe(
                  withDb,
                );
                yield* forget(live);
                if (ok) {
                  yield* Cards.setAttention(cardId, "interrupted", null).pipe(withDb);
                  yield* logRun(live.id, retryWaitingRun ? "cancelled:retry" : "cancelled:account-blocked");
                }
                yield* changed(live.projectId);
                return ok;
              });
            }
            // It ends as `interrupted` through the turn's own end (the stop intent recorded first).
            return live !== undefined && live.phase === "running" && live.threadId !== null
              ? interruptWithStopIntent(live.threadId, actor)
              : Effect.succeed(false);
          }),
        );
        if (actor !== undefined && stopped) {
          yield* CardActivity.addAfter(cardId, actorActivityLine(CardActivity.STOPPED_LINE, actor), actor).pipe(withDb);
          yield* changed(first.projectId);
        }
        // A stopped suite lets the project's next test run go.
        yield* promote;
        return stopped;
      });

    const stop: KanbanEngineShape["stop"] = (cardId, actor) => stopCore(cardId, actor).pipe(Effect.asVoid);

    const archive: KanbanEngineShape["archive"] = (cardId, archived, actor, withChildren = false) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        /** Goals: the open cards archived with their goal. */
        let archivedChildren: ReadonlyArray<string> = [];
        const did = yield* withProject(
          first.projectId,
          Effect.gen(function* () {
            const live = liveRunOf(cardId);
            if (live !== undefined) {
              return yield* Effect.fail(new CardBusy({ reason: live.phase === "running" ? "running" : "queued" }));
            }
            const before = yield* Cards.get(cardId).pipe(withDb);
            if (archived && Option.isSome(before) && isGoal(before.value) && before.value.attention !== "cancelled") {
              const cascade = yield* archiveGoalCardsWrite({
                projectId: first.projectId,
                goalId: cardId,
                withChildren,
                busy: (id) => liveRunOf(id) !== undefined,
                // A test that only waits (Test column) is the owner's intent, not work: it goes first.
                beforeArchive: (id) => cancelWaitingTest(id).pipe(Effect.asVoid),
              }).pipe(withDb);
              if (cascade.kind === "ask") return yield* Effect.fail(new CardInvalid({ reason: "goal-open-children" }));
              if (cascade.kind === "busy") return yield* Effect.fail(new CardBusy({ reason: "running" }));
              archivedChildren = cascade.archived;
              // As the engine's own move out of a column does: an archived card has no unsaved end to show.
              for (const id of cascade.archived) unsaved.delete(id);
            }
            const outcome = yield* archiveWrite(cardId, archived).pipe(withDb);
            if (outcome === "gone") return yield* Effect.fail(new CardNotFound({ cardId }));
            if (outcome === "column") return yield* Effect.fail(new CardInvalid({ reason: "column" }));
            if (outcome === "unchanged") return null;
            // Goals 4: an archived (or restored) card of a goal no longer (or again) holds back its follow-up child.
            if (Option.isSome(before) && before.value.parentId !== null) {
              yield* syncGoalFollowUp(first.projectId, before.value.parentId).pipe(withDb);
            }
            // Archive replaces the card's earlier flag: its activity keeps what it said.
            return { cleared: outcome === "archived" && Option.isSome(before) ? archiveClearedLine(before.value) : null };
          }),
        );
        if (did !== null) {
          yield* CardActivity.addAfter(
            cardId,
            actor === undefined
              ? `${archived ? CardActivity.ARCHIVED_LINE : CardActivity.RESTORED_LINE} by the owner`
              : actorActivityLine(archived ? CardActivity.ARCHIVED_LINE : CardActivity.RESTORED_LINE, actor),
            actor,
          ).pipe(withDb);
          if (did.cleared !== null) yield* CardActivity.add(cardId, did.cleared).pipe(withDb);
          for (const child of archivedChildren) {
            yield* CardActivity.add(child, `${CardActivity.ARCHIVED_LINE} with its goal “${first.title}”`).pipe(withDb);
          }
          yield* changed(first.projectId);
        }
        return did !== null;
      });

    const batchFollowUps: KanbanEngineShape["batchFollowUps"] = (p) =>
      Effect.gen(function* () {
        const made = yield* withProject(
          p.projectId,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql
              .withTransaction(followUpsBatchWrite({ ...p, busy: (id) => liveRunOf(id) !== undefined }))
              .pipe(Effect.orDie);
          }).pipe(withDb),
        );
        if (made !== null) {
          yield* changed(p.projectId);
          yield* requestDispatch();
        }
        return made;
      });

    const reportMainRed: KanbanEngineShape["reportMainRed"] = (p) =>
      Effect.gen(function* () {
        const made = yield* withProject(
          p.projectId,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql.withTransaction(mainRedWrite(p)).pipe(Effect.orDie);
          }).pipe(withDb),
        );
        // A red card opened or updated: the next promotion reads the project's red cards again.
        mainRedReadAt.delete(p.projectId);
        if (made !== null) {
          // Auto-pull off: nothing would start it, so it waits in Needs you.
          yield* withProject(p.projectId, holdMainRedWhenAutoPullOff(made.id, yield* autoPullOf(p.projectId)).pipe(Effect.orDie, withDb));
          yield* changed(p.projectId);
          // P7f: a newly opened red card is the rules' "main is red" (an update of an open one is not).
          if (made.opened) yield* PubSub.publish(mainRedSignals, { projectId: p.projectId, cardId: made.id });
          // Harness 2026-12-14: the card has no attention, so it starts now (Urgent: the next slot).
          yield* requestDispatch();
        }
        return made;
      });

    const reportMainQuarantine: KanbanEngineShape["reportMainQuarantine"] = (p) =>
      Effect.gen(function* () {
        const settings = yield* readTestSettings(p.projectId).pipe(withDb);
        const written = yield* withProject(
          p.projectId,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql
              .withTransaction(
                mainQuarantineWrite({
                  projectId: p.projectId,
                  runId: p.runId,
                  flaky: p.signal.flaky,
                  quarantine: p.signal.quarantine,
                  releaseAfter: settings.quarantineReleaseAfter,
                  template: {
                    agent: p.agent,
                    model: p.model,
                    permissionMode: p.permissionMode,
                    accountId: p.accountId,
                    createdByTask: p.createdByTask,
                  },
                }),
              )
              .pipe(Effect.orDie);
          }).pipe(withDb),
        );
        if (written.quarantined.length > 0 || written.released.length > 0)
          yield* log(
            `nightly ${p.runId}: quarantined ${written.quarantined.join("; ") || "none"}; released ${written.released.join("; ") || "none"}`,
          );
        if (written.opened.length > 0) {
          yield* changed(p.projectId);
          yield* requestDispatch();
        }
        return written;
      });

    /** The nightly's suite gives back every slot and key it holds (its tree is dead, or it never ran). */
    const releaseMain = (h: MainSuiteHolder) => {
      const at = mainWaiting.indexOf(h);
      if (at !== -1) mainWaiting.splice(at, 1);
      h.slotGo = undefined;
      if (mainSuites.get(h.id) === h) mainSuites.delete(h.id);
      releaseSlot(h);
      testKeys.release(h);
      wholeSuite.release(h);
      h.wholeWait = undefined;
      grantWholeSuite();
    };

    /**
     * Automatic quarantine (owner 2026-12-13): the project's quarantined tests, told to its suite
     * (`E2E_QUARANTINE_AUTO_ENV`): they run, reported apart, and never block. None: nothing.
     */
    const quarantineEnv = (projectId: string, cardId?: string): Effect.Effect<Readonly<Record<string, string>>> =>
      Effect.gen(function* () {
        const rows = yield* TestQuarantine.list(projectId);
        // A "Flaky: …" fix card's own runs leave its test out (review 2026-12-13): there the test
        // counts, so a test still failing blocks the card meant to fix it.
        const card = cardId === undefined ? null : Option.getOrNull(yield* Cards.get(cardId));
        const list = card === null ? rows : withoutFixedBy(rows, card.followUpKeys);
        const env: Readonly<Record<string, string>> = list.length === 0 ? {} : { [E2E_QUARANTINE_AUTO_ENV]: autoQuarantineJson(list) };
        return env;
      }).pipe(
        withDb,
        Effect.orElseSucceed((): Readonly<Record<string, string>> => ({})),
      );

    /**
     * Harness 2026-12-15: a "Flaky: <spec › test>" fix card's own tests (its `flaky-fix:` keys),
     * each run the project's `flakyRepeat` times alone; the selection runs once. Undefined: not such
     * a card (or unreadable: the run is as for any card).
     */
    const flakyRepeatOf = (projectId: string, cardId: string): Effect.Effect<FlakyRepeat | undefined> =>
      Effect.gen(function* () {
        const card = Option.getOrNull(yield* Cards.get(cardId));
        const tests = card === null ? [] : flakyFixTests(card.followUpKeys);
        if (tests.length === 0) return undefined;
        const settings = yield* readTestSettings(projectId);
        return { tests, each: settings.flakyRepeat } satisfies FlakyRepeat;
      }).pipe(
        withDb,
        Effect.orElseSucceed((): FlakyRepeat | undefined => undefined),
      );

    const holdRunnerSlot: KanbanEngineShape["holdRunnerSlot"] = (p) =>
      new Promise((resolve) => {
        const holder: MainSuiteHolder = { kind: "runner", id: `runner-${p.runId}`, projectId: RUNNER_JOB_PROJECT, appKey: null };
        mainSuites.set(holder.id, holder);
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          releaseMain(holder);
          Effect.runFork(changed(ALL_PROJECTS).pipe(Effect.andThen(Effect.forkIn(promote, scope))));
        };
        if (p.signal?.aborted === true) {
          release();
          return resolve(null);
        }
        if (!dispatchHeld && takeMainSlot(holder)) {
          Effect.runFork(changed(ALL_PROJECTS));
          return resolve(release);
        }
        slotEvent("wait", holder, slotWaitWhy(holder));
        // Review of AFT-628 (finding 3): the board went away, or no slot came in time: its place in
        // line and its `mainSuites` entry go (`releaseMain`), so no slot is ever granted to nobody.
        const giveUp = () => {
          clearTimeout(timer);
          p.signal?.removeEventListener("abort", giveUp);
          if (activeTests.has(holder)) return;
          release();
          resolve(null);
        };
        const timer = setTimeout(giveUp, p.maxMs);
        p.signal?.addEventListener("abort", giveUp);
        holder.slotGo = () => {
          holder.slotGo = undefined;
          clearTimeout(timer);
          p.signal?.removeEventListener("abort", giveUp);
          // Aborted as it was granted: the slot goes straight back.
          if (p.signal?.aborted === true) {
            release();
            return resolve(null);
          }
          resolve(release);
        };
        holder.waitingSinceMs = Date.now();
        joinSlotLine(mainWaiting, holder);
        Effect.runFork(changed(ALL_PROJECTS));
      });

    const runMainSuite: KanbanEngineShape["runMainSuite"] = (p) =>
      Effect.gen(function* () {
        const error = (message: string): SuiteOutcome => ({ kind: "error", message });
        const settings = yield* readTestSettings(p.projectId).pipe(withDb);
        const folder = safeProjectFolder(settings.projectFolder);
        if (folder === null) return error(E2E_FOLDER_OUTSIDE_COPY);
        const suite = yield* resolveSuite(settings, p.dir, folder);
        if (suite === null) return error(SET_UP_E2E_COPY);
        const { dir } = suite;
        if (!(yield* Effect.promise(() => staysInside(p.dir, dir)))) return error(E2E_FOLDER_OUTSIDE_COPY);
        // No agent turn, so no turn's sandbox to run the suite under: only a suite the owner let
        // run outside the sandbox runs (main's code, already reviewed and merged).
        if (!settings.suiteUnsandboxed) return error(MAIN_SUITE_SANDBOXED_COPY);
        yield* Effect.promise(loginPathReady);
        const command = suite.command;
        const app =
          settings.appStartCommand !== "" && settings.appUrl !== "" ? { command: settings.appStartCommand, url: settings.appUrl } : null;
        const baseMs = opts.suiteTimeoutMs ?? settings.timeoutMin * MS_PER_MINUTE;
        const holder: MainSuiteHolder = { kind: "main", id: p.id, projectId: p.projectId, appKey: appKeyOf(app) };
        const reportPrefix = p.probe === undefined ? MAIN_REPORT_PREFIX : MAIN_PROBE_REPORT_PREFIX;
        if (reportsRoot !== null) {
          const root = reportsRoot;
          yield* Effect.promise(() =>
            p.probe === undefined
              ? pruneMainReports(root, MAIN_REPORTS_KEPT - 1, MAIN_REPORT_PREFIX)
              : pruneMainReports(root, MAIN_PROBE_REPORTS_KEPT - 1, MAIN_PROBE_REPORT_PREFIX),
          );
        }
        // AFT-610: the project's vars and secrets for main's suite; its outcome is masked of them.
        const mainRunEnv = yield* projectRunEnv(p.projectId);
        return yield* runHeldSuite(holder, {
          dir,
          command,
          app,
          baseMs,
          outputRel: `${SUITE_OUTPUT_DIR}/${p.id}`,
          reportDir: reportsRoot === null ? join(p.dir, SUITE_OUTPUT_DIR, KEPT_FALLBACK_DIR, p.id) : join(reportsRoot, `${reportPrefix}${p.id}`),
          extraEnv: {
            ...(p.probe === undefined
              ? { [E2E_NIGHTLY_ENV]: "1" }
              : { [E2E_BASE_ENV]: p.probe.base, [E2E_TEST_INSTRUCTIONS_ENV]: JSON.stringify({ specs: p.probe.specs, repeatEach: 1 }) }),
            // Automatic quarantine (2026-12-13): the board's quarantine list.
            ...(yield* quarantineEnv(p.projectId)),
          },
          // AFT-610: the project's vars and secrets (a sandboxed suite gets them too).
          projectEnv: mainRunEnv.env,
          // The whole suite: its plan takes the one whole-suite slot (or waits for it). A probe
          // runs affected tests only: a test slot, like a card's run.
          onWaiting: p.onWaiting,
          // AFT-628: main's runs may use the same runner (at main's commit, its own base).
          ...(p.sha === undefined ? {} : { placed: { root: p.dir, baseSha: p.sha, cardId: null } }),
        }).pipe(
          Effect.map((outcome) => maskSecretsDeep(outcome, mainRunEnv.secretValues)),
          Effect.tap(() => log(`nightly suite ${p.id} ran on main (project ${p.projectId})`)),
          // Harness 2026-12-13: the whole suite's results at main's sha are main's baseline
          // (kanban/main-baseline.ts). Best effort: a write that fails keeps the older baseline.
          Effect.tap((outcome) =>
            p.sha === undefined || outcome.kind === "error"
              ? Effect.void
              : MainTestResults.record(
                  p.projectId,
                  [
                    ...(outcome.kind === "incomplete" ? [] : (outcome.passedAll ?? [])).map((name) => ({ name, failed: false })),
                    ...outcome.report.failures.map((f) => ({ name: f.name, failed: true, message: f.message })),
                  ],
                  { sha: p.sha, source: "nightly", at: new Date(now()).toISOString() },
                ).pipe(withDb, Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void))),
          ),
        );
      });

    /**
     * A suite outside the card's Test stage (the nightly on main, a card's pre-review run): a test
     * slot like any card's run (and its App URL's key), or wait in line for one; then the suite,
     * its plan asking for the whole-suite slot when it needs it. Every slot and key it held is given
     * back once its tree is dead.
     */
    const runHeldSuite = (
      holder: MainSuiteHolder,
      p: {
        readonly dir: string;
        readonly command: string;
        readonly app: SuiteSpec["app"];
        readonly baseMs: number;
        readonly outputRel: string;
        readonly reportDir: string;
        readonly extraEnv: Readonly<Record<string, string>>;
        /** AFT-610: the project's vars and secrets (`SuiteSpec.projectEnv`). */
        readonly projectEnv?: Readonly<Record<string, string>>;
        readonly onWaiting: (waiting: boolean) => Effect.Effect<void>;
        /** A card's pre-review run keeps every screenshot its tests saved (`SuiteSpec.keepScreenshots`). */
        readonly keepScreenshots?: SuiteSpec["keepScreenshots"];
        /**
         * Harness 2026-12-16 (a card's pre-review run): its wait for a test slot is bounded. While
         * it waits, leaked slots are swept every `pollMs`; it is told why it waits (`onWait`) and,
         * when no slot came free within `maxMs`, why it gave up (`onGiveUp`): it then ends at once
         * with that reason as an error, nothing run.
         */
        readonly slotWait?: {
          readonly maxMs: number;
          readonly pollMs: number;
          readonly onWait: (why: string) => Effect.Effect<void>;
          readonly onGiveUp: (why: string) => void;
        };
        /**
         * AFT-628: the tree's repository and base, so the project's Test placement may send the
         * suite to a runner machine (its slots, not this Mac's). Absent: always this Mac.
         */
        readonly placed?: { readonly root: string; readonly baseSha: string; readonly cardId: string | null };
      },
    ): Effect.Effect<SuiteOutcome> =>
      Effect.gen(function* () {
        mainSuites.set(holder.id, holder);
        if (p.placed !== undefined) {
          const remote = yield* placedSuite({
            runId: holder.id,
            cardId: p.placed.cardId,
            projectId: holder.projectId,
            root: p.placed.root,
            baseSha: p.placed.baseSha,
            spec: {
              cwd: p.dir,
              command: p.command,
              outputRel: p.outputRel,
              reportDir: p.reportDir,
              timeoutMs: cappedTimeoutMs(holder, suiteTimeoutOf(p.baseMs, 1, true), Date.now()),
              app: p.app,
              sandbox: null,
              extraEnv: { [E2E_PARALLEL_RUNS_ENV]: "1", ...p.extraEnv },
              ...(p.projectEnv === undefined ? {} : { projectEnv: p.projectEnv }),
              idleMs: watchdogLimits(holder.projectId).suiteIdleMs,
              ...(p.keepScreenshots === undefined ? {} : { keepScreenshots: p.keepScreenshots }),
            },
          });
          if (remote !== null) return remote;
        }
        // A slot leaked by a run that is gone is given back before this one asks.
        if (p.slotWait !== undefined) sweepLeakedSlots();
        if (dispatchHeld || !takeMainSlot(holder)) {
          slotEvent("wait", holder, slotWaitWhy(holder));
          yield* p.onWaiting(true);
          yield* changed(ALL_PROJECTS);
          const sw = p.slotWait;
          // Every `pollMs` while it waits: leaked slots released, the line moved.
          const sweeping: Effect.Effect<void> =
            sw === undefined
              ? Effect.void
              : Effect.sleep(Duration.millis(sw.pollMs)).pipe(
                  Effect.andThen(Effect.sync(sweepLeakedSlots)),
                  Effect.andThen(promote),
                  Effect.andThen(Effect.suspend(() => sweeping)),
                );
          const sweeper = sw === undefined ? null : yield* Effect.forkChild(sweeping);
          const waitForSlot = Effect.callback<void>((resume) => {
            holder.slotGo = () => {
              holder.slotGo = undefined;
              resume(Effect.void);
            };
            holder.waitingSinceMs = Date.now();
            // Harness 2026-12-15: the red card's run goes before every other waiting one.
            const ahead =
              joinSlotLine(mainWaiting, holder) ||
              (holder.mainRed === true &&
                [...runs.values()].some((r) => passableTestRun(r)));
            if (ahead && holder.cardId !== undefined) Effect.runFork(noteMainRedJump(holder.cardId));
            return Effect.sync(() => {
              holder.waitingSinceMs = undefined;
              const at = mainWaiting.indexOf(holder);
              if (at !== -1) mainWaiting.splice(at, 1);
            });
          });
          if (sw === undefined) yield* waitForSlot;
          else {
            yield* sw.onWait(slotWaitWhy(holder));
            const got = yield* waitForSlot.pipe(
              Effect.timeoutOption(Duration.millis(sw.maxMs)),
              Effect.ensuring(sweeper === null ? Effect.void : Fiber.interrupt(sweeper)),
            );
            if (Option.isNone(got)) {
              // Why, read while it is still out of a slot (its line place included).
              const why = slotWaitWhy(holder);
              sw.onGiveUp(why);
              yield* p.onWaiting(false);
              return { kind: "error", message: why } satisfies SuiteOutcome;
            }
          }
          yield* p.onWaiting(false);
        }
        yield* changed(ALL_PROJECTS);
        let parallelSuites = 1;
        parallelSuites += suitesSharing(
          [...runs.values()].filter((r) => r.kind === "test" && r.phase === "suite"),
          (r) => wholeSuite.waiting(r),
        );
        for (const h of mainSuites.values()) if (h !== holder && activeTests.has(h)) parallelSuites += 1;
        holder.workers = suiteWorkersFor(parallelSuites);
        return yield* runSuite({
          cwd: p.dir,
          command: p.command,
          outputRel: p.outputRel,
          reportDir: p.reportDir,
          timeoutMs: cappedTimeoutMs(holder, suiteTimeoutOf(p.baseMs, parallelSuites, true), Date.now()),
          app: p.app,
          sandbox: null,
          extraEnv: { [E2E_PARALLEL_RUNS_ENV]: String(parallelSuites), ...p.extraEnv },
          ...(p.projectEnv === undefined ? {} : { projectEnv: p.projectEnv }),
          workers: holder.workers,
          idleMs: watchdogLimits(holder.projectId).suiteIdleMs,
          plan: (plan: SuitePlan, queued: () => void) => requestSuiteSlot(holder, plan, p.baseMs, queued),
          ...(p.keepScreenshots === undefined ? {} : { keepScreenshots: p.keepScreenshots }),
        });
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => releaseMain(holder)).pipe(
            Effect.andThen(changed(ALL_PROJECTS)),
            Effect.andThen(Effect.forkIn(promote, scope)),
          ),
        ),
      );

    /** The live card run whose running turn is `turnId` on `threadId`. */
    const runOfTurn = (threadId: string, turnId: string): LiveRun | null => {
      for (const r of runs.values()) if (r.threadId === threadId && r.turnId === turnId) return r;
      return null;
    };

    const runPrecheck: KanbanEngineShape["runPrecheck"] = (p) =>
      Effect.suspend(() => {
        const live = runOfTurn(p.threadId, p.turnId);
        if (live === null) return Effect.succeed({ refused: PRECHECK_NOT_A_CARD_RUN });
        // The turn's time left before the watchdog cuts it, as the watchdog counts it.
        const turnLeftMs = precheckTurnLeftMs({
          limitMs: totalMs(live.kind, watchdogLimits(live.projectId)),
          turn: chat.turnActivity(p.threadId),
          turnId: p.turnId,
          nowMs: Date.now(),
        });
        return precheckFor(live, () => runs.get(live.id) === live, p.agentLabel, turnLeftMs, p.runLabel);
      });

    const runPrecheckFor: KanbanEngineShape["runPrecheckFor"] = (p) =>
      Effect.suspend(() => {
        const live = runs.get(p.runId);
        if (live !== undefined && live.cardId !== p.cardId) return Effect.succeed({ refused: PRECHECK_NOT_A_CARD_RUN });
        return precheckFor(
          { id: p.runId, cardId: p.cardId, projectId: p.projectId, kind: p.kind, phase: "running" },
          () => live === undefined || runs.get(p.runId) === live,
          p.agentLabel,
          p.turnLeftMs ?? null,
          p.runLabel,
        );
      });

    const installDependenciesFor: KanbanEngineShape["installDependenciesFor"] = (p) =>
      Effect.gen(function* () {
        if (p.kind === "review") return { refused: DEPS_REVIEW_RUN };
        // Every card run that works on the card's code (first, continue, resume, reply, fix, test
        // and setup); a review only reads it.
        if (depsInstalls.has(p.cardId)) return { refused: DEPS_BUSY };
        const project = Option.getOrNull(yield* Projects.get(p.projectId).pipe(withDb));
        const w = Option.getOrNull(yield* Worktrees.byCard(p.cardId).pipe(withDb));
        if (project === null || w === null) return { refused: DEPS_NO_WORKTREE };
        if (depsInstalls.has(p.cardId)) return { refused: DEPS_BUSY };
        // The sync runs on its own, outside this tool call's fiber: a turn stopped mid-install
        // leaves pnpm running, and the card stays held (the next run's sync waits) until it ends.
        const running = Effect.runPromise(
          syncWorktreeModules({
            root: project.path,
            worktree: w.path,
            baseSha: w.baseSha,
            mainLock: (read) => Effect.runPromise(withGit(p.projectId, Effect.promise(read))),
            updateLockfile: true,
            ...(p.install === undefined ? {} : { install: p.install }),
          }),
        );
        // Released in the install's own reaction, registered before this call waits on it: the
        // card is free again before the call answers.
        const release = (): void => {
          if (depsInstalls.get(p.cardId) === held) depsInstalls.delete(p.cardId);
        };
        const held: Promise<void> = running.then(release, release);
        depsInstalls.set(p.cardId, held);
        const sync = yield* Effect.promise(() => running);
        yield* logRun(p.runId, `deps-tool:${sync.kind}`);
        return { sync };
      });

    const installDependencies: KanbanEngineShape["installDependencies"] = (p) =>
      Effect.suspend(() => {
        const live = runOfTurn(p.threadId, p.turnId);
        if (live === null) return Effect.succeed({ refused: DEPS_NOT_A_CARD_RUN });
        return installDependenciesFor({ runId: live.id, cardId: live.cardId, projectId: live.projectId, kind: live.kind });
      });

    /**
     * `runPrecheck` once its card run is known: the round's cap, one at a time per card, the
     * project's settings, the worktree and the diff gates, then the suite on the shared slots.
     * `alive`: the card run is still live (else the suite is stopped before it runs). `turnLeftMs`:
     * the calling turn's time left before its watchdog limit (null: none); the run, its wait for a
     * slot included, is stopped `PRECHECK_TURN_MARGIN_MS` before it (harness 2026-12-14).
     */
    const precheckFor = (
      run: Pick<LiveRun, "id" | "cardId" | "projectId" | "kind" | "phase">,
      alive: () => boolean,
      agentLabel: string,
      turnLeftMs: number | null,
      runLabelInput?: unknown,
    ): Effect.Effect<{ readonly refused: string } | { readonly result: PrecheckResult }> =>
      Effect.gen(function* () {
        const calledAtMs = Date.now();
        const deadlineMs = precheckDeadlineMs(turnLeftMs, opts.precheckTimes?.marginMs);
        const used = yield* CardPrechecks.countForRun(run.id).pipe(withDb);
        const errored = yield* CardPrechecks.erroredForRun(run.id).pipe(withDb);
        const settings = yield* readTestSettings(run.projectId).pipe(withDb);
        const card = Option.getOrNull(yield* Cards.get(run.cardId).pipe(withDb));
        const cap = precheckCapOf(card?.cardType ?? null);
        // AFT-595: what this run is, on its activity lines and in its answer.
        const runLabel = precheckRunLabelOf(runLabelInput, { used, bug: card?.cardType === "bug" });
        const refusal = precheckRefusal({
          run,
          busy: prechecks.has(run.cardId),
          used,
          cap,
          errored,
          deadlineMs,
          ...(opts.precheckTimes === undefined ? {} : { minRunMs: opts.precheckTimes.minRunMs }),
          unsandboxed: settings.suiteUnsandboxed,
        });
        if (refusal !== null) return { refused: refusal };
        // Taken with no yield since the check above: a second call of the same card is refused.
        if (prechecks.has(run.cardId)) return { refused: PRECHECK_BUSY };
        const entry: { readonly runId: string; fiber?: Fiber.Fiber<SuiteOutcome>; id?: string; finished?: boolean } = { runId: run.id };
        prechecks.set(run.cardId, entry);
        return yield* Effect.gen(function* () {
          const w = Option.getOrNull(yield* Worktrees.byCard(run.cardId).pipe(withDb));
          if (w === null) return { refused: PRECHECK_NO_WORKTREE };
          // The Test stage's own folder, config and command: the suite selects the same tests.
          const folder = safeProjectFolder(settings.projectFolder);
          if (folder === null) return { refused: E2E_FOLDER_OUTSIDE_COPY };
          const suite = yield* resolveSuite(settings, w.path, folder);
          if (suite === null) return { refused: SET_UP_E2E_COPY };
          const { dir } = suite;
          if (!(yield* Effect.promise(() => staysInside(w.path, dir)))) return { refused: E2E_FOLDER_OUTSIDE_COPY };
          // The card's code runs outside the sandbox only when its change passes the diff gates.
          const gates = yield* cardGates(run.cardId, w);
          const gateRefusal = precheckGateRefusal("unread" in gates ? gates : gateOutcome(gates));
          if (gateRefusal !== null) return { refused: gateRefusal };
          yield* Effect.promise(loginPathReady);
          const command = suite.command;
          const app =
            settings.appStartCommand !== "" && settings.appUrl !== "" ? { command: settings.appStartCommand, url: settings.appUrl } : null;
          const id = `${PRECHECK_ID_PREFIX}${randomUUID()}`;
          // The newest report only, in the card's own worktree (under `.aftermath/`, out of git):
          // the agent reads it and its screenshots there.
          const reportDir = join(w.path, PRECHECK_REPORT_DIR);
          yield* Effect.promise(() => rm(reportDir, { recursive: true, force: true }).catch(() => undefined));
          yield* CardPrechecks.start({ id, cardId: run.cardId, projectId: run.projectId, runId: run.id, at: now() }).pipe(withDb);
          yield* log(`card run ${run.id} pre-review e2e run ${id} starts`);
          // Harness 2026-12-15: the project's open "main is red" card's run is first in line for a slot.
          yield* refreshMainRed([run.projectId], true);
          const holder: MainSuiteHolder = {
            kind: "precheck",
            id,
            projectId: run.projectId,
            appKey: appKeyOf(app),
            cardId: run.cardId,
            ...(mainRedOf(run) === "first" ? { mainRed: true } : {}),
            // Review of AFT-524: the suite stops itself before the turn's deadline, with what it ran.
            ...(deadlineMs === null
              ? {}
              : { stopByMs: calledAtMs + deadlineMs - (opts.precheckTimes?.suiteStopMs ?? PRECHECK_SUITE_STOP_MS) }),
          };
          // Harness 2026-12-16: the wait for a test slot is bounded, and says who holds the slots.
          const slotWaitMs = opts.precheckTimes?.slotWaitMs ?? PRECHECK_SLOT_WAIT_MS;
          const noSlot: { why: string | null } = { why: null };
          const slotWait = {
            maxMs: slotWaitMs,
            pollMs: opts.precheckTimes?.slotPollMs ?? PRECHECK_SLOT_POLL_MS,
            onWait: (why: string) =>
              log(`card run ${run.id} pre-review e2e run ${id} waits for a test slot: ${why}`).pipe(
                Effect.andThen(CardActivity.add(run.cardId, precheckWaitingLine(agentLabel, why, slotWaitMs, runLabel)).pipe(withDb)),
                Effect.asVoid,
                Effect.catchCause(() => Effect.void),
              ),
            onGiveUp: (why: string) => {
              noSlot.why = why;
            },
          };
          const fiber = yield* FiberSet.run(
            starts,
            runHeldSuite(holder, {
              dir,
              command,
              app,
              baseMs: opts.suiteTimeoutMs ?? settings.timeoutMin * MS_PER_MINUTE,
              outputRel: `${SUITE_OUTPUT_DIR}/${id}`,
              reportDir,
              extraEnv: yield* quarantineEnv(run.projectId, run.cardId),
              onWaiting: () => Effect.void,
              // The agent reads its tests' screenshots, passing ones included (not the Test stage's).
              keepScreenshots: KEEP_ALL_SCREENSHOTS,
              slotWait,
              // AFT-628: on a runner when the project's Test column is placed there.
              placed: { root: w.path, baseSha: w.baseSha, cardId: run.cardId },
            }),
          );
          entry.fiber = fiber;
          entry.id = id;
          // The card's run ended while the suite was being set up: it never runs.
          if (!alive()) yield* Fiber.interrupt(fiber);
          // Harness 2026-12-14: never past the turn's deadline (its wait for a slot included):
          // stopped there, its tree closed, so the agent gets an answer before the watchdog.
          const waited =
            deadlineMs === null
              ? Option.some(yield* Fiber.await(fiber))
              : yield* Fiber.await(fiber).pipe(Effect.timeoutOption(Duration.millis(Math.max(0, deadlineMs - (Date.now() - calledAtMs)))));
          // Review of AFT-524: a stop says where the run stood, read before the stop releases it:
          // still waiting for a slot (and why), or running since it got one.
          const stoppedAtMs = Date.now();
          const standing: PrecheckStanding | undefined = Option.isSome(waited)
            ? undefined
            : holder.slotSinceMs === undefined
              ? { kind: "waiting", why: slotWaitWhy(holder) }
              : { kind: "running", waitedMs: holder.slotSinceMs - calledAtMs, ranMs: stoppedAtMs - holder.slotSinceMs };
          if (standing !== undefined) {
            yield* log(
              `card run ${run.id} pre-review e2e run ${id} stopped at its turn's deadline: ${standing.kind === "waiting" ? `waiting for a test slot (${standing.why})` : `running for ${Math.round(standing.ranMs / 60_000)} min after a ${Math.round(standing.waitedMs / 60_000)} min wait`}`,
            );
          }
          if (Option.isNone(waited)) yield* Fiber.interrupt(fiber);
          const exit = Option.getOrNull(waited);
          // No slot came free in time: nothing ran, stored as stopped (not counted against the round).
          const gaveUp = noSlot.why;
          const ended = gaveUp === null && exit !== null && Exit.isSuccess(exit) ? exit.value : null;
          // Review of AFT-524: stopped on the budget capped at the turn's deadline with no report to
          // keep, it is the turn's deadline stop (not counted, not an error the change caused).
          const cutAtDeadline = ended !== null && ended.kind === "error" && ended.stop === "time-budget" && holder.limitCapped === true;
          const outcome = cutAtDeadline ? null : ended;
          const cutStanding: PrecheckStanding | undefined =
            cutAtDeadline && holder.slotSinceMs !== undefined
              ? { kind: "running", waitedMs: holder.slotSinceMs - calledAtMs, ranMs: stoppedAtMs - holder.slotSinceMs }
              : standing;
          entry.finished = true;
          yield* CardPrechecks.finish(id, { at: now(), ...precheckRowOf(outcome) }).pipe(withDb);
          const runsLeft = precheckRunsLeft({
            used: yield* CardPrechecks.countForRun(run.id).pipe(withDb),
            errored: yield* CardPrechecks.erroredForRun(run.id).pipe(withDb),
            cap,
          });
          const result: PrecheckResult = {
            run: PRECHECK_RUN_LABEL_COPY[runLabel],
            ...(gaveUp !== null
              ? precheckNoSlotResult(slotWaitMs, gaveUp, runsLeft)
              : (exit === null || cutAtDeadline) && deadlineMs !== null
                ? precheckTimedOutResult(deadlineMs, runsLeft, cutStanding)
                : precheckResultOf(outcome, runsLeft)),
          };
          yield* log(`card run ${run.id} pre-review e2e run ${id} ${result.result}`);
          yield* CardActivity.add(run.cardId, precheckActivityLine(agentLabel, result, runLabel)).pipe(
            withDb,
            Effect.catchCause(() => Effect.void),
          );
          yield* changed(run.projectId);
          return { result };
        }).pipe(
          // The card may ask again once this run (and its suite's tree) is over. This call cut off
          // (the tool call aborted, the card run still live): its suite is stopped and its row closed
          // first, so a second call never runs beside it in the same report folder.
          Effect.ensuring(
            Effect.gen(function* () {
              if (entry.fiber !== undefined && entry.finished !== true) {
                entry.finished = true;
                yield* Fiber.interrupt(entry.fiber);
                if (entry.id !== undefined) yield* CardPrechecks.finish(entry.id, { at: now(), ...precheckRowOf(null) }).pipe(withDb, Effect.ignore);
              }
              if (prechecks.get(run.cardId) === entry) prechecks.delete(run.cardId);
            }),
          ),
        );
      });

    const stopForOwner: KanbanEngineShape["stopForOwner"] = (cardId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        const early = yield* withProject(
          first.projectId,
          Effect.gen(function* () {
            const live = liveRunOf(cardId);
            if (live === undefined) {
              // No run: the owner's own turn in the card's thread, if one is going.
              const card = yield* getCard(cardId);
              if (card.threadId === null || hub.status(card.threadId) === "idle") return "nothing" as const;
              return (yield* chat.interruptTurn(card.threadId)) ? ("stopped" as const) : ("nothing" as const);
            }
            if (live.phase === "starting") return "starting" as const;
            if (live.phase !== "window" && live.phase !== "queued") return null;
            // A run still waiting (its undo window, a slot, a retry, a rate limit): cancelled, the
            // card shows `interrupted` (Resume).
            const fiber = live.phase === "window" ? undoFibers.get(live.id) : undefined;
            if (fiber !== undefined) yield* Fiber.interrupt(fiber);
            const ok = yield* CardRuns.setState(live.id, ["pending", "queued"], "cancelled", { endedAt: now() }).pipe(withDb);
            yield* forget(live);
            if (ok) {
              yield* Cards.setAttention(cardId, "interrupted", null).pipe(withDb);
              yield* logRun(live.id, "cancelled:owner-chat");
            }
            yield* changed(live.projectId);
            return ok ? ("stopped" as const) : ("nothing" as const);
          }),
        );
        if (early !== null) {
          if (early === "stopped") yield* promote;
          return early;
        }
        // A running turn or suite: the owner's Stop (the stop intent written first, so a restart
        // never resumes it; the turn's process tree is killed by its interrupt).
        return (yield* stopCore(cardId)) ? ("stopped" as const) : ("nothing" as const);
      });

    /** A queued run that waits on its `not_before` or on its account's rate limit (not on a login). */
    const pausedRun = (run: LiveRun, nowMs: number) =>
      run.phase === "queued" && (retryWaiting(run.notBeforeMs, nowMs) || runLimited(run));

    /** Lets a paused run go now (`not_before` = now, its account's rate limit bypassed). Under the project lock. */
    const releasePaused = (run: LiveRun, nowMs: number) =>
      Effect.gen(function* () {
        if (retryWaiting(run.notBeforeMs, nowMs)) {
          const ok = yield* CardRuns.setState(run.id, "queued", "queued", { notBefore: nowMs }).pipe(withDb);
          if (!ok) return false;
          run.notBeforeMs = nowMs;
        }
        run.limitBypass = true;
        yield* logRun(run.id, "retry:resumed-now");
        return true;
      });

    const resumeNow: KanbanEngineShape["resumeNow"] = (cardId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        const released = yield* withProject(
          first.projectId,
          Effect.suspend(() => {
            const live = liveRunOf(cardId);
            const nowMs = Date.now();
            if (live === undefined || runs.get(live.id) !== live || live.phase !== "queued") return Effect.succeed(false);
            if (pausedRun(live, nowMs)) return releasePaused(live, nowMs);
            // AFT-527: a queued agent run nothing holds (no promotion picked it up): the promotion
            // below starts it.
            return Effect.succeed(live.kind !== "test" && queuedWhy(live) === "dispatcher");
          }),
        );
        if (released) {
          yield* changed(first.projectId);
          yield* promote;
        }
        return released;
      });

    const resumeForOwner: KanbanEngineShape["resumeForOwner"] = (cardId, caller, starterAccountId, mayStart) =>
      Effect.gen(function* () {
        if (yield* resumeNow(cardId)) return { kind: "resumed-now" } as const;
        const card = yield* getCard(cardId);
        if (!ownerResumeRestarts({ attention: card.attention, live: liveRunOf(cardId) !== undefined })) {
          return { kind: "nothing" } as const;
        }
        if (!mayStart()) return { kind: "capped" } as const;
        const start = yield* resume(cardId, caller, starterAccountId);
        return { kind: "restarted", start } as const;
      });

    const resumeAllPaused: KanbanEngineShape["resumeAllPaused"] = (projectId, accountId) =>
      Effect.gen(function* () {
        const cardIds = yield* withProject(
          projectId,
          Effect.gen(function* () {
            const nowMs = Date.now();
            const released: string[] = [];
            for (const run of [...runs.values()]) {
              if (run.projectId !== projectId || run.accountId !== accountId || !pausedRun(run, nowMs)) continue;
              if (yield* releasePaused(run, nowMs)) released.push(run.cardId);
            }
            return released;
          }),
        );
        if (cardIds.length > 0) {
          yield* changed(projectId);
          yield* promote;
        }
        return cardIds;
      });

    const setAgentSettings: KanbanEngineShape["setAgentSettings"] = (p) =>
      Effect.gen(function* () {
        const depth = p.agentRunDepth;
        if (depth !== undefined && (!Number.isInteger(depth) || depth < AGENT_RUN_DEPTH_MIN || depth > AGENT_RUN_DEPTH_MAX)) {
          return yield* Effect.fail(new CardInvalid({ reason: "agent-run-depth" }));
        }
        if (depth !== undefined) {
          yield* Settings.set(BOARD_AGENT_RUN_DEPTH_KEY, String(depth)).pipe(withDb);
          globalBoard = { ...globalBoard, agentRunDepth: depth };
        }
        if (p.agentsManageCards !== undefined) {
          yield* Settings.set(BOARD_AGENTS_MANAGE_CARDS_KEY, String(p.agentsManageCards)).pipe(withDb);
          globalBoard = { ...globalBoard, agentsManageCards: p.agentsManageCards };
        }
      });

    const setPipelineSettings: KanbanEngineShape["setPipelineSettings"] = (p) =>
      Effect.gen(function* () {
        const rounds = p.autoRounds;
        if (rounds !== undefined && (!Number.isInteger(rounds) || rounds < AUTO_ROUNDS_MIN || rounds > AUTO_ROUNDS_MAX)) {
          return yield* Effect.fail(new CardInvalid({ reason: "auto-rounds" }));
        }
        if (watchdogInvalid(p.watchdog)) return yield* Effect.fail(new CardInvalid({ reason: "watchdog" }));
        // Turning it off cancels nothing already requested; a verdict or a suite outcome that lands
        // while it is off starts nothing (the card stays where it is, as before the pipeline).
        if (p.autoPipeline !== undefined) {
          yield* Settings.set(BOARD_AUTO_PIPELINE_KEY, String(p.autoPipeline)).pipe(withDb);
          globalBoard = { ...globalBoard, autoPipeline: p.autoPipeline };
        }
        // From the next run's start on.
        if (p.updateFromMain !== undefined) {
          yield* Settings.set(BOARD_UPDATE_FROM_MAIN_KEY, String(p.updateFromMain)).pipe(withDb);
          globalBoard = { ...globalBoard, updateFromMain: p.updateFromMain };
        }
        // A lower limit applies from the next automatic return; rounds already counted stay.
        if (rounds !== undefined) {
          yield* Settings.set(BOARD_AUTO_ROUNDS_KEY, String(rounds)).pipe(withDb);
          globalBoard = { ...globalBoard, autoRounds: rounds };
        }
        // New limits apply from the watchdog's next tick, to turns already running too.
        if (p.watchdog !== undefined) {
          yield* Settings.set(BOARD_WATCHDOG_KEY, JSON.stringify(p.watchdog)).pipe(withDb);
          globalBoard = { ...globalBoard, watchdog: p.watchdog };
        }
      });

    const setProjectBoardSettings: KanbanEngineShape["setProjectBoardSettings"] = (projectId, patch, reset) =>
      Effect.gen(function* () {
        const invalid = boardSettingsInvalid({ agentRunDepth: patch.agentRunDepth, autoRounds: patch.autoRounds });
        if (invalid !== null) return yield* Effect.fail(new CardInvalid({ reason: invalid }));
        if (watchdogInvalid(patch.watchdog)) return yield* Effect.fail(new CardInvalid({ reason: "watchdog" }));
        // Under the project lock: two writes for one board never build on the same old overrides.
        yield* withProject(
          projectId,
          Effect.gen(function* () {
            const next = yield* writeProjectOverrides(projectId, projectOverrides.get(projectId), patch, reset).pipe(withDb);
            if (overriddenFields(next).length === 0) projectOverrides.delete(projectId);
            else projectOverrides.set(projectId, next);
          }),
        );
        // As the global setters: each applies from the next read (a run's start, a verdict, a tick).
        yield* changed(projectId);
      });

    /**
     * P7b: under the project lock, so no move lands a card by the old columns meanwhile. A run
     * already going keeps the prompt and agent it started with; the next turn reads the new ones.
     */
    const setBoardColumns: KanbanEngineShape["setBoardColumns"] = (projectId, columns) =>
      Effect.gen(function* () {
        const saved = yield* withProject(projectId, writeBoardColumns(projectId, columns).pipe(withDb));
        if (saved.custom) columnsByProject.set(projectId, saved.columns);
        else columnsByProject.delete(projectId);
        yield* changed(projectId);
        yield* Effect.suspend(() => requestDispatch());
        return saved;
      });

    const setMaxRunning: KanbanEngineShape["setMaxRunning"] = (n) =>
      Effect.gen(function* () {
        if (!Number.isInteger(n) || n < MAX_RUNNING_MIN || n > MAX_RUNNING_MAX) {
          return yield* Effect.fail(new CardInvalid({ reason: "max-running" }));
        }
        yield* Settings.set(BOARD_MAX_RUNNING_KEY, String(n)).pipe(withDb);
        maxRunning = n;
        // Raising the limit promotes; lowering it never interrupts anything.
        yield* PubSub.publish(signals, ALL_PROJECTS);
        yield* promote;
        return n;
      });

    const machineTestRuns = opts.machine?.testRunsDefault ?? MAX_TEST_RUNS_DEFAULT;
    const resetMaxTestRuns: KanbanEngineShape["resetMaxTestRuns"] = Effect.gen(function* () {
      yield* Settings.remove(BOARD_MAX_TEST_RUNS_KEY).pipe(withDb, Effect.orDie);
      activeTests.setLimit(machineTestRuns);
      yield* PubSub.publish(signals, ALL_PROJECTS);
      yield* promote;
      return machineTestRuns;
    });

    const setMaxTestRuns: KanbanEngineShape["setMaxTestRuns"] = (n) =>
      Effect.gen(function* () {
        if (!Number.isInteger(n) || n < MAX_TEST_RUNS_MIN || n > MAX_TEST_RUNS_MAX) {
          return yield* Effect.fail(new CardInvalid({ reason: "max-test-runs" }));
        }
        yield* Settings.set(BOARD_MAX_TEST_RUNS_KEY, String(n)).pipe(withDb);
        activeTests.setLimit(n);
        // Raising it promotes waiting tests; lowering it never stops a running one.
        yield* PubSub.publish(signals, ALL_PROJECTS);
        yield* promote;
        return n;
      });

    /**
     * An owner's own reply on a card thread. In Review it moves the card back with a tracked
     * `reply` run; in In Progress with no live run it is tracked in place. A reply is never
     * queued: it is the owner's direct action (it still uses a slot).
     *
     * Known and allowed (M6): when the owner's turn wins the thread while a board run is
     * starting, that run is requeued and runs right after the owner's turn; the owner's turn is
     * not tracked as a run then (the card already has one).
     */
    /**
     * The owner's reply on a card in Review ends its live run (a review), under the project lock,
     * by the move-out rules: a running turn is stopped (its slot held until the turn really ends),
     * a waiting or starting one cancelled. The reply itself is the owner's confirmation.
     */
    const endReviewForOwner = (live: LiveRun) =>
      Effect.gen(function* () {
        if (live.phase === "running") {
          const stopped = yield* CardRuns.setState(live.id, "running", "stopped", { endedAt: now() }).pipe(withDb);
          if (live.turnId !== null) stopping.set(live.turnId, live.projectId);
          yield* forget(live);
          if (stopped) yield* logRun(live.id, "stopped");
          if (live.threadId !== null) yield* chat.interruptTurn(live.threadId);
          return;
        }
        const fiber = live.phase === "window" ? undoFibers.get(live.id) : undefined;
        if (fiber !== undefined) yield* Fiber.interrupt(fiber);
        const cancelled = yield* CardRuns.setState(live.id, ["pending", "queued"], "cancelled", { endedAt: now() }).pipe(
          withDb,
        );
        yield* forget(live);
        if (cancelled) yield* logRun(live.id, "cancelled");
      });

    const ownerTurnStarted = (threadId: string, turnId: string) =>
      Effect.gen(function* () {
        const found = yield* Cards.byThread(threadId).pipe(withDb);
        if (Option.isNone(found)) return;
        const projectId = found.value.projectId;
        yield* withProject(
          projectId,
          Effect.gen(function* () {
            const card = yield* Cards.get(found.value.id).pipe(withDb);
            if (Option.isNone(card)) return;
            // Decision 9: the owner's reply on the card gives it a fresh set of rounds.
            if (card.value.autoRounds !== 0) yield* Cards.setAutoRounds(card.value.id, 0).pipe(withDb);
            const live = liveRunOf(card.value.id);
            const inReview = card.value.column === "review";
            if (!inReview && !(card.value.column === "in_progress" && live === undefined)) return;
            // AFT-565: the owner's reply answers the agent's question: the card no longer waits,
            // and the reply's run carries the answer (its turn is this message).
            if (card.value.attention === "needs-decision") {
              yield* Cards.setAttention(card.value.id, null, null).pipe(withDb);
              yield* CardActivity.add(card.value.id, DECISION_ANSWERED_LINE).pipe(withDb);
            }
            // Decision 9: the owner's reply wins over the card's review, waiting or running.
            if (inReview && live !== undefined) yield* endReviewForOwner(live);
            // The reply carries no card text: its snapshot is what the agent was last told, so
            // the next continue still sends any edit made since (never-told: everything).
            const last = yield* CardRuns.latestStarted(card.value.id).pipe(withDb);
            const snapshot: Snapshot = Option.isSome(last)
              ? {
                  title: last.value.titleSnapshot,
                  description: last.value.descriptionSnapshot,
                  contentRev: last.value.contentRev,
                }
              : { title: "", description: "", contentRev: NEVER_SENT_REV };
            const run = yield* insertLive(card.value, "reply", "queued", {
              // Bookkeeping only: a reply's turn is the chat's own `SendMessage`, which carries its caller.
              caller: "local",
              reserved: false,
              fromColumn: null,
              fromRank: null,
              startsAtMs: null,
              snapshot,
            });
            run.phase = "running";
            run.threadId = threadId;
            run.turnId = turnId;
            turnIndex.set(turnId, run.id);
            yield* CardRuns.setState(run.id, "queued", "running", { turnId, startedAt: now() }).pipe(withDb);
            if (inReview) yield* placeCard(card.value, "in_progress", 0).pipe(withDb);
            yield* logRun(run.id, "running");
          }),
        );
        yield* changed(projectId);
      });

    type TurnEnded = Extract<Stream.Success<typeof chat.activity>, { type: "turn-ended" }>;
    /**
     * A run's end as the end steps read it: its turn's end, or (C1 §4) a watchdog interrupt made a
     * failure (`runEndOf`): the watchdog's message and reason (classified transient), and `stuck`,
     * the give-up copy, when an earlier run of its retry chain was stopped by the watchdog too.
     */
    type RunEnd = Omit<TurnEnded, "reason"> & {
      readonly reason?: TurnFailureReason | WatchdogReason;
      readonly stuck?: string;
    };

    /**
     * C1 §4: a turn the watchdog stopped ends its run through the failure path (retried as a
     * transient failure), never the owner's stop. Its chain's earlier runs are read for a first
     * hit (a refused read: none, so the run is retried rather than given up on).
     */
    const runEndOf = (run: LiveRun, activity: TurnEnded) =>
      Effect.gen(function* () {
        const reason = activity.outcome === "interrupted" ? activity.interruptReason : undefined;
        const watchdogReason = WATCHDOG_REASONS.find((r) => r === reason);
        if (watchdogReason === undefined) return activity as RunEnd;
        const limits = watchdogLimits(run.projectId);
        const recent = yield* CardRuns.listForCard(run.cardId, run.retryCount + 2).pipe(
          withDb,
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed<ReadonlyArray<CardRuns.CardRunRow>>([]),
          ),
        );
        const end: RunEnd = {
          ...activity,
          outcome: "failed",
          message: watchdogMessage(watchdogReason, limits, run.kind),
          reason: watchdogReason,
          ...(earlierWatchdogHit(recent, run.id, run.retryCount)
            ? { stuck: stuckMessage(watchdogReason, limits, run.kind) }
            : {}),
        };
        return end;
      });

    /**
     * The run's end write, by outcome, in one transaction (all or nothing); settled (memory
     * always freed) by the caller. A background retry (`retry`) runs after the run was
     * forgotten: it closes the run row, but touches the card (column, attention) only while the
     * card is still in In Progress with no newer live run, so it never moves a card the owner
     * has moved since.
     */
    const endWrite = (
      run: LiveRun,
      activity: RunEnd,
      retry: boolean,
      onStep: (step: PipelineStep) => void = () => undefined,
    ) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const step = yield* sql.withTransaction(endSteps(run, activity, retry)).pipe(Effect.orDie);
        // Committed: the caller starts it after `settle`.
        if (step !== null) onStep(step);
      }).pipe(withDb);

    /**
     * A `setup` turn's end: the card stays in Test whatever the outcome (no test starts: the owner
     * runs the tests again). Completed clears the attention; failed is `test-error` with the
     * turn's message; interrupted is `interrupted` ("Run tests again"). The card is touched only
     * while it is still in Test (and, for a background retry, has no newer live run).
     */
    const setupEndSteps = (
      run: LiveRun,
      activity: RunEnd,
      retry: boolean,
      current: Option.Option<CardRow>,
      endedAt: string,
    ) =>
      Effect.gen(function* () {
        const mayTouchCard =
          Option.isSome(current) &&
          current.value.column === "test" &&
          (!retry || liveRunOf(run.cardId) === undefined);
        if (activity.outcome === "completed") {
          const ok = yield* CardRuns.setState(run.id, "running", "completed", { endedAt });
          if (!ok) return;
          if (mayTouchCard && current.value.attention !== null) yield* Cards.setAttention(run.cardId, null, null);
          yield* logRun(run.id, "completed");
        } else if (activity.outcome === "failed") {
          const message =
            activity.reason === "account-login-required"
              ? ACCOUNT_LOGIN_LAST_ERROR
              : (activity.message ?? GENERIC_START_FAILURE);
          const failureClass = yield* failureClassOf(run.accountId, message, activity.reason ?? null);
          const ok = yield* CardRuns.setState(run.id, "running", "failed", { error: message, failureClass, endedAt });
          if (!ok) return;
          if (mayTouchCard) yield* Cards.setAttention(run.cardId, "test-error", message);
          yield* logRun(run.id, "failed");
        } else {
          const ok = yield* CardRuns.setState(run.id, "running", "interrupted", {
            error: USER_INTERRUPT_REASON,
            endedAt,
          });
          if (!ok) return;
          if (mayTouchCard) yield* Cards.setAttention(run.cardId, "interrupted", null);
          yield* logRun(run.id, "interrupted");
        }
      });

    /**
     * A `review` turn's end (pipeline), decided by `reviewDecision`. A verdict: `completed`, the
     * card stays in Review with no attention (Task 5 adds the moves). An error (failed, no verdict):
     * `failed` with the message, `review-error`. Stopped: `interrupted`. The card is touched only
     * while it is still in Review (and, for a background retry, has no newer live run).
     */
    const reviewEndSteps = (
      run: LiveRun,
      activity: RunEnd,
      retry: boolean,
      current: Option.Option<CardRow>,
      endedAt: string,
    ) =>
      Effect.gen(function* () {
        const { autoPipeline, autoRounds } = cfg(run.projectId);
        const mayTouchCard =
          Option.isSome(current) &&
          current.value.column === "review" &&
          (!retry || liveRunOf(run.cardId) === undefined);
        // Harness 2026-12-14: the reviewer reported the work already on main (its approve on an
        // empty diff): the run completes and the card closes (or the owner is told), whatever the
        // pipeline setting. A stopped turn is a stop.
        const onMain = run.review?.alreadyOnMain ?? null;
        if (onMain !== null && activity.outcome !== "interrupted") {
          const ok = yield* CardRuns.setState(run.id, "running", "completed", { endedAt });
          if (!ok) return null;
          yield* logRun(run.id, `completed:already-on-main:${onMain.kind}`);
          if (!mayTouchCard || retry) return null;
          // A bug card's regression test still has to run on main: a fresh review's start does it
          // (`readCardAlreadyOnMain` before any turn, forked), never the reviewer's tool call.
          const step: PipelineStep = onMain.kind === "recheck" ? { kind: "review" } : { kind: "already-on-main", outcome: onMain };
          return step;
        }
        const decision = reviewDecision({
          outcome: activity.outcome,
          failedMessage:
            activity.outcome !== "failed"
              ? null
              : activity.reason === "account-login-required"
                ? ACCOUNT_LOGIN_LAST_ERROR
                : (activity.message ?? null),
          report: run.review?.report ?? null,
          worktreeChanged: run.review?.worktreeChanged ?? false,
          approvalMissing: (run.review?.approval ?? null) === null,
        });
        if (decision.kind === "approve" || decision.kind === "changes") {
          const ok = yield* CardRuns.setState(run.id, "running", "completed", { endedAt });
          if (!ok) return null;
          // C0 §4: the approval is saved with the run's end, in the same transaction (no git here:
          // it was taken at the turn's end, outside the lock).
          if (decision.kind === "approve" && run.review !== null) yield* CardRuns.setApproval(run.id, run.review.approval);
          // Review convergence: every verdict keeps the worktree it was given on.
          if (run.review !== null) yield* CardRuns.setReviewedFingerprint(run.id, run.review.reviewed);
          if (mayTouchCard && current.value.attention !== null) yield* Cards.setAttention(run.cardId, null, null);
          yield* logRun(run.id, `completed:${decision.kind}`);
          // Review convergence: an approve's minor and nit findings go to the card's follow-up
          // card (Backlog, linked to it), wherever the card now is: they were found either way.
          // 2026-12-08: never for a follow-up card. Its findings about older code are recorded and
          // dropped; the ones its change introduced go back to its own fix run while a round is
          // left, else they are recorded too and the card approves.
          // Risk policy: a light card's approve opens no follow-up card and, once its work was
          // committed at the turn's end (`lightCommit`), skips Test (e2e).
          const light = Option.isSome(current) && effectiveRisk(cardRiskOfRow(current.value)) === "light";
          if (decision.kind === "approve" && Option.isSome(current)) {
            const outcome = yield* approveFindingsWrite(current.value, decision.report, {
              blockedBy: notFixedCauseOf({ mayTouchCard, retry, autoPipeline }),
              autoRounds,
              light,
            });
            if (outcome.kind === "own-fix") {
              yield* logRun(run.id, "follow-ups:own-fix");
              const step: PipelineStep = {
                kind: "fix",
                source: { cause: "review", report: outcome.report },
                round: outcome.round,
                limit: autoRounds,
              };
              return step;
            }
            if (outcome.kind === "recorded") yield* logRun(run.id, "follow-ups:recorded");
            if (outcome.kind === "follow-up") {
              yield* logRun(run.id, outcome.id === null ? "follow-ups:not-written" : `follow-ups:${outcome.id}`);
            }
          }
          // Pipeline off (or a background retry, which never starts a run): the verdict is
          // recorded and the card stays in Review.
          if (!mayTouchCard || retry || !autoPipeline) return null;
          // Harness 2026-12-15: a red main's bug fix approved without its proof (tests-only, light)
          // still runs its Test stage: the passed Test run records the proof.
          const proofFromTest =
            Option.isSome(current) &&
            current.value.cardType === "bug" &&
            parseStoredBugProof(current.value.bugProof) === null &&
            mainRedOf({ projectId: current.value.projectId, cardId: current.value.id }) === "first";
          // UI v3 P8a within-stage chaining: the verdict's next step in this Review column names
          // another Review column: the card moves there (and that column's review runs, unless it
          // waits for a person) before the engine takes it out of Review. A send-back spends a
          // round as a fix would, so a loop of reviews ends with the rounds.
          const chained = inStageNext(columnsOf(run.projectId), "review", current.value.columnDefId ?? null, decision.kind);
          if (chained !== null) {
            const round = decision.kind === "changes" ? nextRound(current.value.autoRounds, autoRounds) : null;
            if (round === null || round.kind === "fix") {
              if (round !== null) yield* Cards.setAutoRounds(run.cardId, round.round);
              yield* Cards.setColumnDef(run.cardId, chained.id);
              yield* CardActivity.add(run.cardId, inStageLine(decision.kind, chained.name));
              yield* logRun(run.id, `chain:${decision.kind}`);
              const step: PipelineStep = { kind: "review" };
              return columnWaits(chained) ? null : step;
            }
          }
          if (decision.kind === "approve") {
            const levelNow = Option.isSome(current) ? effectiveRisk(cardRiskOfRow(current.value)) : null;
            return reviewApproveStep({
              lightDone: run.review?.lightDone === true,
              proofFromTest,
              light,
              noE2e: run.review?.noE2e ?? null,
              levelNow,
            });
          }
          const next = nextRound(current.value.autoRounds, autoRounds);
          if (next.kind === "fix") {
            const step: PipelineStep = {
              kind: "fix",
              source: { cause: "review", report: decision.report },
              round: next.round,
              limit: autoRounds,
            };
            return step;
          }
          // No round left: the card stays in Review for the owner, nothing starts.
          yield* Cards.setAttention(run.cardId, "rounds-exhausted", ROUNDS_EXHAUSTED_COPY);
          yield* CardActivity.add(run.cardId, roundsExhaustedLine());
          yield* logRun(run.id, "rounds-exhausted");
          return null;
        } else if (decision.kind === "error" && decision.message.startsWith(RUNNER_TROUBLE_PREFIX)) {
          // AFT-630: the runner was lost or refused the review: the harness's, never a round.
          const ok = yield* CardRuns.setState(run.id, "running", "failed", { error: decision.message, failureClass: NOT_RETRIED, endedAt });
          if (!ok) return null;
          if (Option.isSome(current)) yield* runnerTrouble(current.value, decision.message);
          yield* logRun(run.id, "failed:runner");
          return null;
        } else if (decision.kind === "error") {
          // A failed turn is classified by its own message; a turn that ended with no verdict
          // (decision.message is the review copy) has no reason and classifies permanent.
          const failureClass = yield* failureClassOf(
            run.accountId,
            decision.message,
            activity.outcome === "failed" ? (activity.reason ?? null) : null,
          );
          const ok = yield* CardRuns.setState(run.id, "running", "failed", {
            error: decision.message,
            failureClass,
            endedAt,
          });
          if (!ok) return null;
          // C1 §2: a transient failure gets a new review run after a wait, with no attention.
          const plan = retryPlan(run, failureClass, decision.message, current, retry, activity.stuck);
          if (plan.kind === "retry") {
            yield* logRun(run.id, "failed:retry");
            if (decision.message === REVIEW_NO_VERDICT_COPY && mayTouchCard) {
              // Board steward: shown as a stall (cleared by the retry's start, no owner action).
              yield* Cards.setAttention(run.cardId, "review-error", STEWARD_REVIEW_RETRY_NOTE);
              yield* CardActivity.add(run.cardId, STEWARD_REVIEW_RETRY_LINE);
            }
            const step: PipelineStep = {
              kind: "retry",
              notBefore: plan.notBefore,
              error: decision.message,
              rateLimit: plan.rateLimit === true,
              cls: failureClass,
            };
            return step;
          }
          const message = plan.kind === "give-up" ? plan.message : decision.message;
          if (mayTouchCard) yield* Cards.setAttention(run.cardId, "review-error", message);
          yield* logRun(run.id, plan.kind === "give-up" ? "failed:gave-up" : "failed:review-error");
        } else {
          const ok = yield* CardRuns.setState(run.id, "running", "interrupted", {
            error: USER_INTERRUPT_REASON,
            endedAt,
          });
          if (!ok) return null;
          if (mayTouchCard) yield* Cards.setAttention(run.cardId, "interrupted", null);
          yield* logRun(run.id, "interrupted");
        }
        return null;
      });

    /**
     * A run's end steps; a review's end returns the pipeline step it decided (null for every
     * other run, and whenever nothing starts).
     */
    const endSteps = (run: LiveRun, activity: RunEnd, retry: boolean) =>
      Effect.gen(function* () {
        const { autoPipeline } = cfg(run.projectId);
        const endedAt = now();
        const current = yield* Cards.get(run.cardId);
        if (run.kind === "setup") {
          yield* setupEndSteps(run, activity, retry, current, endedAt);
          return null;
        }
        if (run.kind === "review") return yield* reviewEndSteps(run, activity, retry, current, endedAt);
        const mayTouchCard =
          Option.isSome(current) &&
          (!retry || (current.value.column === "in_progress" && liveRunOf(run.cardId) === undefined));
        if (activity.outcome === "completed") {
          const ok = yield* CardRuns.setState(run.id, "running", "completed", { endedAt });
          if (!ok) return null;
          const card = mayTouchCard ? current : Option.none();
          // AFT-565: a run that asked the owner, or changed nothing at all, stops in In progress for
          // the owner's decision: no review starts (none could approve it) and no round is spent.
          // AFT-609: with the owner's acceptance gate on, a run never goes to Review before the
          // owner approved its acceptance tests (the agent's own ask, if any, wins).
          const gateWait = Option.isSome(card)
            ? acceptanceWait({
                type: card.value.cardType,
                kind: card.value.kind,
                gate: (card.value.acceptanceGate ?? 0) === 1,
                acceptance: parseStoredAcceptance(card.value.acceptance),
              })
            : null;
          const place = completedRunPlace({
            kind: run.kind,
            asked: run.ownerQuestion ?? gateWait,
            noChange: autoPipeline ? (run.endFacts?.noChange ?? null) : null,
            lastMessage: run.endFacts?.lastMessage ?? null,
            // AFT-604: only a card still in In progress (a self-move into Review was checked then).
            uncommitted: Option.isSome(card) && card.value.column === "in_progress" ? (run.endFacts?.uncommitted ?? null) : null,
          });
          if (Option.isSome(card) && place.kind === "uncommitted") {
            // Review reads the card's commits: a review now would only fail to start. The card
            // stays with the reason; its Resume (button or the owner's chat) asks the agent to commit.
            yield* Cards.setAttention(run.cardId, "failed", place.message);
            yield* CardActivity.add(run.cardId, UNCOMMITTED_KEPT_LINE);
            yield* logRun(run.id, "completed:uncommitted");
            return null;
          }
          if (Option.isSome(card) && place.kind === "decision") {
            if (card.value.column !== "in_progress") yield* placeCard(card.value, "in_progress", 0);
            yield* Cards.setAttention(run.cardId, "needs-decision", place.message);
            yield* CardActivity.add(run.cardId, needsDecisionLine(place.message));
            yield* logRun(run.id, "completed:needs-decision");
            return null;
          }
          // AFT-608: the hand-in checks the harness ran as the turn completed decide whether the card
          // goes to Review: failed, it stays in In progress with a fix run (capped in a row).
          if (Option.isSome(card) && run.handIn !== undefined) {
            const recent = yield* CardActivity.list(run.cardId, HAND_IN_ACTIVITY_SCAN);
            // The pipeline off: no fix run starts by itself, so the card is handed in with its failures.
            const decision = handInDecision(
              run.handIn,
              refusalsInARow(recent.map((a) => a.text)),
              autoPipeline ? HAND_IN_REFUSALS_MAX : 0,
            );
            if (decision.line !== null) yield* CardActivity.add(run.cardId, decision.line);
            if (decision.kind === "refuse") {
              if (card.value.column !== "in_progress") yield* placeCard(card.value, "in_progress", 0);
              yield* logRun(run.id, "completed:checks-failed");
              const attempt = refusalsInARow([...recent.map((a) => a.text), decision.line]);
              return {
                kind: "hand-in-fix",
                source: { cause: "checks", failures: decision.failures, attempt, max: HAND_IN_REFUSALS_MAX },
              } satisfies PipelineStep;
            }
            if (decision.kind === "hand-in-failing") handedInFailing.set(run.cardId, decision.failures);
            else handedInFailing.delete(run.cardId);
          }
          if (Option.isSome(card)) {
            yield* placeCard(card.value, "review", 0);
            if (card.value.attention !== null) yield* Cards.setAttention(run.cardId, null, null);
          }
          yield* logRun(run.id, "completed");
        } else if (activity.outcome === "failed") {
          // A login failure: the card stays in In Progress with the badge; nothing re-queues.
          const message =
            activity.reason === "account-login-required"
              ? ACCOUNT_LOGIN_LAST_ERROR
              : (activity.message ?? GENERIC_START_FAILURE);
          // AFT-630: the runner machine was lost, refused the run, or its work could not come back:
          // the harness's (the work so far is kept), never retried by itself, never a round.
          if (message.startsWith(RUNNER_TROUBLE_PREFIX)) {
            const ok = yield* CardRuns.setState(run.id, "running", "failed", { error: message, failureClass: NOT_RETRIED, endedAt });
            if (!ok) return null;
            if (Option.isSome(current)) yield* runnerTrouble(current.value, message);
            yield* logRun(run.id, "failed:runner");
            return null;
          }
          const failureClass = yield* failureClassOf(run.accountId, message, activity.reason ?? null);
          const ok = yield* CardRuns.setState(run.id, "running", "failed", { error: message, failureClass, endedAt });
          if (!ok) return null;
          // C1 §2: a transient failure is retried after a wait (same kind), with no attention;
          // after the chain's last retry the card says it gave up.
          const plan = retryPlan(run, failureClass, message, current, retry, activity.stuck);
          if (plan.kind === "retry") {
            yield* logRun(run.id, "failed:retry");
            const step: PipelineStep = {
              kind: "retry",
              notBefore: plan.notBefore,
              error: message,
              rateLimit: plan.rateLimit === true,
              cls: failureClass,
            };
            return step;
          }
          if (mayTouchCard) yield* Cards.setAttention(run.cardId, "failed", plan.kind === "give-up" ? plan.message : message);
          yield* logRun(run.id, plan.kind === "give-up" ? "failed:gave-up" : "failed");
        } else {
          const ok = yield* CardRuns.setState(run.id, "running", "interrupted", {
            error: USER_INTERRUPT_REASON,
            endedAt,
          });
          if (!ok) return null;
          if (mayTouchCard) yield* Cards.setAttention(run.cardId, "interrupted", null);
          yield* logRun(run.id, "interrupted");
        }
        return null;
      });

    /**
     * A turn failed `Worktree folder is missing`: show `missing` (Recreate) only for an active
     * worktree; a cleanly removed one keeps showing `removed`. Best effort (display only).
     */
    const markMissingFromTurn = (threadId: string) =>
      Effect.gen(function* () {
        const worktree = yield* Worktrees.byThread(threadId).pipe(withDb);
        if (Option.isSome(worktree) && worktree.value.state === "active" && worktree.value.cardId !== null) {
          missing.set(worktree.value.cardId, "missing");
        }
      }).pipe(Effect.catchCause(() => Effect.void));

    /**
     * AFT-565: the facts a completed implement or fix run's end decides on (`completedRunPlace`):
     * whether the card has no change at all (its active worktree read with git; null when there is
     * none or git fails, which never stops the card) and the agent's last reply. Never fails.
     */
    const runEndFacts = (cardId: string, threadId: string, turnId: string) =>
      Effect.gen(function* () {
        const w = Option.getOrNull(yield* Worktrees.byCard(cardId).pipe(withDb));
        const noChange =
          w === null || w.state !== "active"
            ? null
            : yield* cardHasNoChange(w.path, w.baseSha).pipe(
                Effect.map((b): boolean | null => b),
                Effect.catch(() => Effect.succeed(null)),
              );
        const lastMessage = noChange === true ? yield* Events.lastReplyOfTurn(threadId, turnId).pipe(withDb) : null;
        // AFT-604: uncommitted work keeps the card from Review with a named reason.
        const uncommitted = noChange === true ? null : yield* reviewMoveCommit(cardId);
        return { noChange, lastMessage, uncommitted };
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log(`card ${cardId} run end facts not read`).pipe(Effect.as({ noChange: null, lastMessage: null, uncommitted: null })),
        ),
      );

    /**
     * AFT-608: the hand-in checks of a completed implement or fix run's card: the Merge stage's own
     * list (`merge.checks`, the project's defaults when unset), resolved against the card's change
     * and run sandboxed in its worktree. A bug card's recorded regression test is also run at the
     * base commit once per recording (`bugTestAtBase`), its outcome stored with the proof. Never
     * fails: anything unreadable answers `unchecked` (the card is handed in).
     */
    const readHandIn = (cardId: string): Effect.Effect<HandInOutcome> =>
      Effect.gen(function* () {
        const card = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
        const project = card === null ? null : Option.getOrNull(yield* Projects.get(card.projectId).pipe(withDb));
        const w = Option.getOrNull(yield* Worktrees.byCard(cardId).pipe(withDb));
        if (card === null || project === null || w === null || w.state !== "active") {
          return { kind: "none" } as const;
        }
        const state = yield* projectProfileState(card.projectId).pipe(withDb);
        // The fast ones: the packaging externals check builds the dists, so it stays the Merge stage's.
        const commands = parseMergeChecks(
          yield* Settings.get(projectKey(MERGE_CHECKS_KEY_PREFIX, card.projectId)).pipe(withDb),
          state.defaultChecks,
        ).filter((c) => c !== PACKAGING_EXTERNALS);
        const policy = yield* chat.harnessSandbox(card.projectId, w.path);
        // AFT-610: the checks run with the project's vars and secrets (the agent's env has no
        // secrets, so this is where a check that needs one can run before Merge); what they print
        // goes back to the agent, so it is masked of the secrets.
        const handInEnv = yield* projectRunEnv(card.projectId);
        const runIn =
          (env: Record<string, string>): HandInRunner =>
          (cwd, command) =>
            policy === undefined
              ? Effect.succeed(null)
              : runCheck({ cwd, command, sandbox: policy, env: { ...handInEnv.env, ...env } }).pipe(
                  Effect.map((outcome) => maskSecretsDeep(outcome, handInEnv.secretValues)),
                );
        if (card.cardType === "bug") {
          const proof = parseStoredBugProof(card.bugProof);
          if (needsBugBaseRun(proof)) yield* recordBugAtBase(card.id, project.path, w.path, w.baseSha, proof, runIn);
        }
        if (commands.length === 0) return { kind: "none" } as const;
        const paths = (yield* changedFiles(w.path, w.baseSha)).map((f) => f.path);
        const checks = resolveChecks(
          commands,
          paths,
          (rel) => existsSync(join(w.path, rel)),
          w.baseSha,
          unitTestSourceAt(state.profile, w.path),
        );
        const pin = yield* Effect.promise(() => defaultPinnedCheckEnv(project.path, w.path));
        if (!pin.ok) return { kind: "unchecked", why: pin.reason } as const;
        // Board Workflow v2.1: content-addressed hand-in attestation lookup & recording + step telemetry.
        const envFp = computeEnvFingerprint();
        const handInTree = yield* Effect.promise(async () => {
          const clean = await isGitWorktreeClean(w.path);
          if (!clean) return null;
          try {
            const treeSha = await readGitTreeSha(w.path, "HEAD");
            const blobs = await readGitTreeBlobs(w.path, treeSha);
            return { treeSha, blobs };
          } catch {
            return null;
          }
        });
        return yield* runHandInChecks({
          worktree: w.path,
          checks,
          run: runIn({ ...checkCacheEnv(w.path), ...pin.env }),
          attestations:
            handInTree === null
              ? undefined
              : {
                  hasValidPass: (check) => {
                    const inputsHash = computeInputsHash({
                      command: check.command,
                      dir: check.dir,
                      inputs: undefined,
                      blobs: handInTree.blobs,
                    });
                    return lookupReusablePass({
                      projectId: card.projectId,
                      cardId: card.id,
                      targetTreeSha: handInTree.treeSha,
                      check: { id: check.label, inputs: undefined },
                      inputsHash,
                      envFingerprint: envFp,
                      worktreeClean: true,
                    }).pipe(
                      withDb,
                      Effect.map((r) => r.reuse),
                      Effect.catchCause(() => Effect.succeed(false)),
                    );
                  },
                  recordOutcome: (check, passed, durationMs) =>
                    Effect.gen(function* () {
                      // Re-verify worktree cleanliness & exact tree SHA after each check so a check that
                      // mutated files never stamps a stale tree as passed.
                      const stillClean = yield* Effect.promise(() => isGitWorktreeClean(w.path));
                      const nowTree = stillClean
                        ? yield* Effect.promise(() => readGitTreeSha(w.path, "HEAD").catch(() => ""))
                        : "";
                      const inputsHash = computeInputsHash({
                        command: check.command,
                        dir: check.dir,
                        inputs: undefined,
                        blobs: handInTree.blobs,
                      });
                      if (stillClean && nowTree === handInTree.treeSha) {
                        yield* saveCheckAttestation({
                          projectId: card.projectId,
                          cardId: card.id,
                          treeSha: handInTree.treeSha,
                          baseSha: w.baseSha,
                          checkId: check.label,
                          inputsHash,
                          envFingerprint: envFp,
                          status: passed ? "passed" : "failed",
                          durationMs,
                        });
                      }
                      yield* recordAndCompareStep({
                        projectId: card.projectId,
                        cardId: card.id,
                        runKind: "hand-in",
                        stepName: `hand-in:${check.label}`,
                        wallMs: durationMs,
                        status: passed ? "passed" : "failed",
                      });
                    }).pipe(withDb, Effect.asVoid, Effect.catchCause(() => Effect.void)),
                },
        });
      }).pipe(
        Effect.catch(() => Effect.succeed<HandInOutcome>({ kind: "unchecked", why: "the card's change could not be read" })),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log(`card ${cardId} hand-in checks not run`).pipe(
                Effect.as({ kind: "unchecked", why: "the harness could not run the checks" } as const),
              ),
        ),
      );

    /** AFT-608: a bug card's regression test at its base, stored with the proof it ran (best effort). */
    const recordBugAtBase = (
      cardId: string,
      root: string,
      worktree: string,
      baseSha: string,
      proof: BugProof,
      runIn: (env: Record<string, string>) => HandInRunner,
    ) =>
      Effect.gen(function* () {
        const git = yield* harnessGit(root);
        const atBase = yield* bugTestAtBase({
          worktree,
          baseSha,
          proof,
          now: new Date(),
          deps: {
            checkout: (dir, sha) =>
              git.exec(git.realRoot, ["worktree", "add", "--detach", dir, sha]).pipe(
                Effect.map((r) => r.code === 0),
                Effect.catch(() => Effect.succeed(false)),
              ),
            remove: (dir) =>
              git.exec(git.realRoot, ["worktree", "remove", "--force", dir]).pipe(
                Effect.andThen(git.exec(git.realRoot, ["worktree", "prune"])),
                Effect.asVoid,
                Effect.catch(() => Effect.void),
              ),
            modules: (dir) =>
              syncWorktreeModules({ root, worktree: dir }).pipe(Effect.map((m) => m.kind !== "failed")),
            run: (cwd, command) =>
              Effect.gen(function* () {
                const pin = yield* Effect.promise(() => defaultPinnedCheckEnv(root, cwd));
                return yield* runIn({ ...checkCacheEnv(cwd), ...(pin.ok ? pin.env : {}) })(cwd, command);
              }),
          },
        });
        // Written only onto the proof it ran (a test re-recorded meanwhile is run at its own hand-in).
        const now = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
        const current = now === null ? null : parseStoredBugProof(now.bugProof);
        if (current === null || current.recordedAt !== proof.recordedAt) return;
        yield* Cards.setBugProof(cardId, JSON.stringify({ ...current, atBase })).pipe(withDb);
        yield* CardActivity.add(cardId, bugBaseLine(atBase)).pipe(withDb);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card ${cardId} bug test at base not run`),
        ),
      );

    const turnEnded = (activity: TurnEnded) =>
      Effect.gen(function* () {
        // Shutdown: boot recovery settles the run as interrupted.
        if (activity.outcome === "interrupted" && activity.interruptReason === "app-restart") return;
        if (activity.outcome === "failed" && activity.message === WORKTREE_MISSING_MESSAGE) {
          yield* markMissingFromTurn(activity.threadId);
        }
        // The project comes from memory first (a stopping turn, or a live run on this thread,
        // registered or still in `send`), so no DB read is needed to find it. The review's
        // worktree guard below (`worktreeFingerprint`) runs before the slot is released: four
        // git calls (`rev-parse`, `status` and `ls-files`, each capped at 10 s, and
        // `diff HEAD --binary`, capped at 60 s) plus a streamed read of every untracked file,
        // so it scales with the change. With the pipeline off, a completed implement-thread run
        // also reads its card's diff gates here (`parkGates`, below: a card read, then git), so
        // its park in Review can be stopped under the lock. Nothing else does I/O before the lock.
        // The lock is taken BEFORE the turn lookup: `send` registers a turn under the same lock,
        // so a turn that ends fast is never mistaken for an untracked one.
        const tracked =
          runs.get(turnIndex.get(activity.turnId) ?? "") ??
          [...runs.values()].find(
            (r) => r.threadId === activity.threadId && (r.phase === "running" || r.phase === "starting"),
          );
        const projectId = stopping.get(activity.turnId) ?? tracked?.projectId;
        const { autoPipeline } = projectId === undefined ? globalBoard : cfg(projectId);
        // Spec decision 2: a review that finished its turn is checked against the worktree it
        // found. Git runs here, before the lock; a failed read counts as changed (fail closed).
        // Board Workflow v2.1 (M2): stop any parallel Tier 1 verification fiber BEFORE reading
        // `worktreeFingerprint` or running `lightCommit` so verification never races worktree edits.
        if (tracked !== undefined) yield* stopParallelVerify(tracked.id);
        // Board Workflow v2.1: deterministic C0 verification for bounded In-Place Steward fix runs.
        if (tracked !== undefined && activity.outcome === "completed") {
          const stewardMeta = stewardRuns.get(tracked.id);
          if (stewardMeta !== undefined) {
            stewardRuns.delete(tracked.id);
            const checked = yield* Effect.promise(() => validateStewardFixOnWorktree(stewardMeta));
            if (!checked.accepted) {
              yield* CardActivity.add(
                tracked.cardId,
                `Steward boundary exceeded (${checked.reason ?? "policy"}): full re-review required`,
              ).pipe(withDb, Effect.catchCause(() => Effect.void));
            }
          }
        }
        // Board Workflow v2.1 (Phase 4): turn-boundary stack sync for idle stacked child cards
        // strictly in `todo` or `in_progress` (never `review`/`test`/`merge` — M3), guarded by project lock.
        if (tracked !== undefined && activity.outcome === "completed" && tracked.kind !== "setup") {
          const parentWt = Option.getOrNull(yield* Worktrees.byCard(tracked.cardId).pipe(withDb));
          if (parentWt !== null && parentWt.state === "active") {
            const syncOutcome = yield* withProject(
              tracked.projectId,
              syncStackedChildrenForParent({
                projectId: tracked.projectId,
                parentCardId: tracked.cardId,
                parentWorktreePath: parentWt.path,
                childWorktreeOf: (cid) =>
                  Worktrees.byCard(cid).pipe(
                    withDb,
                    Effect.map((w) => (Option.isSome(w) && w.value.state === "active" ? w.value.path : null)),
                    Effect.catchCause(() => Effect.succeed(null)),
                  ),
                childHasLiveRun: (cid) => [...runs.values()].some((r) => r.cardId === cid),
                childEligibleForSync: (cid) =>
                  Cards.get(cid).pipe(
                    withDb,
                    Effect.map((c) => Option.isSome(c) && (c.value.column === "todo" || c.value.column === "in_progress")),
                    Effect.catchCause(() => Effect.succeed(false)),
                  ),
                childTitleOf: (cid) =>
                  Cards.get(cid).pipe(
                    withDb,
                    Effect.map((c) => (Option.isSome(c) ? c.value.title : cid)),
                    Effect.catchCause(() => Effect.succeed(cid)),
                  ),
              }).pipe(withDb, Effect.catchCause(() => Effect.succeed({ synced: [], conflicts: [] }))),
            );
            for (const notice of syncOutcome.conflicts) {
              wakeBus.emit(notice);
            }
            // Also catch up `tracked.cardId` itself if it is a stacked child whose earlier parent
            // sync was deferred while it had a live run (only in `todo`/`in_progress`).
            const selfRow = Option.getOrNull(yield* Cards.get(tracked.cardId).pipe(withDb));
            if (selfRow !== null && (selfRow.column === "todo" || selfRow.column === "in_progress")) {
              const selfSync = yield* withProject(
                tracked.projectId,
                syncStackedParentIntoChild({
                  projectId: tracked.projectId,
                  childCardId: tracked.cardId,
                  childWorktreePath: parentWt.path,
                  parentWorktreeOf: (pid) =>
                    Worktrees.byCard(pid).pipe(
                      withDb,
                      Effect.map((w) => (Option.isSome(w) && w.value.state === "active" ? w.value.path : null)),
                      Effect.catchCause(() => Effect.succeed(null)),
                    ),
                  childHasLiveRun: [...runs.values()].some((r) => r.cardId === tracked.cardId && r.id !== tracked.id),
                  childTitle: selfRow.title,
                }).pipe(withDb, Effect.catchCause(() => Effect.succeed({ synced: false, conflict: null }))),
              );
              if (selfSync.conflict !== null) wakeBus.emit(selfSync.conflict);
            }
          }
        }
        if (tracked?.kind === "review" && tracked.review !== null && activity.outcome === "completed") {
          const review = tracked.review;
          const before = review.guard;
          const after = yield* worktreeFingerprint(review.worktreePath).pipe(
            Effect.map((f) => f as typeof f | null),
            Effect.catch(() => Effect.succeed(null)),
          );
          review.worktreeChanged =
            before === null || after === null || before.head !== after.head || before.treeSha256 !== after.treeSha256;
          if (review.worktreeChanged) yield* log(`card run ${tracked.id} review worktree changed`);
          // Review convergence: the worktree the verdict is given on (same content, same review).
          else review.reviewed = after;
          // C0 §4: an approve saves what it approved (`reviewEndSteps` writes it with the run's
          // end). The change list is git too, so it is read here, before the lock; one that
          // cannot be read leaves no approval, and the approve ends as an error (fail closed).
          if (!review.worktreeChanged && review.report?.verdict === "approve") {
            const files = yield* changedFiles(review.worktreePath, review.baseSha).pipe(
              Effect.map((f) => f as typeof f | null),
              Effect.catch(() => Effect.succeed(null)),
            );
            review.approval = approvalSnapshot(after, files);
            if (review.approval === null) yield* log(`card run ${tracked.id} review approval not taken`);
            // Risk policy: a light card's approve skips Test (e2e). Done means committed (C0 §4),
            // so its work is committed here (git, before the lock) and the approval re-taken on the
            // committed tree; when either fails the card takes the normal path.
            if (review.approval !== null && autoPipeline) yield* lightCommit(tracked.cardId, review);
          }
        }
        // C0 §3: with the pipeline off, a completed implement-thread run parks its card in Review
        // with no review run to read the gates, so they are read here (git, before the lock, the
        // same window as a move's) and stop the card under it, below. Only for a turn that will
        // park: not a stopping one (an agent's own move ended its run; that path returns before
        // parking), and only while the card is where a completed run parks from (In progress, or
        // already in Review): a card the owner moved on meanwhile is not parked, so not read.
        const mayPark =
          tracked !== undefined &&
          activity.outcome === "completed" &&
          !autoPipeline &&
          !stopping.has(activity.turnId) &&
          tracked.kind !== "review" &&
          tracked.kind !== "setup" &&
          tracked.kind !== "test";
        // A failed read leaves no gates (the card parks as before; the gates still stop it on the
        // way to Test (e2e) or Done): it never keeps the run's end from being written.
        const parkGates =
          mayPark && tracked !== undefined
            ? yield* Cards.get(tracked.cardId).pipe(
                withDb,
                Effect.flatMap((card) =>
                  Option.isSome(card) && (card.value.column === "in_progress" || card.value.column === "review")
                    ? reviewMoveGates(tracked.cardId)
                    : Effect.succeed(null),
                ),
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : log(`card run ${tracked.id} park gates not read`).pipe(Effect.as(null)),
                ),
              )
            : null;
        // AFT-565: a completed implement or fix run that asked nothing is checked for no change at
        // all (git, before the lock, as the gates above), and its last reply read: such a run stops
        // for the owner instead of going to a review that could never approve it.
        // Only with the automatic pipeline: with it off, a completed run parks in Review for the
        // owner, and no review or round runs on its own.
        if (
          tracked !== undefined &&
          autoPipeline &&
          activity.outcome === "completed" &&
          !stopping.has(activity.turnId) &&
          asksOwnerKinds.has(tracked.kind) &&
          tracked.ownerQuestion === undefined
        ) {
          tracked.endFacts = yield* runEndFacts(tracked.cardId, activity.threadId, activity.turnId);
        }
        // AFT-608: a completed implement or fix run that goes on to Review hands in only after the
        // harness ran the project's checks on its worktree. They take minutes, so they run in their
        // own fiber (this stream handles every turn's end) and the run's end follows them; the run
        // keeps its slot meanwhile (its card is still being worked on).
        // Not for a run AFT-604 keeps from Review for uncommitted work: it never hands in now. With
        // the automatic pipeline off (no end facts read) a completed run parks in Review: its checks
        // still run, and their failures are shown, with no fix run (`endSteps`).
        const handInRun =
          tracked !== undefined &&
          (autoPipeline
            ? tracked.endFacts !== undefined &&
              tracked.endFacts.noChange !== true &&
              (tracked.endFacts.uncommitted ?? null) === null
            : activity.outcome === "completed" &&
              !stopping.has(activity.turnId) &&
              asksOwnerKinds.has(tracked.kind) &&
              tracked.ownerQuestion === undefined)
            ? tracked
            : undefined;
        const finish = Effect.gen(function* () {
          if (projectId === undefined) {
            // Not a run's turn (an owner turn outside a run): only the board signal needs it.
            const card = yield* Cards.byThread(activity.threadId).pipe(withDb);
            if (Option.isSome(card)) yield* changed(card.value.projectId);
            return;
          }
          yield* withProject(
            projectId,
            Effect.gen(function* () {
              turnDepth.delete(activity.turnId);
              const moved = selfMoved.get(activity.turnId);
              selfMoved.delete(activity.turnId);
              if (stopping.delete(activity.turnId)) {
                // Review M1: the run ended at the agent's own move, but the rest of its turn failed:
                // recorded on that run, and on the card when nothing else runs there now.
                if (moved !== undefined && activity.outcome === "failed") {
                  const message = activity.message ?? GENERIC_START_FAILURE;
                  // Its run already ended at the move (nothing retries it): classified for the record.
                  const failureClass = yield* failureClassOf(null, message, activity.reason ?? null).pipe(withDb);
                  yield* CardRuns.setState(moved.runId, ["completed", "cancelled"], "failed", { error: message, failureClass }).pipe(
                    withDb,
                  );
                  if (liveRunOf(moved.cardId) === undefined) {
                    yield* Cards.setAttention(moved.cardId, "failed", message).pipe(withDb);
                  }
                  yield* logRun(moved.runId, "failed after the agent's move");
                }
                return;
              }
              const run = runs.get(turnIndex.get(activity.turnId) ?? "");
              if (run === undefined || run.turnId !== activity.turnId || run.phase !== "running") return;
              const ended = yield* runEndOf(run, activity);
              if (run.kind === "test") return yield* testTurnEnded(run, ended);
              let step: PipelineStep | null = null;
              const write = endWrite(run, ended, false, (s) => {
                step = s;
              });
              yield* settle(run, write, endWrite(run, ended, true));
              // Pipeline: a review's verdict moves the card on (the run is forgotten, so its slot is
              // free), under this same lock, so no owner move can slip in between.
              yield* startStep(run, step as PipelineStep | null);
              // Pipeline: a completed implement-thread run placed the card in Review: its review is
              // requested now (the run is forgotten, so its slot is free). A DB failure here leaves
              // the card parked in Review, as before the pipeline.
              if (activity.outcome === "completed" && run.kind !== "review" && run.kind !== "setup") {
                yield* Effect.gen(function* () {
                  const card = yield* Cards.get(run.cardId).pipe(withDb);
                  if (Option.isNone(card) || card.value.column !== "review") return;
                  // The pipeline off: the gates read before the lock stop the parked card (a secret
                  // back to In progress, a rule file in Review, each with its badge).
                  const stop = reviewMoveGateStop({ autoPipeline, gates: parkGates });
                  if (stop !== null && liveRunOf(run.cardId) === undefined) {
                    yield* applyGateStop(card.value, stop).pipe(withDb);
                    for (const line of stop.activity) yield* CardActivity.add(run.cardId, line).pipe(withDb);
                    yield* logRun(run.id, `gate:park:${stop.attention}`);
                    return;
                  }
                  yield* requestReview(card.value, {
                    window: true,
                    caller: run.caller,
                    starterAccountId: run.starterAccountId,
                    inherited: pipelineStart(run),
                  });
                }).pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} review not requested`),
                  ),
                );
              }
            }),
          );
          yield* changed(projectId);
        });
        if (handInRun === undefined || projectId === undefined) return yield* finish;
        yield* Effect.forkIn(
          Effect.gen(function* () {
            handInRun.handIn = yield* (opts.handInChecks ?? readHandIn)(handInRun.cardId);
            yield* finish;
            yield* promote;
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${handInRun.id} hand-in not settled`),
            ),
          ),
          scope,
        );
      });

    const onActivity = (activity: Stream.Success<typeof chat.activity>) =>
      Effect.gen(function* () {
        if (activity.type === "turn-started") {
          if (isOwnerReply(activity.origin)) yield* ownerTurnStarted(activity.threadId, activity.turnId);
          return;
        }
        // The notifier's approval signals: nothing for the board.
        if (activity.type === "approval-requested" || activity.type === "approval-resolved") return;
        if (activity.type === "turn-ended") yield* turnEnded(activity);
        // A slot or a thread was freed.
        yield* promote;
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("card activity failed (database)"),
        ),
      );

    yield* Effect.forkScoped(Stream.runForEach(chat.activity, onActivity));

    /**
     * Kanban agent pipeline: the column preset every turn's system prompt gets. The live run on
     * the turn's thread decides (a `test` run: Test; `setup`: none; any other: Implement); a run
     * still starting has no turn id yet, so it counts until it has one. With no run there, the
     * card's own thread (an owner's chat turn on it) gets Implement, and any other thread none.
     */
    const runOnThread = (threadId: string, turnId: string) => {
      for (const run of runs.values()) {
        if (run.threadId !== threadId || (run.phase !== "starting" && run.phase !== "running")) continue;
        if (run.turnId === null || run.turnId === turnId) return run;
      }
      return undefined;
    };
    chat.addTurnPrompt(({ threadId, turnId, projectId }) =>
      Effect.gen(function* () {
        const found = runOnThread(threadId, turnId);
        // A review run counts only on its own review thread. Before its start makes that thread
        // it sits on the card's thread (waiting for it): a turn there (the owner's) is never a
        // review's, so it never gets the review's restrictions.
        const run = found?.kind === "review" && reviewThreads.get(threadId) !== found.id ? undefined : found;
        // A review turn's restrictions come before any read that can fail (fail closed): a
        // failed preset read still hands it its disallowed tools.
        // A board run's turn sees the watchdog's limit for its kind (an owner's reply has none).
        const limitMs = run === undefined ? null : totalMs(run.kind, watchdogLimits(run.projectId));
        const timed = limitMs === null ? {} : { timeLimitMs: limitMs };
        // P7b: a board run's turn gets its card's column (action and prompt) after the board's
        // instructions. A failed card read adds nothing and never costs a review its restrictions.
        const withColumn = <T extends { readonly systemPromptAppend: string }>(options: T) =>
          Effect.gen(function* () {
            if (run === undefined || run.kind === "setup") return options;
            const card = yield* Cards.get(run.cardId).pipe(
              withDb,
              Effect.map(Option.getOrNull),
              Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(null))),
            );
            const extra = card === null ? null : columnTurnAppend(columnOfCard(card), card);
            return extra === null ? options : { ...options, systemPromptAppend: `${options.systemPromptAppend}\n\n${extra}` };
          });
        if (run?.kind === "review") {
          return { ...(yield* withColumn(yield* presetTurnOptions("review", true, readPresets(projectId).pipe(withDb)))), ...timed };
        }
        const threadCard = run !== undefined ? Option.none() : yield* Cards.byThread(threadId).pipe(withDb);
        // Goals 3: a goal's chat is its planning run's: the planner's own prompt, never a column preset.
        if (Option.isSome(threadCard) && isGoal(threadCard.value)) return {};
        const cardThread = run !== undefined || Option.isSome(threadCard);
        const kind = presetKindFor(run?.kind ?? null, cardThread);
        if (kind === null) return timed;
        return { ...(yield* withColumn(yield* presetTurnOptions(kind, false, readPresets(projectId).pipe(withDb)))), ...timed };
      }),
    );

    /** Why `board_submit_review` from `turnId` is refused whatever it says (see `submitRefusal`), or null. */
    const reviewRefusal = (run: LiveRun, turnId: string) =>
      submitRefusal({
        live: runs.get(run.id) === run && run.phase === "running",
        sameTurn: run.turnId === turnId,
        submitted: (run.review?.report ?? null) !== null || (run.review?.alreadyOnMain ?? null) !== null,
      });

    /** Stores a checked verdict on the review run's row, under the project lock. */
    const recordReview = (run: LiveRun, turnId: string, report: ReviewReport): Effect.Effect<TurnToolResult> =>
      withProject(
        run.projectId,
        Effect.gen(function* () {
          const refusal = reviewRefusal(run, turnId);
          if (refusal !== null) return { text: refusal, isError: true };
          const review = run.review;
          // The row must be this review run (setReviewReport itself does not check the kind).
          const row = yield* CardRuns.get(run.id).pipe(withDb);
          if (review === null || Option.isNone(row) || row.value.kind !== "review" || row.value.state !== "running") {
            return { text: NOT_LIVE_COPY, isError: true };
          }
          yield* CardRuns.setReviewReport(run.id, report).pipe(withDb);
          review.report = report;
          yield* logRun(run.id, `review submitted:${report.verdict}`);
          yield* CardActivity.add(run.cardId, CardActivity.reviewSubmittedLine(report.verdict)).pipe(
            withDb,
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} review line not recorded`),
            ),
          );
          return { text: REVIEW_RECORDED_COPY, isError: false };
        }),
      ).pipe(
        Effect.tap(() => changed(run.projectId)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log(`card run ${run.id} review not recorded (database)`).pipe(
                Effect.as({ text: REVIEW_NOT_RECORDED_COPY, isError: true }),
              ),
        ),
      );

    /**
     * Pipeline: `board_submit_review` for the turn of a live review run's own thread (whatever
     * "Let agents manage cards" says). The run is the one the server was built for; the verdict is
     * accepted once, from that run's own turn while it runs, and stored on its row.
     * C0 §4: an approve also needs a change since the card's base. The change list is git, so it
     * is read here, before the project lock; a refusal records nothing (the card stays in Review)
     * and the reviewer reads it as a tool error. A call refused anyway (a verdict already in, the
     * run over, another turn) skips the git read, so that refusal still comes first.
     */
    const submitReview =
      (run: LiveRun, turnId: string) =>
      (report: ReviewReport): Effect.Effect<TurnToolResult> =>
        Effect.gen(function* () {
          const review = run.review;
          if (report.verdict === "approve" && review !== null && reviewRefusal(run, turnId) === null) {
            const files = yield* changedFiles(review.worktreePath, review.baseSha).pipe(
              Effect.map((f) => f as typeof f | null),
              Effect.catch(() => Effect.succeed(null)),
            );
            const refusal = approveRefusal(report.verdict, files);
            if (refusal !== null && files !== null && files.length === 0) {
              // Harness 2026-12-14: nothing to approve because the work is already on main: the
              // reviewer's report closes the card at the turn's end (or tells the owner).
              const worktree = Option.getOrNull(yield* Worktrees.byCard(run.cardId).pipe(withDb));
              const onMain =
                worktree === null
                  ? ({ kind: "no" } as const)
                  : yield* readCardAlreadyOnMain(run.cardId, { path: review.worktreePath, baseRef: worktree.baseRef }, [report.summary], false, true);
              if (onMain.kind !== "no" && reviewRefusal(run, turnId) === null) {
                review.alreadyOnMain = onMain;
                yield* logRun(run.id, `review:already-on-main:${onMain.kind}`);
                return {
                  text:
                    onMain.kind === "close"
                      ? ALREADY_ON_MAIN_RECORDED_COPY
                      : onMain.kind === "recheck"
                        ? ALREADY_ON_MAIN_RECHECK_COPY
                        : ALREADY_ON_MAIN_OWNER_COPY,
                  isError: false,
                };
              }
            }
            if (refusal !== null) {
              yield* logRun(run.id, files === null ? "review refused:diff-unreadable" : "review refused:empty-diff");
              return { text: refusal, isError: true };
            }
            // Card fields: a bug is approved only with its regression test recorded, in the change.
            const card = Option.getOrNull(yield* Cards.get(run.cardId).pipe(withDb));
            const changedPaths = files === null ? null : files.map((f) => f.path);
            // Harness 2026-12-15: a red main's tests-only light fix takes its proof from its Test stage.
            if (card !== null) yield* refreshMainRed([card.projectId], true);
            const bugRefusal =
              card === null
                ? null
                : bugApproveRefusal({
                    type: card.cardType,
                    proof: parseStoredBugProof(card.bugProof),
                    changedPaths,
                    testStageProof: testStageProofApplies({
                      type: card.cardType,
                      proof: parseStoredBugProof(card.bugProof),
                      mainRedCard: mainRedOf({ projectId: card.projectId, cardId: card.id }) === "first",
                      light: effectiveRisk(cardRiskOfRow(card)) === "light",
                      changedPaths,
                    }),
                  });
            if (bugRefusal !== null) {
              yield* logRun(run.id, "review refused:bug-proof");
              return { text: bugRefusal, isError: true };
            }
          }
          // Board Workflow v2.1: deduplicate & severity-order findings before persisting the review report.
          const normalizedReport: ReviewReport =
            report.findings.length > 1
              ? {
                  ...report,
                  findings: filterAndMergeFindings(
                    report.findings.map((f) => ({ ...f, lane: "review", category: "logic" as const, confidence: "high" as const })),
                  ).kept.map(({ severity, text, origin, file, line }) => ({
                    severity,
                    text,
                    ...(origin === undefined ? {} : { origin }),
                    ...(file === undefined ? {} : { file }),
                    ...(line === undefined ? {} : { line }),
                  })),
                }
              : report;
          return yield* recordReview(run, turnId, normalizedReport);
        });
    chat.addTurnTools(({ threadId, turnId }) => {
      const run = runs.get(reviewThreads.get(threadId) ?? "");
      return run === undefined || run.kind !== "review"
        ? []
        : [reviewToolServer(submitReview(run, turnId), priorFindingsOf(run.review?.anchor ?? null))];
    });

    /**
     * An account's status changed (a login fixed, say): runs waiting on it may start now, and
     * every board's "waiting for login" hints are re-read. A failed step is logged and skipped;
     * a failed watch restarts after a bounded, doubling delay (reset by any step that completes),
     * and each restart runs one step first, so a change missed in the gap still promotes.
     */
    const onAccountsChanged = promote.pipe(
      Effect.andThen(PubSub.publish(signals, ALL_PROJECTS)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("card account promote failed"),
      ),
    );
    let restartMs = ACCOUNT_WATCH_RESTART_MS;
    const accountStep = onAccountsChanged.pipe(
      Effect.andThen(
        Effect.sync(() => {
          restartMs = ACCOUNT_WATCH_RESTART_MS;
        }),
      ),
    );
    const watchAccounts = (): Effect.Effect<void> =>
      Stream.runForEach(accounts.changes, () => accountStep).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          const delay = restartMs;
          restartMs = Math.min(restartMs * 2, ACCOUNT_WATCH_RESTART_MAX_MS);
          return log(`card account watch failed; restarting in ${delay} ms`).pipe(
            Effect.andThen(Effect.sleep(Duration.millis(delay))),
            // One step before re-subscribing: a status change during the gap is not lost.
            Effect.andThen(onAccountsChanged),
            Effect.andThen(Effect.suspend(watchAccounts)),
          );
        }),
      );
    yield* Effect.forkScoped(watchAccounts());

    // C1: a dispatch every minute (a rate limit's reset, a merge made outside Aftermath).
    yield* Effect.forkScoped(
      Effect.forever(Effect.sleep(Duration.millis(DISPATCH_TICK_MS)).pipe(Effect.andThen(Effect.suspend(() => requestDispatch())))),
    );

    /**
     * C1 §4: the watchdog. Every live card turn (`running`: never a suite, never a run not yet
     * started) past its limits is stopped with a watchdog reason; its end (`runEndOf`) fails the
     * run as transient. The turn named by id, so a newer turn on the thread is never cut for it.
     */
    const watchdogTick = Effect.gen(function* () {
      const nowMs = Date.now();
      // The tick's own timer slept with the Mac: the gap is sleep, never a turn's idle time.
      const gap = nowMs - lastWatchdogTickMs;
      lastWatchdogTickMs = nowMs;
      if (gap > watchdogTickMs * 2 + WATCHDOG_SLEEP_GAP_MS) {
        chat.shiftTurnClocks(gap - watchdogTickMs);
        shiftTestClaims(gap - watchdogTickMs);
        sleepShiftedAtMs = nowMs;
        yield* log(`watchdog: ${Math.round(gap / 1000)} s gap (sleep); turn clocks shifted`);
        return;
      }
      for (const run of [...runs.values()]) {
        if (run.phase !== "running" || run.threadId === null || run.turnId === null) continue;
        const limits = watchdogLimits(run.projectId);
        const turn = chat.turnActivity(run.threadId);
        if (turn === null || turn.turnId !== run.turnId) continue;
        const due = watchdogDue({
          kind: run.kind,
          phase: run.phase,
          startedAtMs: turn.startedAtMs,
          lastActivityAtMs: turn.lastActivityAtMs,
          toolRunning: turn.toolRunning,
          nowMs,
          limits,
        });
        if (due === null) continue;
        const reason: WatchdogReason = due === "idle" ? "watchdog-idle" : "watchdog-total";
        if (yield* chat.interruptTurn(run.threadId, undefined, reason, run.turnId)) yield* logRun(run.id, reason);
      }
      // Harness 2026-12-13: a test run past its claim is bounded whatever its turn does
      // (`testRunOverdue`), and a test run queued too long is shown on the boards' Needs you.
      for (const run of [...runs.values()]) {
        if (run.kind !== "test") continue;
        if (run.phase === "queued" || run.phase === "window") {
          run.claimedAtMs = undefined;
          run.overdueInterruptedAtMs = undefined;
          if (run.phase === "queued" && run.queuedLongSignalled !== true && testQueuedLong(run.requestedAt, nowMs)) {
            run.queuedLongSignalled = true;
            yield* changed(run.projectId);
          }
          continue;
        }
        if (run.phase !== "starting" && run.phase !== "running") continue;
        if (run.claimedAtMs === undefined) {
          run.claimedAtMs = nowMs;
          continue;
        }
        const turn = run.threadId === null ? null : chat.turnActivity(run.threadId);
        const turnLive = run.phase === "running" && run.turnId !== null && turn !== null && turn.turnId === run.turnId;
        const limits = watchdogLimits(run.projectId);
        const due = testRunOverdue({
          kind: run.kind,
          phase: run.phase,
          claimedAtMs: run.claimedAtMs,
          turnLive,
          interruptedAtMs: run.overdueInterruptedAtMs ?? null,
          nowMs,
          limits,
        });
        if (due === "interrupt" && run.threadId !== null && run.turnId !== null) {
          run.overdueInterruptedAtMs = nowMs;
          if (yield* chat.interruptTurn(run.threadId, undefined, "watchdog-total", run.turnId)) yield* logRun(run.id, "watchdog-total");
        } else if (due !== null) {
          yield* stopOverdueTest(run, limits);
        }
      }
      // AFT-527: a queued agent run nothing holds (a slot freed on a path that promoted nothing),
      // or one an account limit holds (a usage check may have reported its window allowed since:
      // the promotion reads the windows again), is promoted at the tick.
      const stuck = [...runs.values()].some((r) => {
        if (r.kind === "test" || r.phase !== "queued") return false;
        const why = queuedWhy(r);
        return why === "dispatcher" || why === "rate-limit";
      });
      if (stuck) yield* promoteQueue;
    });
    /**
     * Harness 2026-12-13: a test run `testRunOverdue` stopped outright: its turn (if any) is
     * interrupted, the run fails as a watchdog stop (`test-error` on the card, "Run tests again"),
     * and its test slot goes to the next waiting run.
     */
    const stopOverdueTest = (run: LiveRun, limits: ReturnType<typeof watchdogLimits>) =>
      Effect.gen(function* () {
        if (run.threadId !== null && run.turnId !== null) {
          yield* chat.interruptTurn(run.threadId, undefined, "watchdog-total", run.turnId);
        }
        // Decided outside the lock: by the time it is held the turn may have ended and the run
        // moved on to its suite (or been forgotten). Then nothing is stopped.
        const stopped = yield* failRun(
          run,
          testRunStoppedMessage(limits),
          "watchdog-total",
          () => runs.get(run.id) === run && (run.phase === "starting" || run.phase === "running"),
        );
        if (!stopped) return;
        yield* logRun(run.id, "watchdog-total:stopped");
        yield* promote;
      });
    const watchdogTickMs =
      opts.watchdogIdleMs === undefined ? WATCHDOG_TICK_MS : Math.max(50, Math.min(WATCHDOG_TICK_MS, Math.floor(opts.watchdogIdleMs / 4)));
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep(Duration.millis(watchdogTickMs)).pipe(
          Effect.andThen(watchdogTick),
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("watchdog tick failed"))),
        ),
      ),
    );

    // Card sub-chats: every board change re-applies the card threads' visibility (Done hides,
    // leaving Done shows). Subscribed here, before any signal can be published to it.
    const cardThreadSignals = yield* PubSub.subscribe(signals);
    yield* Effect.forkScoped(
      Stream.fromSubscription(cardThreadSignals).pipe(
        Stream.runForEach((projectId) =>
          cardThreads.sync(projectId).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card thread sync of ${projectId} failed`),
            ),
          ),
        ),
      ),
    );

    // AFT-632: the machine's pressure came or cleared: every waiting card says so, and a suite the
    // machine held starts once it can carry one.
    const offMachine = machineLoad.onChange(() => {
      Effect.runFork(changed(ALL_PROJECTS).pipe(Effect.andThen(promote), Effect.forkIn(scope), Effect.asVoid));
    });
    yield* Effect.addFinalizer(() => Effect.sync(offMachine));

    return KanbanEngine.of({
      withProject,
      withGit,
      changed,
      signalGeneration: () => signalGen,
      subscribe: PubSub.subscribe(signals),
      mainRedOpened: PubSub.subscribe(mainRedSignals),
      liveRunOf,
      followCardAccount: (cardId, accountId) => {
        const run = liveRunOf(cardId);
        if (run !== undefined && (run.phase === "window" || run.phase === "queued")) run.accountId = accountId;
      },
      testAppChanged: (projectId, app) =>
        Effect.gen(function* () {
          for (const run of runs.values()) {
            if (run.kind !== "test" || run.phase !== "queued" || run.projectId !== projectId) continue;
            const key = refreshedAppKey(run.appKey, app);
            if (key !== undefined) run.appKey = key;
          }
          yield* changed(projectId);
          yield* promote;
        }),
      waitingForOf: (cardId) => {
        const run = liveRunOf(cardId);
        if (run !== undefined && run.kind === "test" && run.phase === "suite" && wholeSuite.waiting(run)) return "whole-suite";
        if (run === undefined || run.phase !== "queued") return null;
        if (run.serviceDown !== undefined) return "service";
        if (retryWaiting(run.notBeforeMs, Date.now())) return "retry";
        if (run.kind === "test") {
          return testWaitingFor({
            testSlotFree: testSlotFree(),
            machineHeld: activeTests.heldByMachine() !== null,
            keyHeld: appKeyHeld(run),
            accountLimited: runLimited(run),
            wantsTurn: run.wantsTurn === true,
            agentSlotFree: !dispatchHeld && usedSlots() < maxRunning,
          });
        }
        // AFT-527: a queued agent run always says what holds it ("dispatcher": nothing does).
        return queuedWhy(run);
      },
      // Also while a held run checks again (it is starting then): cleared once its services answer.
      serviceDownOf: (cardId) => liveRunOf(cardId)?.serviceDown ?? null,
      machineLoadOf: () => activeTests.heldByMachine()?.text ?? null,
      retryAtOf: (cardId) => {
        const run = liveRunOf(cardId);
        if (run === undefined || run.phase !== "queued") return null;
        const nowMs = Date.now();
        if (retryWaiting(run.notBeforeMs, nowMs)) return new Date(run.notBeforeMs as number).toISOString();
        const until = run.limitBypass === true ? null : accountLimitedUntil(run.accountId, nowMs);
        return until === null ? null : new Date(until).toISOString();
      },
      mainRedSlotOf: (cardId) => {
        const nowMs = Date.now();
        for (const h of mainWaiting) {
          if (h.cardId === cardId && h.mainRed === true && h.waitingSinceMs !== undefined) {
            return { standing: "first", waitingMs: Math.max(0, nowMs - h.waitingSinceMs) };
          }
        }
        const run = liveRunOf(cardId);
        if (run === undefined || run.kind !== "test" || run.phase !== "queued") return null;
        const standing = mainRedOf(run);
        if (standing === null) return null;
        return { standing, waitingMs: Math.max(0, nowMs - (Date.parse(run.requestedAt) || nowMs)) };
      },
      promoteQueued: Effect.sync(mainRedStale).pipe(Effect.andThen(promote)),
      suiteRunningOf: (cardId) => {
        for (const entry of suiteFibers.values()) if (entry.cardId === cardId) return true;
        return false;
      },
      dropReports: (runIds) => (reportsRoot === null ? Effect.void : deleteKeptReports(reportsRoot, runIds)),
      unsavedEndOf: (cardId) => unsaved.get(cardId),
      usedSlots,
      testRunsRunning: () => activeTests.size,
      slotState: () => {
        const nowMs = Date.now();
        const view = (h: SuiteHolder) => {
          const v = slotHolderView(h);
          return { ...v, label: slotHolderLabel(v, nowMs) };
        };
        const whole = wholeSuite.current();
        return {
          limit: activeTests.limit,
          machineDefault: machineTestRuns,
          machineLoad: machineLoad.pressure()?.text ?? null,
          heldByMachine: activeTests.heldByMachine()?.text ?? null,
          holders: activeTests.holders().map(view),
          waiting: mainWaiting.map(view),
          testRunsQueued: [...runs.values()].filter((r) => r.kind === "test" && r.phase === "queued").length,
          wholeSuite: { holder: whole === null ? null : view(whole).label, queued: wholeSuite.queued },
          dispatchHeld,
        };
      },
      wakeBus,
      emitWakeNotice: (p) =>
        Effect.sync(() => {
          wakeBus.emit(p);
        }),
      cardTimingReport: (cardId) =>
        Effect.gen(function* () {
          const card = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
          if (card === null) return "Card not found.";
          return yield* readCardTimingReport(card.projectId, card.id).pipe(withDb);
        }).pipe(Effect.catchCause(() => Effect.succeed("Could not read CI step telemetry."))),
      cardReproCommands: (cardId) =>
        Effect.gen(function* () {
          const card = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
          const project = card === null ? null : Option.getOrNull(yield* Projects.get(card.projectId).pipe(withDb));
          const wt = Option.getOrNull(yield* Worktrees.byCard(cardId).pipe(withDb));
          if (card === null || project === null || wt === null || wt.state !== "active") {
            return "No active worktree for this card.";
          }
          const paths = (yield* changedFiles(wt.path, wt.baseSha)).map((f) => f.path);
          const resolved = yield* resolveCardChecks({
            trustedRepoRoot: project.path,
            worktree: wt.path,
            changedFiles: paths,
            risk: card.riskRaised ?? "normal",
            stage: "verify",
          });
          if (!resolved.ok) return `Workflow config error (${resolved.error.file}): ${resolved.error.error}`;
          const runnable = resolved.checks.filter((c) => c.skipReason === null);
          if (runnable.length === 0) return "No runnable workflow checks matched this card's changes.";
          return runnable
            .map((c) => `# ${c.label} (${c.def.tier})\n${buildLocalReproCommand({ worktree: wt.path, check: c })}`)
            .join("\n\n");
        }).pipe(Effect.catchCause(() => Effect.succeed("Could not resolve local repro commands."))),
      cardWorkflowView: (cardId) =>
        Effect.gen(function* () {
          const card = Option.getOrNull(yield* Cards.get(cardId).pipe(withDb));
          if (card === null) return yield* Effect.fail(new CardNotFound({ cardId }));
          const project = Option.getOrNull(yield* Projects.get(card.projectId).pipe(withDb));
          const wt = Option.getOrNull(yield* Worktrees.byCard(cardId).pipe(withDb));
          const stack = yield* StackDb.getStackEntry(cardId).pipe(withDb, Effect.catchCause(() => Effect.succeed(null)));
          const attestations = yield* AttestationDb.listForCard(cardId).pipe(withDb, Effect.catchCause(() => Effect.succeed([])));
          const steps = yield* TelemetryDb.listCardStepTelemetry(cardId).pipe(withDb, Effect.catchCause(() => Effect.succeed([])));
          const timing = [];
          for (const s of steps.slice(-12)) {
            const history = yield* TelemetryDb.recentPassingSteps(card.projectId, s.stepName, 10).pipe(
              withDb,
              Effect.catchCause(() => Effect.succeed([])),
            );
            timing.push(compareStepAgainstHistory(s, history.filter((h) => h.id !== s.id)));
          }
          let reproCommands: Array<{ readonly label: string; readonly tier: "fast" | "integration" | "heavy"; readonly command: string }> = [];
          if (project !== null && wt !== null && wt.state === "active") {
            const resolved = yield* Effect.gen(function* () {
              const paths = (yield* changedFiles(wt.path, wt.baseSha)).map((f) => f.path);
              return yield* resolveCardChecks({
                trustedRepoRoot: project.path,
                worktree: wt.path,
                changedFiles: paths,
                risk: card.riskRaised ?? "normal",
                stage: "verify",
              });
            }).pipe(Effect.catchCause(() => Effect.succeed(null)));
            if (resolved !== null && resolved.ok) {
              reproCommands = resolved.checks
                .filter((c) => c.skipReason === null)
                .map((c) => ({
                  label: c.label,
                  tier: c.def.tier,
                  command: buildLocalReproCommand({ worktree: wt.path, check: c }),
                }));
            }
          }
          return {
            cardId: card.id,
            stackedOn:
              stack === null
                ? null
                : { parentCardId: stack.parentCardId, parentSyncedSha: stack.parentSyncedSha, stackRootId: stack.stackRootId },
            attestations: attestations.slice(0, 12).map((a) => ({
              checkId: a.checkId,
              status: a.status,
              durationMs: a.durationMs,
              createdAt: a.createdAt,
            })),
            timing,
            reproCommands,
          } satisfies CardWorkflowView;
        }),
      boardWorkflowStatus: (projectId) =>
        Effect.gen(function* () {
          const project = Option.getOrNull(yield* Projects.get(projectId).pipe(withDb));
          if (project === null) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
          const hasWorkflowFile = existsSync(join(project.path, WORKFLOW_CONFIG_FILE));
          const cfg = yield* loadWorkflowConfig(project.path).pipe(Effect.catchCause(() => Effect.succeed(null)));
          const slots = yield* SlotDb.listSlots(projectId).pipe(withDb, Effect.catchCause(() => Effect.succeed([])));
          const stacks = yield* StackDb.listProjectStacks(projectId).pipe(withDb, Effect.catchCause(() => Effect.succeed([])));
          const ecosystems: EcosystemKind[] =
            cfg !== null && !isWorkflowConfigError(cfg)
              ? [...new Set(cfg.checks.map((c) => c.ecosystem).filter((e): e is EcosystemKind => e !== undefined))]
              : [];
          return {
            projectId,
            hasWorkflowFile,
            configError: cfg !== null && isWorkflowConfigError(cfg) ? cfg.error : null,
            ecosystems,
            checksCount: cfg !== null && !isWorkflowConfigError(cfg) ? cfg.checks.length : 0,
            activeSlots: slots.filter((s) => s.state === "busy").length,
            idleSlots: slots.filter((s) => s.state === "idle").length,
            activeStacks: stacks.length,
            recentWakeNotices: [...wakeBus.recentForProject(projectId, 10)],
          } satisfies BoardWorkflowStatus;
        }),
      wholeSuiteRunning: () => wholeSuite.running,
      maxTestRuns: () => activeTests.limit,
      setMaxTestRuns,
      resetMaxTestRuns,
      machineTestRuns: () => machineTestRuns,
      liveRunCount,
      setDispatchHold: (on: boolean) =>
        Effect.suspend(() => {
          if (dispatchHeld === on) return Effect.void;
          dispatchHeld = on;
          // Owner 2026-12-16 (AFT-524): the hold's end is logged too, so a hold left on is visible.
          return on
            ? log("dispatcher held (release update)")
            : log("dispatcher released (release update)").pipe(Effect.andThen(promoteQueue), Effect.andThen(requestDispatch()));
        }),
      maxRunning: () => maxRunning,
      acquireExternalSlot: (key) =>
        Effect.suspend(() => {
          if (externalSlots.has(key)) return Effect.succeed(true);
          if (!slotFree()) return Effect.succeed(false);
          externalSlots.add(key);
          return changed(ALL_PROJECTS).pipe(Effect.as(true));
        }),
      releaseExternalSlot: (key) =>
        Effect.suspend(() => {
          if (!externalSlots.delete(key)) return Effect.void;
          return Effect.andThen(changed(ALL_PROJECTS), promote);
        }),
      dispatchHeld: () => dispatchHeld,
      testRunsQueued: () =>
        [...runs.values()].filter((run) => run.kind === "test" && run.phase === "queued").length + mainWaiting.length + wholeSuite.queued,
      accountBlockOf: (accountId) => {
        if (accountNeedsLogin(accountId)) return { kind: "login" };
        const until = accountLimitedUntil(accountId);
        return until === null ? null : { kind: "rate-limit", untilMs: until };
      },
      classifyRunFailure: (accountId, text, reason) =>
        failureClassOf(accountId, text, reason).pipe(
          withDb,
          Effect.catchCause(() => Effect.succeed<FailureClass>("permanent")),
        ),
      missingOf: (cardId) => missing.get(cardId),
      setMissing: (cardId, state) => {
        if (state === null) missing.delete(cardId);
        else missing.set(cardId, state);
      },
      reattachWorktree,
      move,
      undo,
      resume,
      setUpE2e,
      stop,
      archive,
      batchFollowUps,
      reportMainRed,
      reportMainQuarantine,
      runMainSuite,
      holdRunnerSlot,
      runPrecheck,
      runPrecheckFor,
      installDependencies,
      installDependenciesFor,
      stopForOwner,
      resumeNow,
      resumeForOwner,
      resumeAllPaused,
      waitingTestOf,
      cancelWaitingTest,
      hideCardThreads: cardThreads.hideCard,
      setMaxRunning,
      agentSettings: (projectId) => (projectId === undefined ? globalBoard : cfg(projectId)),
      projectOverridden: (projectId) => overriddenFields(projectOverrides.get(projectId)),
      setProjectBoardSettings,
      boardColumns: (projectId) => {
        const stored = columnsByProject.get(projectId);
        return { projectId, columns: stored ?? defaultBoardColumns(), custom: stored !== undefined };
      },
      setBoardColumns,
      reloadBoardSettings: (projectId) =>
        Effect.gen(function* () {
          const overrides = (yield* readAllOverrides.pipe(withDb)).get(projectId);
          if (overrides === undefined || overriddenFields(overrides).length === 0) projectOverrides.delete(projectId);
          else projectOverrides.set(projectId, overrides);
          const columns = (yield* readAllBoardColumns.pipe(withDb)).get(projectId);
          if (columns === undefined) columnsByProject.delete(projectId);
          else columnsByProject.set(projectId, columns);
          yield* changed(projectId);
        }),
      agentStarts: (projectIds) =>
        Stream.unwrap(
          Effect.gen(function* () {
            // Subscribed before the snapshot: a window opening in between is in one or both
            // (a double is harmless: the renderer keeps one toast per run).
            const subscription = yield* PubSub.subscribe(agentStartHub);
            const wanted = new Set(projectIds);
            const nowMs = Date.now();
            const open: AgentStart[] = [];
            for (const start of agentWindows.values()) {
              const run = runs.get(start.runId);
              if (run === undefined || run.phase !== "window" || run.startsAtMs === null) continue;
              open.push({ ...start, undoRemainingMs: Math.max(0, Math.round(run.startsAtMs - nowMs)) });
            }
            return Stream.fromIterable(open).pipe(
              Stream.concat(Stream.fromSubscription(subscription)),
              Stream.filter((start) => wanted.has(start.projectId)),
            );
          }),
        ),
      selfMoveEnded: (turnId) => selfMoved.has(turnId),
      isReviewThread: (threadId) => reviewThreads.has(threadId) || pastReviewThreads.has(threadId),
      reviewCardOf: (threadId) => runs.get(reviewThreads.get(threadId) ?? "")?.cardId ?? null,
      askOwner: ({ threadId, turnId, question }) => {
        const run = runs.get(turnIndex.get(turnId) ?? "");
        if (run === undefined || run.threadId !== threadId || run.turnId !== turnId) return false;
        if (run.phase !== "running" || !asksOwnerKinds.has(run.kind)) return false;
        run.ownerQuestion = question;
        return true;
      },
      setAgentSettings,
      setPipelineSettings,
      dispatch,
      requestDispatch,
      todoWaitingOf: (cardId) => {
        for (const waiting of todoWaiting.values()) {
          const why = waiting.get(cardId);
          if (why !== undefined) return why;
        }
        return null;
      },
      agedPriorityOf: (cardId) => agedPriorities.get(cardId) ?? null,
      autoPullOf,
      setAutoPull,
      resumeAfterRestart,
      interruptWithStopIntent,
      onPower,
      setSyncBase: (hook) => {
        syncBaseHook = hook;
      },
      setRulesBaseline: (hook) => {
        rulesBaselineHook = hook;
      },
      rulesSaved: (projectId, rules) =>
        Effect.suspend(() => rulesBaselineHook(projectId, rules)).pipe(
          // Waits on the watch's pass at most this long; past it, the board signal looks as before.
          Effect.timeout(Duration.seconds(2)),
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : Effect.void)),
          Effect.andThen(changed(projectId)),
        ),
      setRunPlacement: (hook) => {
        runPlacement = hook;
      },
      setBeforeDispatchStart: (hook) => {
        beforeDispatchStart = hook;
      },
      setProjectRunEnv: (provider) => {
        projectRunEnvOf = provider;
      },
      setTestRunner: (router) => {
        testRunner = router;
      },
      projectRunEnv,
      setGitHooks: (hooks) => {
        gitHooks = hooks;
      },
      setMergeHooks: (hooks) => {
        mergeHooks = hooks;
      },
      mergeHooks: () => mergeHooks,
      closeAlreadyMerged: (cardId: string) => closeAlreadyMerged(cardId),
      gitOf: (projectId) => gitStates.get(projectId),
      setGit,
      refreshGit,
      fetchNow: (projectId) => Effect.suspend(() => gitHooks.fetchNow(projectId)).pipe(Effect.andThen(refreshGit(projectId))),
      mergeSendBack,
      reachabilityChanged: (projectId) =>
        Effect.suspend(() => {
          lastRefresh.delete(projectId);
          return requestDispatch();
        }),
      holdFromDispatch: (cardId) => {
        heldFromDispatch.add(cardId);
      },
      releaseFromDispatch: (cardId) =>
        Effect.suspend(() => (heldFromDispatch.delete(cardId) ? requestDispatch() : Effect.void)),
      stats: () => {
        let pending = 0;
        let queued = 0;
        let running = stopping.size;
        for (const run of runs.values()) {
          if (run.phase === "window") pending += 1;
          else if (run.phase === "queued") queued += 1;
          else running += 1;
        }
        return { timers: undoFibers.size, pending, queued, running };
      },
    });
  }),
);
