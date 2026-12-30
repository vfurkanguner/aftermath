import { Effect, Schema } from "effect";
import { UsageTotals } from "./usage-totals.js";

/** A thread's origin when it is not Aftermath's own: `terminal`, an imported Claude Code session. */
export const THREAD_ORIGINS = ["terminal"] as const;
export type ThreadOrigin = (typeof THREAD_ORIGINS)[number];

/** A non-negative integer (sequence numbers, cursors, byte sizes and offsets). */
export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

/** Agents the app can run. */
export const AgentId = Schema.Literals(["claude", "codex", "antigravity", "muse", "opencode", "copilot", "cursor", "grok", "kiro", "pi"]);
export type AgentId = typeof AgentId.Type;

/**
 * `plan`: Claude reads and plans, changing nothing, until the owner approves its plan
 * (`ExitPlanMode`); the approval moves the thread to the mode the owner picks.
 */
export const PermissionMode = Schema.Literals(["auto", "ask", "plan"]);
export type PermissionMode = typeof PermissionMode.Type;
export const DEFAULT_PERMISSION_MODE: PermissionMode = "auto";

/**
 * AFT-642: a reasoning effort level. Claude takes `low`…`max`; Codex advertises its own per model
 * (`minimal`, `xhigh`, …), so any short non-empty string is one.
 */
export const EffortLevel = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32));
export type EffortLevel = string;

export const AgentModel = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  /** The efforts the model takes, lowest first; absent: it takes none (no effort control). */
  efforts: Schema.optionalKey(Schema.Array(EffortLevel)),
  /** The effort the agent uses when none is picked (one of `efforts`). */
  defaultEffort: Schema.optionalKey(EffortLevel),
});
export type AgentModel = typeof AgentModel.Type;

const EFFORT_LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
};
/** An effort's label ("high" → "High"); an unknown one capitalised. */
export const effortLabel = (effort: string): string =>
  EFFORT_LABELS[effort] ?? `${effort.slice(0, 1).toUpperCase()}${effort.slice(1)}`;

/**
 * The effort a turn on `model` runs with: the chosen one when the model takes it, else none (the
 * agent's own default). A model that takes no effort never gets one.
 */
export const effortFor = (model: AgentModel | undefined, chosen: string | null | undefined): string | undefined =>
  chosen === null || chosen === undefined || model?.efforts === undefined || !model.efforts.includes(chosen) ? undefined : chosen;

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const CLAUDE_EFFORTS_NO_XHIGH = ["low", "medium", "high", "max"] as const;

export const AgentInfo = Schema.Struct({
  id: AgentId,
  label: Schema.String,
  models: Schema.Array(AgentModel),
  scripted: Schema.Boolean,
});
export type AgentInfo = typeof AgentInfo.Type;

/** The model id that means "omit the SDK `model` option". */
export const DEFAULT_MODEL_ID = "default";

/**
 * The model picker, in order: the CLI's default, the pinned versions (undated ids the CLI takes
 * as `--model`), then the CLI's family aliases, which follow each family's newest version. The
 * aliases also keep every older thread's stored id (`opus`, `sonnet`, `haiku`) labelled.
 */
