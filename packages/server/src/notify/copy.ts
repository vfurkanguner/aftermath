import { ACCOUNTS_COPY, ATTACHMENT_PLACEHOLDER, type BoardNoticeKind, NOTIFY_BODY_MAX, NOTIFY_TITLE_MAX } from "@aftermath/contracts";

/*
 * The only place notification text is built (spec §10.6 ruling 5). Titles are fixed phrases or
 * names; bodies are names (thread or card title, project name, account name), and, by the owner's
 * choice (2026-12-04), a finished turn quotes the opening of the agent's last reply (`replyText`).
 * No tool input, prompt or tool output ever reaches this module. Every name is stripped of control and format
 * characters (`\p{Cc}`, `\p{Cf}`: newlines, bidi overrides, zero-width marks; ZWJ/ZWNJ kept
 * only inside a sequence) and line/paragraph separators, its whitespace collapsed,
 * and the result cut to the contract's limits with `…`.
 */

/** The notification kinds `copy.ts` has text for (finer than `NOTIFY_KINDS`, which the settings switch). */
export type NotificationTextKind =
  | "approval"
  /** Claude asks the owner a question (`AskUserQuestion`); notified under the approval switch. */
  | "question"
  /** Claude's plan is ready for review (`ExitPlanMode`); notified under the approval switch. */
  | "plan"
  | "turn-finished"
  | "moved-to-review"
  | "turn-failed"
  | "login-required"
  /** R9-8d: the turn made or repointed a nested git repository (approval-worthy). */
  | "nested-repo"
  /** R9-8d: the turn's nested-repository check could not run (approval-worthy). */
  | "nested-check-failed";

/** What happened, said plainly; the body then names the chat (and its project). */
export const TITLES: Readonly<Record<NotificationTextKind, string>> = {
  approval: "Claude needs your approval",
  question: "Claude has a question",
  plan: "Claude's plan is ready",
  "turn-finished": "Claude finished",
  "moved-to-review": "Ready for code review",
  "turn-failed": "Claude stopped with an error",
  "login-required": "Account needs login",
  "nested-repo": "Check nested repository",
  "nested-check-failed": "Couldn't check for nested repositories",
};

/** The app's own name: the summary's and the test notification's title. */
export const APP_TITLE = "Aftermath";
export const TEST_BODY = "Notifications are on.";

const SEPARATOR = " · ";
const ELLIPSIS = "…";
/** Shown for a name that is empty once cleaned. */
const UNTITLED = "Untitled";
const UNKNOWN_ACCOUNT = "Unknown account";
/** The second part of a body (project or thread name) gets at most this share of the budget. */
const SECOND_PART_SHARE = 0.5;

/** Control characters and line/paragraph separators: replaced by a space. */
const CONTROL_OR_SEPARATOR = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;
/** Format characters (bidi controls, zero-width marks) other than the joiners: removed. */
const FORMAT_NOT_JOINER = /(?!\p{Join_Control})\p{Cf}/gu;
/** ZWJ/ZWNJ only survive inside a sequence (emoji, joined script); at an edge they are removed. */
const STRAY_JOINER = /(?<!\S)\p{Join_Control}+|\p{Join_Control}+(?!\S)/gu;
const TRAILING_JOINER = /\p{Join_Control}+$/u;
const WHITESPACE_RUN = /\s+/gu;

/** Cuts `text` to at most `max` UTF-16 units, ending in `…` when cut; never splits a surrogate pair. */
export const cut = (text: string, max: number): string => {
  if (text.length <= max) return text;
  let out = "";
  for (const point of text) {
    if (out.length + point.length + ELLIPSIS.length > max) break;
    out += point;
  }
  return `${out.trimEnd().replace(TRAILING_JOINER, "")}${ELLIPSIS}`;
};

