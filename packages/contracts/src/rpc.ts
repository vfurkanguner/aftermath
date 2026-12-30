import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { QuestionAnswers } from "./events.js";
import { AccessGuard, AccessRpcs } from "./access.js";
import { ACCOUNT_STATUSES, AccountInvalid, AccountKind, AccountNotFound, AccountRpcs } from "./accounts.js";
import { AppRpcs } from "./app.js";
import { BoardRpcs, WorktreeError } from "./board.js";
import { BookmarkRpcs } from "./bookmarks.js";
import { BoardSharingRpcs } from "./board-sharing.js";
import { NoteRpcs } from "./notes.js";
import { AutomationRpcs } from "./automations.js";
import { RepoRpcs } from "./repos.js";
import { ForgeRpcs } from "./forges.js";
import { OutsideAgentRpcs } from "./outside-agents.js";
import { ArtifactRpcs } from "./artifacts.js";
import { GuestRpcs } from "./guest.js";
import { FrameRpcs } from "./browser.js";
import { ComputerRpcs } from "./computer.js";
import { McpAppRpcs } from "./mcp-apps.js";
import { McpServerRpcs } from "./mcp-servers.js";
import { SkillsRpcs } from "./skills.js";
import { CommandsRpcs } from "./commands.js";
import { AgentId, AgentInfo, EffortLevel, PermissionMode, Project, QueuedMessage, SANDBOX_MODES, Thread, Workspace } from "./domain.js";
import { DeviceRpcs, SimulatorRpcs } from "./device.js";
import { AuthRpcs } from "./auth.js";
import { RemoteRpcs } from "./remote.js";
import { MachineRpcs } from "./machines.js";
import { SshHostRpcs } from "./ssh-hosts.js";
import { TeamRpcs } from "./teams.js";
import { PushRpcs } from "./push.js";
import { EnvironmentRpcs } from "./environments.js";
import { AgentCredentialRpcs } from "./agent-credentials.js";
import { DockRpcs } from "./dock.js";
import { DiagnosticsRpcs } from "./diagnostics.js";
import { DbError, NotFound, NotGitRepo, OwnerOnlySetting } from "./errors.js";
import { NonNegativeInt, ThreadEvent } from "./events.js";
import { AttachmentRejected, MediaRpcs } from "./media.js";
import { OutsideSessionRpcs } from "./outside-sessions.js";
import { ThreadMoveRpcs } from "./thread-move.js";
import { ReviewRpcs } from "./review.js";
import { ScheduledRpcs } from "./scheduled.js";
import { ScmRpcs } from "./scm.js";
import { EditorRpcs } from "./editor.js";
import { SearchRpcs } from "./search.js";
import { SessionSearchRpcs } from "./session-search.js";
import { SettingsRpcs } from "./settings.js";
import { ResourceRpcs } from "./resources.js";
import { TerminalRpcs } from "./terminal.js";
import { PortRpcs } from "./ports.js";
import { UsageRpcs } from "./usage.js";

export { DbError, NotFound, NotGitRepo, StorageError } from "./errors.js";

export class InvalidTitle extends Schema.TaggedError<InvalidTitle>()("InvalidTitle", {
  reason: Schema.String,
}) {}
/** `SummarizeThread` failed; `message` says why, as the thread shows it. */
export class SummaryFailed extends Schema.TaggedError<SummaryFailed>()("SummaryFailed", {
  message: Schema.String,
}) {}
/** Where a thread stands, for the person coming back to it. Nothing stores it. */
export const ThreadSummary = Schema.Struct({
  about: Schema.String,
  done: Schema.Array(Schema.String),
  left: Schema.Array(Schema.String),
});
export type ThreadSummary = typeof ThreadSummary.Type;
export class ThreadBusy extends Schema.TaggedError<ThreadBusy>()("ThreadBusy", {
  threadId: Schema.String,
}) {}
/**
 * `DeleteThread` refused: the thread is the chat of a card that is In progress, Review or Test (the
 * board still runs on it). A card in Backlog, To do or Done lets its chat go; it gets a fresh one
 * when it runs again.
 */