export const CLAUDE_MODELS: ReadonlyArray<AgentModel> = [
  { id: DEFAULT_MODEL_ID, label: "Default", efforts: CLAUDE_EFFORTS_NO_XHIGH, defaultEffort: "high" },
  { id: "claude-fable-5-2", label: "Fable 5.2", efforts: CLAUDE_EFFORTS, defaultEffort: "high" },
  // 2026-12-23: Opus 5.6 (the SDK knows it from 0.3.357). Its effort levels differ from 5.5's, so
  // the SDK's catalog (`claudeModelsFromSdk`) sets them; these are the fallback.
  { id: "claude-opus-5-6", label: "Opus 5.6", efforts: CLAUDE_EFFORTS, defaultEffort: "high" },
  { id: "claude-opus-5-5", label: "Opus 5.5", efforts: CLAUDE_EFFORTS, defaultEffort: "high" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts: CLAUDE_EFFORTS_NO_XHIGH, defaultEffort: "high" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  { id: "opus", label: "Opus (latest)", efforts: CLAUDE_EFFORTS, defaultEffort: "high" },
  { id: "sonnet", label: "Sonnet (latest)", efforts: CLAUDE_EFFORTS_NO_XHIGH, defaultEffort: "high" },
  { id: "haiku", label: "Haiku (latest)" },
];

/**
 * The Muse model picker, in order: the CLI's default, then Meta's Muse models as `muse acp`
 * lists them in a session's `model` config option (newest first). The ACP adapter replaces this
 * list with the session's own when it differs, so a model Meta adds later shows up on its own.
 */
export const MUSE_MODELS: ReadonlyArray<AgentModel> = [
  { id: DEFAULT_MODEL_ID, label: "Default" },
  { id: "muse-wonder-1.0", label: "Wonder 1.0" },
  { id: "muse-ember-1.1", label: "Ember 1.1" },
  { id: "muse-ember-1.0", label: "Ember 1.0" },
  { id: "muse-spark-1.3", label: "Spark 1.3" },
  { id: "muse-spark-1.2", label: "Spark 1.2" },
];

/** Whether a `projects` row is a user git project or the built-in project-free General workspace. */
export const PROJECT_KINDS = ["project", "general"] as const;
export const ProjectKind = Schema.Literals(PROJECT_KINDS);
export type ProjectKind = typeof ProjectKind.Type;

/** Ids are `crypto.randomUUID()` strings; timestamps are ISO strings. */
export const Project = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  path: Schema.String,
  createdAt: Schema.String,
  /** Absent or `"project"`: a git project; `"general"`: built-in workspace for project-free daily chats. */
  kind: Schema.optionalKey(ProjectKind),
  /**
   * Card keys (2026-12-15): the project's short uppercase key ("AFT"), its cards' keys are
   * "AFT-1", "AFT-2"... Derived from the name on creation, editable in the board's settings.
   * Absent only from an older server.
   */
  cardKey: Schema.optionalKey(Schema.String),
  /**
   * AFT-584: the folder its card and chat worktrees are made in, outside the project folder
   * (shown in the board's settings). Absent only from an older server.
   */
  worktreesDir: Schema.optionalKey(Schema.String),
  /**
   * UI v3 P8a: when the board was archived (ISO). An archived board keeps its cards, chats and
   * settings but leaves the board lists; absent: not archived (or an older server).
   */
  archivedAt: Schema.optionalKey(Schema.String),
  /** UI v3 P8a: the board's icon, one of `BOARD_ICONS` (board.ts); absent: the Aftermath mark. */
  icon: Schema.optionalKey(Schema.String),
  /** Its repositories, its own folder first (under the project's id); absent while that is the only one. */
  repos: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, path: Schema.String }))),
});
export type Project = typeof Project.Type;

/** True when `project` is the built-in General workspace for project-free chats. */
export const isGeneralProject = (project: { readonly kind?: ProjectKind } | null | undefined): boolean =>
  project?.kind === "general";

/**
 * Why a turn failed, when the server or adapter knows a reason the UI acts on. Stored on
 * `turn-failed` as an optional key, so older events still decode.
 */
export const TURN_FAILURE_REASONS = [
  "account-login-required",
  "account-removed",
  "sandbox-unavailable",
] as const;
export type TurnFailureReason = (typeof TURN_FAILURE_REASONS)[number];

/**
 * Thread sandbox values. A chat the owner opens starts with Settings › Sandbox's choice
 * (`newChatSandbox`, off by default); so do the board's (`agentThreadSandbox`). Any other thread
 * the app starts (a scheduled task's, a runner's, the project setup's) starts `"on"`.
 */
