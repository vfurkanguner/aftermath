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
/** Thread ids one `ReportPresence` may name. */
export const PRESENCE_THREADS_MAX = 32;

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
export const BOARD_NOTICE_KINDS = ["needs-you", "merged", "queue-paused", "queue-failing", "goal-planned", "urgent-stalled"] as const;
export type BoardNoticeKind = (typeof BOARD_NOTICE_KINDS)[number];

/** Whether the owner's switches let a board notice of `kind` through (the master switch included). */
export const boardNoticeEnabled = (notify: NotifySettings, kind: BoardNoticeKind): boolean =>
  notify.enabled && (kind === "merged" ? notify.boardMerged !== false : notify.boardNeedsYou !== false);

/** A server → renderer shell event (`WatchShellEvents`): a notification click to act on. */
export const ShellEvent = Schema.Struct({
  type: Schema.Literal("focus-thread"),
  projectId: Schema.String,
  threadId: Schema.String,
  /** Set for a card thread: the renderer opens the card's chat. */
  cardId: Schema.NullOr(Schema.String),
});
export type ShellEvent = typeof ShellEvent.Type;

/** Fixed-phrase text, length-checked so an over-long message never reaches the main. */
export const NotifyTitle = Schema.String.check(Schema.isMaxLength(NOTIFY_TITLE_MAX));
export const NotifyBody = Schema.String.check(Schema.isMaxLength(NOTIFY_BODY_MAX));

/** Longest notification id the shell channel carries (server-minted ids are far shorter). */
export const NOTIFICATION_ID_MAX = 128;
export const NotificationId = Schema.String.check(Schema.isMaxLength(NOTIFICATION_ID_MAX));