export class ThreadOnActiveCard extends Schema.TaggedError<ThreadOnActiveCard>()("ThreadOnActiveCard", {
  threadId: Schema.String,
  cardId: Schema.String,
}) {}
/**
 * UI v3 P8d: archive or move-to-project refused for what the thread is. `card`: a card's chat (the
 * board owns it); `sub-chat`: it hangs under another chat; `worktree`: it works in its own
 * worktree, which belongs to its project; `has-sub-chats`: chats hang under it (they would stay
 * behind); `same-project`: it is already there; `scheduled`: a scheduled task's chat (the task is its project's).
 */
export const THREAD_ACTION_REFUSALS = ["card", "sub-chat", "worktree", "has-sub-chats", "same-project", "scheduled"] as const;
export class ThreadActionRefused extends Schema.TaggedError<ThreadActionRefused>()("ThreadActionRefused", {
  threadId: Schema.String,
  reason: Schema.Literals(THREAD_ACTION_REFUSALS),
}) {}
/**
 * AFT-651: `SetThreadAgent` refused. `running`: a turn runs (`busy`) or the old agent still runs
 * background jobs or subagents that the switch would end (`background`); `card-run`: a card run
 * holds the chat. `message` says it as the chat shows it.
 */
export const AGENT_SWITCH_REFUSALS = ["busy", "background", "card-run", "moving"] as const;
export class AgentSwitchRefused extends Schema.TaggedError<AgentSwitchRefused>()("AgentSwitchRefused", {
  threadId: Schema.String,
  reason: Schema.Literals(AGENT_SWITCH_REFUSALS),
  message: Schema.String,
}) {}
/**
 * `UndoTurn` changed nothing: `busy` a turn runs in that folder; `moved` commits were made since;
 * `changed` a file is no longer as the turn left it (`file`); `gone` nothing is kept for this turn
 * (too old, or undone already); `failed` git could not do it.
 */
export class TurnUndoRefused extends Schema.TaggedError<TurnUndoRefused>()("TurnUndoRefused", {
  reason: Schema.Literals(["busy", "moved", "changed", "gone", "failed"]),
  file: Schema.optionalKey(Schema.String),
}) {}
/** `SetThreadPinnedFiles`: a path that is not a checkout-relative file path, or too many. */
export class InvalidPinnedFiles extends Schema.TaggedError<InvalidPinnedFiles>()("InvalidPinnedFiles", {
  reason: Schema.Literals(["path", "too-many"]),
}) {}
export class ApprovalNotPending extends Schema.TaggedError<ApprovalNotPending>()(
  "ApprovalNotPending",
  { requestId: Schema.String },
) {}

/**
 * Task 5b fix round 3 (owner ruling 2026-12-01, "sadece ben"): only the owner answers a
 * `device-install` request (this Mac's window, or the owner's own remote Mac).
 */
export class ApprovalOwnerOnly extends Schema.TaggedError<ApprovalOwnerOnly>()("ApprovalOwnerOnly", {
  requestId: Schema.String,
}) {}

/** Task 5b fix round 3 (the same ruling); defined in `errors.ts` (round 4: `board.ts` names it too). */
export { OwnerOnlySetting } from "./errors.js";

/**
 * The decisions the owner can send; `cancelled` is server-only.
 * `approve-always` on a request whose `allowAlways` is false (e.g. an
 * outside-cwd write) is treated as a single `approve`: nothing is remembered. `approve-folder`
 * (auto-mode approvals) remembers the request's `folder` when its `allowAlways` is `"folder"`.
 * `approve-worktrees` remembers its `worktreesFolder` (all Claude Code worktrees of the repo), else
 * is a single `approve`; it is recorded as `approve-folder`.
 */
export const ApprovalDecision = Schema.Literals(["approve", "approve-always", "approve-folder", "approve-worktrees", "deny"]);
export type ApprovalDecision = typeof ApprovalDecision.Type;

/** One account a new chat may run on, as `GetNewChatOptions` shows it (no paths, no identity). */
export const NewChatAccount = Schema.Struct({
  id: Schema.String,
  kind: AccountKind,
  /** `accountLabel`: who is logged in on it, else its stored name. */
  label: Schema.String,
  isDefault: Schema.Boolean,
  status: Schema.Literals(ACCOUNT_STATUSES),
});
export type NewChatAccount = typeof NewChatAccount.Type;

