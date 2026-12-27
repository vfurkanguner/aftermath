import {
  type Actor,
  actorActivityLine,
  BoardDuplicateRefused,
  isGeneralProject,
  ProjectRemoveRefused,
  BoardRpcs,
  DryRunBusy,
  type CardCommentAuthor,
  CardInvalid,
  CardNotFound,
  MERGE_AUTO_KEY_PREFIX,
  MERGE_CHECKS_KEY_PREFIX,
  MERGE_PAUSED_KEY_PREFIX,
  MergeRefused,
  PROJECT_PROFILE_KEY_PREFIX,
  NotFound,
  ProjectKeyRefused,
  OwnerOnlySetting,
  touchesOwnerOnlyTestSettings,
  HARNESS_DENY_RULES,
} from "@aftermath/contracts";
import * as Cards from "../db/cards.js";
import * as CardKeys from "../db/card-keys.js";
import { boardMetrics } from "../db/card-metrics.js";
import { listReports } from "../db/board-reports.js";
import { actionTask } from "../scheduled/store.js";
import { taskWords } from "../scheduled/scheduler.js";
import * as Settings from "../db/settings.js";
import { projectKey } from "../kanban/e2e-config.js";
import { cleanProfile } from "../kanban/project-profile.js";
import { projectProfileState } from "../kanban/project-profile-store.js";
import { cleanMergeChecks, parseMergeAuto, parseMergeChecks, parseMergePaused } from "../kanban/merge-queue.js";
import { saveMergeSettings } from "../kanban/merge-settings.js";
import { readBoardRules, writeBoardRules } from "../kanban/rules.js";
import { applyBoardSetupInvalid, detectBoardSetup, makeBoardSetupScans } from "../kanban/board-setup.js";
import { Effect, Option, Stream } from "effect";
import { basename, isAbsolute } from "node:path";
import { gitRoot } from "../chat/git.js";
import { createWorktree, removeWorktree, repoFacts } from "../git/worktree.js";
import { dryRunBoardSetup } from "../kanban/board-dry-run.js";
import { duplicateBoard } from "../kanban/board-duplicate.js";
import { BOARD_SHARED_KEY_PREFIX, parseJoined } from "../kanban/board-sharing.js";
import { removeProject } from "../kanban/remove-project.js";
import { readTestSettings } from "../kanban/e2e-config.js";
import { SqlClient } from "effect/sql";
import * as AllowedPaths from "../db/allowed-paths.js";
import * as CardActivity from "../db/card-activity.js";
import * as Projects from "../db/projects.js";
import { DEFAULT_PRESETS, readPresets, writePresets } from "../kanban/presets.js";
import { readAgentEnvAllow, writeAgentEnvAllow } from "../kanban/agent-env-allow.js";
import { readAllowedHosts, writeAllowedHosts } from "../sandbox/allowed-hosts.js";
import { readAgentDenyRules, writeAgentDenyRules } from "../kanban/agent-deny.js";
import { claudeConfigDirOf, readBoardPlugins, writeBoardPlugins } from "../kanban/board-plugins.js";
import { boardRunCatalog } from "../skills/service.js";
import * as RemoteActivity from "../db/remote-activity.js";
import { BoardService } from "../kanban/board-service.js";
import { importTickets } from "../kanban/ticket-import.js";
import { GoalPlanner } from "../kanban/goal-planner.js";
import { BoardSetupAgent } from "../kanban/board-setup-agent-service.js";
import { ChatService } from "../chat/chat-service.js";
import { callerOf, KanbanEngine, ownerMergeWrite } from "../kanban/engine.js";
import { boardSettingsInvalid } from "../kanban/pipeline.js";
import { riskRaisedLine } from "../kanban/risk-policy.js";
import {
  ACCEPTANCE_APPROVED_LINE,
  acceptanceGateLine,
  approvedAcceptance,
  approveResumes,
  parseStoredAcceptance,
} from "../kanban/card-fields.js";
import { addComment } from "../kanban/card-comments.js";
import { watchdogInvalid } from "../kanban/watchdog.js";
import { nonOwnerAuthorOf } from "../kanban/dispatcher.js";
import { attributed } from "../remote/attribution.js";
import { currentActor, currentRemote } from "../remote/caller.js";
import { RemoteAccessRegistry } from "../remote/registry.js";
import { TestReportCaps } from "../kanban/test-report-route.js";
import { worktreeChatBoardHandlers } from "../worktree-chats/handlers.js";
import { dbBoundary, dbBoundaryStream, isRemoteNonOwner } from "./chat.js";

/**
 * The board RPCs: reads and card CRUD go to the board service, every run transition to the
 * engine. Repository defects become a typed `DbError` at this boundary. A worktree chat's
 * removal and Recreate (phase 10 T12) come from `worktree-chats/handlers.ts`.
 */
/**
 * AFT-612: `BoardRunSetup` for an allowlist, read against the plugins installed where the board's
 * runs read them (`configDir`: the board's default account's, `null`: `~/.claude`).
 */
const boardRunSetupOf = (allowed: ReadonlyArray<string>, configDir: string | null) =>
  Effect.promise(() => boardRunCatalog(claudeConfigDirOf(configDir))).pipe(
    Effect.map((catalog) => ({
      allowed: [...allowed],
      installed: catalog.installed,
      notInstalled: allowed.filter((key) => !catalog.installed.some((p) => p.key === key)),
      userHookEvents: catalog.userHookEvents,
    })),
  );

