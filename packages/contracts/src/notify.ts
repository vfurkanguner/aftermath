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
});
export type NotifySettings = typeof NotifySettings.Type;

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
