import { randomUUID } from "node:crypto";
import {
  AccountInvalid,
  BOARD_COLUMNS,
  BOARD_GOAL_CHILDREN_MAX_KEY,
  isArchived,
  needsYouOf,
  parseGoalChildrenMax,
  ATTENTION_NOTE_MAX,
  harnessCardTitleOf,
  type AccountNotFound,
  type Actor,
  actorActivityLine,
  AttachmentRejected,
  type AgentId,
  type BoardAgentSettings,
  type ReviewAgentMode,
  BOARD_CARDS_MAX,
  MERGE_AUTO_KEY_PREFIX,
  MERGE_PAUSED_KEY_PREFIX,
  BOARD_EMIT_COALESCE_MS,
  type Board,
  type BoardCard,
  type GoalPlanSummary,
  type BoardColumn,
  type CardBadge,
  type CardRisk,
  type CardPriority,
  type CardType,
  type TrackerSource,
  CARD_ACTIVITY_SHOWN,
  CARD_DESCRIPTION_MAX_BYTES,
  CARD_IMAGES_MAX,
  CARD_RUNS_SHOWN,
  CARD_TITLE_MAX,
  CardBusy,
  type CardDetail,
  CardInvalid,
  CardLocked,
  CardNotFound,
  DEFAULT_MODEL_ID,
  NotFound,
  type PermissionMode,
  type RemoveWorktreeResult,
  type OrphanWorktree,
  BOARD_APP_START_COMMAND_KEY_PREFIX,
  BOARD_APP_URL_KEY_PREFIX,
  BOARD_E2E_COMMAND_KEY_PREFIX,
  BOARD_E2E_FOLDER_KEY_PREFIX,
  BOARD_SUITE_UNSANDBOXED_KEY_PREFIX,
  BOARD_REQUIRE_E2E_KEY_PREFIX,
  BOARD_E2E_SCRIPT_ASKED_KEY_PREFIX,
  BOARD_UNIT_TESTS_STAND_IN_KEY_PREFIX,
  BOARD_TEST_TURN_KEY_PREFIX,
  BOARD_TEST_TIMEOUT_KEY,
  BOARD_QUARANTINE_RELEASE_KEY_PREFIX,
  QUARANTINE_RELEASE_AFTER_MAX,
  QUARANTINE_RELEASE_AFTER_MIN,
  MAIN_BATCH_HOURS_MAX,
  MAIN_BATCH_HOURS_MIN,
  BOARD_MAIN_BATCH_HOURS_KEY_PREFIX,
  BOARD_WORKTREE_SETUP_KEY_PREFIX,
  BOARD_WORKTREE_FILES_KEY_PREFIX,
  BOARD_SERVICES_KEY_PREFIX,
  BOARD_FLAKY_REPEAT_KEY_PREFIX,
  FLAKY_REPEAT_MAX,
  FLAKY_REPEAT_MIN,
  TEST_SETTING_MAX,
  TEST_TIMEOUT_MIN_MAX,
  TEST_TIMEOUT_MIN_MIN,
  type TestSettings,
  type TestTurnMode,
  type Thread,
  type ThreadBusy,
  type Timing,
  TURN_FAILURE_REASONS,
  type TurnFailureReason,
  WorktreeError,
  type WorktreeState,
  type Workspace,
} from "@aftermath/contracts";
import * as CardActivity from "../db/card-activity.js";
import * as RemoteActivity from "../db/remote-activity.js";
import * as Settings from "../db/settings.js";
import { boardDefaultAccountFor, readBoardAgents, writeBoardAgents } from "./board-agents.js";
import {
  defaultSuiteCommand,
  detectConfig,
  discoverE2eScripts,
  suiteScriptOf,
  projectKey,
  readTestSettings,
  safeProjectFolder,
  suiteUnsandboxedValue,
} from "./e2e-config.js";
import { suggestedServices, suggestedWorktreeFiles, worktreeEnvInvalid } from "./worktree-env.js";
import { suggestedWorktreeSetup } from "./worktree-setup.js";
import { queuePositions as mergeQueuePositions, parseMergeAuto, parseMergePaused } from "./merge-queue.js";

