import { isAbsolute } from "node:path";
import {
  type Account,
  type Actor,
  type AgentInfo,
  accountLabel,
  BOT_TOOLS,
  botTool,
  ChatRpcs,
  DbError,
  DEFAULT_MODEL_ID,
  DEFAULT_PERMISSION_MODE,
  isOwnerOnlyEvent,
  type NewChatOptions,
  newChatMode,
  NotGitRepo,
  type PermissionMode,
  OwnerOnlySetting,
  type ThreadEvent,
  WorktreeError,
} from "@aftermath/contracts";
import { accountKindOf } from "../accounts/named-account.js";
import { AccountService } from "../accounts/account-service.js";
import { SettingsService } from "../settings/settings-service.js";
import { Effect, Option, Stream } from "effect";
import { ThreadWatchers } from "../push/watchers.js";
import { SqlClient } from "effect/sql";
import { callsOfTool } from "../db/events.js";
import * as RemoteActivity from "../db/remote-activity.js";
import { attributed } from "../remote/attribution.js";
import { ChatService } from "../chat/chat-service.js";
import { LOCAL_QUEUE_CALLER, type QueueCaller } from "../chat/message-queue.js";
import { currentActor, currentRemote } from "../remote/caller.js";
import type { RemoteCaller } from "../remote/signing.js";
import { RemoteAccessRegistry } from "../remote/registry.js";
import { BoardService } from "../kanban/board-service.js";
import { WorktreeChatService } from "../worktree-chats/service.js";

/** Fixed text: the raw error (SQL, paths, payloads) never reaches the client or the log. */
const DB_ERROR_MESSAGE = "A database error occurred.";

const defectName = (defect: unknown): string =>
  typeof defect === "object" && defect !== null && "_tag" in defect
    ? String((defect as { _tag: unknown })._tag)
    : defect instanceof Error
      ? defect.name
      : typeof defect;

/** Repositories die on DB errors; at the RPC boundary that becomes a typed DbError. */
const toDbError = (rpc: string, defect: unknown) =>
  Effect.sync(() => console.error(`[server] rpc ${rpc} failed: ${defectName(defect)}`)).pipe(
    Effect.andThen(Effect.fail(new DbError({ message: DB_ERROR_MESSAGE }))),
  );

export const dbBoundary =
  (rpc: string) =>
  <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E | DbError> =>
    effect.pipe(Effect.catchDefect((defect) => toDbError(rpc, defect)));

/** The stream form: a defect ends the stream with a typed DbError instead of a raw defect. */
export const dbBoundaryStream =
  (rpc: string) =>
  <A, E>(stream: Stream.Stream<A, E>): Stream.Stream<A, E | DbError> =>
    stream.pipe(Stream.catchDefect((defect) => Stream.fromEffect(toDbError(rpc, defect))));

/** A remote caller that is not the host's owner (fail closed: a remote caller without the flag is one). */
export const isRemoteNonOwner: Effect.Effect<boolean> = Effect.map(currentRemote, (caller) => caller !== undefined && caller.isOwner !== true);

/**
 * `GetNewChatOptions`' answer (iPhone new-chat spec §12): the Mac composer's defaults, i.e. the
 * first agent, its first model, the owner's Approvals setting (`sandbox.newChatMode`, `auto`
 * unless they asked for approvals; always `ask` for a remote non-owner, as `CreateThread` makes
 * theirs), the default account and no worktree. Accounts are the live ones of a listed agent's
 * kind, labelled as the Mac labels them; a non-owner is passed none.
 */
export const newChatOptions = (
  agents: ReadonlyArray<AgentInfo>,
  live: ReadonlyArray<Account>,
  nonOwner: boolean,
  ownerMode: PermissionMode = DEFAULT_PERMISSION_MODE,
): NewChatOptions => {
  const first = agents[0];
  const kinds = new Set<string>(agents.map((a) => a.id));
  return {
    agents,
    accounts: live
      .filter((a) => kinds.has(a.kind))
      .map((a) => ({ id: a.id, kind: a.kind, label: accountLabel(a), isDefault: a.isDefault, status: a.status })),
    defaults: {
      agent: first?.id ?? "claude",
      model: first?.models[0]?.id ?? DEFAULT_MODEL_ID,
      permissionMode: nonOwner ? "ask" : ownerMode,
      worktree: false,
    },
  };
};

