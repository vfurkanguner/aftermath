import { type BoardSharing, SHARE_AGENT_PICKUP, SHARE_MERGE_APPROVERS, type SharedBoard, type SharedBoardOptions } from "@aftermath/contracts";
import { Option } from "effect";

/*
 * Joining a shared board from the repo (UI v2, Goal 5): what a project's board is, from what this
 * Mac stored and what the account's organizations share for the project's git remote. Pure; the
 * handler (`handlers/board-sharing.ts`) reads the settings, the remote and the Worker.
 *
 * Stored per project in `settings`:
 * - `board.shared.<projectId>`: the joined board (JSON `SharedBoard`). The project's cards are
 *   untouched by a join: they come along as the shared board's cards.
 * - `board.keptLocal.<projectId>`: the board ids the owner kept local (JSON string array); those are
 *   never offered to this project again.
 */

export const BOARD_SHARED_KEY_PREFIX = "board.shared";
export const BOARD_KEPT_LOCAL_KEY_PREFIX = "board.keptLocal";
/** `board.shareOptions.<projectId>`: the options this Mac shared the board with (JSON `SharedBoardOptions` and its `boardId`). */
export const BOARD_SHARE_OPTIONS_KEY_PREFIX = "board.shareOptions";
/** Kept-local ids remembered per project, newest last. */
export const KEPT_LOCAL_MAX = 50;

const isBoard = (x: unknown): x is SharedBoard => {
  const r = x as Record<string, unknown> | null;
  return r !== null && typeof r === "object" && typeof r.boardId === "string" && typeof r.orgId === "string" && typeof r.orgName === "string" && typeof r.boardName === "string";
};

const parse = (raw: Option.Option<string>): unknown => {
  if (Option.isNone(raw)) return undefined;
  try {
    return JSON.parse(raw.value) as unknown;
  } catch {
    return undefined;
  }
};

/** The stored joined board, or null when none (or unreadable). Fields a row lacks read as empty. */
export const parseJoined = (raw: Option.Option<string>): SharedBoard | null => {
  const value = parse(raw);
  if (!isBoard(value)) return null;
  const r = value as unknown as Record<string, unknown>;
  const members = Array.isArray(r.members) ? r.members.filter((m): m is string => typeof m === "string") : [];
  return {
    boardId: value.boardId,
    orgId: value.orgId,
    orgName: value.orgName,
    boardName: value.boardName,
    remote: typeof r.remote === "string" ? r.remote : "",
    people: typeof r.people === "number" ? r.people : members.length,
    members,
  };
};

/** The Worker account (`sub`) that joined the stored board; undefined for a row from before it was kept. */
export const parseJoinedAccount = (raw: Option.Option<string>): string | undefined => {
  const value = parse(raw) as Record<string, unknown> | undefined;
  return value !== null && typeof value === "object" && typeof value.account === "string" ? value.account : undefined;
};

/** The stored join row: the board and the account that joined it. */
export const joinedRow = (board: SharedBoard, account: string | undefined): string => JSON.stringify(account === undefined ? board : { ...board, account });

/**
 * The join that holds now. A board joined by another account (or while signed out now) does not
 * apply: the project reads as local for this account, and the row stays for when that account is
 * back. A board the lookup answered without (the account left or was removed from the team, or
 * the board was deleted) is `stale`: the row is dropped and the project is local again.
 */
export const currentJoin = (
  joined: SharedBoard | null,
  joinedBy: string | undefined,
  account: string | undefined,
  boards: readonly SharedBoard[] | undefined,
): { readonly joined: SharedBoard | null; readonly stale: boolean } => {
  if (joined === null) return { joined: null, stale: false };
  if (joinedBy !== undefined && joinedBy !== account) return { joined: null, stale: false };
  if (boards !== undefined && !boards.some((b) => b.boardId === joined.boardId)) return { joined: null, stale: true };
  return { joined, stale: false };
};

export const parseKeptLocal =(raw: Option.Option<string>): readonly string[] => {
  const value = parse(raw);
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
};

/** `kept` with `boardId` added once, the oldest dropped past `KEPT_LOCAL_MAX`. */
export const withKeptLocal = (kept: readonly string[], boardId: string): readonly string[] =>
  [...kept.filter((id) => id !== boardId), boardId].slice(-KEPT_LOCAL_MAX);

/** The stored share options row: the options and the board they were saved for. */
export const shareOptionsRow = (boardId: string, options: SharedBoardOptions): string => JSON.stringify({ boardId, ...options });

/** The options saved for `boardId`, or undefined (none, unreadable, or saved for another board). */
export const parseShareOptions = (raw: Option.Option<string>, boardId: string): SharedBoardOptions | undefined => {
  const r = parse(raw) as Record<string, unknown> | undefined;
  if (r === null || typeof r !== "object" || r.boardId !== boardId) return undefined;
  if (typeof r.openToOrg !== "boolean") return undefined;
  if (!(SHARE_AGENT_PICKUP as readonly unknown[]).includes(r.agentPickup)) return undefined;
  if (!(SHARE_MERGE_APPROVERS as readonly unknown[]).includes(r.mergeApprovers)) return undefined;
  return { openToOrg: r.openToOrg, agentPickup: r.agentPickup as SharedBoardOptions["agentPickup"], mergeApprovers: r.mergeApprovers as SharedBoardOptions["mergeApprovers"] };
};

/**
 * The board `POST /cloud/boards` answered (`{ board: { boardId, teamId, teamName, name } }`), as
 * the project joins it; `listed` (the lookup after it, with its people) wins when it has it. Null
 * when the answer is not a board.
 */
export const sharedBoardFromCreate = (body: unknown, remote: string, listed: readonly SharedBoard[] | undefined, me: string | undefined): SharedBoard | null => {
  const b = (body as { board?: Record<string, unknown> } | null)?.board;
  if (b === undefined || b === null || typeof b !== "object") return null;
  if (typeof b.boardId !== "string" || typeof b.teamId !== "string" || typeof b.teamName !== "string" || typeof b.name !== "string") return null;
  const found = listed?.find((l) => l.boardId === b.boardId);
  if (found !== undefined) return found;
  const members = me === undefined || me === "" ? [] : [me];
  return { boardId: b.boardId, orgId: b.teamId, orgName: b.teamName, boardName: b.name, remote, people: Math.max(1, members.length), members };
};

/**
 * The board's sharing: joined wins; else the first organization board for the remote that was not
 * kept local is offered (`boards` undefined: the lookup could not run, so no offer).
 */
export const boardSharingOf = (
  joined: SharedBoard | null,
  kept: readonly string[],
  boards: readonly SharedBoard[] | undefined,
  options?: SharedBoardOptions,
): BoardSharing => {
  if (joined !== null) return { mode: "shared", board: joined, offer: null, ...(options === undefined ? {} : { options }) };
  const offer = boards?.find((b) => !kept.includes(b.boardId)) ?? null;
  return { mode: "local", board: null, offer };
};