export const SANDBOX_MODES = ["on", "off"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

/**
 * Who made a worktree (phase 10 T12): a card's run or a worktree chat's first send. Defined here
 * (re-exported by `board.ts`) so `Thread` can name it without an import cycle.
 */
export const WORKTREE_ORIGINS = ["card", "chat"] as const;
export type WorktreeOrigin = (typeof WORKTREE_ORIGINS)[number];

export const ThreadStatus = Schema.Literals(["idle", "running", "awaiting-approval"]);
export type ThreadStatus = typeof ThreadStatus.Type;

/**
 * An attachment of a queued message: `media.ts`'s `StoredAttachmentRef`, spelled out here because
 * `media.ts` imports this file (a cycle would leave one side undefined at load).
 */
export const QueuedAttachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mime: Schema.String,
  /** An `AttachmentKind`, as a plain string so a kind added later still decodes. */
  kind: Schema.String,
  size: NonNegativeInt,
});
export type QueuedAttachment = typeof QueuedAttachment.Type;

/**
 * A message the owner sent while a turn ran: held by the server, in order, and sent by it once
 * the running turn completes (one per completed turn). Its attachments stay pending until then.
 */
export const QueuedMessage = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(QueuedAttachment),
  createdAt: Schema.String,
});
export type QueuedMessage = typeof QueuedMessage.Type;

/**
 * Why a thread's queue stopped sending on its own: the turn before it `failed` or was
 * `interrupted` (Stop, or the app restarting under it), or the queued message itself could not be
 * sent (`unsent`: an attachment gone, say). It stays paused until the owner presses Send now.
 */
export const QUEUE_PAUSE_REASONS = ["failed", "interrupted", "unsent"] as const;
export type QueuePauseReason = (typeof QUEUE_PAUSE_REASONS)[number];

/** A subagent the running turn started (Claude's `Agent` call), as the sidebar shows it under its chat. */
export const SUBAGENT_RUN_STATES = ["running", "done", "failed"] as const;
export const SubagentRun = Schema.Struct({
  /** The tool call that started it. */
  id: Schema.String,
  /** What it was asked to do, in a few words (the call's `description`). */
  description: Schema.String,
  state: Schema.Literals(SUBAGENT_RUN_STATES),
});
export type SubagentRun = typeof SubagentRun.Type;

/**
 * AFT-571: a background job of a thread. `shell`: a Bash command the agent ran in the background;
 * `subagent`: a background subagent; `board`: a `board_run_job` the server runs itself (it outlives
 * the agent's session). `cut`: still running when the session that owned it ended (its `reason`).
 * `died` (AFT-602): a board job that ended with no exit code: killed, its process vanished, or the
 * app quit or restarted under it (its `reason`, in words).
 */
export const BACKGROUND_JOB_KINDS = ["shell", "subagent", "board"] as const;
export const BACKGROUND_JOB_STATES = ["running", "done", "failed", "cut", "stopped", "died"] as const;
export type BackgroundJobState = (typeof BACKGROUND_JOB_STATES)[number];
export const BackgroundJob = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(BACKGROUND_JOB_KINDS),
  /** The command (a shell or board job), or what a subagent was asked, one line. */
  command: Schema.String,
  /** What it is, in the agent's own few words ("Checkout test"). */
  title: Schema.optionalKey(Schema.String),
  /** What it is doing: how far it is ("6 of 13", read from its output), else what it is for. */
  note: Schema.optionalKey(Schema.String),
  /** The port it serves on, when it is a server: seen listening, never guessed. */
  port: Schema.optionalKey(Schema.Int),
  /** The turn it was started in, while it runs. */
  turnId: Schema.optionalKey(Schema.String),
  startedAt: Schema.String,
  state: Schema.Literals(BACKGROUND_JOB_STATES),
  /** Why it was cut or died, in words ("the chat was closed"); absent unless `cut` or `died`. */
  reason: Schema.optionalKey(Schema.String),
  /** A finished board job's exit code. */
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});
export type BackgroundJob = typeof BackgroundJob.Type;