/** A name as it may appear in a notification: no control/format chars, one-space runs, trimmed. */
export const cleanName = (name: string | undefined, fallback: string = UNTITLED): string => {
  const cleaned = (name ?? "")
    // A chat named from its first prompt may start with "[Image #1]": it names nothing.
    .replace(ATTACHMENT_PLACEHOLDER, " ")
    .replace(FORMAT_NOT_JOINER, "")
    .replace(CONTROL_OR_SEPARATOR, " ")
    .replace(STRAY_JOINER, "")
    .replace(WHITESPACE_RUN, " ")
    .trim();
  return cleaned.length === 0 ? fallback : cleaned;
};

/** `<first> · <second>`, the second part capped at its share so the first always shows. */
const twoPartBody = (first: string, second: string): string => {
  const secondMax = Math.floor((NOTIFY_BODY_MAX - SEPARATOR.length) * SECOND_PART_SHARE);
  const secondCut = cut(second, secondMax);
  const firstMax = NOTIFY_BODY_MAX - SEPARATOR.length - secondCut.length;
  return cut(`${cut(first, firstMax)}${SEPARATOR}${secondCut}`, NOTIFY_BODY_MAX);
};

export interface NotificationNames {
  /** The thread title, or the card title for a card thread. */
  readonly title: string | undefined;
  readonly projectName: string | undefined;
  /** Only for `login-required`. */
  readonly accountName?: string | undefined;
}

export interface NotificationText {
  readonly title: string;
  readonly body: string;
}

/**
 * The fixed title of `kind` and its names-only body: `<thread or card title> · <project name>`,
 * or for a login failure `<account name> · <thread title>`.
 */