/** An absolute `http:` or `https:` URL with a host. */
const isHttpUrl = (raw: string): boolean => {
  try {
    const url = new URL(raw);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
};
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { Cause, Context, Deferred, Duration, Effect, Exit, Layer, Option, PubSub, Scope, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { AccountService } from "../accounts/account-service.js";
import { resolveAccountFor } from "../accounts/resolve.js";
import { AgentRegistry } from "../agents/registry.js";
import { ChatService } from "../chat/chat-service.js";
import { makeTimingRing, ThreadHub } from "../chat/hub.js";
import * as Attachments from "../db/attachments.js";
import * as CardRuns from "../db/card-runs.js";
import * as CardComments from "../db/card-comments.js";
import * as Cards from "../db/cards.js";
import * as CardMetrics from "../db/card-metrics.js";
import * as GoalPlans from "../db/goal-plans.js";
import type { CardRow } from "../db/cards.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import type { WorktreeRow } from "../db/worktrees.js";
import { requireProjectGitDir } from "../git/project-git-dir.js";
import { deleteCardBranch, removeWorktree, restoreWorktree, uncommittedPaths, worktreeStatus } from "../git/worktree.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { ALL_PROJECTS, KanbanEngine, type LiveRun, placeCard, strictHeldForOwner } from "./engine.js";
import { type CardChatState, type CardState } from "./card-states.js";
import { decorateWithCardStates } from "./card-states-stream.js";
import { currentProjectScope } from "../remote/caller.js";
import { needsRebalance, rankAt } from "./ranks.js";
import { checkDependsOn, DependencyInvalid, sameIds } from "./dependencies.js";
import { flakyBadgeExpiresInMs, flakyCount } from "./flaky-tests.js";
import { todoWaitingFor, waitedOnIds } from "./dispatcher.js";
import { isFollowUpCard, syncGoalFollowUp } from "./follow-ups.js";
import { anchorVerdictOf, priorFindingsOf, reviewAnchorOf } from "./pipeline.js";
import { goalStatusOf, placementRefusal } from "./goals.js";
import { cardRiskOfRow } from "./risk-policy.js";
import { defaultPriority, parseStoredAcceptance, parseStoredBugProof, priorityLine, typeLine } from "./card-fields.js";
import * as ScheduledStore from "../scheduled/store.js";

/** How many earlier verdicts the drawer reads to find a re-review's anchor past reused ones. */
const ANCHOR_LOOKBACK = 20;

/** `BoardCard.risk`: present once the card's level was read or raised. */
const riskField = (card: Pick<CardRow, "risk" | "riskRaised">): { readonly risk?: CardRisk } => {
  const risk = cardRiskOfRow(card);
  return risk === null ? {} : { risk };
};

/** Card fields on `BoardCard`: priority (always), aged priority, type and bug proof when set. */
const fieldsOf = (
  card: Pick<CardRow, "priority" | "cardType" | "bugProof" | "acceptance" | "acceptanceGate">,
  aged: CardPriority | null,
): Pick<BoardCard, "priority" | "agedPriority" | "type" | "bugProof" | "acceptance" | "acceptanceGate"> => {
  const proof = card.cardType === "bug" ? parseStoredBugProof(card.bugProof) : null;
  const acceptance = parseStoredAcceptance(card.acceptance);
  return {
    priority: card.priority,
    ...(aged !== null && aged !== card.priority ? { agedPriority: aged } : {}),
    ...(card.cardType === null ? {} : { type: card.cardType }),
    ...(proof === null ? {} : { bugProof: proof }),
    ...(acceptance === null ? {} : { acceptance }),
    ...((card.acceptanceGate ?? 0) === 1 ? { acceptanceGate: true } : {}),
  };
};

/** Ticket import: an imported card's source, its ticket key and link. */
export const ticketFieldsOf = (
  card: Pick<CardRow, "source" | "sourceKey" | "sourceUrl">,
): Pick<BoardCard, "source" | "issueKey" | "sourceUrl"> => ({
  ...(card.source === null ? {} : { source: card.source }),
  ...(card.sourceKey === null ? {} : { issueKey: card.sourceKey }),
  ...(card.sourceUrl === null ? {} : { sourceUrl: card.sourceUrl }),
});

/*
 * The board's CRUD and read side. Every mutation of a project's cards runs under the project
 * lock the engine shares, so a create, an edit or a delete never interleaves with a run
 * transition. A snapshot is two indexed queries (cards, worktrees) plus image counts and the
 * engine's in-memory run view. Logs carry ids and reason tags only.
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

/** One pending wake-up is all a watcher needs: the snapshot that follows reads current state. */
const WAKE_CAPACITY = 1;
/** The longest a board stream waits before it looks again for the flaky badge's next change. */
const FLAKY_BADGE_RECHECK_MS = 60 * 60_000;
const DEFAULT_PERMISSION_MODE: PermissionMode = "auto";

const utf8Bytes = (s: string) => Buffer.byteLength(s, "utf8");
const isTurnFailureReason = (value: string): value is TurnFailureReason =>
  (TURN_FAILURE_REASONS as ReadonlyArray<string>).includes(value);

export interface BoardServiceShape {
  /**
   * Final review B-M1: whether `projectId` has a board, so its turns get the agent card tools.
   * Every project in the workspace has one today; a project kind without a board answers false
   * here, and its turns then get no `aftermath-board` server.
   */
  readonly hasBoard: (projectId: string) => boolean;
  /**
   * The workspace stream with each card chat's `card` carrying its board badge, queue position
   * and live run kind (as `BoardCard` has them) and its column, title and attention read from the
   * same row, so the sidebar row says what the board card says, all of it from one snapshot.
   * Re-emits when the board changes even though no thread did (a move, a review starting on its
   * hidden thread, a queue moving); only when a card chat's state actually changed.
   */
  readonly withCardStates: <E>(workspace: Stream.Stream<Workspace, E>) => Stream.Stream<Workspace, E>;
  readonly snapshot: (projectId: string) => Effect.Effect<Board, NotFound>;
  /**
   * Follow-ups A: `snapshot` for the board notices, which never show the git line: it never asks
   * for one, so the notices' first pass at server start does not start a git refresh for every
   * project with cards (one the owner never opens included). Not timed into `board.snapshot`.
   */
  readonly noticeSnapshot: (projectId: string) => Effect.Effect<Board, NotFound>;
  readonly watch: (projectId: string) => Stream.Stream<Board, NotFound>;
  readonly cardView: (cardId: string) => Effect.Effect<BoardCard, CardNotFound>;
  readonly detail: (cardId: string) => Effect.Effect<CardDetail, CardNotFound>;
  readonly create: (p: {
    readonly projectId: string;
    /**
     * The owner's `CreateCard`: backlog or todo. An agent's `board_create_card` (with
     * `createdBy`) may place it in any column but In progress and Test (e2e), which it reaches
     * by a move afterwards (the engine's start path).
     */
    readonly column: BoardColumn;
    /** Set for a card an agent makes with the board tools. */
    readonly createdBy?: { readonly runId: string | null; readonly threadId: string; readonly agent: AgentId };
    /**
     * Scheduled tasks: a card a scheduled run makes (an owner create: Backlog or To do). `label`
     * is what the board says made it (`scheduled task “Daily report”`); `runId` the run's (null:
     * no run made it, P7f's `automation “Name”`).
     */
    readonly createdByTask?: { readonly label: string; readonly runId: string | null } | undefined;
    readonly title: string;
    readonly description?: string;
    readonly agent?: AgentId;
    readonly model?: string;
    readonly permissionMode?: PermissionMode;
    /** Absent: the settings' default account of the card's agent. */
    readonly accountId?: string | undefined;
    /** A remote account's create (remote-access Task 11): a "Created in {column} by {name} (remote)" line. */
    readonly actor?: Actor | undefined;
    /**
     * C1 dispatcher: the cards it depends on, written under the same project lock as the card, so
     * the dispatcher never sees it in Todo without them. Refused (`DependencyInvalid`): nothing is made.
     */
    readonly dependsOn?: ReadonlyArray<string> | undefined;
    /**
     * C1: an agent's create staged in Todo that it moves on itself: held from the dispatcher
     * (`KanbanEngineShape.holdFromDispatch`) from inside this lock, then this is called with the
     * card id (synchronously, still inside it) so the caller always knows what to release.
     */
    readonly holdFromDispatch?: ((cardId: string) => void) | undefined;
    /**
     * C1 (owner ruling "only me"): the remote account of a non-owner writing this card's prompt;
     * recorded under the same lock (`CardRow.nonOwnerAuthor`), so the dispatcher starts it as them.
     */
    readonly nonOwnerAuthor?: string | undefined;
    /** 0101: the text comes from a sandboxed agent or card, so this card's runs stay sandboxed. */
    readonly keepSandboxed?: boolean | undefined;
    /**
     * Goals: `goal` makes a goal, stored in Backlog whatever `column` says (its column is derived).
     * The caller has checked who may (`mayManageGoal`).
     */
    readonly kind?: "goal" | undefined;
    /**
     * Goals: the goal the card belongs to, checked under the lock (`placementRefusal`): refused
     * `CardInvalid("goal-level" | "goal-full")`, nothing made. The caller has checked who may.
     */
    readonly parentId?: string | undefined;
    /**
     * Card fields: absent priority → `defaultPriority` (a goal's card takes its goal's); the caller
     * has refused Urgent where it is not allowed (an agent's create). Absent type: not set.
     */
    readonly priority?: CardPriority | undefined;
    readonly cardType?: CardType | undefined;
    /** Ticket import (`ticket-import.ts`): the imported ticket's tracker, key and link. */
    readonly ticket?: { readonly source: TrackerSource; readonly key: string; readonly url: string | null } | undefined;
    /**
     * UI v3 P8b "Add to board": the GitHub issue's link. Under the lock, a card of the project
     * already made from it is returned instead of a new one.
     */
    readonly link?: string | undefined;
  }) => Effect.Effect<BoardCard, NotFound | CardInvalid | AccountNotFound | AccountInvalid | DependencyInvalid>;
  /**
   * Card fields: sets the card's priority and/or type (absent: unchanged; a null type clears it),
   * with an activity line naming who (`by`: "by the owner", "by Claude", …). Unchanged: nothing written.
   */
  readonly setFields: (p: {
    readonly cardId: string;
    readonly priority?: CardPriority | undefined;
    readonly type?: CardType | null | undefined;
    readonly by: string;
  }) => Effect.Effect<BoardCard, CardNotFound>;
  readonly update: (p: {
    readonly cardId: string;
    readonly title?: string;
    readonly description?: string;
    readonly permissionMode?: PermissionMode;
    readonly agent?: AgentId;
    readonly model?: string;
    /** Refused `AccountInvalid{ in-use }` once the card has a thread (or a live run). */
    readonly accountId?: string | undefined;
    /** A remote account's edit (remote-access Task 11): an "Edited by {name} (remote)" line. */
    readonly actor?: Actor | undefined;
    /** C1 dispatcher: replaces the card's dependencies (`checkDependsOn`; `[]` clears), checked before anything is written. */
    readonly dependsOn?: ReadonlyArray<string> | undefined;
    /**
     * C1 (owner ruling "only me"): the remote account of a non-owner writing this card's prompt;
     * recorded under the same lock (`CardRow.nonOwnerAuthor`), so the dispatcher starts it as them.
     */
    readonly nonOwnerAuthor?: string | undefined;
    /** 0101: the text comes from a sandboxed agent or card, so this card's runs stay sandboxed. */
    readonly keepSandboxed?: boolean | undefined;
  }) => Effect.Effect<
    CardDetail,
    CardNotFound | CardLocked | CardInvalid | AccountNotFound | AccountInvalid | DependencyInvalid
  >;
  /**
   * `actor`: a remote account's delete (remote-access Task 11): a `remote_activity` "Deleted by
   * {name} (remote)" line with the card's title as read under the project lock.
   */
  readonly remove: (cardId: string, actor?: Actor) => Effect.Effect<void, CardNotFound | CardBusy>;
  /**
   * A root chat moved to `accountId` (`SetThreadAccount`): its cards and their card and review
   * chats follow it (`Cards.followRootAccount`); a chat moves as its next run starts.
   */
  readonly followRootAccount: (rootThreadId: string, accountId: string) => Effect.Effect<void>;
  /**
   * `SetThreadAccount`. A card's chat (its card thread, a run's thread): the chat moves, its card
   * takes that account (the card is the source of truth for its runs) and the card's other chats
   * follow, and so do the cards that chat made (`followRootAccount` on it). Any other chat:
   * `ChatService.setAccount`, then its cards follow (`followRootAccount`).
   */
  readonly setChatAccount: (
    threadId: string,
    accountId: string,
  ) => Effect.Effect<Thread, NotFound | ThreadBusy | AccountNotFound | AccountInvalid>;
  /**
   * `InterruptTurn`: a chat's Stop. On a card run's thread the stop is written on the run first, so
   * a crash before the turn's end is recorded never resumes it (`KanbanEngine.interruptWithStopIntent`).
   */
  readonly interruptTurn: (threadId: string, actor?: Actor) => Effect.Effect<boolean>;
  /**
   * C1 dispatcher: replaces the cards `cardId` depends on, checked under the project lock
   * (`checkDependsOn`: same board, at most 10, no loop). Fails `DependencyInvalid` with the
   * refusal text (a loop names the cards by title); `[]` clears.
   */
  readonly setDependsOn: (
    cardId: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<void, CardNotFound | DependencyInvalid>;
  /**
   * C1 unattended §7: replaces the card's progress note (`board_set_progress` checked who may and
   * its length); "" clears it. The board hears of it, so an open drawer re-reads.
   */
  readonly setProgress: (cardId: string, text: string) => Effect.Effect<void, CardNotFound>;
  /** `actor`: a remote account's (remote-access Task 11): an "Image added by {name} (remote)" line. */
  readonly addImage: (
    cardId: string,
    attachmentId: string,
    actor?: Actor,
    /** C1: a remote non-owner's image (it goes into the prompt): see `create`'s `nonOwnerAuthor`. */
    nonOwnerAuthor?: string,
  ) => Effect.Effect<CardDetail, CardNotFound | CardInvalid | AttachmentRejected>;
  /** `actor`: a remote account's: an "Image removed by {name} (remote)" line. */
  readonly removeImage: (
    cardId: string,
    attachmentId: string,
    actor?: Actor,
  ) => Effect.Effect<CardDetail, CardNotFound | AttachmentRejected>;
  readonly removeWorktree: (p: {
    readonly cardId: string;
    readonly force: boolean;
    readonly deleteBranch: boolean;
  }) => Effect.Effect<RemoveWorktreeResult, CardNotFound | WorktreeError>;
  readonly recreateWorktree: (cardId: string) => Effect.Effect<CardDetail, CardNotFound | WorktreeError>;
  readonly listOrphans: (projectId: string) => Effect.Effect<ReadonlyArray<OrphanWorktree>, NotFound>;
  readonly removeOrphan: (p: {
    readonly worktreeId: string;
    readonly force: boolean;
    readonly deleteBranch: boolean;
  }) => Effect.Effect<RemoveWorktreeResult, NotFound | WorktreeError>;
  /**
   * Phase 10 T12 (ruling 11.6.21): a worktree chat's "Remove worktree…", through the same guard
   * and git step as `removeOrphan` (no turn of the thread in flight, no terminal open there, no
   * removal running; `force` only after the owner confirmed; the branch `-d` only when asked).
   * Any thread whose worktree is not `origin: "chat"` fails `NotFound{ what: "worktree" }`.
   */
  readonly removeForThread: (p: {
    readonly threadId: string;
    readonly force: boolean;
    readonly deleteBranch: boolean;
  }) => Effect.Effect<RemoveWorktreeResult, NotFound | WorktreeError>;
  /** Phase 10 T12: a worktree chat's "Recreate worktree", the card Recreate's own steps. */
  readonly recreateForThread: (threadId: string) => Effect.Effect<void, NotFound | WorktreeError>;
  /** A project's test settings and what Aftermath found at its root (config file, default command). */
  readonly testSettings: (projectId: string) => Effect.Effect<TestSettings, NotFound>;
  readonly setTestSettings: (p: {
    readonly projectId: string;
    readonly e2eCommand?: string;
    readonly projectFolder?: string;
    readonly appStartCommand?: string;
    readonly appUrl?: string;
    readonly timeoutMin?: number;
    readonly quarantineReleaseAfter?: number;
    readonly flakyRepeat?: number;
    readonly mainBatchHours?: number;
    readonly suiteUnsandboxed?: boolean;
    readonly requireE2e?: boolean;
    readonly e2eScriptAsked?: boolean;
    readonly unitTestsStandIn?: boolean;
    readonly testTurn?: TestTurnMode;
    readonly worktreeSetup?: string;
    readonly worktreeFiles?: string;
    readonly services?: string;
  }) => Effect.Effect<TestSettings, NotFound | CardInvalid>;
  /** Codex as a second agent: the project's default card agent and who reviews. */
  readonly boardAgents: (projectId: string) => Effect.Effect<BoardAgentSettings, NotFound>;
  /**
   * AFT-612: the Claude config dir the project's board runs read their plugins from: the board's
   * default account's when it is a live Claude account with its own dir, else `null` (the default
   * account's, `~/.claude`).
   */
  readonly boardRunConfigDir: (projectId: string) => Effect.Effect<string | null, NotFound>;
  /** Writes the fields given; an unregistered agent fails `NotFound("agent")`. */
  readonly setBoardAgents: (p: {
    readonly projectId: string;
    readonly defaultAgent?: AgentId;
    readonly reviewAgent?: ReviewAgentMode;
    readonly defaultAccountId?: string | null;
  }) => Effect.Effect<BoardAgentSettings, NotFound>;
  /** Diagnostics: open `watch` streams and the snapshot build-and-encode time. */
  readonly stats: () => { readonly watchers: number; readonly snapshot: Timing };
}

export class BoardService extends Context.Service<BoardService, BoardServiceShape>()(
  "aftermath/BoardService",
) {}

/** Whether anything (even a dangling symlink) is at `path`. */
const pathExists = (path: string) =>
  Effect.promise(() =>
    lstat(path).then(
      () => true,
      () => false,
    ),
  );

export const boardServiceLayer = (
  opts: {
    /** E2E only (`ServerConfig.removeTimeoutMs`). */
    readonly removeTimeoutMs?: number | undefined;
    /** E2E only (`ServerConfig.removeHoldMs`). */
    readonly removeHoldMs?: number | undefined;
  } = {},
) =>
  Layer.effect(
  BoardService,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const engine = yield* KanbanEngine;
    const chat = yield* ChatService;
    const hub = yield* ThreadHub;
    const registry = yield* AgentRegistry;
    const accounts = yield* AccountService;
    const terminals = yield* TerminalService;

    /**
     * A card's account, checked like a thread's: it exists, is not removed and is of the agent's
     * kind; the settings' default of that kind when none is given.
     */
    const cardAccount = (agent: AgentId, accountId: string | undefined) =>
      resolveAccountFor(accounts, agent, accountId);
    const snapshotTiming = makeTimingRing();
    /** An agent's display label ("Claude"); the id itself when the agent is not registered. */
    const agentLabel = (agent: AgentId): string => {
      try {
        return registry.get(agent).info.label;
      } catch {
        return agent;
      }
    };
    const removeHoldMs = opts.removeHoldMs;
    let watchers = 0;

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

    const badgeOf = (card: CardRow, live: LiveRun | undefined): CardBadge | null => {
      if (live !== undefined) {
        // A move into Test reserves no agent slot, but its window is a start all the same.
        if (live.phase === "window") return live.reserved || live.kind === "test" ? "starting" : "queued";
        if (live.phase === "queued") return "queued";
        if (live.phase === "starting" || live.turnId === null) return "starting";
        // Pipeline: a running review is on its own thread, not the card's.
        if (live.kind === "review" && live.phase === "running" && live.threadId !== null) {
          return hub.status(live.threadId) === "awaiting-approval" ? "needs-approval" : "reviewing";
        }
      }
      // A turn in flight (a card run, or the owner chatting in the card's thread).
      if (card.threadId !== null) {
        const status = hub.status(card.threadId);
        if (status === "awaiting-approval") return "needs-approval";
        if (status === "running") return "running";
      }
      if (live !== undefined) return "running";
      if (engine.unsavedEndOf(card.id) !== undefined) return "failed";
      return card.attention;
    };

    const worktreeStateOf = (card: CardRow, worktree: WorktreeRow | undefined): WorktreeState => {
      if (worktree === undefined) return "none";
      // A half-deleted tree wins over everything: no run starts there.
      if (worktree.state === "removal-failed") return "removal-failed";
      // A create in flight shows no worktree yet (the card shows "starting").
      if (worktree.state === "creating") return "none";
      // A start or Recreate that found the folder gone (or a stale folder in the way) wins, so
      // Recreate is offered even for a removed worktree.
      const missingState = engine.missingOf(card.id);
      if (missingState !== undefined) return missingState;
      // A create that never finished: Recreate re-attaches its own branch.
      if (worktree.state === "stale") return "missing";
      if (worktree.state === "removing") return "removing";
      return worktree.state === "removed" ? "removed" : "active";
    };

    /** A card's badge, queue position and live run kind: `BoardCard`'s and the sidebar row's. */
    const cardState = (card: CardRow, live: LiveRun | undefined, queuePosition: number | null): CardState => {
      const badge = badgeOf(card, live);
      return { badge, queuePosition: badge === "queued" ? queuePosition : null, liveKind: live?.kind ?? null };
    };

    /** "Needs you": a stored attention's message, one line, cut to `ATTENTION_NOTE_MAX`. */
    const attentionNote = (text: string): string => {
      const line = text.replace(/\s+/g, " ").trim();
      return line.length <= ATTENTION_NOTE_MAX ? line : `${line.slice(0, ATTENTION_NOTE_MAX - 1).trimEnd()}…`;
    };

    const toBoardCard = (
      card: CardRow,
      worktree: WorktreeRow | undefined,
      imageCount: number,
      queuePosition: number | null,
      nowMs: number,
      failureReasons: ReadonlyMap<string, TurnFailureReason>,
      testsPassed: ReadonlyMap<string, BoardCard["testsPassed"]>,
      /** The project's "Auto-pull from Todo". */
      autoPull: boolean,
      /** C3: 1-based merge-queue positions of the project's cards (`queueOrder`). */
      mergePositions: ReadonlyMap<string, number>,
      /** C2 §5: per card, how far behind the checkout its base is. */
      baseBehind: ReadonlyMap<string, number> | undefined,
      /** Owner 2026-12-14: per Done card, when it last moved into Done (`Cards.doneSince`). */
      finished: ReadonlyMap<string, string> = new Map(),
      /** AFT-606: the ids an open card waits on (`waitedOnIds`): a loose follow-up among them is pulled. */
      waitedOn: ReadonlySet<string> = new Set(),
    ): BoardCard => {
      const live = engine.liveRunOf(card.id);
      const state = cardState(card, live, queuePosition);
      const badge = state.badge;
      const inWindow = live !== undefined && live.phase === "window" && live.startsAtMs !== null;
      const harnessCard = card.attention === "harness-error" ? harnessCardTitleOf(card.lastError ?? undefined) : null;
      const waiting = engine.waitingForOf(card.id);
      return {
        id: card.id,
        projectId: card.projectId,
        ...(card.number > 0 ? { key: card.key } : {}),
        column: card.column,
        rank: card.rank,
        title: card.title,
        agent: card.agent,
        model: card.model,
        permissionMode: card.permissionMode,
        accountId: card.accountId,
        threadId: card.threadId,
        branch: worktree?.branch ?? null,
        worktree: worktreeStateOf(card, worktree),
        badge,
        failureReason: badge === "failed" ? (failureReasons.get(card.id) ?? null) : null,
        // A whole-suite run waits past its claim (its suite's plan asked), so with any badge.
        waitingFor: badge === "queued" || waiting === "whole-suite" ? waiting : null,
        // A whole-suite run waiting while the slot is free (0 running) waits for a test slot: the
        // card says so, with the test runs running (follow-ups G).
        testRunsRunning: (badge === "queued" && waiting === "test-run") || waiting === "whole-suite" ? engine.testRunsRunning() : null,
        ...(waiting === "whole-suite" ? { wholeSuiteRunning: engine.wholeSuiteRunning() } : {}),
        retryAt: badge === "queued" ? engine.retryAtOf(card.id) : null,
        ...(badge === "queued" && waiting === "service" ? { serviceDown: engine.serviceDownOf(card.id) ?? "" } : {}),
        // AFT-632: the machine holds its suite: why ("memory pressure (swap 16.7 of 17.4 GB used)").
        ...(badge === "queued" && waiting === "machine-load" ? { machineLoad: engine.machineLoadOf() ?? "" } : {}),
        queuePosition: state.queuePosition,
        ...(badge === "queued" && live !== undefined && live.kind === "test" && live.phase === "queued"
          ? // Whole minutes: a board read does not change the card every millisecond.
            { testQueuedMs: Math.max(0, Math.floor((nowMs - (Date.parse(live.requestedAt) || nowMs)) / 60_000) * 60_000) }
          : {}),
        // Harness 2026-12-15: its e2e run's place in the slot queue while main is red (whole minutes).
        ...((red) => (red === null ? {} : { mainRedSlot: { standing: red.standing, waitingMs: Math.floor(red.waitingMs / 60_000) * 60_000 } }))(
          engine.mainRedSlotOf(card.id),
        ),
        undoRunId: inWindow ? live.id : null,
        undoRemainingMs: inWindow ? Math.max(0, Math.round((live.startsAtMs ?? nowMs) - nowMs)) : null,
        imageCount,
        testsPassed: card.column === "done" || card.column === "merge" ? (testsPassed.get(card.id) ?? null) : null,
        ...(card.kind === null ? {} : { kind: card.kind }),
        ...(card.parentId === null ? {} : { parentId: card.parentId }),
        ...(card.columnDefId === undefined || card.columnDefId === null ? {} : { columnId: card.columnDefId }),
        ...(card.kind === "follow-up" ? { findingCount: card.followUpKeys.length } : {}),
        ...((card.column === "done" || card.column === "merge") && card.sandboxSkipCount > 0
          ? { sandboxSkipped: card.sandboxSkipCount }
          : {}),
        liveKind: state.liveKind,
        createdBy: card.createdByLabel ?? (card.createdByAgent === null ? null : agentLabel(card.createdByAgent)),
        ...(card.createdByAccountId === null
          ? {}
          : { createdByAccount: { accountId: card.createdByAccountId, name: card.createdByAccountName ?? "", remote: true as const } }),
        dependsOn: card.dependsOn,
        todoWaiting: todoWaitingFor(card, autoPull, () => engine.todoWaitingOf(card.id), waitedOn.has(card.id)),
        merge:
          card.mergeState === null
            ? null
            : {
                state: card.mergeState,
                reason: card.mergeReason,
                queuedBy: card.mergeQueuedBy,
                mergedSha: card.mergedSha,
                position: mergePositions.get(card.id) ?? null,
              },
        baseBehind: card.column === "done" || card.column === "merge" ? null : (baseBehind?.get(card.id) ?? null),
        ...(card.autoRounds > 0 ? { rounds: card.autoRounds } : {}),
        ...(card.attention !== null && card.lastError !== null && card.lastError.trim() !== ""
          ? { attentionNote: attentionNote(card.lastError) }
          : {}),
        ...(harnessCard !== null ? { harnessCard } : {}),
        ...riskField(card),
        ...fieldsOf(card, card.column === "todo" ? engine.agedPriorityOf(card.id) : null),
        ...ticketFieldsOf(card),
        ...(card.column === "done" ? { finishedAt: finished.get(card.id) ?? card.createdAt } : {}),
        updatedAt: card.updatedAt,
      };
    };

    /**
     * Goals: each goal of the board takes its derived column, progress and child counts from its
     * children as the board shows them (`goalStatusOf`; an archived goal stays archived in
     * Backlog), and the board is put back in column order (a goal's place within its shown
     * column follows its rank's order among the board's cards).
     */
    const withGoals = (
      cards: ReadonlyArray<BoardCard>,
      plans: ReadonlyMap<string, GoalPlanSummary> = new Map(),
    ): ReadonlyArray<BoardCard> => {
      if (!cards.some((c) => c.kind === "goal")) return cards;
      const maxRounds = engine.agentSettings(cards[0]?.projectId).autoRounds;
      // Pre-index children by parentId once (O(N)) instead of filtering all cards per goal (O(G * N)).
      const childrenByParent = new Map<string, BoardCard[]>();
      for (const k of cards) {
        if (k.parentId === undefined || k.parentId === null) continue;
        let list = childrenByParent.get(k.parentId);
        if (list === undefined) {
          list = [];
          childrenByParent.set(k.parentId, list);
        }
        list.push(k);
      }
      const shown = cards.map((c) => {
        if (c.kind !== "goal") return c;
        // A board card shows an archived card's `cancelled` attention as its badge.
        const status = goalStatusOf(
          (childrenByParent.get(c.id) ?? []).map((card) => ({
            column: card.column,
            attention: isArchived(card) ? "cancelled" : null,
            mergeState: card.merge?.state ?? null,
            card,
          })),
          (k) => needsYouOf(k.card, maxRounds) !== null,
        );
        return {
          ...c,
          column: isArchived(c) ? c.column : status.column,
          progress: status.progress,
          childCounts: status.childCounts,
          ...(plans.has(c.id) ? { plan: plans.get(c.id)! } : {}),
        };
      });
      const byCol = new Map<BoardColumn, BoardCard[]>(BOARD_COLUMNS.map((col) => [col, []]));
      for (const c of shown) byCol.get(c.column)?.push(c);
      return BOARD_COLUMNS.flatMap((column) => byCol.get(column) ?? []);
    };

    /** Goals 3: the project's goal plans as the board shows them. */
    const goalPlanSummaries = (projectId: string) =>
      GoalPlans.listByProject(projectId).pipe(
        withDb,
        Effect.map(
          (rows) =>
            new Map<string, GoalPlanSummary>(
              rows.map((r) => [r.goalId, { state: r.state, cards: r.state === "applied" ? r.appliedCardIds.length : r.cards.length, appliedBy: r.appliedBy, updatedAt: r.updatedAt }]),
            ),
        ),
      );

    /** 1-based positions of the queued cards of a project, in In Progress order, then Review's (queued reviews). */
    const queuePositions = (cards: ReadonlyArray<CardRow>) => {
      const positions = new Map<string, number>();
      let n = 0;
      for (const card of cards) {
        if (card.column !== "in_progress" && card.column !== "review") continue;
        if (badgeOf(card, engine.liveRunOf(card.id)) !== "queued") continue;
        // C1 §2/§3: a retry waiting for its time, or a run of a rate-limited account, is not in
        // line ("Retrying at HH:MM" / "Rate limit until HH:MM" instead).
        const waiting = engine.waitingForOf(card.id);
        if (waiting === "retry" || waiting === "rate-limit") continue;
        n += 1;
        positions.set(card.id, n);
      }
      return positions;
    };

    /**
     * The typed reasons of the cards that show `failed` (their latest run's `turn-failed`): one
     * pair of indexed lookups per failed card with a thread, none for any other card.
     */
    const failureReasonsOf = (cards: ReadonlyArray<CardRow>) =>
      Effect.gen(function* () {
        const failed = cards.flatMap((c) =>
          c.threadId !== null && c.attention === "failed" ? [{ cardId: c.id, threadId: c.threadId }] : [],
        );
        const reasons = new Map<string, TurnFailureReason>();
        if (failed.length === 0) return reasons;
        const found = yield* CardRuns.latestFailureReasons(failed).pipe(withDb);
        for (const [cardId, reason] of found) {
          if (isTurnFailureReason(reason)) reasons.set(cardId, reason);
        }
        return reasons;
      });

    const requireProject = (projectId: string) =>
      Projects.get(projectId).pipe(
        withDb,
        Effect.flatMap((p) =>
          Option.isNone(p) ? Effect.fail(new NotFound({ what: "project", id: projectId })) : Effect.void,
        ),
      );

    /** `askGit`: false for a reader that never shows the git line (the board notices). */
    const buildBoard = (projectId: string, askGit = true) =>
      Effect.gen(function* () {
        const cards = yield* Cards.listByProject(projectId).pipe(withDb);
        const worktrees = yield* Worktrees.listByProject(projectId).pipe(withDb);
        const counts = yield* Cards.imageCounts(projectId).pipe(withDb);
        const byCard = new Map<string, WorktreeRow>();
        for (const w of worktrees) if (w.cardId !== null) byCard.set(w.cardId, w);
        const positions = queuePositions(cards);
        const reasons = yield* failureReasonsOf(cards);
        const passed = cards.some((c) => c.column === "done" || c.column === "merge")
          ? yield* CardRuns.passedTestSummaries(projectId).pipe(withDb)
          : new Map();
        const nowMs = Date.now();
        const autoPull = yield* engine.autoPullOf(projectId);
        const mergePositions = mergeQueuePositions(cards);
        const readSetting = (prefix: string) =>
          Settings.get(projectKey(prefix, projectId)).pipe(
            withDb,
            Effect.orElseSucceed(() => Option.none<string>()),
          );
        const mergePaused = parseMergePaused(yield* readSetting(MERGE_PAUSED_KEY_PREFIX));
        // 2026-12-07: the effective value (the worker running too): whether Done goes through Merge.
        const mergeAuto = parseMergeAuto(yield* readSetting(MERGE_AUTO_KEY_PREFIX)) && engine.mergeHooks() !== null;
        // C2 §5: the git line is read in the background (never git on this path); the first
        // build of a project asks for it, and its arrival signals the boards again.
        const git = engine.gitOf(projectId);
        if (git === undefined && askGit) yield* engine.refreshGit(projectId);
        // Owner 2026-12-09: the Test column's badge (distinct tests flaky in the window).
        const flakyTests = yield* flakyCount(projectId).pipe(withDb);
        // Goals 3: each planned goal's plan state (the drawer re-reads the plan when it moves).
        const plans = cards.some((c) => c.kind === "goal") ? yield* goalPlanSummaries(projectId) : new Map<string, GoalPlanSummary>();
        // Owner 2026-12-14: when each Done card finished (the Done column sorts by it).
        const doneIds = cards.filter((c) => c.column === "done").map((c) => c.id);
        const finished = doneIds.length > 0 ? yield* Cards.doneSince(doneIds).pipe(withDb) : new Map<string, string>();
        const waitedOn = waitedOnIds(cards);
        const board: Board = {
          projectId,
          maxRunning: engine.maxRunning(),
          runningAll: engine.usedSlots(),
          autoPull,
          git: git?.git ?? null,
          mergePaused,
          mergeAuto,
          autoRounds: engine.agentSettings(projectId).autoRounds,
          ...(flakyTests > 0 ? { flakyTests } : {}),
          cards: withGoals(cards.map((c) =>
            toBoardCard(
              c,
              byCard.get(c.id),
              counts.get(c.id) ?? 0,
              positions.get(c.id) ?? null,
              nowMs,
              reasons,
              passed,
              autoPull,
              mergePositions,
              git?.baseBehind,
              finished,
              waitedOn,
            ),
          ), plans),
        };
        return board;
      });

    /** Build plus encode, timed into `board.snapshot`; the encoding is what the change check compares. */
    const timedBoard = (projectId: string) =>
      Effect.gen(function* () {
        const started = performance.now();
        const board = yield* buildBoard(projectId);
        const encoded = JSON.stringify(board);
        snapshotTiming.record(performance.now() - started);
        return { board, encoded };
      });

    const snapshot: BoardServiceShape["snapshot"] = (projectId) =>
      requireProject(projectId).pipe(Effect.andThen(timedBoard(projectId)), Effect.map((b) => b.board));

    // Share one `buildBoard(projectId, false)` across the 3 background watchers (`boardNotices`,
    // `creatorNotices`, `rulesWatch`) when they wake on the same board-signal turn; expires
    // immediately after the current microtask or on any synchronous board/workspace signal.
    const noticeCache = new Map<string, { readonly wsGen: number; readonly sigGen: number; readonly board: Board }>();
    const noticeSnapshot: BoardServiceShape["noticeSnapshot"] = (projectId) =>
      requireProject(projectId).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const wsGen = hub.workspaceGeneration();
            const sigGen = engine.signalGeneration();
            const hit = noticeCache.get(projectId);
            if (hit !== undefined && hit.wsGen === wsGen && hit.sigGen === sigGen) return Effect.succeed(hit.board);
            return buildBoard(projectId, false).pipe(
              Effect.tap((board) =>
                Effect.sync(() => {
                  if (hub.workspaceGeneration() === wsGen && engine.signalGeneration() === sigGen) {
                    const entry = { wsGen, sigGen, board };
                    noticeCache.set(projectId, entry);
                    queueMicrotask(() => {
                      if (noticeCache.get(projectId) === entry) noticeCache.delete(projectId);
                    });
                  }
                }),
              ),
            );
          }),
        ),
      );

    interface SequencedBoard {
      readonly seq: number;
      readonly board: Board;
    }
    interface ProjectWatchHub {
      refs: number;
      seq: number;
      readonly scope: Scope.Closeable;
      readonly out: PubSub.PubSub<SequencedBoard>;
      readonly first: Deferred.Deferred<SequencedBoard>;
      latest: {
        readonly seq: number;
        readonly sigGen: number;
        readonly wsGen: number;
        readonly board: Board;
        readonly encoded: string;
      } | null;
    }
    const watchHubs = new Map<string, ProjectWatchHub>();

    const acquireWatchHub = (projectId: string) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          const existing = watchHubs.get(projectId);
          if (existing !== undefined) {
            watchers += 1;
            existing.refs += 1;
            return existing;
          }
          const scope = yield* Scope.make();
          return yield* Effect.gen(function* () {
            const out = yield* PubSub.sliding<SequencedBoard>(WAKE_CAPACITY);
            const first = yield* Deferred.make<SequencedBoard>();
            const entry: ProjectWatchHub = { refs: 1, seq: 0, scope, out, first, latest: null };
            // Subscribed before the first read: a change during it is never lost.
            const wake = yield* PubSub.sliding<void>(WAKE_CAPACITY);
            yield* Scope.addFinalizer(scope, PubSub.shutdown(wake));
            yield* Scope.addFinalizer(scope, PubSub.shutdown(out));
            const woken = yield* PubSub.subscribe(wake).pipe(Scope.provide(scope));
            const signals = yield* engine.subscribe.pipe(Scope.provide(scope));
            const poke = PubSub.publish(wake, undefined).pipe(Effect.asVoid);
            yield* Stream.fromSubscription(signals)
              .pipe(Stream.runForEach((p) => (p === projectId || p === ALL_PROJECTS ? poke : Effect.void)), Effect.forkIn(scope));
            // A thread status flip (running / needs-approval / idle) changes a card's badge.
            yield* hub
              .watchWorkspace(Effect.void)
              .pipe(Stream.drop(1), Stream.runForEach(() => poke), Effect.forkIn(scope));
            // The Test column's flaky badge counts the last 7 days: when the oldest flake leaves the
            // window it changes with nothing else changing, so the board is re-read then (checked at
            // least hourly: a newer flake's expiry is learnt then). Unchanged boards send nothing.
            yield* Effect.forever(
              flakyBadgeExpiresInMs(projectId).pipe(
                withDb,
                Effect.orElseSucceed(() => null),
                Effect.flatMap((ms) =>
                  ms === null || ms > FLAKY_BADGE_RECHECK_MS
                    ? Effect.sleep(Duration.millis(FLAKY_BADGE_RECHECK_MS))
                    : Effect.sleep(Duration.millis(ms + 1_000)).pipe(Effect.andThen(poke)),
                ),
              ),
            ).pipe(Effect.forkIn(scope));
            // Trailing edge: one shared producer per project builds and JSON-diffs once for all subscribers.
            yield* Effect.gen(function* () {
              const initSig = engine.signalGeneration();
              const initWs = hub.workspaceGeneration();
              const initial = yield* timedBoard(projectId).pipe(
                Effect.catchCause((cause) =>
                  Effect.sync(() => {
                    if (watchHubs.get(projectId) === entry) watchHubs.delete(projectId);
                  }).pipe(
                    Effect.andThen(Deferred.failCause(first, cause)),
                    Effect.andThen(Effect.failCause(cause)),
                  ),
                ),
              );
              entry.seq += 1;
              entry.latest = { seq: entry.seq, sigGen: initSig, wsGen: initWs, ...initial };
              yield* Deferred.succeed(first, { seq: entry.seq, board: initial.board });
              yield* Effect.forever(
                PubSub.take(woken).pipe(
                  Effect.andThen(Effect.sleep(Duration.millis(BOARD_EMIT_COALESCE_MS))),
                  Effect.andThen(PubSub.takeUpTo(woken, WAKE_CAPACITY)),
                  Effect.andThen(
                    Effect.gen(function* () {
                      const sigGen = engine.signalGeneration();
                      const wsGen = hub.workspaceGeneration();
                      if (entry.latest !== null && entry.latest.sigGen === sigGen && entry.latest.wsGen === wsGen) {
                        return;
                      }
                      const built = yield* timedBoard(projectId);
                      if (built.encoded === entry.latest?.encoded) {
                        entry.latest = { seq: entry.latest.seq, sigGen, wsGen, ...built };
                        return;
                      }
                      entry.seq += 1;
                      entry.latest = { seq: entry.seq, sigGen, wsGen, ...built };
                      yield* PubSub.publish(out, { seq: entry.seq, board: built.board }).pipe(Effect.asVoid);
                    }),
                  ),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.failCause(cause)
                      : log(`board watch rebuild failed (${projectId}): ${Cause.pretty(cause)}`).pipe(
                          Effect.andThen(Effect.sleep(Duration.millis(BOARD_EMIT_COALESCE_MS))),
                        ),
                  ),
                ),
              );
            }).pipe(Effect.forkIn(scope));
            watchHubs.set(projectId, entry);
            watchers += 1;
            return entry;
          }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)));
        }),
        (entry) =>
          Effect.gen(function* () {
            watchers -= 1;
            entry.refs -= 1;
            if (entry.refs <= 0) {
              if (watchHubs.get(projectId) === entry) watchHubs.delete(projectId);
              yield* Scope.close(entry.scope, Exit.void);
            }
          }),
      );

    const watch: BoardServiceShape["watch"] = (projectId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* requireProject(projectId);
          const hubEntry = yield* acquireWatchHub(projectId);
          // Subscribe to updates BEFORE reading the initial snapshot so nothing emitted in between is missed.
          const sub = yield* PubSub.subscribe(hubEntry.out);
          let initial: SequencedBoard;
          const sigGen = engine.signalGeneration();
          const wsGen = hub.workspaceGeneration();
          if (hubEntry.latest === null) {
            initial = yield* Deferred.await(hubEntry.first);
          } else if (hubEntry.latest.sigGen === sigGen && hubEntry.latest.wsGen === wsGen) {
            initial = { seq: hubEntry.latest.seq, board: hubEntry.latest.board };
          } else {
            // A mutation landed within the coalescing window: rebuild immediately so new watchers
            // (including one-shot `Stream.runHead(WatchBoard)`) always observe read-your-own-writes.
            const built = yield* timedBoard(projectId);
            if (built.encoded === hubEntry.latest.encoded) {
              hubEntry.latest = { seq: hubEntry.latest.seq, sigGen, wsGen, ...built };
              initial = { seq: hubEntry.latest.seq, board: built.board };
            } else {
              hubEntry.seq += 1;
              hubEntry.latest = { seq: hubEntry.seq, sigGen, wsGen, ...built };
              yield* PubSub.publish(hubEntry.out, { seq: hubEntry.seq, board: built.board }).pipe(Effect.asVoid);
              initial = { seq: hubEntry.seq, board: built.board };
            }
          }
          return Stream.concat(
            Stream.make(initial.board),
            Stream.fromSubscription(sub).pipe(
              Stream.filter((item) => item.seq > initial.seq),
              Stream.map((item) => item.board),
            ),
          );
        }),
      );

    /** The card chats' states from their project's rows (`Cards.cardChatRows`): `BoardCard`'s badge and queue position. */
    const cardChatStates = (cards: ReadonlyArray<CardRow>) => {
      const positions = queuePositions(cards);
      const states = new Map<string, CardChatState>();
      for (const card of cards) {
        // The column, title and attention from this same row: the thread snapshot's may be stale.
        states.set(card.id, {
          ...cardState(card, engine.liveRunOf(card.id), positions.get(card.id) ?? null),
          column: card.column,
          title: card.title,
          attention: card.attention,
          ...(card.number > 0 ? { key: card.key } : {}),
          ...(card.column === "merge" && card.mergeState === null && strictHeldForOwner(card) ? { held: true as const } : {}),
        });
      }
      return states;
    };

    const withCardStates: BoardServiceShape["withCardStates"] = <E>(source: Stream.Stream<Workspace, E>) =>
      Stream.unwrap(
        Effect.map(currentProjectScope, (scope) =>
          decorateWithCardStates(source, {
            signals: Effect.map(engine.subscribe, Stream.fromSubscription),
            all: ALL_PROJECTS,
            read: (projectId, cardIds) => Cards.cardChatRows(projectId, cardIds).pipe(withDb),
            states: cardChatStates,
            scope,
            coalesceMs: BOARD_EMIT_COALESCE_MS,
            log,
          }),
        ),
      );

    const cardViewWithData = (cardId: string) =>
      Effect.gen(function* () {
        const card = yield* getCard(cardId);
        const worktreeOpt = yield* Worktrees.byCard(cardId).pipe(withDb);
        const images = yield* Cards.images(cardId).pipe(withDb);
        const worktree = Option.getOrUndefined(worktreeOpt);
        // Goals: a goal's column and counts come from its children, as the board shows them.
        if (card.kind === "goal") {
          const shown = (yield* buildBoard(card.projectId, false)).cards.find((c) => c.id === cardId);
          if (shown !== undefined) return { view: shown, card, images, worktree };
        }
        const cards = yield* Cards.listByProject(card.projectId).pipe(withDb);
        const position = queuePositions(cards).get(cardId) ?? null;
        const reasons = yield* failureReasonsOf([card]);
        const passed =
          card.column === "done" || card.column === "merge"
            ? yield* CardRuns.passedTestSummaryForCard(cardId).pipe(withDb)
            : new Map();
        const autoPull = yield* engine.autoPullOf(card.projectId);
        const baseBehind = engine.gitOf(card.projectId)?.baseBehind;
        const finished = card.column === "done" ? yield* Cards.doneSince([cardId]).pipe(withDb) : new Map<string, string>();
        const view = toBoardCard(
          card,
          worktree,
          images.length,
          position,
          Date.now(),
          reasons,
          passed,
          autoPull,
          mergeQueuePositions(cards),
          baseBehind,
          finished,
          waitedOnIds(cards),
        );
        return { view, card, images, worktree };
      });

    const cardView: BoardServiceShape["cardView"] = (cardId) =>
      cardViewWithData(cardId).pipe(Effect.map((d) => d.view));

    /**
     * The drawer re-checks an active worktree on disk (M4): `missing` lives in memory only, so
     * after a relaunch a folder deleted by hand would otherwise show `active` with no Recreate.
     */
    const refreshMissing = (cardId: string) =>
      Effect.gen(function* () {
        const card = yield* Cards.get(cardId).pipe(withDb);
        const worktree = yield* Worktrees.byCard(cardId).pipe(withDb);
        if (Option.isNone(card) || Option.isNone(worktree)) return;
        const state = worktree.value.state;
        if (state !== "active" && state !== "removed") return;
        const project = yield* Projects.get(card.value.projectId).pipe(withDb);
        if (Option.isNone(project)) return;
        // R9-8 (display only: a refused repo leaves the shown state as it is).
        yield* requireProjectGitDir(project.value.path);
        const status = yield* worktreeStatus(project.value.path, worktree.value.path, worktree.value.branch);
        if (state === "removed") {
          // M5: a row says removed but git still lists the folder (a removal that never ran):
          // the drawer must not say "Worktree removed" over a folder that is there.
          if (status !== "active") return;
          yield* Worktrees.setState(worktree.value.id, "removed", "active").pipe(withDb);
          engine.setMissing(cardId, null);
          yield* engine.changed(card.value.projectId);
          return;
        }
        const next = status === "active" ? undefined : status === "branch-missing" ? status : "missing";
        if (engine.missingOf(cardId) === next) return;
        engine.setMissing(cardId, next ?? null);
        yield* engine.changed(card.value.projectId);
      }).pipe(Effect.catch(() => Effect.void));

    /**
     * The card's newest review run for its drawer. A re-review that checked previous findings
     * (`report.previous`) also carries them (`previousFindings`): the verdict it anchored on (the
     * one before it, past reuses of it: `anchorVerdictOf`), read as the re-review's anchor was
     * (`reviewAnchorOf`), so the drawer's numbers match the checks.
     */
    const reviewOf = (card: CardRow) =>
      Effect.gen(function* () {
        const latest = yield* CardRuns.latestReview(card.id).pipe(withDb);
        if (Option.isNone(latest)) return null;
        const { run, report } = latest.value;
        const shown = Option.getOrNull(report);
        const base: NonNullable<CardDetail["review"]> = {
          runId: run.id,
          state: run.state,
          threadId: run.threadId,
          report: shown,
          error: run.error,
          endedAt: run.endedAt,
        };
        if (shown === null || (shown.previous ?? []).length === 0) return base;
        // Skipping reuses of the shown verdict (a review skipped on unchanged content copies it).
        const earlier = yield* CardRuns.verdicts(card.id, run.id, ANCHOR_LOOKBACK).pipe(withDb);
        const before = anchorVerdictOf({ threadId: run.threadId, report: shown }, earlier);
        const prior = priorFindingsOf(reviewAnchorOf(before, isFollowUpCard(card)));
        return prior.length === 0 ? base : { ...base, previousFindings: prior };
      });

    const detail: BoardServiceShape["detail"] = (cardId) =>
      Effect.gen(function* () {
        yield* refreshMissing(cardId);
        const { view, card, images, worktree } = yield* cardViewWithData(cardId);
        const runs = yield* CardRuns.listForCard(cardId, CARD_RUNS_SHOWN).pipe(withDb);
        const starters = yield* CardRuns.startersOf(runs.map((r) => r.id)).pipe(withDb);
        const lastStarted = yield* CardRuns.latestStarted(cardId).pipe(withDb);
        const sandboxSkips = yield* Cards.sandboxSkips(cardId).pipe(withDb);
        const comments = yield* CardComments.list(cardId).pipe(withDb);
        const review = yield* reviewOf(card);
        const result: CardDetail = {
          card: view,
          description: card.description,
          images,
          worktree:
            worktree === undefined
              ? null
              : {
                  branch: worktree.branch,
                  path: worktree.path,
                  baseRef: worktree.baseRef,
                  baseSha: worktree.baseSha,
                  baseDirty: worktree.baseDirty,
                  state: worktreeStateOf(card, worktree),
                },
          runs: runs.map((r) => ({
            id: r.id,
            seq: r.seq,
            kind: r.kind,
            state: r.state,
            turnId: r.turnId,
            error: r.error,
            requestedAt: r.requestedAt,
            startedAt: r.startedAt,
            endedAt: r.endedAt,
            ...(starters.has(r.id) ? { startedBy: { ...starters.get(r.id)!, remote: true as const } } : {}),
          })),
          lastError: card.lastError,
          progress: yield* Cards.progress(cardId).pipe(withDb),
          editedSinceLastRun: Option.isSome(lastStarted) && lastStarted.value.contentRev !== card.contentRev,
          testReport: Option.getOrNull(yield* CardRuns.latestTestReport(cardId).pipe(withDb)),
          activity: yield* CardActivity.list(cardId, CARD_ACTIVITY_SHOWN).pipe(withDb),
          review,
          autoRounds: card.autoRounds,
          ...(sandboxSkips === null ? {} : { sandboxSkips }),
          ...(comments.length === 0 ? {} : { comments }),
        };
        return result;
      });

    const validTitle = (raw: string) => {
      const title = raw.trim();
      return title.length === 0 || title.length > CARD_TITLE_MAX
        ? Effect.fail(new CardInvalid({ reason: "title" }))
        : Effect.succeed(title);
    };
    const validDescription = (description: string) =>
      utf8Bytes(description) > CARD_DESCRIPTION_MAX_BYTES
        ? Effect.fail(new CardInvalid({ reason: "description-too-large" }))
        : Effect.succeed(description);

    /** Goals: "Cards per goal" (`board.goalChildrenMax`), read when a child is made. */
    const goalChildrenMax = Settings.get(BOARD_GOAL_CHILDREN_MAX_KEY).pipe(
      withDb,
      Effect.map((raw) => parseGoalChildrenMax(Option.getOrNull(raw))),
      Effect.orElseSucceed(() => parseGoalChildrenMax(null)),
    );

    const create: BoardServiceShape["create"] = (p) =>
      engine.withProject(
        p.projectId,
        Effect.gen(function* () {
          yield* requireProject(p.projectId);
          if (p.link !== undefined) {
            const made = (yield* Cards.byLinks(p.projectId, [p.link]).pipe(withDb)).get(p.link);
            if (made !== undefined) return made;
          }
          const title = yield* validTitle(p.title);
          const description = yield* validDescription(p.description ?? "");
          if ((yield* Cards.countByProject(p.projectId).pipe(withDb)) >= BOARD_CARDS_MAX) {
            return yield* Effect.fail(new CardInvalid({ reason: "too-many-cards" }));
          }
          // The project's default card agent (`board.defaultAgent`), else the first registered.
          const boardAgents = yield* readBoardAgents(p.projectId, registeredAgents()).pipe(withDb);
          const agent = p.agent ?? boardAgents.defaultAgent;
          const model = p.model ?? DEFAULT_MODEL_ID;
          if (!registry.get(agent).info.models.some((m) => m.id === model)) {
            return yield* Effect.fail(new NotFound({ what: "model", id: model }));
          }
          // UI v3 P8a: no account named, the board's default account when it is of the agent's kind.
          const live = p.accountId === undefined && boardAgents.defaultAccountId != null ? yield* accounts.list() : [];
          const boardAccount = boardDefaultAccountFor(boardAgents.defaultAccountId, agent, (id) => live.find((a) => a.id === id)?.kind);
          const accountId = yield* cardAccount(agent, p.accountId ?? boardAccount);
          const kind = p.kind ?? null;
          // Goals: a goal holds no code, so it is kept in Backlog (no run column ever sees it).
          const column: BoardColumn = kind === "goal" ? "backlog" : p.column;
          // Runs start from a move only (the engine), never from a create.
          if (column === "in_progress" || column === "test") {
            return yield* Effect.fail(new CardInvalid({ reason: "column" }));
          }
          const parentId = p.parentId ?? null;
          let parentPriority: CardPriority | null = null;
          if (parentId !== null) {
            const parent = yield* Cards.get(parentId).pipe(withDb);
            const found = Option.isSome(parent) && parent.value.projectId === p.projectId ? parent.value : null;
            parentPriority = found?.priority ?? null;
            const refusal = placementRefusal({
              kind,
              parent: found ?? { kind: null, parentId: null },
              childCount: found === null ? 0 : yield* Cards.childCount(parentId).pipe(withDb),
              max: yield* goalChildrenMax,
            });
            if (refusal !== null) return yield* Effect.fail(new CardInvalid({ reason: refusal.reason }));
          }
          const id = randomUUID();
          const dependsOn = p.dependsOn ?? [];
          if (dependsOn.length > 0) {
            const cards = yield* Cards.listByProject(p.projectId).pipe(withDb);
            const refusal = checkDependsOn({ cardId: id, ids: dependsOn, cards, self: { kind, parentId } });
            if (refusal !== null) return yield* Effect.fail(new DependencyInvalid({ message: refusal }));
          }
          const ranks = yield* Cards.neighbours(p.projectId, column).pipe(withDb);
          const rank = rankAt(ranks, 0);
          // One transaction: the card never exists (even after a crash) without its dependencies
          // and its non-owner author, which the dispatcher reads.
          const card = yield* SqlClient.SqlClient.pipe(
            Effect.flatMap((sql) =>
              sql.withTransaction(
              Effect.gen(function* () {
                const inserted = yield* Cards.insert({
                  id,
                  projectId: p.projectId,
                  column,
                  rank,
                  title,
                  description,
                  agent,
                  model,
                  permissionMode: p.permissionMode ?? DEFAULT_PERMISSION_MODE,
                  accountId,
                  ...(p.createdBy === undefined ? {} : { createdBy: p.createdBy }),
                  ...(p.createdByTask === undefined ? {} : { createdByTask: p.createdByTask }),
                  ...(kind === null ? {} : { kind }),
                  parentId,
                  priority: defaultPriority({ asked: p.priority, kind, parentPriority }),
                  ...(p.cardType === undefined ? {} : { cardType: p.cardType }),
                  ...(p.ticket === undefined ? {} : { ticket: p.ticket }),
                  ...(p.link === undefined ? {} : { link: p.link }),
                  // Cloud 4b: a paired account's card records who made it ("by {name}").
                  ...(p.actor === undefined ? {} : { createdByAccount: { accountId: p.actor.accountId, name: p.actor.name } }),
                });
                if (dependsOn.length > 0) yield* Cards.setDependsOn(inserted.id, dependsOn);
                if (p.nonOwnerAuthor !== undefined) yield* Cards.setNonOwnerAuthor(inserted.id, p.nonOwnerAuthor);
                if (p.keepSandboxed === true) yield* Cards.keepSandboxed(inserted.id);
                // Goals 4: the goal's follow-up child waits on its new card too (it runs last).
                if (parentId !== null) yield* syncGoalFollowUp(p.projectId, parentId);
                return inserted;
              }),
              ),
            ),
            withDb,
            Effect.orDie,
          );
          if (needsRebalance(rank)) yield* placeCard(card, column, 0).pipe(withDb);
          if (p.holdFromDispatch !== undefined) {
            engine.holdFromDispatch(card.id);
            p.holdFromDispatch(card.id);
          }
          if (p.actor !== undefined) {
            yield* CardActivity.addAfter(card.id, actorActivityLine(CardActivity.createdLine(column), p.actor), p.actor).pipe(withDb);
          }
          return card.id;
        }),
      ).pipe(
        Effect.tap(() => engine.changed(p.projectId)),
        // C1: a card entering Todo may start by itself.
        Effect.tap(() =>
          p.column === "todo" && p.kind !== "goal" && p.holdFromDispatch === undefined ? engine.requestDispatch() : Effect.void,
        ),
        Effect.flatMap((id) => cardView(id).pipe(Effect.orDie)),
      );

    const update: BoardServiceShape["update"] = (p) =>
      Effect.gen(function* () {
        const first = yield* getCard(p.cardId);
        let dependsOnChanged = false;
        yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(p.cardId);
            const title = p.title === undefined ? undefined : yield* validTitle(p.title);
            const description = p.description === undefined ? undefined : yield* validDescription(p.description);
            // The thread's agent and model are fixed for its life.
            if (card.threadId !== null) {
              if (p.agent !== undefined && p.agent !== card.agent) {
                return yield* Effect.fail(new CardLocked({ field: "agent" }));
              }
              if (p.model !== undefined && p.model !== card.model) {
                return yield* Effect.fail(new CardLocked({ field: "model" }));
              }
            }
            // The account is fixed once the card has a thread; a live run (its thread not made
            // yet) holds it too, so the run starts on the account it was requested with.
            const accountChanges = p.accountId !== undefined && p.accountId !== card.accountId;
            if (accountChanges && (card.threadId !== null || engine.liveRunOf(card.id) !== undefined)) {
              return yield* Effect.fail(new AccountInvalid({ reason: "in-use" }));
            }
            const nextAgent = p.agent ?? card.agent;
            // A new account, or a new agent under the kept one: the pair is checked again. A new
            // agent with no account named moves to that agent's default (the kept account is of
            // the other kind: Claude → Codex).
            const accountId =
              accountChanges || nextAgent !== card.agent
                ? yield* cardAccount(nextAgent, p.accountId ?? (nextAgent === card.agent ? card.accountId : undefined))
                : undefined;
            // The same list again (order aside) changes nothing: no write, no dispatch (as agent-tools).
            const dependsOn = p.dependsOn !== undefined && !sameIds(p.dependsOn, card.dependsOn) ? p.dependsOn : undefined;
            if (dependsOn !== undefined) {
              const cards = yield* Cards.listByProject(card.projectId).pipe(withDb);
              const refusal = checkDependsOn({ cardId: card.id, ids: dependsOn, cards });
              if (refusal !== null) return yield* Effect.fail(new DependencyInvalid({ message: refusal }));
            }
            // One transaction: the dispatcher never reads the new dependencies or non-owner author
            // without the edit they came with (even after a crash).
            yield* SqlClient.SqlClient.pipe(
              Effect.flatMap((sql) =>
                sql.withTransaction(
                  Effect.gen(function* () {
                    if (dependsOn !== undefined) yield* Cards.setDependsOn(card.id, dependsOn);
                    if (p.nonOwnerAuthor !== undefined && (p.title !== undefined || p.description !== undefined)) {
                      yield* Cards.setNonOwnerAuthor(card.id, p.nonOwnerAuthor);
                    }
                    if (p.keepSandboxed === true) yield* Cards.keepSandboxed(card.id);
                    yield* Cards.update(card.id, {
                      ...(title === undefined ? {} : { title }),
                      ...(description === undefined ? {} : { description }),
                      ...(p.agent === undefined ? {} : { agent: p.agent }),
                      ...(p.model === undefined ? {} : { model: p.model }),
                      ...(p.permissionMode === undefined ? {} : { permissionMode: p.permissionMode }),
                      ...(accountId === undefined ? {} : { accountId }),
                    });
                  }),
                ),
              ),
              withDb,
              Effect.orDie,
            );
            dependsOnChanged = dependsOn !== undefined;
            if (p.permissionMode !== undefined && card.threadId !== null) {
              yield* chat.setPermissionMode(card.threadId, p.permissionMode).pipe(Effect.catch(() => Effect.void));
            }
            if (p.actor !== undefined) {
              yield* CardActivity.addAfter(card.id, actorActivityLine(CardActivity.EDITED_LINE, p.actor), p.actor).pipe(withDb);
            }
          }),
        );
        yield* engine.changed(first.projectId);
        // C1: fewer dependencies may let the card start now.
        if (dependsOnChanged) yield* engine.requestDispatch();
        return yield* detail(p.cardId);
      });

    const remove: BoardServiceShape["remove"] = (cardId, actor) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            // A test that only waits (Test column) is the owner's intent, not work: it goes first.
            yield* engine.cancelWaitingTest(cardId);
            const live = engine.liveRunOf(cardId);
            if (live !== undefined) {
              return yield* Effect.fail(
                new CardBusy({
                  reason:
                    live.phase === "running" || live.phase === "suite" ? "running" : live.phase === "queued" ? "queued" : "starting",
                }),
              );
            }
            // The thread and the worktree survive (their card link becomes NULL); the card's kept
            // test reports go with it (review I4b).
            const testRuns = yield* CardRuns.testRunIds(cardId).pipe(withDb);
            // Metrics 1: a finished card's numbers outlive it (`card_metrics`, append-only); read
            // while its review runs still link their threads (their usage).
            yield* CardMetrics.recordBeforeDelete(cardId, card.projectId).pipe(withDb);
            // Before the row goes: its review-thread links (`card_runs`) go with it.
            yield* engine.hideCardThreads(cardId);
            yield* Cards.remove(cardId).pipe(withDb);
            yield* engine.dropReports(testRuns);
            engine.setMissing(cardId, null);
            if (actor !== undefined) {
              yield* RemoteActivity.addAfter({
                projectId: card.projectId,
                cardId,
                subject: card.title,
                line: RemoteActivity.DELETED_LINE,
                actor,
              }).pipe(withDb);
            }
          }),
        );
        yield* engine.changed(first.projectId);
        // C1: the card left every dependency list: a card waiting on it may start now.
        yield* engine.requestDispatch();
      });

    const setDependsOn: BoardServiceShape["setDependsOn"] = (cardId, ids) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            const cards = yield* Cards.listByProject(card.projectId).pipe(withDb);
            const refusal = checkDependsOn({ cardId, ids, cards });
            if (refusal !== null) return yield* Effect.fail(new DependencyInvalid({ message: refusal }));
            yield* Cards.setDependsOn(cardId, ids).pipe(withDb);
          }),
        );
        yield* engine.changed(first.projectId);
        // C1: fewer dependencies may let the card start now.
        yield* engine.requestDispatch();
      });

    const setProgress: BoardServiceShape["setProgress"] = (cardId, text) =>
      Effect.gen(function* () {
        const card = yield* getCard(cardId);
        yield* Cards.setProgress(cardId, text).pipe(withDb);
        yield* engine.changed(card.projectId);
      });

    const setFields: BoardServiceShape["setFields"] = (p) =>
      Effect.gen(function* () {
        const first = yield* getCard(p.cardId);
        const changedAny = yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(p.cardId);
            let changedAny = false;
            if (p.priority !== undefined && p.priority !== card.priority) {
              yield* Cards.setPriority(card.id, p.priority).pipe(withDb);
              yield* CardActivity.add(card.id, priorityLine(p.priority, p.by)).pipe(withDb);
              changedAny = true;
            }
            if (p.type !== undefined && p.type !== card.cardType) {
              yield* Cards.setCardType(card.id, p.type).pipe(withDb);
              yield* CardActivity.add(card.id, typeLine(p.type, p.by)).pipe(withDb);
              changedAny = true;
            }
            return changedAny;
          }),
        );
        if (changedAny) {
          yield* engine.changed(first.projectId);
          // A higher priority may make a To do card the next to start.
          if (first.column === "todo") yield* engine.requestDispatch();
        }
        return yield* cardView(p.cardId);
      });

    const addImage: BoardServiceShape["addImage"] = (cardId, attachmentId, actor, nonOwnerAuthor) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            yield* getCard(cardId);
            const images = yield* Cards.images(cardId).pipe(withDb);
            if (images.some((i) => i.id === attachmentId)) return;
            if (images.length >= CARD_IMAGES_MAX) {
              return yield* Effect.fail(new CardInvalid({ reason: "too-many-images" }));
            }
            // Any file may be uploaded now; a card's images are images only (the drawer shows
            // them as thumbnails, and only an image is granted as one).
            const uploaded = yield* Attachments.get(attachmentId).pipe(withDb);
            if (Option.isSome(uploaded) && uploaded.value.kind !== "image") {
              return yield* Effect.fail(new AttachmentRejected({ reason: "unsupported-type", attachmentId, kind: uploaded.value.kind }));
            }
            if (yield* Cards.addImage(cardId, attachmentId).pipe(withDb)) {
              if (nonOwnerAuthor !== undefined) yield* Cards.setNonOwnerAuthor(cardId, nonOwnerAuthor).pipe(withDb);
              if (actor !== undefined) {
                yield* CardActivity.addAfter(cardId, actorActivityLine(CardActivity.IMAGE_ADDED_LINE, actor), actor).pipe(withDb);
              }
              return;
            }
            const row = yield* Attachments.get(attachmentId).pipe(withDb);
            const reason = Option.isSome(row) && row.value.threadId !== null ? "already-sent" : "unknown";
            return yield* Effect.fail(new AttachmentRejected({ reason, attachmentId, kind: null }));
          }),
        );
        yield* engine.changed(first.projectId);
        return yield* detail(cardId);
      });

    const removeImage: BoardServiceShape["removeImage"] = (cardId, attachmentId, actor) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            yield* getCard(cardId);
            if (yield* Cards.removeImage(cardId, attachmentId).pipe(withDb)) {
              if (actor !== undefined) {
                yield* CardActivity.addAfter(cardId, actorActivityLine(CardActivity.IMAGE_REMOVED_LINE, actor), actor).pipe(withDb);
              }
              return;
            }
            const linked = (yield* Cards.images(cardId).pipe(withDb)).some((i) => i.id === attachmentId);
            return yield* Effect.fail(
              new AttachmentRejected({ reason: linked ? "already-sent" : "unknown", attachmentId, kind: null }),
            );
          }),
        );
        yield* engine.changed(first.projectId);
        return yield* detail(cardId);
      });

    /** The project root for the board's git commands, refused `unsafe-repo` when R9-8's check fails. */
    const projectRoot = (projectId: string) =>
      Projects.get(projectId).pipe(
        withDb,
        Effect.flatMap((p) =>
          Option.isNone(p)
            ? Effect.fail(new WorktreeError({ reason: "not-git" }))
            : requireProjectGitDir(p.value.path).pipe(Effect.as(p.value.path)),
        ),
      );

    const logWorktreeFailure = (e: WorktreeError) => log(`worktree failed:${e.reason}`);

    /** A card's worktree is never removed while its agent runs (a run, or the owner's turn). */
    const busy = (card: CardRow) =>
      engine.liveRunOf(card.id) !== undefined || (card.threadId !== null && hub.status(card.threadId) !== "idle");
    /** `busy`, where a waiting test intent (nothing runs yet) does not count. */
    const busyBeyondWaitingTest = (card: CardRow) =>
      (engine.liveRunOf(card.id) !== undefined && engine.waitingTestOf(card.id) === undefined) ||
      // A suite whose run was ended (moved out, stopped) until its process tree is dead (review I4a).
      engine.suiteRunningOf(card.id) ||
      (card.threadId !== null && hub.status(card.threadId) !== "idle");

    /** A terminal of `threadId` is open (in the worktree): a removal would leave a stale folder. */
    const terminalOpen = (threadId: string | null) =>
      threadId === null
        ? Effect.succeed(false)
        : Effect.map(terminals.list, (open) => open.some((t) => t.threadId === threadId));

    /** A thread's turn in flight (the owner chatting in a deleted card's thread). */
    const threadBusy = (threadId: string | null) => threadId !== null && hub.status(threadId) !== "idle";

    /**
     * The git half of a removal, outside the card lock (M11) and outside the project's git lock:
     * a long removal never holds up other cards, turn ends, promotions or starts. The row is
     * `removing` already (written under the card lock); this writes where it ends:
     * - removed: `removed`;
     * - refused (dirty, locked), or any error BEFORE `git worktree remove` ran (a check,
     *   `unsupported`, a relink): git deleted nothing, so back to the state it had;
     * - an error once the delete ran (a timeout part-way, a crash of git): `removal-failed`,
     *   NEVER `active` again, so no run or terminal starts in a half-deleted tree;
     * - interrupted (the app quitting): left `removing`; the next boot reconciles it.
     */
    const finishRemoval = (
      w: WorktreeRow,
      root: string,
      previous: Worktrees.WorktreeRowState,
      p: { readonly force: boolean; readonly deleteBranch: boolean },
    ) =>
      // No project git lock is held for the delete itself (it can take minutes): the git layer
      // serializes only its short steps per repository, and the row is `removing`, so neither a
      // start nor a Recreate of this card touches the path meanwhile. Other cards' starts in the
      // project go on.
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          let deleting = false;
          const exit = yield* Effect.exit(
            restore(
              removeWorktree(root, w.path, w.branch, {
                ...p,
                ...(opts.removeTimeoutMs === undefined ? {} : { timeoutMs: opts.removeTimeoutMs }),
                ...(removeHoldMs === undefined ? {} : { holdMs: removeHoldMs }),
                onDeleting: () => {
                  deleting = true;
                },
              }),
            ),
          );
          if (Exit.isSuccess(exit)) {
            const removed = exit.value;
            if (removed.removed) {
              yield* Worktrees.setState(w.id, "removing", "removed").pipe(withDb);
              if (w.cardId !== null) engine.setMissing(w.cardId, null);
              yield* log("worktree removed");
            } else {
              yield* Worktrees.setState(w.id, "removing", previous).pipe(withDb);
            }
            return removed;
          }
          if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause);
          const error = Cause.findErrorOption(exit.cause);
          // git no longer lists it and nothing is left on disk: it is simply gone (an orphan
          // whose folder vanished); its branch still goes when asked, by the same `-d` rule.
          const gone =
            Option.isSome(error) && error.value.reason === "worktree-missing" && !(yield* pathExists(w.path));
          if (gone) {
            yield* Worktrees.setState(w.id, "removing", "removed").pipe(withDb);
            if (w.cardId !== null) engine.setMissing(w.cardId, null);
            yield* log("worktree removed (already gone)");
            const kept = p.deleteBranch
              ? yield* deleteCardBranch(root, w.branch).pipe(Effect.catch(() => Effect.succeed("error" as const)))
              : ("not-requested" as const);
            const result: RemoveWorktreeResult = {
              removed: true,
              refused: null,
              branchDeleted: kept === null,
              branchKept: kept,
            };
            return result;
          }
          if (!deleting) {
            // Refused before git deleted anything (a check, `unsupported`, a relink): the tree is
            // intact, so the row goes back to what it was and the typed error surfaces.
            yield* Worktrees.setState(w.id, "removing", previous).pipe(withDb);
            yield* log("worktree removal refused before deleting");
            return yield* Effect.failCause(exit.cause);
          }
          yield* Worktrees.setState(w.id, "removing", "removal-failed").pipe(withDb);
          if (w.cardId !== null) engine.setMissing(w.cardId, null);
          yield* log("worktree removal failed part-way");
          return yield* Effect.failCause(exit.cause);
        }),
      );

    const removeWorktree_: BoardServiceShape["removeWorktree"] = ({ cardId, force, deleteBranch }) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        const prepared = yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            const worktree = yield* Worktrees.byCard(cardId).pipe(withDb);
            if (Option.isNone(worktree)) return yield* Effect.fail(new WorktreeError({ reason: "worktree-missing" }));
            const w = worktree.value;
            // A removal already running: typed, so the owner is told to wait for it.
            if (w.state === "removing") return yield* Effect.fail(new WorktreeError({ reason: "removing" }));
            // A retry of a removal that stopped part-way is allowed from any column.
            const retry = w.state === "removal-failed";
            if (card.column !== "done" && !retry) return yield* Effect.fail(new WorktreeError({ reason: "not-in-done" }));
            if (busyBeyondWaitingTest(card)) return yield* Effect.fail(new WorktreeError({ reason: "running" }));
            // A shell in the folder would survive the removal and could recreate files there,
            // leaving a stale folder that blocks every later re-attach.
            if (yield* terminalOpen(card.threadId)) {
              return yield* Effect.fail(new WorktreeError({ reason: "terminal-open" }));
            }
            if (w.state !== "active" && !retry) {
              return yield* Effect.fail(new WorktreeError({ reason: "worktree-missing" }));
            }
            const root = yield* projectRoot(card.projectId);
            // Marked `removing` BEFORE git runs: an owner turn racing the removal (SendMessage
            // takes no board lock) then fails "Worktree folder is missing" instead of starting
            // in a folder being deleted.
            if (!(yield* Worktrees.setState(w.id, w.state, "removing").pipe(withDb))) {
              return yield* Effect.fail(new WorktreeError({ reason: "worktree-missing" }));
            }
            // Re-checked after the mark, right before git: a turn or a terminal that started in
            // the gap rolls the mark back. From here on both are refused.
            const terminalNow = yield* terminalOpen(card.threadId);
            if (busyBeyondWaitingTest(card) || terminalNow) {
              yield* Worktrees.setState(w.id, "removing", w.state).pipe(withDb);
              return yield* Effect.fail(new WorktreeError({ reason: terminalNow ? "terminal-open" : "running" }));
            }
            return { w, root, previous: w.state };
          }),
        ).pipe(Effect.tapError((e) => (e._tag === "WorktreeError" ? logWorktreeFailure(e) : Effect.void)));
        yield* engine.changed(first.projectId);
        const result = yield* finishRemoval(prepared.w, prepared.root, prepared.previous, { force, deleteBranch }).pipe(
          Effect.tapError(logWorktreeFailure),
          Effect.ensuring(engine.changed(first.projectId)),
        );
        // A waiting test of the card would test a tree that is gone: cancelled once the removal
        // really happened. A refused or failed removal leaves it waiting (the tree is still
        // there, back in its previous state); while git removes, it only waits (nothing runs).
        if (result.removed) {
          const cancelled = yield* engine.withProject(first.projectId, engine.cancelWaitingTest(cardId));
          if (cancelled) yield* engine.changed(first.projectId);
        }
        // A test that waited while the tree was `removing` (ruling K-R5) may go now.
        yield* engine.promoteQueued;
        return result;
      });

    /**
     * Recreate: brings the card's worktree back on its own branch. Validated under the card
     * lock; the git steps take the git lock only (M11).
     * - `removal-failed` (a half-deleted tree): the deleted tracked files are restored in place
     *   (never overwriting a file still there); a tree git no longer lists is re-attached;
     * - folder gone (or a create that never finished): re-attached to its own branch;
     * - a `stale` row whose branch and folder never came to be: dropped, so the next start
     *   makes the worktree afresh under the same slug.
     */
    const recreateWorktree: BoardServiceShape["recreateWorktree"] = (cardId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        const prepared = yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            // A waiting test keeps waiting: recreating brings back the tree it will test.
            if (busyBeyondWaitingTest(card)) return yield* Effect.fail(new WorktreeError({ reason: "running" }));
            const worktree = yield* Worktrees.byCard(cardId).pipe(withDb);
            if (Option.isNone(worktree)) return yield* Effect.fail(new WorktreeError({ reason: "worktree-missing" }));
            if (worktree.value.state === "removing") return yield* Effect.fail(new WorktreeError({ reason: "removing" }));
            if (worktree.value.state === "creating") return yield* Effect.fail(new WorktreeError({ reason: "running" }));
            if (worktree.value.state === "removal-failed" && (yield* terminalOpen(card.threadId))) {
              return yield* Effect.fail(new WorktreeError({ reason: "terminal-open" }));
            }
            return { w: worktree.value, root: yield* projectRoot(card.projectId) };
          }),
        );
        const { w, root } = prepared;
        yield* recreateSteps(w, root, cardId).pipe(
          Effect.tapError(logWorktreeFailure),
          Effect.ensuring(engine.changed(first.projectId)),
        );
        return yield* detail(cardId);
      });

    /**
     * Recreate's git half, shared by a card (`cardId`) and a worktree chat (`null`: no card's
     * missing-state to keep, and a `stale` row is never dropped, since a bound chat row always
     * reached `active` and dropping it would leave its thread without a worktree).
     */
    const recreateSteps = (w: WorktreeRow, root: string, cardId: string | null) =>
      Effect.gen(function* () {
        const setMissing = (state: Parameters<typeof engine.setMissing>[1]) => {
          if (cardId !== null) engine.setMissing(cardId, state);
        };
        if (w.state === "removal-failed") {
          const restored = yield* engine.withGit(w.projectId, restoreWorktree(root, w.path, w.branch));
          if (restored === "restored") {
            yield* Worktrees.setState(w.id, "removal-failed", "active").pipe(withDb);
            setMissing(null);
            yield* log("worktree restored");
            return;
          }
          // Not a tree any more: re-attach it like a removed one.
          yield* Worktrees.setState(w.id, "removal-failed", "removed").pipe(withDb);
        }
        const status = yield* worktreeStatus(root, w.path, w.branch);
        if (status === "branch-missing") {
          if (cardId !== null && w.state === "stale" && !(yield* pathExists(w.path))) {
            yield* Worktrees.deleteCreating(w.id).pipe(withDb);
            setMissing(null);
            return;
          }
          setMissing("branch-missing");
          return yield* Effect.fail(new WorktreeError({ reason: "branch-missing" }));
        }
        if (status === "locked-initializing") {
          // git's own lock from a killed add: only the owner may unlock or prune it.
          setMissing("missing");
          return yield* Effect.fail(new WorktreeError({ reason: "git-error" }));
        }
        if (status === "missing") {
          setMissing("missing");
          // `stale-folder` when something sits at the path: the owner moves it, then retries.
          const current = Option.getOrElse(yield* Worktrees.get(w.id).pipe(withDb), () => w);
          yield* engine.reattachWorktree(root, current);
        } else if (w.state !== "active") {
          yield* Worktrees.markActive(w.id).pipe(withDb);
        }
        setMissing(null);
      });

    const listOrphans: BoardServiceShape["listOrphans"] = (projectId) =>
      Effect.gen(function* () {
        yield* requireProject(projectId);
        const project = yield* Projects.get(projectId).pipe(withDb);
        // A repository of only this project is on no board of its own: its orphans are listed here.
        const repos = Option.isNone(project) ? [] : (project.value.repos ?? []).slice(1);
        const rows = [...(yield* Worktrees.listOrphans(projectId).pipe(withDb))];
        for (const r of repos) if (yield* Projects.isRepoOnly(r.id).pipe(withDb)) rows.push(...(yield* Worktrees.listOrphans(r.id).pipe(withDb)));
        const out: OrphanWorktree[] = [];
        for (const w of rows) {
          if (w.state === "creating") continue;
          const state: OrphanWorktree["state"] =
            w.state === "removal-failed" || w.state === "removing"
              ? w.state
              : w.state === "stale" || !(yield* pathExists(w.path))
                ? "missing"
                : "active";
          out.push({ id: w.id, branch: w.branch, path: w.path, threadId: w.threadId, state, createdAt: w.createdAt });
        }
        return out;
      });

    /**
     * `RemoveWorktree` for a row with no card (a deleted card's worktree, or a worktree chat's):
     * the same guards (no turn of its thread in flight, no terminal open there, no removal
     * running), the same `removing` mark and the same git step. `accepts` is re-checked under
     * the project lock; a row it refuses is `notFound`.
     */
    const removeCardless = (
      worktreeId: string,
      accepts: (w: WorktreeRow) => boolean,
      notFound: NotFound,
      p: { readonly force: boolean; readonly deleteBranch: boolean },
    ) =>
      Effect.gen(function* () {
        const { force, deleteBranch } = p;
        const found = yield* Worktrees.get(worktreeId).pipe(withDb);
        if (Option.isNone(found) || found.value.cardId !== null || !accepts(found.value)) {
          return yield* Effect.fail(notFound);
        }
        const projectId = found.value.projectId;
        const prepared = yield* engine.withProject(
          projectId,
          Effect.gen(function* () {
            const again = yield* Worktrees.get(worktreeId).pipe(withDb);
            if (Option.isNone(again) || again.value.cardId !== null || !accepts(again.value)) {
              return yield* Effect.fail(notFound);
            }
            const w = again.value;
            if (w.state === "removing") return yield* Effect.fail(new WorktreeError({ reason: "removing" }));
            if (w.state === "removed" || w.state === "creating") {
              return yield* Effect.fail(new WorktreeError({ reason: "worktree-missing" }));
            }
            const threadId = w.threadId ?? w.repoThreadId;
            if (threadBusy(threadId)) return yield* Effect.fail(new WorktreeError({ reason: "running" }));
            if (yield* terminalOpen(threadId)) return yield* Effect.fail(new WorktreeError({ reason: "terminal-open" }));
            const root = yield* projectRoot(projectId);
            if (!(yield* Worktrees.setState(w.id, w.state, "removing").pipe(withDb))) {
              return yield* Effect.fail(new WorktreeError({ reason: "worktree-missing" }));
            }
            const terminalNow = yield* terminalOpen(threadId);
            if (threadBusy(threadId) || terminalNow) {
              yield* Worktrees.setState(w.id, "removing", w.state).pipe(withDb);
              return yield* Effect.fail(new WorktreeError({ reason: terminalNow ? "terminal-open" : "running" }));
            }
            return { w, root, previous: w.state };
          }),
        );
        return yield* finishRemoval(prepared.w, prepared.root, prepared.previous, { force, deleteBranch }).pipe(
          Effect.tapError(logWorktreeFailure),
        );
      });

    /**
     * Orphans only (ruling 11.6.20): a card row whose card was deleted, or a chat row no thread
     * holds. A live chat's worktree is removed from its chat header (`removeForThread`).
     */
    const isOrphan = (w: WorktreeRow) =>
      (w.origin === "card" && w.cardId === null) || (w.origin === "chat" && w.threadId === null && w.repoThreadId === null);

    const removeOrphan: BoardServiceShape["removeOrphan"] = ({ worktreeId, force, deleteBranch }) =>
      removeCardless(worktreeId, isOrphan, new NotFound({ what: "worktree", id: worktreeId }), { force, deleteBranch });

    /** The thread's own worktree row when it is a worktree chat's; `notFound` otherwise. */
    const chatWorktreeOf = (threadId: string) =>
      Effect.gen(function* () {
        const notFound = new NotFound({ what: "worktree", id: threadId });
        const row = yield* Worktrees.byThread(threadId).pipe(withDb);
        if (Option.isNone(row) || row.value.origin !== "chat" || row.value.cardId !== null) {
          return yield* Effect.fail(notFound);
        }
        return { w: row.value, notFound };
      });

    const removeForThread: BoardServiceShape["removeForThread"] = ({ threadId, force, deleteBranch }) =>
      Effect.gen(function* () {
        const { w, notFound } = yield* chatWorktreeOf(threadId);
        // Its other repositories' first; one that holds work nobody committed keeps them all.
        const others = (yield* Worktrees.reposOfThread(threadId).pipe(withDb)).filter((r) => r.state !== "removed");
        if (!force && others.length > 0) {
          for (const r of [w, ...others]) {
            const dirty = yield* uncommittedPaths(r.path).pipe(Effect.orElseSucceed(() => []));
            if (dirty.length > 0) return { removed: false, refused: "dirty", branchDeleted: false, branchKept: null };
          }
        }
        for (const r of others) {
          const gone = yield* removeCardless(r.id, (row) => row.repoThreadId === threadId, notFound, { force, deleteBranch });
          if (!gone.removed) return gone;
        }
        return yield* removeCardless(
          w.id,
          (row) => row.origin === "chat" && row.threadId === threadId,
          notFound,
          { force, deleteBranch },
        );
      });

    /**
     * Recreate for a worktree chat: validated under the project lock (no turn of the thread in
     * flight, no removal or create running, no terminal open on a half-deleted tree), then the
     * card Recreate's own git steps.
     */
    const recreateForThread: BoardServiceShape["recreateForThread"] = (threadId) =>
      Effect.gen(function* () {
        const first = yield* chatWorktreeOf(threadId);
        const prepared = yield* engine.withProject(
          first.w.projectId,
          Effect.gen(function* () {
            const again = yield* chatWorktreeOf(threadId);
            const w = again.w;
            if (threadBusy(threadId)) return yield* Effect.fail(new WorktreeError({ reason: "running" }));
            if (w.state === "removing") return yield* Effect.fail(new WorktreeError({ reason: "removing" }));
            if (w.state === "creating") return yield* Effect.fail(new WorktreeError({ reason: "running" }));
            if (w.state === "removal-failed" && (yield* terminalOpen(threadId))) {
              return yield* Effect.fail(new WorktreeError({ reason: "terminal-open" }));
            }
            return { w, root: yield* projectRoot(w.projectId) };
          }),
        );
        yield* recreateSteps(prepared.w, prepared.root, null).pipe(Effect.tapError(logWorktreeFailure));
        for (const r of yield* Worktrees.reposOfThread(threadId).pipe(withDb)) {
          if (r.state === "removing" || r.state === "creating") return yield* Effect.fail(new WorktreeError({ reason: r.state === "removing" ? "removing" : "running" }));
          yield* recreateSteps(r, yield* projectRoot(r.projectId), null).pipe(Effect.tapError(logWorktreeFailure));
        }
      });

    const registeredAgents = (): ReadonlyArray<AgentId> => registry.list().map((a) => a.id);
    const boardAgents: BoardServiceShape["boardAgents"] = (projectId) =>
      requireProject(projectId).pipe(Effect.andThen(readBoardAgents(projectId, registeredAgents()).pipe(withDb)));
    const boardRunConfigDir: BoardServiceShape["boardRunConfigDir"] = (projectId) =>
      Effect.gen(function* () {
        const { defaultAccountId } = yield* boardAgents(projectId);
        if (defaultAccountId == null) return null;
        const account = (yield* accounts.list()).find((a) => a.id === defaultAccountId);
        return account !== undefined && account.kind === "claude" ? account.configDir : null;
      });
    const setBoardAgents: BoardServiceShape["setBoardAgents"] = (p) =>
      Effect.gen(function* () {
        yield* requireProject(p.projectId);
        if (p.defaultAgent !== undefined && !registeredAgents().includes(p.defaultAgent)) {
          return yield* Effect.fail(new NotFound({ what: "agent", id: p.defaultAgent }));
        }
        // UI v3 P8a: only a live account may be the board's default.
        if (p.defaultAccountId !== undefined && p.defaultAccountId !== null && !(yield* accounts.list()).some((a) => a.id === p.defaultAccountId)) {
          return yield* Effect.fail(new NotFound({ what: "account", id: p.defaultAccountId }));
        }
        yield* writeBoardAgents(p.projectId, p).pipe(withDb);
        return yield* boardAgents(p.projectId);
      });

    const testSettings: BoardServiceShape["testSettings"] = (projectId) =>
      Effect.gen(function* () {
        yield* requireProject(projectId);
        const project = yield* Projects.get(projectId).pipe(withDb);
        const root = Option.isSome(project) ? project.value.path : "";
        const values = yield* readTestSettings(projectId).pipe(withDb);
        const folder = safeProjectFolder(values.projectFolder) ?? "";
        const dir = folder === "" ? root : join(root, folder);
        // Review 2026-12-14: the main batch runs only as a run of an enabled nightly task.
        const nightlyOn = yield* ScheduledStore.hasEnabledActionTask(projectId, "main-e2e").pipe(withDb);
        // AFT-563: the package.json e2e scripts (root and workspaces), offered as the project's e2e.
        const scripts = root === "" ? [] : yield* Effect.promise(() => discoverE2eScripts(root).catch(() => []));
        const detected = yield* detectConfig(dir);
        // AFT-599: with no E2E command and no config file, Test runs the project's e2e script:
        // shown as the command used while the E2E command is empty.
        const suiteScript = detected === null ? suiteScriptOf(values, scripts) : null;
        return {
          ...values,
          mainBatchOn: values.suiteUnsandboxed && nightlyOn,
          detected,
          defaultCommand: suiteScript !== null ? suiteScript.command : yield* defaultSuiteCommand(dir),
          ...(suiteScript === null ? {} : { suiteScript }),
          scripts,
          suggestedWorktreeSetup: yield* suggestedWorktreeSetup(root),
          suggestedWorktreeFiles: yield* suggestedWorktreeFiles(root),
          suggestedServices: yield* suggestedServices(root),
        };
      });

    const setTestSettings: BoardServiceShape["setTestSettings"] = (p) =>
      Effect.gen(function* () {
        yield* requireProject(p.projectId);
        const fields: ReadonlyArray<readonly [string, string | undefined]> = [
          [BOARD_E2E_COMMAND_KEY_PREFIX, p.e2eCommand],
          [BOARD_E2E_FOLDER_KEY_PREFIX, p.projectFolder],
          [BOARD_APP_START_COMMAND_KEY_PREFIX, p.appStartCommand],
          [BOARD_APP_URL_KEY_PREFIX, p.appUrl],
          [BOARD_TEST_TURN_KEY_PREFIX, p.testTurn],
          [BOARD_WORKTREE_SETUP_KEY_PREFIX, p.worktreeSetup],
          [BOARD_WORKTREE_FILES_KEY_PREFIX, p.worktreeFiles],
          [BOARD_SERVICES_KEY_PREFIX, p.services],
        ];
        const invalid = Effect.fail(new CardInvalid({ reason: "test-settings" }));
        for (const [, value] of fields) {
          if (value !== undefined && value.trim().length > TEST_SETTING_MAX) return yield* invalid;
        }
        // AFT-596: every declared path inside the project, every service line readable.
        if (worktreeEnvInvalid({ worktreeFiles: p.worktreeFiles, services: p.services }) !== null) return yield* invalid;
        // Review M8: checked together with what is stored. Both app fields or neither, an http(s)
        // URL, and a project folder inside the worktree.
        const stored = yield* readTestSettings(p.projectId).pipe(withDb);
        const appCommand = (p.appStartCommand ?? stored.appStartCommand).trim();
        const appUrl = (p.appUrl ?? stored.appUrl).trim();
        if ((appCommand === "") !== (appUrl === "")) return yield* invalid;
        if (appUrl !== "" && !isHttpUrl(appUrl)) return yield* invalid;
        if (p.projectFolder !== undefined && safeProjectFolder(p.projectFolder) === null) return yield* invalid;
        const timeout = p.timeoutMin;
        if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < TEST_TIMEOUT_MIN_MIN || timeout > TEST_TIMEOUT_MIN_MAX)) {
          return yield* Effect.fail(new CardInvalid({ reason: "test-settings" }));
        }
        // Checked with the others, before anything is written (review 2026-12-13: no half-applied update).
        const release = p.quarantineReleaseAfter;
        if (
          release !== undefined &&
          (!Number.isInteger(release) || release < QUARANTINE_RELEASE_AFTER_MIN || release > QUARANTINE_RELEASE_AFTER_MAX)
        ) {
          return yield* Effect.fail(new CardInvalid({ reason: "test-settings" }));
        }
        const flakyRepeat = p.flakyRepeat;
        if (flakyRepeat !== undefined && (!Number.isInteger(flakyRepeat) || flakyRepeat < FLAKY_REPEAT_MIN || flakyRepeat > FLAKY_REPEAT_MAX)) {
          return yield* Effect.fail(new CardInvalid({ reason: "test-settings" }));
        }
        const batchHours = p.mainBatchHours;
        if (
          batchHours !== undefined &&
          (!Number.isInteger(batchHours) || batchHours < MAIN_BATCH_HOURS_MIN || batchHours > MAIN_BATCH_HOURS_MAX)
        ) {
          return yield* Effect.fail(new CardInvalid({ reason: "test-settings" }));
        }
        for (const [prefix, value] of fields) {
          if (value !== undefined) yield* Settings.set(projectKey(prefix, p.projectId), value.trim()).pipe(withDb);
        }
        if (timeout !== undefined) yield* Settings.set(BOARD_TEST_TIMEOUT_KEY, String(timeout)).pipe(withDb);
        if (release !== undefined)
          yield* Settings.set(projectKey(BOARD_QUARANTINE_RELEASE_KEY_PREFIX, p.projectId), String(release)).pipe(withDb);
        if (flakyRepeat !== undefined)
          yield* Settings.set(projectKey(BOARD_FLAKY_REPEAT_KEY_PREFIX, p.projectId), String(flakyRepeat)).pipe(withDb);
        if (batchHours !== undefined)
          yield* Settings.set(projectKey(BOARD_MAIN_BATCH_HOURS_KEY_PREFIX, p.projectId), String(batchHours)).pipe(withDb);
        if (p.requireE2e !== undefined)
          yield* Settings.set(projectKey(BOARD_REQUIRE_E2E_KEY_PREFIX, p.projectId), suiteUnsandboxedValue(p.requireE2e)).pipe(withDb);
        if (p.unitTestsStandIn !== undefined)
          yield* Settings.set(projectKey(BOARD_UNIT_TESTS_STAND_IN_KEY_PREFIX, p.projectId), suiteUnsandboxedValue(p.unitTestsStandIn)).pipe(
            withDb,
          );
        if (p.e2eScriptAsked !== undefined)
          yield* Settings.set(projectKey(BOARD_E2E_SCRIPT_ASKED_KEY_PREFIX, p.projectId), suiteUnsandboxedValue(p.e2eScriptAsked)).pipe(
            withDb,
          );
        if (p.suiteUnsandboxed !== undefined) {
          yield* Settings.set(
            projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, p.projectId),
            suiteUnsandboxedValue(p.suiteUnsandboxed),
          ).pipe(withDb);
        }
        // Follow-ups B: a queued test run waits on the App URL the settings now name (or none).
        if (appCommand !== stored.appStartCommand.trim() || appUrl !== stored.appUrl.trim()) {
          yield* engine.testAppChanged(p.projectId, appCommand !== "" && appUrl !== "" ? { url: appUrl } : null);
        }
        return yield* testSettings(p.projectId);
      });

    const followRootAccount: BoardServiceShape["followRootAccount"] = (rootThreadId, accountId) =>
      Effect.gen(function* () {
        const moved = yield* Cards.followRootAccount(rootThreadId, accountId).pipe(withDb);
        for (const card of moved) engine.followCardAccount(card.id, accountId);
        // Every chat of those cards follows now (also one a cut-short earlier move left behind).
        yield* moveStrayChats(yield* Cards.strayChatsOfRoot(rootThreadId).pipe(withDb));
        if (moved.length === 0) return;
        for (const projectId of new Set(moved.map((c) => c.projectId))) yield* engine.changed(projectId);
        // A queued run that waited on the old account's limit may start now.
        yield* engine.requestDispatch();
      });

    /**
     * Moves each chat to its card's account now. A chat mid-turn is skipped here: it moves as its
     * turn ends, and in any case before its next turn starts (`ChatService`'s card-account rule).
     */
    const moveStrayChats = (chats: ReadonlyArray<Cards.StrayCardChat>) =>
      Effect.forEach(
        chats,
        (c) =>
          chat.moveCardThreadAccount(c.threadId, c.accountId).pipe(
            Effect.asVoid,
            Effect.catchTags({
              ThreadBusy: () => log(`card ${c.cardId} chat ${c.threadId} mid-turn: moves to the card's account when the turn ends`),
              NotFound: () => Effect.void,
              AccountNotFound: () => log(`card ${c.cardId} chat ${c.threadId} not moved: the account is gone`),
              AccountInvalid: () => log(`card ${c.cardId} chat ${c.threadId} not moved: the account cannot be used`),
            }),
          ),
        { discard: true },
      );

    const setChatAccount: BoardServiceShape["setChatAccount"] = (threadId, accountId) =>
      Effect.gen(function* () {
        const card = yield* Cards.cardOfChat(threadId).pipe(withDb);
        if (Option.isNone(card)) {
          const thread = yield* chat.setAccount(threadId, accountId);
          yield* followRootAccount(threadId, thread.accountId);
          return thread;
        }
        // The chat picked moves first (checked like any move: the account, and an idle chat), so a
        // refusal changes nothing; then its card, then the card's other chats.
        const thread = yield* chat.moveCardThreadAccount(threadId, accountId);
        const changed = yield* engine.withProject(card.value.projectId, Cards.setAccount(card.value.cardId, thread.accountId).pipe(withDb));
        engine.followCardAccount(card.value.cardId, thread.accountId);
        yield* moveStrayChats(yield* Cards.strayChatsOfCard(card.value.cardId).pipe(withDb));
        // The cards this card chat made (board tools) follow it, as a root chat's cards do.
        yield* followRootAccount(threadId, thread.accountId);
        if (!changed) return thread;
        yield* engine.changed(card.value.projectId);
        yield* engine.requestDispatch();
        return thread;
      });

    return BoardService.of({
      hasBoard: () => true,
      withCardStates,
      snapshot,
      noticeSnapshot,
      watch,
      cardView,
      detail,
      create,
      update,
      remove,
      followRootAccount,
      setChatAccount,
      interruptTurn: engine.interruptWithStopIntent,
      setDependsOn,
      setProgress,
      setFields,
      addImage,
      removeImage,
      removeWorktree: removeWorktree_,
      recreateWorktree,
      listOrphans,
      removeOrphan,
      removeForThread,
      recreateForThread,
      testSettings,
      setTestSettings,
      boardAgents,
      boardRunConfigDir,
      setBoardAgents,
      stats: () => ({ watchers, snapshot: snapshotTiming.timing() }),
    });
  }),
  );
