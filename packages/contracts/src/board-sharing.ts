import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

/*
 * Joining a shared board from the repo (UI v2, Goal 5). A board starts local. When one of the
 * owner's organizations shares a board for the same git remote as this project, the board shows
 * "Acme shares a board for this repo" with Join board / Keep local. Joining keeps every local card
 * (they come along); chats, worktrees, code, accounts and keys stay on this Mac. Keep local hides
 * that offer for good (a different board for the same remote offers again).
 *
 * Browser-safe: Schema and RPC definitions and pure helpers only.
 */

/** The account Worker's shared boards: `GET ?remote=<key>` and `POST`. */
export const ACCOUNT_CLOUD_BOARDS_PATH = "/cloud/boards";

/** What `remoteKey` makes, and all the Worker accepts: `host/path`, lower case. */
export const REMOTE_KEY_PATTERN = /^[a-z0-9.-]+(?:\/[a-z0-9._~-]+)+$/;
export const REMOTE_KEY_MAX = 300;

const URL_SCHEMES = new Set(["https", "http", "ssh", "git", "git+ssh", "ssh+git"]);
/** scp-like `[user@]host:path` (no `/` before the first `:`, not `helper::address`). */
const SCP_LIKE = /^(?:[^@/:\s]+@)?([^@/:\s]+):(?!:)(.+)$/;

/**
 * One key per repository, whatever URL a clone used: `git@github.com:Acme/App.git`,
 * `https://user@github.com/acme/app` and `ssh://git@github.com:22/acme/app.git/` all give
 * `github.com/acme/app`. Scheme, user, port, `.git` and slashes at either end go; the rest is lower
 * cased (hosts are, and the common forges match paths without case). Null for a local path, a
 * `file://` URL or anything else that names no hosted repository.
 */
