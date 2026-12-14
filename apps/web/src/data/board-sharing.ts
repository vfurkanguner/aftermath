import { BOARD_JOIN_COPY, type BoardSharing } from "@aftermath/contracts";
import { useCallback, useSyncExternalStore } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { call } from "./connection";

/*
 * A project's board sharing in the renderer (UI v2, Goal 5: "Join a shared board from the repo").
 * Read once per project when a board first shows it (the server matches the project's git remote
 * against the account's organizations' boards); Join board and Keep local write it back. Keep local
 * hides the offer at once; a failed write puts it back with a toast.
 */

interface Entry {
  state: BoardSharing | undefined;
  load: "idle" | "loading" | "done";
  readonly listeners: Set<() => void>;
}

const entries = new Map<string, Entry>();

const entryOf = (projectId: string): Entry => {
  let entry = entries.get(projectId);
  if (entry === undefined) {
    entry = { state: undefined, load: "idle", listeners: new Set() };
    entries.set(projectId, entry);
  }
  return entry;
};

const write = (projectId: string, state: BoardSharing | undefined): void => {
  const entry = entryOf(projectId);
  entry.state = state;
  for (const listener of entry.listeners) listener();
};

const load = (projectId: string): void => {
  const entry = entryOf(projectId);
  if (entry.load !== "idle") return;
  entry.load = "loading";
  void call((client) => client.GetBoardSharing({ projectId })).then((result) => {
    // A failed read is tried again by the next board that shows this project.
    entry.load = result.ok ? "done" : "idle";
    if (result.ok) write(projectId, result.value);
  });
};

/** The project's board sharing; undefined until read (or when it could not be). */
export const useBoardSharing = (projectId: string): BoardSharing | undefined => {
  const subscribe = useCallback(
    (listener: () => void) => {
      const entry = entryOf(projectId);
      entry.listeners.add(listener);
      load(projectId);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    [projectId],
  );
  const read = useCallback(() => entries.get(projectId)?.state, [projectId]);
  return useSyncExternalStore(subscribe, read);
};

/** Joins the offered board; true when joined (a toast says so either way). */
export const joinSharedBoard = async (projectId: string, boardId: string): Promise<boolean> => {
  const result = await call((client) => client.JoinSharedBoard({ projectId, boardId }));
  if (!result.ok) {
    pushNoticeToast(BOARD_JOIN_COPY.failed);
    return false;
  }
  write(projectId, result.value);
  if (result.value.board !== null) pushNoticeToast(BOARD_JOIN_COPY.joined(result.value.board.orgName), "done");
  return true;
};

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
export const resetBoardSharingForTests = (): void => entries.clear();