/**
 * What a new chat (or card) offers, with the Mac composer's defaults (iPhone new-chat spec §12):
 * the first agent, its first model, `auto`, the default account, no worktree. A remote non-owner
 * gets no accounts (its chat runs on the host's default) and `ask` (what `CreateThread` makes it).
 */
export const NewChatOptions = Schema.Struct({
  agents: Schema.Array(AgentInfo),
  accounts: Schema.Array(NewChatAccount),
  defaults: Schema.Struct({
    agent: AgentId,
    model: Schema.String,
    permissionMode: PermissionMode,
    worktree: Schema.Boolean,
  }),
});
export type NewChatOptions = typeof NewChatOptions.Type;

export const ChatRpcs = RpcGroup.make(
  Rpc.make("GetAgents", { payload: {}, success: Schema.Array(AgentInfo) }),
  /** Contract 1.2: the new-chat sheet's choices and defaults (`open`; accounts only for the owner). */
  Rpc.make("GetNewChatOptions", { payload: {}, success: NewChatOptions, error: DbError }),
  /** Emits immediately, then after every project/thread change. */
  Rpc.make("WatchWorkspace", { payload: {}, success: Workspace, error: DbError, stream: true }),
  /** Idempotent on the realpath. */
  Rpc.make("AddProject", {
    payload: { path: Schema.String },
    success: Project,
    error: Schema.Union([NotGitRepo, DbError]),
  }),
  Rpc.make("CreateThread", {
    payload: {
      /** Absent or null: creates a project-free General (daily activity) chat. */
      projectId: Schema.optionalKey(Schema.NullOr(Schema.String)),
      agent: AgentId,
      model: Schema.String,
      /** AFT-642: the effort its turns run with; absent: the model's default. */
      effort: Schema.optionalKey(EffortLevel),
      permissionMode: PermissionMode,
      title: Schema.String,
      /**
       * A non-removed account of `agent`'s kind, fixed for the thread's life. Absent: the
       * settings' default account of that kind (callers from before phase 9 send none).
       */
      accountId: Schema.optionalKey(Schema.String),
      /**
       * Phase 10 T12: `true` makes the thread's own worktree first (phase 6's engine, from the
       * root's HEAD, under the project lock) and binds it in the thread's insert. A git
       * precondition fails `WorktreeError` (`unsafe-repo`, `not-git`, `no-commits`, …) with
       * nothing created. Absent or `false`: an ordinary root thread, no git call.
       */
      worktree: Schema.optionalKey(Schema.Boolean),
      /** The project's other repositories it may change (`Project.repos`); any makes it a worktree thread. */
      repos: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(12))),
    },
    success: Thread,
    error: Schema.Union([NotFound, InvalidTitle, AccountNotFound, AccountInvalid, WorktreeError, DbError]),
  }),
  /**
   * The title is trimmed and must be 1..TITLE_MAX long. Refused (`ThreadBusy`) while a thread move
   * holds the thread: the other machine has its copy, a change here would be lost.
   */
  Rpc.make("RenameThread", {
    payload: { threadId: Schema.String, title: Schema.String },
    success: Thread,
    error: Schema.Union([NotFound, InvalidTitle, ThreadBusy, DbError]),
  }),
  /**
   * Pins the thread to the top of its project in the sidebar, or unpins it. Pinning an already
   * pinned thread keeps its first pin time. Does not bump `updatedAt`. Only a shown root is pinned:
   * pinning a nested (`parentThreadId` set) or hidden thread is a no-op that returns the thread as
   * it is. A remote non-owner may not (`OwnerOnlySetting`).
   */
  Rpc.make("SetThreadPinned", {
    payload: { threadId: Schema.String, pinned: Schema.Boolean },
    success: Thread,
    error: Schema.Union([NotFound, OwnerOnlySetting, DbError]),
  }),
  /**
   * Puts the thread where the owner dropped it: pinned or not (as `SetThreadPinned`), and at its
   * place in `order`, the ids of that part of the list as they now stand. A thread of the part that
   * `order` lacks (it came meanwhile) keeps its place, if it had one. Does not bump `updatedAt`. A
   * nested or hidden thread cannot be pinned: then nothing changes. A remote non-owner may not
   * (`OwnerOnlySetting`).
   */
  Rpc.make("PlaceThread", {
    payload: { threadId: Schema.String, pinned: Schema.Boolean, order: Schema.Array(Schema.String) },
    success: Thread,
    error: Schema.Union([NotFound, OwnerOnlySetting, DbError]),
  }),
  /**
   * UI v3 P8d (chat details): archives the chat (it leaves the sidebar, `hidden` and `archivedAt`
   * set, and is unpinned) or brings it back. Does not bump `updatedAt`. Refused while a turn runs
   * (`ThreadBusy`), for a card's chat or a sub-chat (`ThreadActionRefused`), and for a remote
   * non-owner (`OwnerOnlySetting`). Unarchiving is never refused for what the thread is.
   */
  Rpc.make("SetThreadArchived", {
    payload: { threadId: Schema.String, archived: Schema.Boolean },
    success: Thread,
    error: Schema.Union([NotFound, ThreadBusy, ThreadActionRefused, OwnerOnlySetting, DbError]),
  }),
  /**
   * Marks the thread Done or Later in the sidebar's Status groups, or clears the mark (`null`).
   * `until` is when Later brings it back (ISO); without it, the next change in it does. Does not
   * bump `updatedAt`. Only a shown root is marked: a nested or hidden thread is a no-op that returns
   * the thread as it is. A remote non-owner may not (`OwnerOnlySetting`).
   */
  Rpc.make("SetThreadTriage", {
    payload: {
      threadId: Schema.String,
      mark: Schema.NullOr(
        Schema.Struct({ state: Schema.Literals(["done", "later"]), until: Schema.optionalKey(Schema.String) }),
      ),
    },
    success: Thread,
    error: Schema.Union([NotFound, OwnerOnlySetting, DbError]),
  }),
  /**
   * Shares the thread with everyone on its project, or takes it back. A thread starts unshared: only
   * the owner and whoever started it read it, anyone else gets what a missing thread gets. Taken back,
   * what others had open of it ends. Does not bump `updatedAt`. A card's chat or a sub-chat is the
   * board's: it cannot be taken back (`ThreadActionRefused`). From a remote non-owner only for a thread
   * they started (`OwnerOnlySetting`).
   */
  Rpc.make("SetThreadShared", {
    payload: { threadId: Schema.String, shared: Schema.Boolean },
    success: Thread,
    error: Schema.Union([NotFound, ThreadActionRefused, OwnerOnlySetting, DbError]),
  }),
  /**
   * UI v3 P8d (chat details): moves a root chat to another project. Its next turn runs in that
   * project's folder; a Claude session's transcript is copied to the CLI's folder for the new
   * path, else the next turn starts a fresh session with a notice. Refused while a turn runs or a
   * thread move holds it (`ThreadBusy`), for a card chat, a sub-chat, a worktree chat or a chat with
   * sub-chats, a scheduled task's chat, or to its own project (`ThreadActionRefused`); `NotFound` for an unknown project. A
   * remote non-owner may not (`OwnerOnlySetting`).
   */
  Rpc.make("MoveThreadToProject", {
    payload: { threadId: Schema.String, projectId: Schema.NullOr(Schema.String) },
    success: Thread,
    error: Schema.Union([NotFound, ThreadBusy, ThreadActionRefused, OwnerOnlySetting, DbError]),
  }),
  /**
   * UI v3 P8d (chat details): the chat's pinned files, the whole list in order (`[]` unpins all).
   * Each path is checked and normalised by `validPinnedFile`; duplicates keep their first place; at
   * most `PINNED_FILES_MAX`. The files are not read: a pinned path may not exist (yet).
   */
  Rpc.make("SetThreadPinnedFiles", {
    payload: { threadId: Schema.String, paths: Schema.Array(Schema.String) },
    success: Thread,
    error: Schema.Union([NotFound, InvalidPinnedFiles, OwnerOnlySetting, DbError]),
  }),
  /**
   * Moves the thread to another live account of its agent's kind, from its next turn. Its session
   * transcript is copied into the new account's config dir so the next turn resumes it; when that
   * copy is missing, the turn starts a fresh session with a notice (as a pruned session does).
   * Refused while a turn runs (`ThreadBusy`) and for a card's chat (`AccountInvalid("in-use")`:
   * the card fixes its account). A remote non-owner may not (`OwnerOnlySetting`).
   */
  Rpc.make("SetThreadAccount", {
    payload: { threadId: Schema.String, accountId: Schema.String },
    success: Thread,
    error: Schema.Union([NotFound, ThreadBusy, AccountNotFound, AccountInvalid, OwnerOnlySetting, DbError]),
  }),
  /**
   * Deletes the thread with its events, attachments, queue, usage and bookmarks. Refused while a
   * turn runs (`ThreadBusy`: stop it first) or while it is an active card's chat
   * (`ThreadOnActiveCard`). Its worktree, if any, is kept on disk: a worktree chat's becomes an
   * orphan the board lists for removal. The card chats under it are hidden and unlinked
   * (`parentThreadId` becomes null); they stay reachable from their cards and their runs go on. A
   * remote non-owner may not (`OwnerOnlySetting`).
   */
  Rpc.make("DeleteThread", {
    payload: { threadId: Schema.String },
    error: Schema.Union([NotFound, ThreadBusy, ThreadOnActiveCard, OwnerOnlySetting, DbError]),
  }),
  /**
   * Takes effect on the next tool decision, including in a running turn. Refused (`ThreadBusy`)
   * while a thread move holds the thread.
   */
  Rpc.make("SetPermissionMode", {
    payload: { threadId: Schema.String, mode: PermissionMode },
    success: Thread,
    error: Schema.Union([NotFound, OwnerOnlySetting, ThreadBusy, DbError]),
  }),
  /**
   * AFT-651: switches the thread's agent and model (and effort, and account). The same agent: the
   * next turn runs on the new model in the same session. Another agent: the thread moves to that
   * agent's account (`accountId`, else its default), its old session is dropped, and the next
   * message starts a fresh session with a context handoff (a summary of the older turns and the
   * recent ones verbatim, built from the event log), marked by an `agent-switched` event. Refused
   * while a turn, a background job or a subagent runs (`AgentSwitchRefused`, with the reason).
   * `whenDone`: a running turn is no refusal, the switch waits for its end and goes before the
   * queue (`Thread.switchesTo`); the thread's own agent and model drop one that waits.
   */
  Rpc.make("SetThreadAgent", {
    payload: {
      threadId: Schema.String,
      agent: AgentId,
      model: Schema.String,
      effort: Schema.optionalKey(Schema.NullOr(EffortLevel)),
      accountId: Schema.optionalKey(Schema.String),
      whenDone: Schema.optionalKey(Schema.Boolean),
    },
    success: Thread,
    error: Schema.Union([NotFound, AgentSwitchRefused, AccountNotFound, AccountInvalid, OwnerOnlySetting, DbError]),
  }),
  /**
   * AFT-642: the effort the thread's next turn runs with (`null`: the model's default). Allowed
   * while a turn runs: that turn keeps its own. Refused (`ThreadBusy`) while a thread move holds it.
   */
  Rpc.make("SetThreadEffort", {
    payload: { threadId: Schema.String, effort: Schema.NullOr(EffortLevel) },
    success: Thread,
    error: Schema.Union([NotFound, OwnerOnlySetting, ThreadBusy, DbError]),
  }),
  /**
   * Takes effect from the next turn; `off` disables the Bash sandbox explicitly. Refused
   * (`ThreadBusy`) while a thread move holds the thread.
   */
  Rpc.make("SetThreadSandbox", {
    payload: { threadId: Schema.String, sandbox: Schema.Literals(SANDBOX_MODES) },
    success: Thread,
    error: Schema.Union([NotFound, OwnerOnlySetting, ThreadBusy, DbError]),
  }),
  /**
   * Returns once `user-message` and `turn-started` are persisted. Duplicate ids in
   * `attachmentIds` are de-duplicated, keeping the first occurrence; the
   * `MAX_ATTACHMENTS_PER_MESSAGE` limit applies after de-duplication.
   */
  Rpc.make("SendMessage", {
    payload: {
      threadId: Schema.String,
      text: Schema.String,
      attachmentIds: Schema.optionalKey(Schema.Array(Schema.String)),
    },
    success: Schema.Struct({ turnId: Schema.String }),
    error: Schema.Union([NotFound, ThreadBusy, AttachmentRejected, DbError]),
  }),
  /**
   * Sends `text` in the place of an earlier message: the turns from `turnId` on are taken back (see
   * `turns-rewound`) and the agent starts again from the ones before it. The message's attachments
   * go with it. `undoChanges` first puts back the files those turns changed, latest first, and
   * sends nothing if one of them cannot be. A card's thread refuses (`ThreadActionRefused`).
   */
  Rpc.make("EditMessage", {
    payload: {
      threadId: Schema.String,
      turnId: Schema.String,
      text: Schema.String,
      undoChanges: Schema.optionalKey(Schema.Boolean),
    },
    success: Schema.Struct({ turnId: Schema.String }),
    error: Schema.Union([NotFound, ThreadBusy, AttachmentRejected, ThreadActionRefused, TurnUndoRefused, DbError]),
  }),
  /**
   * A new thread in the same project, on the same agent, that starts with this one's turns up to
   * and including `turnId`. The original is left as it is; no file changes.
   */
  Rpc.make("ForkThread", {
    payload: { threadId: Schema.String, turnId: Schema.String },
    success: Thread,
    error: Schema.Union([NotFound, DbError]),
  }),
  /**
   * Makes room in the agent's context: its session ends, and the next message starts one that gets
   * the turns so far summed up (`thread-summed-up`). The thread's messages stay. Refused while a
   * turn or a background job runs.
   */
  Rpc.make("SumUpThread", {
    payload: { threadId: Schema.String },
    error: Schema.Union([NotFound, ThreadBusy, DbError]),
  }),
  /**
   * "Summarize for me": sums the thread up for the caller, in a separate read-only model call on
   * the thread's own account. The thread, its session and its agent are untouched.
   */
  Rpc.make("SummarizeThread", {
    payload: { threadId: Schema.String },
    success: ThreadSummary,
    error: Schema.Union([NotFound, SummaryFailed, DbError]),
  }),
  /**
   * Puts a message at the end of the thread's queue (`Thread.queue`) instead of sending it: the
   * server sends it once the turns before it completed. On an idle thread whose queue is not
   * paused it is sent at once, so a turn that ended just before this call never strands it.
   * Attachments are checked now (as `SendMessage` would) and stay pending until it is sent; one
   * already queued in another message is `already-sent`. With `sendAt` (an ISO time to come) the
   * queue waits until then, also over a restart; Send now goes before it.
   */
  Rpc.make("QueueMessage", {
    payload: {
      threadId: Schema.String,
      text: Schema.String,
      attachmentIds: Schema.optionalKey(Schema.Array(Schema.String)),
      sendAt: Schema.optionalKey(Schema.String),
    },
    success: Schema.Struct({ id: Schema.String }),
    error: Schema.Union([NotFound, AttachmentRejected, DbError]),
  }),
  /**
   * Drops a queued message and discards its attachments. `NotFound` once it is sent or gone. A
   * paired non-owner may only drop, take or send now messages they queued themselves
   * (`OwnerOnlySetting`): a queued message's turn runs as its sender.
   */
  Rpc.make("RemoveQueuedMessage", {
    payload: { threadId: Schema.String, id: Schema.String },
    error: Schema.Union([NotFound, OwnerOnlySetting, DbError]),
  }),
  /**
   * Takes a queued message out for editing: it leaves the queue and is returned with its
   * attachments, which stay pending for the composer to send again. `NotFound` once it is sent.
   */
  Rpc.make("TakeQueuedMessage", {
    payload: { threadId: Schema.String, id: Schema.String },
    success: QueuedMessage,
    error: Schema.Union([NotFound, OwnerOnlySetting, DbError]),
  }),
  /**
   * Resumes a paused queue: its first message is sent now if no turn runs, the rest as before. A
   * non-owner may resume it only when that first message is their own. With `stopTurn`, a running
   * turn the owner started is stopped first and the message goes in its place (an older host
   * ignores it: the message waits for the turn's end).
   */
  Rpc.make("SendQueuedNow", {
    payload: { threadId: Schema.String, stopTurn: Schema.optional(Schema.Boolean) },
    error: Schema.Union([NotFound, OwnerOnlySetting, DbError]),
  }),
  /** A no-op when nothing runs. */
  Rpc.make("InterruptTurn", { payload: { threadId: Schema.String }, error: DbError }),
  /**
   * Puts the files a finished turn changed back as they were before it (its `turn-changes` event
   * says `undo`), and records it in the thread (`turn-undone`). All of them or none.
   */
  Rpc.make("UndoTurn", {
    payload: {
      threadId: Schema.String,
      turnId: Schema.String,
      /** Only in these repositories of a thread that changed several; absent: in all. */
      repos: Schema.optionalKey(Schema.Array(Schema.String)),
    },
    error: Schema.Union([NotFound, TurnUndoRefused, DbError]),
  }),
  /**
   * Stops one of the thread's subagents (`runId`: its sidebar line's `SubagentRun.id`). Stop on the
   * turn spares background subagents; this is how one is stopped. A no-op when it is not running.
   */
  Rpc.make("StopSubagent", { payload: { threadId: Schema.String, runId: Schema.String }, error: DbError }),
  /** AFT-571: stops one of the thread's board jobs (`BackgroundJob.id`, its whole process group). A no-op when it is not running. */
  Rpc.make("StopBackgroundJob", { payload: { threadId: Schema.String, jobId: Schema.String }, error: DbError }),
  /** `approve-always` on a request with `allowAlways: false` counts as a single `approve`. */
  Rpc.make("RespondToApproval", {
    payload: {
      threadId: Schema.String,
      requestId: Schema.String,
      decision: ApprovalDecision,
      /** A question's answers (`approve` on an `AskUserQuestion` request); ignored on any other request. */
      answers: Schema.optionalKey(QuestionAnswers),
      /** A plan's approval (`ExitPlanMode`): the mode to go on in (`auto` or `ask`). */
      mode: Schema.optionalKey(PermissionMode),
      /** A plan sent back (`deny` on `ExitPlanMode`): what to change, handed to Claude. */
      feedback: Schema.optionalKey(Schema.String),
    },
    error: Schema.Union([ApprovalNotPending, ApprovalOwnerOnly, DbError]),
  }),
  /** Replays persisted events with `seq > afterSeq`, then live events, gapless and without duplicates. */
  Rpc.make("SubscribeThread", {
    payload: { threadId: Schema.String, afterSeq: NonNegativeInt },
    success: ThreadEvent,
    error: Schema.Union([NotFound, DbError]),
    stream: true,
  }),
);