export const remoteKey = (url: string): string | null => {
  const s = url.trim();
  let host: string;
  let path: string;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)\/(.*)$/i.exec(s);
  if (scheme !== null) {
    if (!URL_SCHEMES.has(scheme[1]!.toLowerCase())) return null;
    host = scheme[2]!.replace(/^.*@/, "").replace(/:\d*$/, "");
    path = scheme[3]!;
  } else {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return null;
    const scp = SCP_LIKE.exec(s);
    if (scp === null) return null;
    host = scp[1]!;
    path = scp[2]!;
  }
  const segments = path
    .replace(/\.git\/*$/i, "")
    .split("/")
    .filter((p) => p !== "");
  if (segments.length === 0) return null;
  const key = `${host}/${segments.join("/")}`.toLowerCase().replace(/\.git$/, "");
  return key.length <= REMOTE_KEY_MAX && REMOTE_KEY_PATTERN.test(key) ? key : null;
};

/** An organization's shared board, as the owner sees it. */
export const SharedBoard = Schema.Struct({
  boardId: Schema.String,
  orgId: Schema.String,
  orgName: Schema.String,
  boardName: Schema.String,
  /** The repository it is for (`remoteKey`, e.g. `github.com/acme/app`). */
  remote: Schema.String,
  /** How many people work on it (the organization's members). */
  people: Schema.Number,
  /** The first few of them (emails), for their faces. */
  members: Schema.Array(Schema.String),
});
export type SharedBoard = typeof SharedBoard.Type;

export const BOARD_SHARING_MODES = ["local", "shared"] as const;
export type BoardSharingMode = (typeof BOARD_SHARING_MODES)[number];

/** Which cards an agent may start on its own: those assigned to its owner, or any card in To do. */
export const SHARE_AGENT_PICKUP = ["assigned", "any"] as const;
/** Who approves before a card is merged: the card's owner, or any member. */
export const SHARE_MERGE_APPROVERS = ["owner", "anyone"] as const;
/** The roles a Share board invite can give (never owner). */
export const SHARE_INVITE_ROLES = ["admin", "member", "viewer"] as const;

/**
 * How the board that this Mac shared runs, as the Share board dialog chose it: kept on this Mac
 * (the host) and shown again when the dialog reopens.
 */
export const SharedBoardOptions = Schema.Struct({
  /** "Everyone in <org> can join". */
  openToOrg: Schema.Boolean,
  agentPickup: Schema.Literals(SHARE_AGENT_PICKUP),
  mergeApprovers: Schema.Literals(SHARE_MERGE_APPROVERS),
});
export type SharedBoardOptions = typeof SharedBoardOptions.Type;

export const BoardSharing = Schema.Struct({
  mode: Schema.Literals(BOARD_SHARING_MODES),
  /** The board this project joined (`mode: "shared"`), else null. */
  board: Schema.NullOr(SharedBoard),
  /** `mode: "shared"`, when this Mac shared the board: the options it was shared with. */
  options: Schema.optionalKey(SharedBoardOptions),
  /**
   * `mode: "local"` only: an organization's board for this project's git remote that the owner has
   * neither joined nor kept local. Null when there is none, or it could not be looked up (not signed
   * in, no `origin`, the Worker did not answer).
   */
  offer: Schema.NullOr(SharedBoard),
});
export type BoardSharing = typeof BoardSharing.Type;

export const BOARD_SHARING_FAILURE_REASONS = [
  /** The database failed. */
  "db",
  /** No such project. */
  "not-found",
  /** `JoinSharedBoard`: the board is not offered to this project (any more). */
  "no-offer",
  /** `ShareBoard`: no Aftermath account is signed in on this Mac. */
  "not-signed-in",
  /** `ShareBoard`: the project's `origin` names no hosted repository, so no one could find the board. */
  "no-remote",
  /** `ShareBoard`: the Worker said no (`message` says why, in its words). */
  "refused",
  /** `ShareBoard`: the Worker could not be reached. */
  "unavailable",
] as const;
export type BoardSharingFailureReason = (typeof BOARD_SHARING_FAILURE_REASONS)[number];

export class BoardSharingFailed extends Schema.TaggedError<BoardSharingFailed>()("BoardSharingFailed", {
  reason: Schema.Literals(BOARD_SHARING_FAILURE_REASONS),
  /** `refused`: the Worker's reason, in Settings' words. */
  message: Schema.optionalKey(Schema.String),
  /**
   * `ShareBoard` with a new organization: the organization it made before failing. It stays made;
   * trying again shares to it (`teamId`) rather than making another.
   */
  teamId: Schema.optionalKey(Schema.String),
}) {}

/** The board's name at the Worker (the project's name), at most this long (the Worker's `validName`). */
export const SHARED_BOARD_NAME_MAX = 100;
export const SHARE_INVITES_MAX = 50;

/** `ShareBoard`'s answer: the board now, and the invites the Worker did not take (their emails). */
export const ShareBoardResult = Schema.Struct({
  sharing: BoardSharing,
  invitesFailed: Schema.Array(Schema.String),
});
export type ShareBoardResult = typeof ShareBoardResult.Type;

/** The banner's words (sentence case). */
export const BOARD_JOIN_COPY = {
  join: "Join project",
  keepLocal: "Keep local",
  /** "4 people", "1 person". */
  people: (n: number): string => `${n} ${n === 1 ? "person" : "people"}`,
  /** "Your 4 local cards come along" (none: "Your local cards come along"). */
  localCards: (n: number): string => (n === 0 ? "Your local cards come along" : `Your ${n} local card${n === 1 ? "" : "s"} come${n === 1 ? "s" : ""} along`),
  joined: (orgName: string): string => `Joined ${orgName}'s project`,
  failed: "Couldn't join the project",
  saveFailed: "Couldn't keep the project local",
} as const;

export const boardJoinTitle = (orgName: string): string => `${orgName} shares a project for this repo`;

export const BoardSharingRpcs = RpcGroup.make(
  /** The project's board: local (with an organization's offer, if any) or joined. */
  Rpc.make("GetBoardSharing", {
    payload: { projectId: Schema.String },
    success: BoardSharing,
    error: BoardSharingFailed,
  }),
  /** Joins the offered board; the project's cards stay as they are and are now the shared board's. */
  Rpc.make("JoinSharedBoard", {
    payload: { projectId: Schema.String, boardId: Schema.String },
    success: BoardSharing,
    error: BoardSharingFailed,
  }),
  /**
   * Shares the project's board with an organization (Share board…): `teamId` names one of the
   * account's organizations, or `newOrgName` makes one first. The Worker's board for the project's
   * git remote is made (or the existing one answered), the invites go out, and this project joins
   * it with `options` kept on this Mac. Sharing a shared board again saves its options.
   */
  Rpc.make("ShareBoard", {
    payload: {
      projectId: Schema.String,
      teamId: Schema.optionalKey(Schema.String),
      newOrgName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(SHARED_BOARD_NAME_MAX))),
      invites: Schema.Array(Schema.Struct({ email: Schema.String, role: Schema.Literals(SHARE_INVITE_ROLES) })).check(Schema.isMaxLength(SHARE_INVITES_MAX)),
      options: SharedBoardOptions,
    },
    success: ShareBoardResult,
    error: BoardSharingFailed,
  }),
  /** Keeps the board local: `boardId` is not offered to this project again. */
  Rpc.make("KeepBoardLocal", {
    payload: { projectId: Schema.String, boardId: Schema.String },
    success: BoardSharing,
    error: BoardSharingFailed,
  }),
);