/** A background job that ended, as the line it leaves in its thread shows it (`Notice.job`). */
export const EndedJob = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(BACKGROUND_JOB_KINDS),
  command: Schema.String,
  title: Schema.optionalKey(Schema.String),
  state: Schema.Literals(["done", "failed", "cut", "stopped", "died"]),
  ranMs: Schema.Number,
  /** The port it served on, when it was a server. */
  port: Schema.optionalKey(Schema.Int),
  reason: Schema.optionalKey(Schema.String),
  /** The last lines it printed; absent when it printed nothing. */
  output: Schema.optionalKey(Schema.String),
  /** Its whole log, on the thread's machine. */
  logFile: Schema.optionalKey(Schema.String),
});
export type EndedJob = typeof EndedJob.Type;

/** Thread move: the other machine of a move (its host id when it has one, so its window can open). */
export const MovePeer = Schema.Struct({
  name: Schema.String,
  hostId: Schema.NullOr(Schema.String),
});
export type MovePeer = typeof MovePeer.Type;
export const THREAD_MOVE_STATES = ["moving", "moved", "arriving"] as const;
export type ThreadMoveState = (typeof THREAD_MOVE_STATES)[number];
/** What `Thread.move` carries: the move's state and the other machine. */
export const ThreadMoveInfo = Schema.Struct({
  state: Schema.Literals(THREAD_MOVE_STATES),
  peer: Schema.NullOr(MovePeer),
});
export type ThreadMoveInfo = typeof ThreadMoveInfo.Type;

/**
 * The owner's own mark on a thread in the sidebar's Status groups. `done`: read and finished; `later`:
 * put away until `until` (ISO), or with no `until` until something changes in it. Both lapse on their
 * own (`triageOf`): nothing has to clear them.
 */
export const ThreadTriage = Schema.Struct({
  state: Schema.Literals(["done", "later"]),
  /** When the owner marked it (ISO): activity after it brings the thread back. */
  at: Schema.String,
  until: Schema.optionalKey(Schema.String),
});
export type ThreadTriage = typeof ThreadTriage.Type;

/** A thread's mark as it holds at `now` (epoch ms): null once activity or its time ended it. */
export const triageOf = (thread: { readonly triage?: ThreadTriage | undefined; readonly updatedAt: string }, now: number): ThreadTriage | null => {
  const mark = thread.triage;
  if (mark === undefined) return null;
  if (mark.until !== undefined) return Date.parse(mark.until) > now ? mark : null;
  return Date.parse(thread.updatedAt) > Date.parse(mark.at) ? null : mark;
};

/** What a thread in `awaiting-approval` asks (its oldest pending request), for the "Needs you" list. */
export const ThreadWaiting = Schema.Struct({
  requestId: Schema.String,
  kind: Schema.Literals(["approval", "question", "plan"]),
  /** In a few words: "Wants to push 3 commits", or the question itself. */
  text: Schema.String,
  /** The whole call (a command, a path, an address), when it is short enough to answer on without opening the thread. */
  detail: Schema.optionalKey(Schema.String),
  /** Someone else a bot is shared with wants it, by name: only the owner answers. */
  by: Schema.optionalKey(Schema.String),
});
export type ThreadWaiting = typeof ThreadWaiting.Type;

/**
 * How a pull request stands. `review`: its checks passed and GitHub still wants a review; `queued`:
 * in the repository's own merge queue; `stuck`: GitHub refused the merge (`note` says why).
 */