/**
 * The `GetNewChatOptions` handler's body: a remote non-owner (a grantee) never reaches the account
 * list, so the owner's accounts can't leak to them.
 */
export const getNewChatOptions = <E, R>(
  agents: ReadonlyArray<AgentInfo>,
  listAccounts: Effect.Effect<ReadonlyArray<Account>, E, R>,
  ownerMode: PermissionMode = DEFAULT_PERMISSION_MODE,
): Effect.Effect<NewChatOptions, E, R> =>
  Effect.gen(function* () {
    const nonOwner = yield* isRemoteNonOwner;
    const live = nonOwner ? [] : yield* listAccounts;
    return newChatOptions(agents, live, nonOwner, ownerMode);
  });

const USE_KEY = botTool(BOT_TOOLS.useKey);
/** Which key it was, and nothing of what was asked. */
const keyAlone = (input: unknown): { readonly key?: string } => {
  const key = (input as { readonly key?: unknown } | null)?.key;
  return typeof key === "string" ? { key } : {};
};
/**
 * A thread's events, stored and live, as `caller` may read them: a guest's are without the owner's own
 * notes, and without what the owner's keys asked and answered. `keyCalls`: such calls before `events` begin.
 */
export const threadEventsFor = <E, R>(caller: RemoteCaller | undefined, events: Stream.Stream<ThreadEvent, E, R>, keyCalls: ReadonlyArray<string> = []): Stream.Stream<ThreadEvent, E, R> => {
  if (caller === undefined || caller.isOwner === true) return events;
  const calls = new Set(keyCalls);
  return events.pipe(
    Stream.filter((e) => !isOwnerOnlyEvent(e.body)),
    Stream.map((e): ThreadEvent => {
      const { body } = e;
      if (body.type === "tool-call" && body.name === USE_KEY) {
        calls.add(body.toolCallId);
        return { ...e, body: { ...body, input: keyAlone(body.input) } };
      }
      if (body.type === "approval-request" && body.toolName === USE_KEY) return { ...e, body: { ...body, input: keyAlone(body.input) } };
      return body.type === "tool-result" && calls.has(body.toolCallId) ? { ...e, body: { ...body, output: "" } } : e;
    }),
  );
};

/** The queue's view of the caller: this Mac and the owner's remote Mac are the owner. */
const queueCaller: Effect.Effect<QueueCaller> = Effect.map(currentRemote, (remote) =>
  remote === undefined ? LOCAL_QUEUE_CALLER : { accountId: remote.accountId, isOwner: remote.isOwner === true },
);

