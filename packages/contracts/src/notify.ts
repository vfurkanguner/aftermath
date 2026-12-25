import { Schema } from "effect";

/*
 * macOS notifications (phase 9, spec §10.6 rulings 1-5). Browser-safe: Schema only. The server
 * decides and posts `SERVER_TO_SHELL` messages over the utility-process `parentPort` (see
 * `app.ts`); the desktop main shows them. Notification text is a fixed phrase plus names only.
 */

export const NOTIFY_KINDS = ["approval", "turn-completed", "turn-failed"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

/** `background`: only while the window is not focused/visible. `background-or-hidden`: also when the thread has no visible panel. */
export const NOTIFY_WHEN = ["background", "background-or-hidden"] as const;
export type NotifyWhen = (typeof NOTIFY_WHEN)[number];

export const NOTIFY_TITLE_MAX = 64;
export const NOTIFY_BODY_MAX = 160;
/** Thread ids one `ReportPresence` may name (and card ids, and board project ids, each). */
export const PRESENCE_THREADS_MAX = 32;

/*
 * Cloud 4b (presence): who is looking at a chat, a card or a board of a project right now. Fed by
 * `ReportPresence` (each connection's report, with the caller the host verified) and read with
 * `WatchViewers` (access class `project`: a person sees viewers of granted projects only, and only
 * of that project's chats, cards and board, so no name crosses projects).
 */

/**
 * One viewer. `isOwner`: the host owner (this Mac's own window, or one of the owner's own Macs),
 * with no `accountId`/`name` (clients show the owner as they know them). Otherwise a paired
 * account, named as this host stores it (`remote_accounts.name`), never as a request said.
 */
export const Viewer = Schema.Struct({
  accountId: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  isOwner: Schema.Boolean,
});
export type Viewer = typeof Viewer.Type;

/** The host owner as a viewer. */
export const OWNER_VIEWER: Viewer = { accountId: null, name: null, isOwner: true };

/** A viewer's stable key (one entry per person, however many windows or devices they look from). */
export const viewerKey = (v: Viewer): string => (v.isOwner ? "owner" : `account:${v.accountId ?? ""}`);

/**
 * `WatchViewers`' value: the project's viewers now. `people`: everyone looking at any of its chats,
 * cards or its board (owner first, then by name); `threads` / `cards`: per chat and card with at
 * least one viewer (sorted by id). Re-sent only when it changes.
 */
export const ProjectViewers = Schema.Struct({
  projectId: Schema.String,
  people: Schema.Array(Viewer),
  threads: Schema.Array(Schema.Struct({ threadId: Schema.String, viewers: Schema.Array(Viewer) })),
  cards: Schema.Array(Schema.Struct({ cardId: Schema.String, viewers: Schema.Array(Viewer) })),
});
export type ProjectViewers = typeof ProjectViewers.Type;

export const NotifySettings = Schema.Struct({
  enabled: Schema.Boolean,
  approval: Schema.Boolean,
  turnCompleted: Schema.Boolean,
  turnFailed: Schema.Boolean,
  sound: Schema.Boolean,
  when: Schema.Literals(NOTIFY_WHEN),
  /**
   * "Needs you" (2026-12-07): a board card waits for the owner, or a project's merge queue is
   * paused or failing. Absent (settings stored before it): on.
   */
  boardNeedsYou: Schema.optionalKey(Schema.Boolean),
  /** A board card merged into its base branch. Absent: on. */
  boardMerged: Schema.optionalKey(Schema.Boolean),
  /** The owner's own phones get theirs too (each phone's switches still decide which). Absent: on. */
  iphone: Schema.optionalKey(Schema.Boolean),
});
export type NotifySettings = typeof NotifySettings.Type;

/** The board's notification kinds (`BoardNotice.kind`), each under its own switch (default on). */
/**
 * Goals 3: `goal-planned`: a goal's plan was applied automatically ("Approve goal plans
 * automatically"), under the needs-you switch.
 */
/**
 * Card fields (2026-12-12): `urgent-stalled`: an Urgent card is not moving (it waits in To do, or
 * its run waits for a slot, a login or a rate limit), under the needs-you switch.
 */
/** AFT-571: `job-cut`: a chat's background job was cut when its session ended, under the needs-you switch. */
/** AFT-586: `loop`: a chat's `/loop` run failed, or the loop stopped itself (needs-you switch). */
export const BOARD_NOTICE_KINDS = ["needs-you", "merged", "queue-paused", "queue-failing", "goal-planned", "urgent-stalled", "job-cut", "loop"] as const;
export type BoardNoticeKind = (typeof BOARD_NOTICE_KINDS)[number];

/** Whether the owner's switches let a board notice of `kind` through (the master switch included). */
export const boardNoticeEnabled = (notify: NotifySettings, kind: BoardNoticeKind): boolean =>
  notify.enabled && (kind === "merged" ? notify.boardMerged !== false : notify.boardNeedsYou !== false);

/**
 * A server → renderer shell event (`WatchShellEvents`): a notification click, or a menu bar item
 * (AFT-657), to act on.
 */
export const ShellEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("focus-thread"),
    projectId: Schema.String,
    threadId: Schema.String,
    /** Set for a card thread: the renderer opens the card's chat. */
    cardId: Schema.NullOr(Schema.String),
  }),
  /** A card with no chat yet: its board, with the card's drawer open. */
  Schema.Struct({ type: Schema.Literal("open-card"), projectId: Schema.String, cardId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("new-chat") }),
  Schema.Struct({ type: Schema.Literal("open-settings") }),
]);
export type ShellEvent = typeof ShellEvent.Type;

/** Fixed-phrase text, length-checked so an over-long message never reaches the main. */
export const NotifyTitle = Schema.String.check(Schema.isMaxLength(NOTIFY_TITLE_MAX));
export const NotifyBody = Schema.String.check(Schema.isMaxLength(NOTIFY_BODY_MAX));

/** Longest notification id the shell channel carries (server-minted ids are far shorter). */
export const NOTIFICATION_ID_MAX = 128;
export const NotificationId = Schema.String.check(Schema.isMaxLength(NOTIFICATION_ID_MAX));

/**
 * AFT-636: owner-scoped desktop notification forwarded from a remote host (paired Mac or headless
 * Linux) over `WatchRemoteNotifications`, carrying the click target so the owner's Mac can focus
 * that host's window and open the thread/card.
 */
export const RemoteNotification = Schema.Struct({
  notificationId: NotificationId,
  title: NotifyTitle,
  body: NotifyBody,
  silent: Schema.Boolean,
  projectId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  cardId: Schema.NullOr(Schema.String),
});
export type RemoteNotification = typeof RemoteNotification.Type;