export const PULL_STATES = ["checking", "passed", "failed", "conflict", "review", "queued", "stuck", "merged", "closed"] as const;
export const ThreadPull = Schema.Struct({
  repoId: Schema.String,
  name: Schema.String,
  number: NonNegativeInt,
  url: Schema.String,
  state: Schema.Literals(PULL_STATES),
  /** Its checks; `total` 0: the repository has none (while `checking`: none have shown up yet). */
  passed: NonNegativeInt,
  total: NonNegativeInt,
  /** The check that failed, the file in conflict, or why it is stuck; "" when there is nothing to say. */
  note: Schema.String,
  /** The agent works on it; what it changes is pushed when its turn ends. */
  fixing: Schema.Boolean,
  /** The thread changed this repository after the last push. */
  unpushed: Schema.Boolean,
  /** Epoch ms. */
  mergedAt: Schema.NullOr(Schema.Number),
  /** "Take it back": the pull request that undoes the merge. */
  back: Schema.NullOr(Schema.Struct({ number: NonNegativeInt, url: Schema.String, merged: Schema.Boolean })),
});
export type ThreadPull = typeof ThreadPull.Type;
export const ThreadPulls = Schema.Struct({
  /** Nothing merges until every one passes; then all do, in this order. */
  together: Schema.Boolean,
  /** Only the owner can say that they merge now (a repository without checks, one closed on GitHub). */
  asks: Schema.Boolean,
  pulls: Schema.Array(ThreadPull),
  /** The names of the thread's other repositories with changes in no pull request yet: nothing merges by itself meanwhile. */
  more: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type ThreadPulls = typeof ThreadPulls.Type;

export const Thread = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  agent: AgentId,
  model: Schema.String,
  /** AFT-642: the effort the next turn runs with; absent: the model's default. */
  effort: Schema.optionalKey(EffortLevel),
  permissionMode: PermissionMode,
  status: ThreadStatus,
  /** What it waits for, while `status` is `awaiting-approval`; absent from an older host. */
  waiting: Schema.optionalKey(ThreadWaiting),
  /** The account the thread runs on (phase 9); the owner may move a non-card chat to another. */
  accountId: Schema.String,
  /** `off` only behind the owner's confirmed "Unsandboxed" toggle (phase 9). */
  sandbox: Schema.Literals(SANDBOX_MODES),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /**
   * The thread's head seq (the largest event seq it holds; 0 = no event, so no turn yet). Absent
   * from an older server or a payload that does not carry it: unknown, never "empty".
   */
  lastSeq: Schema.optionalKey(NonNegativeInt),
  /**
   * The thread's last turn ended without a reply because of an error (it failed, it was cut by a
   * restart or the watchdog, or it ended with nothing from the agent): the sidebar's ⊗. Absent
   * otherwise, the owner's own Stop included.
   */
  lastTurnErrored: Schema.optionalKey(Schema.Literal(true)),
  /** Absent when the thread has no usage rows. */
  usage: Schema.optionalKey(UsageTotals),
  /**
   * The thread's worktree: a card's (phase 6) or a worktree chat's (phase 10, `origin: "chat"`);
   * absent for a root thread. Never carries a path: the renderer learns a card worktree's path
   * from `GetCard` only. `baseDirty`: the root had uncommitted changes when it was made.
   */
  worktree: Schema.optionalKey(
    Schema.Struct({
      branch: Schema.String,
      cardId: Schema.NullOr(Schema.String),
      origin: Schema.Literals(WORKTREE_ORIGINS),
      baseDirty: Schema.Boolean,
    }),
  ),
  /** The repositories it may change, the project's own first; absent when that is the only one. */
  repos: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))),
  /** The pull requests opened from it, one in each repository; absent when none are. */
  pulls: Schema.optionalKey(ThreadPulls),
  /** Messages waiting for the running turn to end, oldest first; absent when none wait. */
  queue: Schema.optionalKey(Schema.Array(QueuedMessage)),
  /** Set while the queue waits for the owner's Send now; absent while it sends on its own. */
  queuePaused: Schema.optionalKey(Schema.Literals(QUEUE_PAUSE_REASONS)),
  /** Another agent or model that takes over once the running turn ends (`SetThreadAgent`, `whenDone`). */
  switchesTo: Schema.optionalKey(Schema.Struct({ agent: AgentId, model: Schema.String })),
  /** Set while the queue waits for a time of its own (an account's limit opening again): when it goes on. */
  queueResumesAt: Schema.optionalKey(Schema.String),
  /** When the owner pinned it to the top of its project in the sidebar; absent when not pinned. */
  pinnedAt: Schema.optionalKey(Schema.String),
  /**
   * Its place among the pinned threads, or among the others, where the owner put it by hand
   * (`PlaceThread`), smallest first; absent until then. Threads without one come before those with one.
   */
  position: Schema.optionalKey(Schema.Number),
  /** The running turn's subagents, oldest first (in-memory, gone when the turn ends); absent when none. */
  subagents: Schema.optionalKey(Schema.Array(SubagentRun)),
  /** AFT-571: the thread's background jobs still running, oldest first; absent when none. */
  backgroundJobs: Schema.optionalKey(Schema.Array(BackgroundJob)),
  /**
   * The root chat this thread hangs under in the sidebar (a card's chat, or a card's review chat,
   * made from that chat or one of its sub-chats); null for a root. A parent is always a root.
   */
  // Decoding defaults: a newer remote client reads an older host (no version check between paired
  // installs) whose threads lack the key; it decodes as a shown root. Required once decoded.
  parentThreadId: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /**
   * Left out of the sidebar (a review chat, a done card's chat, a card chat no chat made, or one
   * whose parent was deleted). Still in the workspace and still reachable from its card.
   */
  hidden: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /**
   * The card whose main thread this is (`cards.thread_id`); absent for any other thread, review
   * chats included. Plain strings: `board.ts` imports this module.
   */
  card: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      column: Schema.String,
      attention: Schema.NullOr(Schema.String),
      /**
       * The board's own `BoardCard.badge`, `queuePosition` and `liveKind` for this card, filled in
       * by the board service on the workspace stream (the sidebar row says what the board card
       * says). Absent where nothing filled them in (a single thread's view, an older host).
       */
      badge: Schema.optionalKey(Schema.NullOr(Schema.String)),
      queuePosition: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      liveKind: Schema.optionalKey(Schema.NullOr(Schema.String)),
      /** The change waits in Merge for the owner's approval (`strictHeldForOwner`). */
      held: Schema.optionalKey(Schema.Literal(true)),
      /** Card keys (2026-12-15): the card's key, "AFT-12"; filled in with the badge (absent otherwise). */
      key: Schema.optionalKey(Schema.String),
    }),
  ),
  /**
   * Agent import: `terminal` for a chat continued from a Claude Code session started outside
   * Aftermath (its history was imported). Absent for every other thread, and from an older host.
   */
  origin: Schema.optionalKey(Schema.Literals(THREAD_ORIGINS)),
  /**
   * Scheduled tasks: the task whose run opened this chat (absent for every other thread). Its
   * title is the task's at the time the row was read.
   */
  scheduledTask: Schema.optionalKey(Schema.Struct({ id: Schema.String, title: Schema.String })),
  /**
   * Scheduled tasks: the chat runs on the unattended card-turn profile (a scheduled run opened it
   * and the owner has not written in it yet). Absent: an ordinary chat.
   */
  unattended: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Thread move: `moving` (frozen while another machine takes it), `moved` (read-only here, it
   * continues on `peer`), `arriving` (imported here, waiting for the source's commit). Absent: normal.
   */
  move: Schema.optionalKey(ThreadMoveInfo),
  /**
   * UI v3 P8d (chat details): when the owner archived the chat. An archived chat is also `hidden`
   * (out of the sidebar); its details panel unarchives it. Absent: not archived.
   */
  archivedAt: Schema.optionalKey(Schema.String),
  /**
   * UI v3 P8d (chat details): files the owner pinned to the chat, as paths relative to its
   * checkout (`validPinnedFile`), in pin order. Absent when none are pinned.
   */
  pinnedFiles: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The owner's Later or Done mark (read it with `triageOf`: it lapses). Absent: not marked. */
  triage: Schema.optionalKey(ThreadTriage),
  /**
   * Not shared (how every thread starts): only the host's owner and whoever started it read it. To
   * anyone else on the project it does not exist. Absent: everyone on the project reads it, as they
   * do a card's chat; also absent from an older host, whose threads were all read that way.
   */
  private: Schema.optionalKey(Schema.Literal(true)),
  /** The person on the project who started it, by their name here; absent when the owner did. */
  startedBy: Schema.optionalKey(Schema.Struct({ accountId: Schema.String, name: Schema.String })),
  /** The bot whose one conversation this is (`bots.ts`): it is listed with the bots. */
  bot: Schema.optionalKey(Schema.String),
  /** With `bot`: the accounts it is shared with. The owner's to see. */
  people: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type Thread = typeof Thread.Type;

/**
 * Whether a thread can live on without its project, among the daily threads: a plain thread of its
 * own. One with a worktree, an automation, a card or threads under it belongs to the project.
 */
export const canLeaveProject = (
  thread: Pick<Thread, "parentThreadId" | "card" | "worktree" | "scheduledTask" | "move" | "hidden" | "archivedAt">,
  hasChildren: boolean,
): boolean =>
  thread.parentThreadId === null &&
  thread.card === undefined &&
  thread.worktree === undefined &&
  thread.scheduledTask === undefined &&
  thread.move === undefined &&
  !hasChildren &&
  (!thread.hidden || thread.archivedAt !== undefined);

/** At most this many files are pinned to a chat. */
export const PINNED_FILES_MAX = 20;
const PINNED_FILE_MAX_LENGTH = 512;

/**
 * A pinned file's path as stored: relative to the chat's checkout, `/`-separated, no `..` or `.`
 * segment, no empty segment, no control character, at most 512 characters. Leading `./` and a
 * trailing `/` are dropped. `null` when the path is not one.
 */
export const validPinnedFile = (raw: string): string | null => {
  let path = raw.trim().replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  path = path.replace(/\/+$/, "");
  if (path === "" || path.length > PINNED_FILE_MAX_LENGTH || path.startsWith("/") || path.startsWith("~")) return null;
  // oxlint-disable-next-line no-control-regex -- control characters are what it refuses.
  if (/[\u0000-\u001f\u007f]/.test(path)) return null;
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  return path;
};

/**
 * Projects ordered by `createdAt` ascending; threads pinned ones first, each part by `updatedAt`
 * descending. Hidden threads are included, flagged `hidden: true`: only the sidebar leaves them
 * out (the chat panel, header and card drawer read a thread's metadata from here).
 */
export const Workspace = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      project: Project,
      threads: Schema.Array(Thread),
    }),
  ),
});
export type Workspace = typeof Workspace.Type;

export const TITLE_MAX = 120;
const PROMPT_TITLE_MAX = 60;
const FALLBACK_TITLE = "New thread";

/**
 * A pasted attachment's placeholder in a prompt ("[Image #1]", "[Pasted text #2 +40 lines]"): it
 * names nothing, so a title or a notification leaves it out.
 */
export const ATTACHMENT_PLACEHOLDER = /\[(?:Image|Pasted text|File|Video) #\d+[^\]]*\]/gi;

/** `text` without attachment placeholders, its spaces collapsed. */
export const withoutPlaceholders = (text: string): string =>
  text.replace(ATTACHMENT_PLACEHOLDER, " ").replace(/[ \t]+/g, " ").trim();

/** First non-empty line (attachment placeholders left out), trimmed, cut to 60 chars, or "New chat". */
export const titleFromPrompt = (text: string): string => {
  const line = text
    .split(/\r?\n/)
    .map((l) => withoutPlaceholders(l))
    .find((l) => l.length > 0);
  return line === undefined ? FALLBACK_TITLE : line.slice(0, PROMPT_TITLE_MAX);
};