/** The group the server serves and the web client uses. */
export const AftermathRpcs = AppRpcs.merge(
  ChatRpcs,
  MediaRpcs,
  FrameRpcs,
  McpAppRpcs,
  McpServerRpcs,
  SkillsRpcs,
  CommandsRpcs,
  DockRpcs,
  DiagnosticsRpcs,
  TerminalRpcs,
  PortRpcs,
  ResourceRpcs,
  ReviewRpcs,
  UsageRpcs,
  BoardRpcs,
  AccountRpcs,
  SettingsRpcs,
  SearchRpcs,
  SessionSearchRpcs,
  BookmarkRpcs,
  BoardSharingRpcs,
  NoteRpcs,
  ArtifactRpcs,
  GuestRpcs,
  DeviceRpcs,
  SimulatorRpcs,
  AuthRpcs,
  RemoteRpcs,
  MachineRpcs,
  SshHostRpcs,
  TeamRpcs,
  AccessRpcs,
  OutsideSessionRpcs,
  ScmRpcs,
  EditorRpcs,
  ScheduledRpcs,
  OutsideAgentRpcs,
  ForgeRpcs,
  AutomationRpcs,
  RepoRpcs,
  ThreadMoveRpcs,
  PushRpcs,
  EnvironmentRpcs,
  AgentCredentialRpcs,
  ComputerRpcs,
).middleware(AccessGuard);