export const chatHandlersLayer = ChatRpcs.toLayer(
  Effect.gen(function* () {
    const chat = yield* ChatService;
    const registry = yield* RemoteAccessRegistry;
    const worktreeChats = yield* WorktreeChatService;
    const board = yield* BoardService;
    const accounts = yield* AccountService;
    const watchers = yield* Effect.serviceOption(ThreadWatchers);
    const settings = yield* Effect.serviceOption(SettingsService);
    // Attribution (remote-access Task 11): a paired account's change to a thread's settings gets a
    // `remote_activity` line (the thread as it is after the change).
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const remote = attributed(db);
    /** In a bot's conversation a person takes back what they asked themselves; the rest is its owner's. */
    const mayStop = (threadId: string) =>
      Effect.gen(function* () {
        const caller = yield* currentRemote;
        return caller === undefined || caller.isOwner === true || chat.askerOf(threadId) === caller.accountId || (yield* chat.threadNow(threadId)).bot === undefined;
      });
    /** Passes unless `allowed` is false and the caller is a remote non-owner (owner ruling 2026-12-01). */
    const ownerOnlyUnless = (threadId: string, allowed: boolean): Effect.Effect<void, OwnerOnlySetting> =>
      allowed ? Effect.void : Effect.flatMap(isRemoteNonOwner, (nonOwner) => (nonOwner ? Effect.fail(new OwnerOnlySetting({ threadId })) : Effect.void));
    const threadLine =
      (line: (thread: { readonly title: string; readonly permissionMode: string; readonly sandbox: string }) => string) =>
      (actor: Actor, thread: { readonly id: string; readonly projectId: string; readonly title: string; readonly permissionMode: string; readonly sandbox: string }) =>
        RemoteActivity.addAfter({ projectId: thread.projectId, threadId: thread.id, subject: thread.title, line: line(thread), actor });
    return {
      GetAgents: () => Effect.sync(() => chat.getAgents()),
      GetNewChatOptions: () =>
        Effect.suspend(() =>
          getNewChatOptions(chat.getAgents(), accounts.list(), Option.match(settings, { onNone: () => DEFAULT_PERMISSION_MODE, onSome: (s) => newChatMode(s.get().sandbox) })),
        ).pipe(dbBoundary("GetNewChatOptions")),
      // Card chats carry their board badge, so the sidebar row says what the board card says.
      WatchWorkspace: () => board.withCardStates(chat.watchWorkspace()).pipe(dbBoundaryStream("WatchWorkspace")),
      // A remote Mac picks the path with `ListHostDirectory` (absolute, on this Mac); a relative
      // one would resolve against this server's working directory, so it is refused.
      AddProject: ({ path }) =>
        currentRemote.pipe(
          Effect.flatMap((remote) =>
            remote !== undefined && !isAbsolute(path) ? Effect.fail(new NotGitRepo({ path })) : chat.addProject(path),
          ),
          dbBoundary("AddProject"),
        ),
      // Phase 10 T12: only `worktree: true` reaches the worktree-chat service; a root chat's
      // create is today's path untouched (no git call, no lock, no extra query).
      // A remote create records the mode it starts in and whether it made a worktree.
      // Round 4 (R3-2, owner ruling 2026-12-01): a remote non-owner's chat is made asking, whatever
      // mode it asked for (made, not refused: the client's default is `auto`).
      CreateThread: ({ worktree: own, repos, ...asked }) =>
        Effect.map(currentRemote, (caller) => (caller !== undefined && !caller.isOwner ? { ...asked, permissionMode: "ask" as const, startedBy: caller.accountId } : asked)).pipe(
          Effect.flatMap((payload) => {
            // Several repositories are changed in a worktree of each.
            const worktree = own === true || (repos ?? []).length > 0;
            const create =
              worktree
                ? payload.projectId == null
                  ? Effect.fail(new WorktreeError({ reason: "not-git" }))
                  : worktreeChats.create({ ...payload, projectId: payload.projectId, repos })
                : chat.createThread(payload);
            return remote(create, (actor, thread) =>
              RemoteActivity.addAfter({
                projectId: thread.projectId,
                threadId: thread.id,
                subject: thread.title,
                line: RemoteActivity.createdThreadLine(thread.permissionMode, worktree),
                actor,
              }),
            );
          }),
          dbBoundary("CreateThread"),
        ),
      RenameThread: ({ threadId, title }) =>
        remote(chat.renameThread(threadId, title), threadLine((t) => RemoteActivity.renamedLine(t.title))).pipe(dbBoundary("RenameThread")),
      // The sidebar's pin and delete are the owner's: a remote non-owner may do neither.
      SetThreadPinned: ({ threadId, pinned }) =>
        ownerOnlyUnless(threadId, false).pipe(Effect.andThen(chat.setPinned(threadId, pinned)), dbBoundary("SetThreadPinned")),
      // UI v3 P8d (chat details): the owner's, like pins.
      SetThreadArchived: ({ threadId, archived }) =>
        ownerOnlyUnless(threadId, false).pipe(Effect.andThen(chat.setArchived(threadId, archived)), dbBoundary("SetThreadArchived")),
      // It is private again there, and its starter may not have that project: what anyone has open of it ends.
      MoveThreadToProject: ({ threadId, projectId }) =>
        ownerOnlyUnless(threadId, false).pipe(
          Effect.andThen(chat.moveToProject(threadId, projectId)),
          Effect.tap(() => registry.endThread(threadId)),
          dbBoundary("MoveThreadToProject"),
        ),
      PlaceThread: ({ threadId, pinned, order }) =>
        ownerOnlyUnless(threadId, false).pipe(Effect.andThen(chat.placeThread(threadId, pinned, order)), dbBoundary("PlaceThread")),
      SetThreadTriage: ({ threadId, mark }) =>
        ownerOnlyUnless(threadId, false).pipe(Effect.andThen(chat.setTriage(threadId, mark)), dbBoundary("SetThreadTriage")),
      // The owner's, or its starter's. Written first, then what other people have open of it ends.
      SetThreadShared: ({ threadId, shared }) =>
        currentRemote.pipe(
          Effect.flatMap((caller) => chat.setShared(threadId, shared, caller === undefined || caller.isOwner ? undefined : caller.accountId)),
          Effect.tap((thread) => (shared ? Effect.void : registry.endThread(threadId, thread.startedBy?.accountId))),
          dbBoundary("SetThreadShared"),
        ),
      SetThreadPinnedFiles: ({ threadId, paths }) =>
        ownerOnlyUnless(threadId, false).pipe(Effect.andThen(chat.setPinnedFiles(threadId, paths)), dbBoundary("SetThreadPinnedFiles")),
      // A root chat's cards (and their card and review chats) follow it to the new account; a card
      // chat's move moves its card (and the card's other chats) with it.
      SetThreadAccount: ({ threadId, accountId }) =>
        ownerOnlyUnless(threadId, false).pipe(
          Effect.andThen(board.setChatAccount(threadId, accountId)),
          dbBoundary("SetThreadAccount"),
        ),
      ListThreadAccounts: ({ threadId, agent }) =>
        Effect.gen(function* () {
          const now = yield* chat.threadNow(threadId);
          const kind = accountKindOf(agent ?? now.agent);
          const used = kind === accountKindOf(now.agent) ? now.accountId : null;
          return { accounts: (yield* accounts.list()).filter((a) => a.kind === kind), accountId: used ?? (yield* accounts.defaultFor(kind)).id };
        }).pipe(dbBoundary("ListThreadAccounts")),
      DeleteThread: ({ threadId }) =>
        ownerOnlyUnless(threadId, false).pipe(Effect.andThen(chat.deleteThread(threadId)), dbBoundary("DeleteThread")),
      // Owner ruling 2026-12-01 (Task 5b fix round 3): a remote non-owner never puts a thread in a
      // mode that skips asking, and never turns its sandbox off.
      SetPermissionMode: ({ threadId, mode }) =>
        ownerOnlyUnless(threadId, mode === "ask").pipe(
          Effect.andThen(remote(chat.setPermissionMode(threadId, mode), threadLine((t) => RemoteActivity.modeLine(t.permissionMode)))),
          dbBoundary("SetPermissionMode"),
        ),
      // AFT-642: the effort is a cost choice like the model: a remote non-owner may change it.
      SetThreadEffort: ({ threadId, effort }) =>
        ownerOnlyUnless(threadId, true).pipe(Effect.andThen(chat.setEffort(threadId, effort)), dbBoundary("SetThreadEffort")),
      // AFT-651: the same agent's model is a cost choice like the effort (a remote non-owner may
      // change it); another agent or account is whose credentials the chat runs on: the owner's.
      SetThreadAgent: ({ threadId, agent, model, effort, accountId, whenDone }) =>
        Effect.flatMap(isRemoteNonOwner, (remoteNonOwner) => chat.setAgent(threadId, { agent, model, effort, accountId, whenDone, remoteNonOwner })).pipe(
          dbBoundary("SetThreadAgent"),
        ),
      SetThreadSandbox: ({ threadId, sandbox }) =>
        ownerOnlyUnless(threadId, sandbox !== "off").pipe(
          Effect.andThen(remote(chat.setSandbox(threadId, sandbox), threadLine((t) => RemoteActivity.sandboxLine(t.sandbox)))),
          dbBoundary("SetThreadSandbox"),
        ),
      // Attribution (remote-access Task 11): a paired account's message, stop and answer carry it as
      // the actor, named as this host stored it; this Mac's own window carries none.
      // Scheduled tasks §2: the service makes an unattended scheduled chat an ordinary owner chat once
      // the owner's message is accepted (sent now, or sent later from the queue).
      SendMessage: ({ threadId, text, attachmentIds }) =>
        Effect.all([currentActor, currentRemote]).pipe(
          // Task 5b fix round 2: whether the sender is the host's owner (the device tools follow it).
          Effect.flatMap(([actor, remote]) => chat.sendMessage(threadId, text, attachmentIds ?? [], actor, remote?.isOwner === true)),
          dbBoundary("SendMessage"),
        ),
      UndoTurn: ({ threadId, turnId, repos }) => chat.undoTurn(threadId, turnId, repos).pipe(dbBoundary("UndoTurn")),
      EditMessage: ({ threadId, turnId, text, undoChanges }) =>
        currentActor.pipe(
          Effect.flatMap((actor) => chat.editMessage({ threadId, turnId, text, undoChanges: undoChanges === true }, actor)),
          dbBoundary("EditMessage"),
        ),
      SumUpThread: ({ threadId }) => chat.sumUpThread(threadId).pipe(dbBoundary("SumUpThread")),
      SummarizeThread: ({ threadId }) =>
        Effect.flatMap(currentActor, (actor) => chat.summarizeThread(threadId, actor?.accountId)).pipe(dbBoundary("SummarizeThread")),
      ForkThread: ({ threadId, turnId }) => chat.forkThread(threadId, turnId).pipe(dbBoundary("ForkThread")),
      // Queued as the sender, like `SendMessage`: the turn it starts later runs as theirs.
      QueueMessage: ({ threadId, text, attachmentIds, sendAt }) =>
        Effect.all([currentActor, currentRemote]).pipe(
          Effect.flatMap(([actor, remote]) => chat.queueMessage(threadId, text, attachmentIds ?? [], actor, remote?.isOwner === true, sendAt)),
          dbBoundary("QueueMessage"),
        ),
      // A non-owner acts only on what they queued (the turn runs as its sender): the service checks.
      RemoveQueuedMessage: ({ threadId, id }) =>
        Effect.flatMap(queueCaller, (caller) => chat.removeQueued(threadId, id, caller)).pipe(dbBoundary("RemoveQueuedMessage")),
      TakeQueuedMessage: ({ threadId, id }) =>
        Effect.flatMap(queueCaller, (caller) => chat.takeQueued(threadId, id, caller)).pipe(dbBoundary("TakeQueuedMessage")),
      SendQueuedNow: ({ threadId, stopTurn }) =>
        Effect.gen(function* () {
          const stops = stopTurn === true && (yield* mayStop(threadId));
          return yield* chat.sendQueuedNow(threadId, yield* queueCaller, stops, yield* currentActor);
        }).pipe(dbBoundary("SendQueuedNow")),
      InterruptTurn: ({ threadId }) =>
        Effect.gen(function* () {
          if (yield* mayStop(threadId)) yield* board.interruptTurn(threadId, yield* currentActor);
        }).pipe(
          Effect.catchTag("NotFound", () => Effect.void),
          dbBoundary("InterruptTurn"),
        ),
      // Whoever may stop the thread's turn may stop one of its subagents.
      StopSubagent: ({ threadId, runId }) => chat.stopSubagent(threadId, runId).pipe(dbBoundary("StopSubagent")),
      StopBackgroundJob: ({ threadId, jobId }) =>
        chat.stopBackgroundJob(threadId, jobId).pipe(Effect.asVoid, dbBoundary("StopBackgroundJob")),
      RespondToApproval: ({ threadId, requestId, decision, answers, mode, feedback }) =>
        currentActor.pipe(
          Effect.flatMap((actor) =>
            Effect.flatMap(currentRemote, (remote) =>
              chat.respondToApproval(threadId, requestId, decision, actor, remote?.isOwner === true, answers, {
                ...(mode === undefined ? {} : { mode }),
                ...(feedback === undefined ? {} : { feedback }),
              }),
            ),
          ),
          dbBoundary("RespondToApproval"),
        ),
      // iPhone M4: a paired device watching the thread gets no push for its finished turns.
      SubscribeThread: ({ threadId, afterSeq }) =>
        Stream.unwrap(
          Effect.map(currentRemote, (caller) => {
            const guest = caller !== undefined && caller.isOwner !== true;
            const stream = Stream.unwrap(
              (guest ? callsOfTool(threadId, USE_KEY).pipe(Effect.provideContext(db)) : Effect.succeed([])).pipe(
                Effect.map((calls) => threadEventsFor(caller, Stream.unwrap(chat.subscribeThread(threadId, afterSeq)), calls)),
              ),
            );
            return caller === undefined || Option.isNone(watchers) ? stream : watchers.value.track(caller.deviceId, threadId, stream);
          }),
        ).pipe(dbBoundaryStream("SubscribeThread")),
    };
  }),
);
