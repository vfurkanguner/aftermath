import { type AuthState, BOARD_JOIN_COPY, type BoardSharing, type BoardSharingFailed, type SharedBoardOptions } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useSyncExternalStore } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { followIntoOrganization } from "@/shell/workspace-store";
import { call, onConnected } from "./connection";

/*
 * A project's board sharing in the renderer (UI v2, Goal 5: "Join a shared board from the repo").
 * Read when a board shows the project (the server matches the project's git remote against the
 * account's organizations' boards), again each time a board shows it anew, and again for every
 * shown project when the signed-in account changes (sign-in, sign-out, another account): an answer
 * read signed out, or for another account, is never kept. Join board and Keep local write it back.
 * Keep local hides the offer at once; a failed write puts it back with a toast.
 */

interface Entry {
  state: BoardSharing | undefined;
  load: "idle" | "loading" | "done";
  readonly listeners: Set<() => void>;
  /** How many of them are boards, which read again when shown anew. */
  boards: number;
}

const entries = new Map<string, Entry>();

const entryOf = (projectId: string): Entry => {
  let entry = entries.get(projectId);
  if (entry === undefined) {
    entry = { state: undefined, load: "idle", listeners: new Set(), boards: 0 };
    entries.set(projectId, entry);
  }
  return entry;
};

const write = (projectId: string, state: BoardSharing | undefined): void => {
  const entry = entryOf(projectId);
  entry.state = state;
  for (const listener of entry.listeners) listener();
};

/** Bumped on every account change: a read begun before it is stale and dropped. */
let generation = 0;

const load = (projectId: string): void => {
  const entry = entryOf(projectId);
  if (entry.load === "loading") return;
  entry.load = "loading";
  const asked = generation;
  void call((client) => client.GetBoardSharing({ projectId })).then((result) => {
    if (asked !== generation) return;
    // A failed read is tried again by the next board that shows this project.
    entry.load = result.ok ? "done" : "idle";
    if (result.ok) write(projectId, result.value);
  });
};

/** Who is signed in, as far as sharing goes (undefined until the first answer). */
let accountKey: string | undefined;

/**
 * The signed-in account is now `key` (its email; "" signed out). On a change every project's answer
 * is dropped, and the projects a board shows are read again: what was offered (or not) belonged to
 * the account before.
 */
export const boardSharingAccountIs = (key: string): void => {
  const before = accountKey;
  accountKey = key;
  if (before === undefined || before === key) return;
  generation += 1;
  for (const [projectId, entry] of entries) {
    entry.load = "idle";
    if (entry.listeners.size === 0) {
      entry.state = undefined;
      continue;
    }
    write(projectId, undefined);
    load(projectId);
  }
};

const accountKeyOf = (state: AuthState): string => (state.signedIn ? (state.email ?? "signed-in") : "");

/** Follows the sign-in once a board first shows sharing; re-subscribed on every reconnect. */
let watching = false;
const watchAccount = (): void => {
  if (watching) return;
  watching = true;
  onConnected((client) =>
    Stream.runForEach(client.AuthState({}), (next) => Effect.sync(() => boardSharingAccountIs(accountKeyOf(next)))).pipe(Effect.ignore),
  );
};

/** Follows a project's sharing (reading it); returns the unsubscriber. The hook's store. */
export const subscribeBoardSharing = (projectId: string, listener: () => void, reread = true): (() => void) => {
  const entry = entryOf(projectId);
  // A board showing the project anew reads it again (an organization may have shared one since).
  // A badge does not count: a thread kept open would hide what changed from the board.
  const fresh = reread && entry.boards === 0;
  if (reread) entry.boards += 1;
  let on = true;
  entry.listeners.add(listener);
  watchAccount();
  if (fresh || entry.load === "idle") load(projectId);
  return () => {
    entry.listeners.delete(listener);
    if (on && reread) entry.boards -= 1;
    on = false;
  };
};

export const boardSharingNow = (projectId: string): BoardSharing | undefined => entries.get(projectId)?.state;

/** The project's board sharing; undefined until read (or when it could not be). */
export const useBoardSharing = (projectId: string): BoardSharing | undefined => {
  const subscribe = useCallback((listener: () => void) => subscribeBoardSharing(projectId, listener), [projectId]);
  const read = useCallback(() => boardSharingNow(projectId), [projectId]);
  // The read doubles as the server snapshot: a board rendered to static markup reads as not yet known.
  return useSyncExternalStore(subscribe, read, read);
};