export const notificationText = (kind: NotificationTextKind, names: NotificationNames): NotificationText => {
  const title = cut(TITLES[kind], NOTIFY_TITLE_MAX);
  const threadTitle = cleanName(names.title);
  const body =
    kind === "login-required"
      ? twoPartBody(cleanName(names.accountName, UNKNOWN_ACCOUNT), threadTitle)
      : twoPartBody(threadTitle, cleanName(names.projectName));
  return { title, body };
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The counts-only overflow summary: "<n> more updates · <k> need approval" (the second part only
 * when k > 0). `updates` and `approvals` are disjoint counts; n is their total, every suppressed
 * notification, and k the approvals among them.
 */
export const summaryText = (updates: number, approvals: number): NotificationText => {
  const total = updates + approvals;
  const more = plural(total, "more update", "more updates");
  const body = approvals > 0 ? `${more}${SEPARATOR}${plural(approvals, "needs approval", "need approval")}` : more;
  return { title: APP_TITLE, body: cut(body, NOTIFY_BODY_MAX) };
};

/** `SendTestNotification`'s fixed text. */
export const testText = (): NotificationText => ({ title: APP_TITLE, body: TEST_BODY });

/**
 * Remote access (Task 10): the host tells its owner a paired device connected. The title is the
 * spec's `{deviceName} connected`; the body is the account the host stored for it.
 */
export const remoteConnectedText = (deviceName: string, accountName: string, byAccount = false): NotificationText => ({
  title: cut((byAccount ? ACCOUNTS_COPY.connectedByAccount : ACCOUNTS_COPY.connected).replace("{deviceName}", cleanName(deviceName)), NOTIFY_TITLE_MAX),
  body: cut(cleanName(accountName, UNKNOWN_ACCOUNT), NOTIFY_BODY_MAX),
});

/** Plan-chosen: a remote host's project in a body ("alpha on Mac Studio"). */
const REMOTE_PROJECT = "{project} on {hostName}";

/**
 * Remote access (fix round 1, I1): a thread on an open remote host. The same titles as this Mac's
 * own ("Claude needs your approval", "Claude finished"); the body names the thread and the project on that host.
 */
export const remoteThreadText = (kind: "approval" | "turn-finished", names: { title: string; projectName: string; hostName: string }): NotificationText =>
  notificationText(kind, {
    title: names.title,
    projectName: REMOTE_PROJECT.replace("{project}", cleanName(names.projectName)).replace("{hostName}", cleanName(names.hostName)),
  });

/** A reply's quote in a notification stops after this many characters (sentences kept whole when they fit). */
export const REPLY_QUOTE_MAX = 120;
const REPLY_PREFIX = "Claude replied: ";

/** Markdown a quote leaves out: fences, headings, emphasis, inline code, list and quote markers, link targets. */
const plainOf = (markdown: string): string =>
  markdown
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    // A heading is a label, not the reply: its line is left out whole.
    .replace(/^\s{0,3}#{1,6}\s.*$/gm, " ")
    .replace(/^\s{0,3}(>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
    // Emphasis markers only where they wrap words: `snake_case`, `__init__`-like names and `2*3` keep theirs.
    .replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\w*])\*(?=\S)(.+?)(?<=\S)\*(?![\w*])/g, "$1")
    .replace(/(?<![\w_])_(?=\S)(.+?)(?<=\S)_(?![\w_])/g, "$1")
    .replace(/`([^`]*)`/g, "$1");

/**
 * The opening of a reply, as a quote: its first sentences while they fit `REPLY_QUOTE_MAX`
 * (always at least the start of the first), then `…` when the reply goes on.
 */
export const replyQuote = (reply: string): string => {
  const plain = cleanName(plainOf(reply), "");
  if (plain === "") return "";
  // A sentence ends at a run of terminators followed by a space or the end: "v1.5", "foo.ts" and
  // URLs are not sentence ends. The quote is a slice of the text, so its spacing is never rebuilt.
  let end = 0;
  for (const m of plain.matchAll(/[.!?…]+(?=\s|$)/g)) {
    const at = m.index + m[0].length;
    if (at > REPLY_QUOTE_MAX) break;
    end = at;
  }
  if (end === 0) return cut(plain, REPLY_QUOTE_MAX);
  const quote = plain.slice(0, end);
  return end < plain.length ? `${quote.replace(/[.…]+$/, "")}…` : quote;
};

/**
 * A finished turn that wrote a reply: the chat's name as the title, and `Claude replied: "…"` as
 * the body, quoting the reply's opening. A reply with no plain text left falls back to the names.
 */
export const replyText = (names: NotificationNames, reply: string): NotificationText => {
  const quote = replyQuote(reply);
  if (quote === "") return notificationText("turn-finished", names);
  return {
    title: cut(cleanName(names.title), NOTIFY_TITLE_MAX),
    body: cut(`${REPLY_PREFIX}"${quote}"`, NOTIFY_BODY_MAX),
  };
};

/** "Needs you" (2026-12-07): the board's notification titles, one per `BoardNoticeKind`. */
export const BOARD_NOTICE_TITLES: Readonly<Record<BoardNoticeKind, string>> = {
  "needs-you": "A card needs you",
  merged: "Card merged",
  "queue-paused": "Merge queue paused",
  "queue-failing": "Merge queue is stuck",
  "goal-planned": "Goal plan applied",
  "urgent-stalled": "An urgent card is stalled",
  "job-cut": "Background job cut",
  loop: "Loop",
};

/**
 * A board notice: its fixed title, and `<card title>: <reason> · <project>` (the merged one names
 * the card only). The reason is the board's own wording (`needsYouOf`, a merge reason): cleaned
 * and cut like a name.
 */
export const boardNoticeText = (
  kind: BoardNoticeKind,
  names: { readonly title: string | undefined; readonly reason: string | undefined; readonly projectName: string | undefined },
): NotificationText => {
  const title = cut(BOARD_NOTICE_TITLES[kind], NOTIFY_TITLE_MAX);
  // A paused queue names no card: the project is the whole story.
  if (names.title === undefined) return { title, body: cut(cleanName(names.projectName), NOTIFY_BODY_MAX) };
  const cardTitle = cleanName(names.title);
  const reason = cleanName(names.reason, "");
  const first = reason === "" || kind === "merged" ? cardTitle : `${cardTitle}: ${reason}`;
  return { title, body: twoPartBody(first, cleanName(names.projectName)) };
};