export const boardHandlersLayer = BoardRpcs.toLayer(
  Effect.gen(function* () {
    const board = yield* BoardService;
    const engine = yield* KanbanEngine;
    const reports = yield* TestReportCaps;
    const worktreeChats = yield* worktreeChatBoardHandlers;
    const planner = yield* GoalPlanner;
    const setupAgent = yield* BoardSetupAgent;
    // Card keys: a new project key reaches every window through the workspace (its projects).
    const chat = yield* Effect.serviceOption(ChatService);
    const registry = yield* Effect.serviceOption(RemoteAccessRegistry);
    // Attribution (remote-access Task 11): a paired account's action gets a line, on its card when
    // it has one (`card_activity`), else in `remote_activity`.
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const remote = attributed(db);
    /** Who presses a run button now (Task 5b fix round 3): this Mac, the owner's Mac, or another account. */
    const starter = Effect.map(Effect.all([currentActor, currentRemote]), ([actor, caller]) => ({
      caller: callerOf(actor, caller?.isOwner === true),
      // Remote final wave M1: the run records who started it (its asks are that person's to answer).
      accountId: actor?.accountId,
    }));
    /** `BoardSettings`: the global values, or (P7a) a board's, with the fields it overrides. */
    const boardSettingsOf = (projectId: string | undefined) => ({
      maxRunning: engine.maxRunning(),
      maxTestRuns: engine.maxTestRuns(),
      machineTestRuns: engine.machineTestRuns(),
      ...engine.agentSettings(projectId),
      ...(projectId === undefined ? {} : { projectId, overridden: [...engine.projectOverridden(projectId)] }),
    });
    const requireProject = (projectId: string) =>
      Projects.get(projectId).pipe(
        Effect.provideContext(db),
        Effect.flatMap((p) => (Option.isNone(p) ? Effect.fail(new NotFound({ what: "project", id: projectId })) : Effect.void)),
      );
    const allowedHostsOf = (projectId: string) =>
      Effect.gen(function* () {
        const project = yield* Projects.get(projectId);
        if (Option.isNone(project)) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
        return yield* readAllowedHosts(projectId, project.value.path);
      }).pipe(Effect.provideContext(db));
    /** C3: the project's merge settings as the queue reads them. */
    const mergeSettingsOf = (projectId: string) =>
      Effect.gen(function* () {
        const read = (prefix: string) => Settings.get(projectKey(prefix, projectId));
        // AFT-562: the defaults are the project's own, from its profile.
        const profile = yield* projectProfileState(projectId);
        return {
          projectId,
          auto: parseMergeAuto(yield* read(MERGE_AUTO_KEY_PREFIX)),
          checks: [...parseMergeChecks(yield* read(MERGE_CHECKS_KEY_PREFIX), profile.defaultChecks)],
          defaultChecks: [...profile.defaultChecks],
          paused: parseMergePaused(yield* read(MERGE_PAUSED_KEY_PREFIX)),
          profile: profile.profile,
          detectedProfile: profile.detected,
          profileEdited: profile.edited,
          pinnedPackageManager: profile.pinned,
        };
      }).pipe(Effect.provideContext(db));
    /** UI v3 P8a: the boards with a dry run going (one at a time per board). */
    const dryRuns = new Set<string>();
    /** UI v3 board setup: each project's last scan of its checkout, until a rescan. */
    const setupScans = makeBoardSetupScans();
    const boardSetupOf = (projectId: string, rescan: boolean) =>
      requireProject(projectId).pipe(Effect.andThen(detectBoardSetup(setupScans, projectId, rescan).pipe(Effect.provideContext(db))));
    /** A project's presets as stored, with the shipped defaults. */
    const presetsOf = (projectId: string) =>
      requireProject(projectId).pipe(
        Effect.andThen(readPresets(projectId).pipe(Effect.provideContext(db))),
        Effect.map((stored) => ({ ...stored, defaults: { ...DEFAULT_PRESETS } })),
      );
    const cardLine = (cardId: string, line: string) => (actor: Actor) => CardActivity.addAfter(cardId, actorActivityLine(line, actor), actor);
    /** "Resumed now by the owner", or the remote account's "Resumed now" line. */
    const resumedNowLine = (cardId: string, actor: Actor | undefined) =>
      (actor === undefined
        ? CardActivity.add(cardId, CardActivity.RESUMED_NOW_BY_OWNER_LINE)
        : cardLine(cardId, CardActivity.RESUMED_NOW_LINE)(actor)
      ).pipe(Effect.provideContext(db));
    const threadLine = (threadId: string, line: string) => (actor: Actor) =>
      Effect.flatMap(RemoteActivity.threadSubject(threadId), (thread) =>
        thread === undefined ? Effect.void : RemoteActivity.addAfter({ projectId: thread.projectId, threadId, subject: thread.title, line, actor }),
      );
    return {
      ...worktreeChats,
      RemoveThreadWorktree: (payload) =>
        remote(worktreeChats.RemoveThreadWorktree(payload), (actor, result) =>
          result.removed ? threadLine(payload.threadId, RemoteActivity.THREAD_WORKTREE_REMOVED_LINE)(actor) : Effect.void,
        ),
      RecreateThreadWorktree: (payload) =>
        remote(worktreeChats.RecreateThreadWorktree(payload), threadLine(payload.threadId, RemoteActivity.THREAD_WORKTREE_RECREATED_LINE)),
      WatchBoard: ({ projectId }) => board.watch(projectId).pipe(dbBoundaryStream("WatchBoard")),
      WatchAgentStarts: ({ projectIds }) => engine.agentStarts(projectIds),
      // Round 4 (R3-2, owner ruling 2026-12-01): a remote non-owner's card is made asking (the
      // default would be `auto`); its thread, made when a run starts, carries the card's mode.
      CreateCard: (payload) =>
        Effect.all([currentActor, isRemoteNonOwner]).pipe(
          // Goals: only the owner makes goals and their cards (a non-owner's grant is not enough).
          Effect.tap(([, nonOwner]) =>
            nonOwner && (payload.kind !== undefined || payload.parentId !== undefined)
              ? Effect.fail(new CardInvalid({ reason: "goal-owner-only" }))
              : Effect.void,
          ),
          Effect.flatMap(([actor, nonOwner]) =>
            board.create({
              ...payload,
              // C1: a non-owner's card is started by the dispatcher as them, never as this Mac.
              ...(nonOwner ? { permissionMode: "ask" as const, nonOwnerAuthor: nonOwnerAuthorOf(actor) } : {}),
              actor,
            }),
          ),
          dbBoundary("CreateCard"),
        ),
      GetCard: ({ cardId }) => board.detail(cardId).pipe(dbBoundary("GetCard")),
      GetCardWorkflow: ({ cardId }) => engine.cardWorkflowView(cardId).pipe(dbBoundary("GetCardWorkflow")),
      GetBoardWorkflow: ({ projectId }) => engine.boardWorkflowStatus(projectId).pipe(dbBoundary("GetBoardWorkflow")),
      // Attribution (remote-access Task 11): a paired account's edit and move carry its actor.
      // Round 4 (R3-2): a remote non-owner moves a card toward asking only (`auto` also sets the
      // card's thread's mode, and a later thread's): refused before anything is written.
      UpdateCard: (payload) =>
        Effect.all([currentActor, isRemoteNonOwner]).pipe(
          Effect.flatMap(([actor, nonOwner]) =>
            (nonOwner && payload.permissionMode !== undefined && payload.permissionMode !== "ask"
              ? Effect.fail(new OwnerOnlySetting({ cardId: payload.cardId }))
              : Effect.void
            ).pipe(
              Effect.andThen(
                board.update({ ...payload, actor, ...(nonOwner ? { nonOwnerAuthor: nonOwnerAuthorOf(actor) } : {}) }),
              ),
            ),
          ),
          dbBoundary("UpdateCard"),
        ),
      MoveCard: ({ cardId, toColumn, toIndex, confirmInterrupt, columnId }) =>
        currentActor
          .pipe(
            Effect.flatMap((actor) =>
              // Task 5b fix round 3: whether the mover is the owner (the run it starts inherits it).
              Effect.flatMap(currentRemote, (caller) =>
                engine.move({
                  cardId,
                  toColumn,
                  toIndex,
                  confirmInterrupt: confirmInterrupt === true,
                  actor,
                  actorIsOwner: caller?.isOwner === true,
                  ...(columnId === undefined ? {} : { columnId }),
                }),
              ),
            ),
          )
          .pipe(
            // Only an agent's move (board tools) is ever refused this way, never the owner's.
            Effect.catchTag("AgentMoveRefused", (e) => Effect.die(e)),
            Effect.flatMap((start) => Effect.map(board.cardView(cardId), (card) => ({ card, start }))),
            dbBoundary("MoveCard"),
          ),
      // 2026-12-07: the owner's Archive / Restore to Backlog (owner-only by the access map).
      SetCardArchived: ({ cardId, archived, withChildren }) =>
        currentActor.pipe(
          Effect.flatMap((actor) => engine.archive(cardId, archived, actor, withChildren === true)),
          Effect.andThen(board.cardView(cardId)),
          dbBoundary("SetCardArchived"),
        ),
      // Comments on cards: the owner's comment, or a remote person's under the name the host stored.
      AddCardComment: ({ cardId, body, parentId }) =>
        Effect.gen(function* () {
          const row = yield* Cards.get(cardId);
          if (Option.isNone(row)) return yield* Effect.fail(new CardNotFound({ cardId }));
          const [actor, nonOwner] = yield* Effect.all([currentActor, isRemoteNonOwner]);
          const author: CardCommentAuthor =
            actor !== undefined && nonOwner ? { kind: "person", name: actor.name } : { kind: "owner" };
          const written = yield* engine.withProject(
            row.value.projectId,
            addComment({ cardId, agent: row.value.agent, author, body, parentId: parentId ?? null, commitSha: null, commitSubject: null, nonOwner }),
          );
          if ("refused" in written) return yield* Effect.fail(new CardInvalid({ reason: "comment" }));
          yield* engine.changed(row.value.projectId);
          return yield* board.detail(cardId);
        }).pipe(Effect.provideContext(db), dbBoundary("AddCardComment")),
      // Risk policy (owner only): the owner's raise of the card's level, read at its next step.
      SetCardRisk: ({ cardId, raised }) =>
        Effect.gen(function* () {
          const row = yield* Cards.get(cardId);
          if (Option.isNone(row)) return yield* Effect.fail(new CardNotFound({ cardId }));
          const projectId = row.value.projectId;
          yield* engine.withProject(
            projectId,
            Effect.gen(function* () {
              const now = yield* Cards.get(cardId);
              if (Option.isNone(now) || now.value.riskRaised === raised) return;
              yield* Cards.setRiskRaised(cardId, raised);
              yield* CardActivity.add(cardId, riskRaisedLine(raised));
            }),
          );
          yield* engine.changed(projectId);
          return yield* board.cardView(cardId);
        }).pipe(Effect.provideContext(db), dbBoundary("SetCardRisk")),
      // AFT-609 (owner only): the gate that holds the card's code change for the owner's OK on its acceptance tests.
      SetAcceptanceGate: ({ cardId, on }) =>
        Effect.gen(function* () {
          const row = yield* Cards.get(cardId);
          if (Option.isNone(row)) return yield* Effect.fail(new CardNotFound({ cardId }));
          const projectId = row.value.projectId;
          yield* engine.withProject(
            projectId,
            Effect.gen(function* () {
              const now = yield* Cards.get(cardId);
              if (Option.isNone(now) || ((now.value.acceptanceGate ?? 0) === 1) === on) return;
              yield* Cards.setAcceptanceGate(cardId, on);
              yield* CardActivity.add(cardId, acceptanceGateLine(on));
            }),
          );
          yield* engine.changed(projectId);
          return yield* board.cardView(cardId);
        }).pipe(Effect.provideContext(db), dbBoundary("SetAcceptanceGate")),
      // AFT-609 (owner only): the OK on the card's acceptance tests; a card waiting for it resumes its agent.
      ApproveAcceptanceTests: ({ cardId }) =>
        Effect.gen(function* () {
          const row = yield* Cards.get(cardId);
          if (Option.isNone(row)) return yield* Effect.fail(new CardNotFound({ cardId }));
          const projectId = row.value.projectId;
          const waiting = yield* engine.withProject(
            projectId,
            Effect.gen(function* () {
              const now = yield* Cards.get(cardId);
              if (Option.isNone(now)) return yield* Effect.fail(new CardNotFound({ cardId }));
              const acceptance = parseStoredAcceptance(now.value.acceptance);
              if (acceptance === null) return yield* Effect.fail(new CardInvalid({ reason: "acceptance" }));
              if (acceptance.approvedAt === null) {
                yield* Cards.setAcceptance(cardId, JSON.stringify(approvedAcceptance(acceptance, new Date().toISOString())));
                yield* CardActivity.add(cardId, ACCEPTANCE_APPROVED_LINE);
              }
              return approveResumes({
                gate: (now.value.acceptanceGate ?? 0) === 1,
                column: now.value.column,
                attention: now.value.attention,
                // Only the gate's own wait: an agent's question waits for the owner's answer.
                message: now.value.lastError,
                acceptance,
              });
            }),
          );
          yield* engine.changed(projectId);
          if (!waiting) return { card: yield* board.cardView(cardId), start: null };
          const start = yield* remote(
            starter.pipe(Effect.flatMap((s) => engine.resume(cardId, s.caller, s.accountId))),
            cardLine(cardId, CardActivity.RESUMED_LINE),
          );
          return { card: yield* board.cardView(cardId), start };
        }).pipe(Effect.provideContext(db), dbBoundary("ApproveAcceptanceTests")),
      // Card fields (owner only): the card's priority (Urgent included) and type.
      ImportTickets: ({ projectId, tickets, column }) =>
        importTickets(board, { projectId, tickets, column }).pipe(Effect.provideContext(db), dbBoundary("ImportTickets")),
      SetProjectKey: ({ projectId, key }) =>
        Effect.gen(function* () {
          const project = Option.getOrNull(yield* Projects.get(projectId));
          if (project === null) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
          yield* CardKeys.setProjectKey(projectId, key).pipe(
            Effect.catchTags({
              ProjectKeyInvalid: () => Effect.fail(new ProjectKeyRefused({ reason: "invalid" })),
              ProjectKeyTaken: () => Effect.fail(new ProjectKeyRefused({ reason: "taken" })),
            }),
          );
          yield* engine.changed(projectId);
          if (Option.isSome(chat)) yield* chat.value.workspaceChanged;
          return yield* Effect.fromOption(yield* Projects.get(projectId)).pipe(Effect.orDie);
        }).pipe(Effect.provideContext(db), dbBoundary("SetProjectKey")),
      SetCardFields: ({ cardId, priority, type }) =>
        board
          .setFields({ cardId, priority, type, by: "by the owner" })
          .pipe(Effect.provideContext(db), dbBoundary("SetCardFields")),
      UndoStart: ({ cardId, runId }) =>
        currentActor.pipe(
          Effect.flatMap((actor) => engine.undo(cardId, runId, actor)),
          Effect.andThen(board.cardView(cardId)),
          dbBoundary("UndoStart"),
        ),
      ResumeCard: ({ cardId }) =>
        remote(starter.pipe(Effect.flatMap((s) => engine.resume(cardId, s.caller, s.accountId))), cardLine(cardId, CardActivity.RESUMED_LINE)).pipe(
          Effect.flatMap((start) => Effect.map(board.cardView(cardId), (card) => ({ card, start }))),
          dbBoundary("ResumeCard"),
        ),
      SetUpE2e: ({ cardId }) =>
        remote(starter.pipe(Effect.flatMap((s) => engine.setUpE2e(cardId, s.caller, s.accountId))), cardLine(cardId, CardActivity.SET_UP_E2E_LINE)).pipe(
          Effect.flatMap((start) => Effect.map(board.cardView(cardId), (card) => ({ card, start }))),
          dbBoundary("SetUpE2e"),
        ),
      OpenTestReport: ({ cardId }) =>
        board.cardView(cardId).pipe(
          Effect.andThen(reports.grant(cardId)),
          Effect.map((url) => ({ url })),
          dbBoundary("OpenTestReport"),
        ),
      StopCard: ({ cardId }) =>
        currentActor.pipe(
          Effect.flatMap((actor) => engine.stop(cardId, actor)),
          Effect.andThen(board.cardView(cardId)),
          dbBoundary("StopCard"),
        ),
      // 2026-12-07 "Resume now" / "Resume all paused": a paused run starts before its reset.
      ResumeCardNow: ({ cardId }) =>
        currentActor.pipe(
          Effect.flatMap((actor) =>
            engine.resumeNow(cardId).pipe(Effect.tap((resumed) => (resumed ? resumedNowLine(cardId, actor) : Effect.void))),
          ),
          Effect.andThen(board.cardView(cardId)),
          dbBoundary("ResumeCardNow"),
        ),
      ResumeAllPaused: ({ projectId, accountId }) =>
        currentActor.pipe(
          Effect.flatMap((actor) =>
            engine
              .resumeAllPaused(projectId, accountId)
              .pipe(Effect.tap((cardIds) => Effect.forEach(cardIds, (cardId) => resumedNowLine(cardId, actor), { discard: true }))),
          ),
          Effect.map((cardIds) => ({ resumed: cardIds.length })),
          dbBoundary("ResumeAllPaused"),
        ),
      AddCardImage: ({ cardId, attachmentId }) =>
        Effect.all([currentActor, isRemoteNonOwner]).pipe(
          Effect.flatMap(([actor, nonOwner]) =>
            board.addImage(cardId, attachmentId, actor, nonOwner ? nonOwnerAuthorOf(actor) : undefined),
          ),
          dbBoundary("AddCardImage"),
        ),
      RemoveCardImage: ({ cardId, attachmentId }) =>
        currentActor.pipe(
          Effect.flatMap((actor) => board.removeImage(cardId, attachmentId, actor)),
          dbBoundary("RemoveCardImage"),
        ),
      RemoveWorktree: (payload) =>
        // Only a removal that happened (a refusal, `dirty` or `locked`, changed nothing).
        remote(board.removeWorktree(payload), (actor, result) =>
          result.removed ? cardLine(payload.cardId, CardActivity.WORKTREE_REMOVED_LINE)(actor) : Effect.void,
        ).pipe(dbBoundary("RemoveWorktree")),
      RecreateWorktree: ({ cardId }) =>
        remote(board.recreateWorktree(cardId), cardLine(cardId, CardActivity.WORKTREE_RECREATED_LINE)).pipe(dbBoundary("RecreateWorktree")),
      // The card and its activity go: the line is kept in `remote_activity` (written by `remove`,
      // under the project lock, with the title it had).
      DeleteCard: ({ cardId }) =>
        currentActor.pipe(
          Effect.flatMap((actor) => board.remove(cardId, actor)),
          dbBoundary("DeleteCard"),
        ),
      ListOrphanWorktrees: ({ projectId }) =>
        board.listOrphans(projectId).pipe(dbBoundary("ListOrphanWorktrees")),
      ListAllowedFolders: ({ projectId }) =>
        AllowedPaths.list(projectId).pipe(Effect.provideContext(db), dbBoundary("ListAllowedFolders")),
      RemoveAllowedFolder: ({ projectId, path }) =>
        AllowedPaths.remove(projectId, path).pipe(Effect.provideContext(db), dbBoundary("RemoveAllowedFolder")),
      RemoveOrphanWorktree: (payload) =>
        RemoteActivity.worktreeProject(payload.worktreeId).pipe(
          Effect.provideContext(db),
          Effect.flatMap((projectId) =>
            remote(board.removeOrphan(payload), (actor, result) =>
              projectId === undefined || !result.removed
                ? Effect.void
                : RemoteActivity.addAfter({ projectId, line: RemoteActivity.ORPHAN_REMOVED_LINE, actor }),
            ),
          ),
          dbBoundary("RemoveOrphanWorktree"),
        ),
      GetBoardSettings: ({ projectId }) =>
        (projectId === undefined ? Effect.void : requireProject(projectId)).pipe(
          Effect.andThen(Effect.sync(() => boardSettingsOf(projectId))),
          dbBoundary("GetBoardSettings"),
        ),
      GetBoardColumns: ({ projectId }) =>
        requireProject(projectId).pipe(Effect.andThen(Effect.sync(() => engine.boardColumns(projectId))), dbBoundary("GetBoardColumns")),
      SetBoardColumns: ({ projectId, columns }) =>
        requireProject(projectId).pipe(Effect.andThen(engine.setBoardColumns(projectId, columns)), dbBoundary("SetBoardColumns")),
      GetBoardRules: ({ projectId }) =>
        requireProject(projectId).pipe(
          Effect.andThen(readBoardRules(projectId).pipe(Effect.provideContext(db))),
          Effect.map((rules) => ({ projectId, rules })),
          dbBoundary("GetBoardRules"),
        ),
      // P7f: checked against the board's columns as the engine reads them; one bad rule writes nothing.
      SetBoardRules: ({ projectId, rules }) =>
        requireProject(projectId).pipe(
          Effect.andThen(writeBoardRules(projectId, rules, engine.boardColumns(projectId).columns).pipe(Effect.provideContext(db))),
          // The rules' watch takes the board's first (silent) look before the reply, not at its next
          // change: a card moved right after the save fires the rule.
          Effect.tap((saved) => engine.rulesSaved(projectId, saved.rules)),
          dbBoundary("SetBoardRules"),
        ),
      GetBoardAutoPull: ({ projectId }) =>
        requireProject(projectId).pipe(
          Effect.andThen(engine.autoPullOf(projectId)),
          Effect.map((autoPull) => ({ projectId, autoPull })),
          dbBoundary("GetBoardAutoPull"),
        ),
      // Owner-only by access class (`OWNER_REMOTE`): on, Todo cards start by themselves.
      SetBoardAutoPull: ({ projectId, autoPull }) =>
        requireProject(projectId).pipe(
          Effect.andThen(engine.setAutoPull(projectId, autoPull)),
          Effect.as({ projectId, autoPull }),
          dbBoundary("SetBoardAutoPull"),
        ),
      // C3 (owner only by access class): the Merge button. The card joins the queue as the
      // owner's, under the project lock (a move out of Merge or Done meanwhile wins).
      MergeCard: ({ cardId }) =>
        Effect.gen(function* () {
          const row = yield* Cards.get(cardId);
          if (Option.isNone(row)) return yield* Effect.fail(new CardNotFound({ cardId }));
          const projectId = row.value.projectId;
          const refusal = yield* engine.withProject(
            projectId,
            ownerMergeWrite(cardId),
          );
          if (refusal !== null) return yield* Effect.fail(new MergeRefused({ reason: refusal }));
          yield* CardActivity.add(cardId, "Queued for merge by the owner");
          yield* engine.changed(projectId);
          const hooks = engine.mergeHooks();
          if (hooks !== null) yield* hooks.kick(projectId, false);
        }).pipe(Effect.provideContext(db), dbBoundary("MergeCard")),
      // AFT-561 (owner only): "Mark merged and close", serialised with the project's merges.
      // AFT-581: also on a card in Code Review or Test whose work is already in its base.
      CloseMergedCard: ({ cardId }) =>
        Effect.gen(function* () {
          const row = yield* Cards.get(cardId);
          if (Option.isNone(row)) return yield* Effect.fail(new CardNotFound({ cardId }));
          // AFT-581: a card in Code Review or Test too, when its work is already in its base.
          // AFT-605: any column before Merge.
          const result = yield* engine.closeAlreadyMerged(cardId);
          if (result.kind === "refused") return yield* Effect.fail(new MergeRefused({ reason: result.reason }));
        }).pipe(Effect.provideContext(db), dbBoundary("CloseMergedCard")),
      // C3 §3 (owner only): Revert, serialised with the project's merges by the queue.
      RevertCardMerge: ({ cardId, reason }) =>
        Effect.gen(function* () {
          const row = yield* Cards.get(cardId);
          if (Option.isNone(row)) return yield* Effect.fail(new CardNotFound({ cardId }));
          const hooks = engine.mergeHooks();
          if (hooks === null) return yield* Effect.fail(new MergeRefused({ reason: "the merge queue is off" }));
          const result = yield* hooks.revert(cardId, reason ?? "");
          if (result.kind === "refused") return yield* Effect.fail(new MergeRefused({ reason: result.reason }));
          return result.kind === "reverted"
            ? { outcome: "reverted" as const, revertSha: result.sha, fixCardId: result.fixCardId }
            : { outcome: "needs-card" as const, revertSha: null, fixCardId: result.fixCardId };
        }).pipe(Effect.provideContext(db), dbBoundary("RevertCardMerge")),
      // C3 (owner only): "Pause merge queue"; unpausing runs a pass that retries waiting cards.
      SetMergeQueuePaused: ({ projectId, paused }) =>
        requireProject(projectId).pipe(
          Effect.andThen(Settings.set(projectKey(MERGE_PAUSED_KEY_PREFIX, projectId), paused ? "true" : "false").pipe(Effect.provideContext(db))),
          Effect.andThen(engine.changed(projectId)),
          Effect.andThen(
            Effect.suspend(() => {
              const hooks = engine.mergeHooks();
              return paused || hooks === null ? Effect.void : hooks.kick(projectId, true);
            }),
          ),
          Effect.as({ projectId, paused }),
          dbBoundary("SetMergeQueuePaused"),
        ),
      // C3 (owner only by access class): the Merge settings dialog.
      GetMergeSettings: ({ projectId }) =>
        requireProject(projectId).pipe(Effect.andThen(mergeSettingsOf(projectId)), dbBoundary("GetMergeSettings")),
      SetMergeSettings: ({ projectId, auto, checks, profile }) =>
        Effect.gen(function* () {
          yield* requireProject(projectId);
          // Checked before anything is written: a bad list or profile writes nothing.
          if (checks !== undefined && cleanMergeChecks(checks) === null) return yield* Effect.fail(new CardInvalid({ reason: "merge-checks" }));
          const cleanedProfile = profile === undefined || profile === null ? profile : cleanProfile(profile);
          if (cleanedProfile === null && profile !== null) return yield* Effect.fail(new CardInvalid({ reason: "merge-checks" }));
          // AFT-562: the profile first, so the pass `saveMergeSettings` starts reads it.
          if (profile === null) {
            yield* Settings.remove(projectKey(PROJECT_PROFILE_KEY_PREFIX, projectId)).pipe(Effect.provideContext(db));
          } else if (cleanedProfile !== undefined && cleanedProfile !== null) {
            yield* Settings.set(projectKey(PROJECT_PROFILE_KEY_PREFIX, projectId), JSON.stringify(cleanedProfile)).pipe(Effect.provideContext(db));
          }
          // AFT-561: saved, then a pass that retries the project's waiting cards.
          const saved = yield* saveMergeSettings(engine.mergeHooks, { projectId, auto, checks }).pipe(Effect.provideContext(db));
          if (!saved) return yield* Effect.fail(new CardInvalid({ reason: "merge-checks" }));
          return yield* mergeSettingsOf(projectId);
        }).pipe(dbBoundary("SetMergeSettings")),
      // UI v3 P8a (owner only by access class): archive, icon, duplicate and the setup's dry run.
      SetBoardArchived: ({ projectId, archived }) =>
        Effect.gen(function* () {
          yield* requireProject(projectId);
          yield* Projects.setArchived(projectId, archived).pipe(Effect.provideContext(db));
          yield* engine.changed(projectId);
          if (Option.isSome(chat)) yield* chat.value.workspaceChanged;
          // Restored: its Todo cards may be pulled again.
          if (!archived) yield* engine.requestDispatch();
          return yield* Effect.fromOption(yield* Projects.get(projectId).pipe(Effect.provideContext(db))).pipe(Effect.orDie);
        }).pipe(dbBoundary("SetBoardArchived")),
      RemoveProject: ({ projectId, keepThreads }) =>
        Effect.gen(function* () {
          const project = Option.getOrNull(yield* Projects.get(projectId).pipe(Effect.provideContext(db)));
          if (project === null || isGeneralProject(project) || Option.isNone(chat)) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
          // A shared board's cards are the organization's too: it is left there, not deleted from here.
          const shared = yield* Settings.get(projectKey(BOARD_SHARED_KEY_PREFIX, projectId)).pipe(Effect.provideContext(db));
          if (parseJoined(shared) !== null) return yield* Effect.fail(new ProjectRemoveRefused({ reason: "shared" }));
          const wasArchived = project.archivedAt !== undefined;
          // Archived first, so the dispatcher starts none of its cards meanwhile; undone when refused.
          yield* Projects.setArchived(projectId, true).pipe(Effect.provideContext(db));
          const service = chat.value;
          return yield* removeProject({
            projectId,
            keepThreads,
            board,
            engine,
            chat: {
              deleteThread: service.deleteThread,
              isIdle: service.isIdle,
              // As `MoveThreadToProject`: private again, so what others have open of it ends.
              moveToProject: (id, to) => service.moveToProject(id, to).pipe(Effect.tap(() => (Option.isSome(registry) ? registry.value.endThread(id) : Effect.void))),
            },
          }).pipe(
            Effect.provideContext(db),
            Effect.tapError(() => (wasArchived ? Effect.void : Projects.setArchived(projectId, false).pipe(Effect.provideContext(db)))),
            Effect.ensuring(chat.value.workspaceChanged),
          );
        }).pipe(dbBoundary("RemoveProject")),
      SetBoardIcon: ({ projectId, icon }) =>
        Effect.gen(function* () {
          yield* requireProject(projectId);
          yield* Projects.setIcon(projectId, icon).pipe(Effect.provideContext(db));
          if (Option.isSome(chat)) yield* chat.value.workspaceChanged;
          return yield* Effect.fromOption(yield* Projects.get(projectId).pipe(Effect.provideContext(db))).pipe(Effect.orDie);
        }).pipe(dbBoundary("SetBoardIcon")),
      DuplicateBoard: ({ projectId, path, name }) =>
        Effect.gen(function* () {
          const source = Option.getOrNull(yield* Projects.get(projectId).pipe(Effect.provideContext(db)));
          if (source === null) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
          if (!isAbsolute(path)) return yield* Effect.fail(new BoardDuplicateRefused({ reason: "not-git" }));
          const real = yield* gitRoot(path).pipe(Effect.mapError(() => new BoardDuplicateRefused({ reason: "not-git" })));
          const copy = yield* duplicateBoard(source, { path: real, name: name?.trim() || basename(real) }).pipe(Effect.provideContext(db));
          if (copy === null) return yield* Effect.fail(new BoardDuplicateRefused({ reason: "taken" }));
          yield* engine.reloadBoardSettings(copy.id);
          if (Option.isSome(chat)) yield* chat.value.workspaceChanged;
          return copy;
        }).pipe(dbBoundary("DuplicateBoard")),
      DryRunBoardSetup: ({ projectId, worktreeSetup, mergeChecks }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const project = Option.getOrNull(yield* Projects.get(projectId).pipe(Effect.provideContext(db)));
            if (project === null) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
            // The screen's unsaved edits, checked as `ApplyBoardSetup` checks them (nothing written).
            const invalid = applyBoardSetupInvalid({ mergeChecks, worktreeSetup });
            if (invalid !== null) return yield* Effect.fail(new CardInvalid({ reason: invalid }));
            // One at a time per board: checked and taken with nothing in between, released by the
            // stream's end however it ends (the reads below are inside it).
            if (dryRuns.has(projectId)) return yield* Effect.fail(new DryRunBusy({ projectId }));
            dryRuns.add(projectId);
            const root = project.path;
            return Stream.unwrap(
              Effect.gen(function* () {
                const tests = yield* readTestSettings(projectId).pipe(Effect.provideContext(db));
                const merge = yield* mergeSettingsOf(projectId);
                const checks = mergeChecks === undefined ? null : cleanMergeChecks(mergeChecks);
                return dryRunBoardSetup({
                  projectId,
                  root,
                  worktreeSetup: worktreeSetup ?? tests.worktreeSetup,
                  checks: checks ?? merge.checks,
                  profile: merge.profile,
                  sandbox: (cwd) => (Option.isSome(chat) ? chat.value.harnessSandbox(projectId, cwd) : Effect.succeed(null)),
                  head: repoFacts(root).pipe(Effect.map((f) => f.headSha)),
                  addWorktree: (slug, sha) => createWorktree(root, slug, sha),
                  removeWorktree: (wt, branch) => removeWorktree(root, wt, branch, { force: true, deleteBranch: true }).pipe(Effect.asVoid),
                  log: (line) => Effect.logInfo(line),
                });
              }),
            ).pipe(Stream.ensuring(Effect.sync(() => dryRuns.delete(projectId))));
          }),
        ).pipe(dbBoundaryStream("DryRunBoardSetup")),
      // UI v3 (owner only by access class): the board setup screen.
      DetectBoardSetup: ({ projectId, rescan }) => boardSetupOf(projectId, rescan === true).pipe(dbBoundary("DetectBoardSetup")),
      ApplyBoardSetup: ({ projectId, mergeChecks, autoMerge, e2eCommand, worktreeSetup, worktreeFiles, services }) =>
        Effect.gen(function* () {
          yield* requireProject(projectId);
          // Every field checked before any is written: a bad one writes nothing.
          const invalid = applyBoardSetupInvalid({ mergeChecks, e2eCommand, worktreeSetup, worktreeFiles, services });
          if (invalid !== null) return yield* Effect.fail(new CardInvalid({ reason: invalid }));
          // The test settings first: they check the stored app fields too, and may refuse.
          if (e2eCommand !== undefined || worktreeSetup !== undefined || worktreeFiles !== undefined || services !== undefined) {
            yield* board.setTestSettings({
              projectId,
              ...(e2eCommand === undefined ? {} : { e2eCommand }),
              ...(worktreeSetup === undefined ? {} : { worktreeSetup }),
              ...(worktreeFiles === undefined ? {} : { worktreeFiles }),
              ...(services === undefined ? {} : { services }),
            });
          }
          if (mergeChecks !== undefined || autoMerge !== undefined) {
            const saved = yield* saveMergeSettings(engine.mergeHooks, { projectId, auto: autoMerge, checks: mergeChecks }).pipe(
              Effect.provideContext(db),
            );
            if (!saved) return yield* Effect.fail(new CardInvalid({ reason: "merge-checks" }));
          }
          // "Last set up" (Board settings): any apply counts.
          yield* setupAgent.markSetUp(projectId);
          return yield* boardSetupOf(projectId, false);
        }).pipe(dbBoundary("ApplyBoardSetup")),
      // Board setup by an agent (owner only by access class).
      StartBoardSetupAgent: ({ projectId }) =>
        Effect.gen(function* () {
          const detected = yield* boardSetupOf(projectId, false);
          const s = yield* starter;
          return yield* setupAgent.start(projectId, detected, { caller: s.caller, accountId: s.accountId });
        }).pipe(dbBoundary("StartBoardSetupAgent")),
      GetBoardSetupAgent: ({ projectId }) =>
        requireProject(projectId).pipe(Effect.andThen(setupAgent.get(projectId)), dbBoundary("GetBoardSetupAgent")),
      CancelBoardSetupAgent: ({ projectId }) =>
        requireProject(projectId).pipe(Effect.andThen(setupAgent.cancel(projectId)), dbBoundary("CancelBoardSetupAgent")),
      SetBoardSettings: ({ maxRunning, maxTestRuns, resetMaxTestRuns, agentsManageCards, agentRunDepth, autoPipeline, updateFromMain, autoRounds, watchdog, projectId, reset }) =>
        Effect.gen(function* () {
          // Every field is checked before any is written: one bad field writes nothing.
          const invalid = boardSettingsInvalid({ maxRunning, maxTestRuns, agentRunDepth, autoRounds });
          if (invalid !== null) return yield* Effect.fail(new CardInvalid({ reason: invalid }));
          if (watchdogInvalid(watchdog)) return yield* Effect.fail(new CardInvalid({ reason: "watchdog" }));
          if (projectId !== undefined) yield* requireProject(projectId);
          if (maxRunning !== undefined) yield* engine.setMaxRunning(maxRunning);
          if (maxTestRuns !== undefined) yield* engine.setMaxTestRuns(maxTestRuns);
          else if (resetMaxTestRuns === true) yield* engine.resetMaxTestRuns;
          if (projectId !== undefined) {
            // P7a: the board's own values; the slot pools above stay machine-wide.
            yield* engine.setProjectBoardSettings(
              projectId,
              {
                ...(agentsManageCards === undefined ? {} : { agentsManageCards }),
                ...(agentRunDepth === undefined ? {} : { agentRunDepth }),
                ...(autoPipeline === undefined ? {} : { autoPipeline }),
                ...(updateFromMain === undefined ? {} : { updateFromMain }),
                ...(autoRounds === undefined ? {} : { autoRounds }),
                ...(watchdog === undefined ? {} : { watchdog }),
              },
              reset ?? [],
            );
            return boardSettingsOf(projectId);
          }
          yield* engine.setAgentSettings({
            ...(agentsManageCards === undefined ? {} : { agentsManageCards }),
            ...(agentRunDepth === undefined ? {} : { agentRunDepth }),
          });
          yield* engine.setPipelineSettings({
            ...(autoPipeline === undefined ? {} : { autoPipeline }),
            ...(updateFromMain === undefined ? {} : { updateFromMain }),
            ...(autoRounds === undefined ? {} : { autoRounds }),
            ...(watchdog === undefined ? {} : { watchdog }),
          });
          return boardSettingsOf(undefined);
        }).pipe(dbBoundary("SetBoardSettings")),
      GetTestSettings: ({ projectId }) => board.testSettings(projectId).pipe(dbBoundary("GetTestSettings")),
      // Task 5b fix round 5 (owner ruling): what a suite runs (`e2eCommand`, `appStartCommand`) and
      // where (`projectFolder`: its `e2e` binary and MCP server) is the owner's; a remote non-owner
      // is refused before anything is written. So is whether the suite leaves the sandbox
      // (`suiteUnsandboxed`): `OWNER_ONLY_TEST_SETTINGS`. The other fields stay project-scoped.
      SetTestSettings: (payload) =>
        Effect.flatMap(isRemoteNonOwner, (nonOwner) =>
          nonOwner && touchesOwnerOnlyTestSettings(payload)
            ? Effect.fail(new OwnerOnlySetting({ projectId: payload.projectId }))
            : Effect.void,
        ).pipe(
          Effect.andThen(
            remote(board.setTestSettings(payload), (actor) =>
              RemoteActivity.addAfter({ projectId: payload.projectId, line: RemoteActivity.TEST_SETTINGS_LINE, actor }),
            ),
          ),
          dbBoundary("SetTestSettings"),
        ),
      GetBoardPresets: ({ projectId }) => presetsOf(projectId).pipe(dbBoundary("GetBoardPresets")),
      // Presets steer the owner's own runs: a remote non-owner is refused before anything is written.
      SetBoardPresets: ({ projectId, implement, review, test }) =>
        Effect.flatMap(isRemoteNonOwner, (nonOwner) =>
          nonOwner ? Effect.fail(new OwnerOnlySetting({ projectId })) : Effect.void,
        ).pipe(
          Effect.andThen(requireProject(projectId)),
          Effect.andThen(
            // A remote owner's change gets its line, as `SetTestSettings` does.
            remote(
              writePresets(projectId, {
                ...(implement === undefined ? {} : { implement }),
                ...(review === undefined ? {} : { review }),
                ...(test === undefined ? {} : { test }),
              }).pipe(Effect.provideContext(db)),
              (actor) => RemoteActivity.addAfter({ projectId, line: RemoteActivity.PRESETS_LINE, actor }),
            ),
          ),
          Effect.andThen(presetsOf(projectId)),
          dbBoundary("SetBoardPresets"),
        ),
      // Owner-only by access class (`OWNER_REMOTE`): which host env reaches sandboxed agents.
      GetAgentEnvAllow: ({ projectId }) =>
        requireProject(projectId).pipe(
          Effect.andThen(readAgentEnvAllow(projectId).pipe(Effect.provideContext(db))),
          Effect.map((names) => ({ names: [...names] })),
          dbBoundary("GetAgentEnvAllow"),
        ),
      SetAgentEnvAllow: ({ projectId, value }) =>
        requireProject(projectId).pipe(
          Effect.andThen(writeAgentEnvAllow(projectId, value).pipe(Effect.provideContext(db))),
          Effect.map((names) => ({ names: [...names] })),
          dbBoundary("SetAgentEnvAllow"),
        ),
      GetAllowedHosts: ({ projectId }) =>
        allowedHostsOf(projectId).pipe(dbBoundary("GetAllowedHosts")),
      SetAllowedHosts: ({ projectId, on, value, add }) =>
        requireProject(projectId).pipe(
          Effect.andThen(writeAllowedHosts(projectId, { on, value, add }).pipe(Effect.provideContext(db))),
          Effect.andThen(allowedHostsOf(projectId)),
          dbBoundary("SetAllowedHosts"),
        ),
      // AFT-611: the project's own deny rules on top of the built-in ones (owner-only by access class).
      GetAgentDenyRules: ({ projectId }) =>
        requireProject(projectId).pipe(
          Effect.andThen(readAgentDenyRules(projectId).pipe(Effect.provideContext(db))),
          Effect.map((rules) => ({ rules: [...rules], builtIn: [...HARNESS_DENY_RULES] })),
          dbBoundary("GetAgentDenyRules"),
        ),
      SetAgentDenyRules: ({ projectId, value }) =>
        requireProject(projectId).pipe(
          Effect.andThen(writeAgentDenyRules(projectId, value).pipe(Effect.provideContext(db))),
          Effect.map((rules) => ({ rules: [...rules], builtIn: [...HARNESS_DENY_RULES] })),
          dbBoundary("SetAgentDenyRules"),
        ),
      // AFT-612: which of the owner's plugins board runs load (the default account's install).
      GetBoardRunSetup: ({ projectId }) =>
        requireProject(projectId).pipe(
          Effect.andThen(readBoardPlugins(projectId).pipe(Effect.provideContext(db))),
          Effect.flatMap((allowed) => Effect.flatMap(board.boardRunConfigDir(projectId), (dir) => boardRunSetupOf(allowed, dir))),
          dbBoundary("GetBoardRunSetup"),
        ),
      SetBoardRunPlugins: ({ projectId, keys }) =>
        requireProject(projectId).pipe(
          Effect.andThen(writeBoardPlugins(projectId, keys).pipe(Effect.provideContext(db))),
          Effect.flatMap((allowed) => Effect.flatMap(board.boardRunConfigDir(projectId), (dir) => boardRunSetupOf(allowed, dir))),
          dbBoundary("SetBoardRunPlugins"),
        ),
      // Codex as a second agent: the project's card agent and reviewer (setting it: the owner's).
      GetBoardAgents: ({ projectId }) => board.boardAgents(projectId).pipe(dbBoundary("GetBoardAgents")),
      SetBoardAgents: (p) => board.setBoardAgents(p).pipe(dbBoundary("SetBoardAgents")),
      // Goals 3 (owner-only by access class): the planning run and its plan.
      PlanGoal: ({ goalId }) =>
        starter.pipe(
          Effect.flatMap((s) => planner.start(goalId, { caller: s.caller, starterAccountId: s.accountId, fromThreadId: null, by: "by the owner" })),
          dbBoundary("PlanGoal"),
        ),
      GetGoalPlan: ({ goalId }) => planner.get(goalId).pipe(dbBoundary("GetGoalPlan")),
      SaveGoalPlan: ({ goalId, cards }) => planner.save(goalId, cards).pipe(dbBoundary("SaveGoalPlan")),
      ApproveGoalPlan: ({ goalId, cards }) => planner.approve(goalId, cards).pipe(dbBoundary("ApproveGoalPlan")),
      DiscardGoalPlan: ({ goalId }) => planner.discard(goalId).pipe(dbBoundary("DiscardGoalPlan")),
      GetGoalSettings: ({ projectId }) =>
        requireProject(projectId).pipe(
          Effect.andThen(planner.autoApprove(projectId)),
          Effect.map((autoApprove) => ({ projectId, autoApprove })),
          dbBoundary("GetGoalSettings"),
        ),
      SetGoalSettings: ({ projectId, autoApprove }) =>
        requireProject(projectId).pipe(
          Effect.andThen(planner.setAutoApprove(projectId, autoApprove)),
          Effect.as({ projectId, autoApprove }),
          dbBoundary("SetGoalSettings"),
        ),
      // Metrics 1 (owner-only by access class): the board's own numbers.
      BoardMetrics: ({ projectId, since }) => {
        const sinceMs = since === undefined ? null : Date.parse(since);
        if (sinceMs !== null && Number.isNaN(sinceMs)) return Effect.fail(new CardInvalid({ reason: "since" }));
        return requireProject(projectId).pipe(
          Effect.andThen(boardMetrics(projectId, sinceMs).pipe(Effect.provideContext(db))),
          dbBoundary("BoardMetrics"),
        );
      },
      // Metrics 2 (owner-only by access class): the daily reports and their task.
      BoardReports: ({ projectId }) =>
        requireProject(projectId).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const reports = yield* listReports(projectId);
              const task = yield* actionTask(projectId, "board-report");
              return {
                projectId,
                reports,
                task: task === null ? null : { id: task.id, enabled: task.enabled, words: taskWords(task) },
              };
            }).pipe(Effect.provideContext(db)),
          ),
          dbBoundary("BoardReports"),
        ),
    };
  }),
);