/**
 * Whether the project lives in Aftermath Cloud, for a badge: read once and kept until a board reads
 * it again (each read asks the account service), so switching threads asks nothing.
 */
export const useIsCloudProject = (projectId: string): boolean => {
  const subscribe = useCallback((listener: () => void) => subscribeBoardSharing(projectId, listener, false), [projectId]);
  const read = useCallback(() => boardSharingNow(projectId)?.mode === "shared", [projectId]);
  return useSyncExternalStore(subscribe, read, read);
};

/** Joins the offered board; true when joined (a toast says so either way). */
export const joinSharedBoard = async (projectId: string, boardId: string): Promise<boolean> => {
  const result = await call((client) => client.JoinSharedBoard({ projectId, boardId }));
  if (!result.ok) {
    pushNoticeToast(BOARD_JOIN_COPY.failed);
    return false;
  }
  write(projectId, result.value);
  if (result.value.board !== null) {
    followIntoOrganization(projectId, { id: result.value.board.orgId, name: result.value.board.orgName });
    pushNoticeToast(BOARD_JOIN_COPY.joined(result.value.board.orgName), "done");
  }
  return true;
};

/** What Share board asks for: the organization (one of the account's, or a new one by name), the invites and the options. */
export interface ShareBoardRequest {
  readonly to: { readonly teamId: string } | { readonly newOrgName: string };
  readonly invites: ReadonlyArray<{ readonly email: string; readonly role: "admin" | "member" | "viewer" }>;
  readonly options: SharedBoardOptions;
}

export const SHARE_FAILED_COPY = {
  "not-signed-in": "Sign in to Aftermath to share this project.",
  "no-remote": "This project has no hosted git remote (origin), so your team could not find it. Add one, then share.",
  unavailable: "Aftermath's server could not be reached. Try again.",
  other: "Couldn't share the project. Try again.",
  invites: (emails: readonly string[]) => `Shared. These invites didn't go out: ${emails.join(", ")}`,
} as const;

/** Why sharing failed, in the dialog's words (a refusal in the Worker's). */
export const shareFailureText = (error: unknown): string => {
  const e = error as Partial<BoardSharingFailed> | null;
  if (e?.reason === "refused" && typeof e.message === "string" && e.message !== "") return e.message;
  if (e?.reason === "not-signed-in" || e?.reason === "no-remote" || e?.reason === "unavailable") return SHARE_FAILED_COPY[e.reason];
  return SHARE_FAILED_COPY.other;
};

/**
 * Shares the project's board with an organization: the board shows it at once (shared, its
 * people). Answers the words to show when it did not, or when some invites did not go out.
 */
export const shareBoard = async (
  projectId: string,
  request: ShareBoardRequest,
): Promise<{ readonly ok: true; readonly note: string | null } | { readonly ok: false; readonly error: string; readonly madeTeamId?: string }> => {
  const result = await call((client) =>
    client.ShareBoard({ projectId, ...request.to, invites: request.invites.map((i) => ({ email: i.email, role: i.role })), options: request.options }),
  );
  if (!result.ok) {
    // A new organization made before the share failed: trying again shares to it.
    const made = (result.error as Partial<BoardSharingFailed> | null)?.teamId;
    return typeof made === "string" ? { ok: false, error: shareFailureText(result.error), madeTeamId: made } : { ok: false, error: shareFailureText(result.error) };
  }
  write(projectId, result.value.sharing);
  entryOf(projectId).load = "done";
  const board = result.value.sharing.board;
  if (board !== null) {
    followIntoOrganization(projectId, { id: board.orgId, name: board.orgName });
    pushNoticeToast(SHARED_TOAST(board.orgName), "done");
  }
  return { ok: true, note: result.value.invitesFailed.length === 0 ? null : SHARE_FAILED_COPY.invites(result.value.invitesFailed) };
};

const SHARED_TOAST = (orgName: string): string => `Shared with ${orgName}`;

/** Keeps the board local: the offer goes at once; a failed save brings it back. */
export const keepBoardLocal = async (projectId: string, boardId: string): Promise<void> => {
  const before = entryOf(projectId).state;
  if (before !== undefined) write(projectId, { ...before, offer: null });
  const result = await call((client) => client.KeepBoardLocal({ projectId, boardId }));
  if (result.ok) {
    write(projectId, result.value);
    return;
  }
  write(projectId, before);
  pushNoticeToast(BOARD_JOIN_COPY.saveFailed);
};

/** Tests only: forget every project's state. */
export const resetBoardSharingForTests = (): void => {
  entries.clear();
  accountKey = undefined;
  generation += 1;
};
