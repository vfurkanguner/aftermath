import type { SearchHit } from "@aftermath/contracts";
import { requestCardDrawer, requestCardDrawerByKey } from "@/board/card-drawer-request";
import { insertIntoComposer } from "@/chat/composer";
import { requestReveal } from "@/chat/reveal";
import { countRevealDropped } from "./diagnostics";
import { getThreadMeta } from "@/data/store";
import { ensureTurnLoaded } from "@/data/use-thread";
import {
  activeChatPanelId,
  openBoard,
  openDraft,
  openThread,
  openThreadBesideBoard,
  threadPanelOpen,
} from "@/dock/dock-store";

/*
 * What Enter (or ⌘Enter, "open to the right") does on a Spotlight row. The dialog has closed
 * (and given focus back) before any of these runs.
 */

export interface OpenOptions {
  /** ⌘Enter: open beside the active panel instead of in its group. */
  readonly split: boolean;
}

const BACKTICK = "`";

/**
 * Focuses or opens a thread's panel. A card thread opens beside its board, as the board opens it
 * (`openCardThread` in `data/board.ts` is the same call through the board host; it is not imported
 * here, which would pull the lazily loaded board store into the boot bundle).
 */
export const openThreadTarget = (threadId: string, projectId: string, opts: OpenOptions): void => {
  const meta = getThreadMeta(threadId);
  if (meta?.worktree !== undefined && meta.worktree.cardId !== null) {
    openThreadBesideBoard(threadId, meta.projectId);
    return;
  }
  openThread(threadId, meta?.projectId ?? projectId, opts.split ? { split: true } : undefined);
};

/**
 * Opens the thread, waits until its view holds the turn (a far turn of a long thread is replayed
 * first), then asks its turn list to reveal it. A turn the thread no longer has reveals nothing.
 * Review P10-M3: when the thread's panel was closed meanwhile, the request is dropped; kept, it
 * would wait in the reveal map and jump a later, unrelated open of that thread to an old turn.
 */
export const openTurnTarget = (
  threadId: string,
  turnId: string,
  projectId: string,
  opts: OpenOptions,
): void => {
  openThreadTarget(threadId, projectId, opts);
  ensureTurnLoaded(threadId, turnId).then(
    () => {
      if (threadPanelOpen(threadId)) requestReveal(threadId, turnId);
      else countRevealDropped();
    },
    () => undefined,
  );
};

/** Opens the project's board and its card's drawer (the board takes the request when it mounts). */
export const openCardTarget = (cardId: string, projectId: string): void => {
  openBoard(projectId);
  requestCardDrawer(projectId, cardId);
};

/** Card keys: opens the project's board and the drawer of its card with `cardKey` ("AFT-12"). */
export const openCardKeyTarget = (cardKey: string, projectId: string): void => {
  openBoard(projectId);
  requestCardDrawerByKey(projectId, cardKey);
};

/**
 * R9: the path, in backticks, into the focused chat's composer; with no chat focused (or with
 * ⌘Enter), a new chat in the file's project with the path in its draft.
 */
export const openFileTarget = (path: string, projectId: string, opts: OpenOptions): void => {
  const text = `${BACKTICK}${path}${BACKTICK}`;
  const focused = opts.split ? null : activeChatPanelId();
  if (focused !== null) {
    insertIntoComposer(focused, text);
    return;
  }
  const panelId = openDraft(projectId, {
    focusComposer: true,
    ...(opts.split ? { split: "right" as const } : {}),
  });
  if (panelId !== null) insertIntoComposer(panelId, text);
};

/** Enter on a server hit. */
export const openHit = (hit: SearchHit, opts: OpenOptions): void => {
  switch (hit.kind) {
    case "thread":
      openThreadTarget(hit.threadId ?? hit.id, hit.projectId, opts);
      return;
    case "turn":
      if (hit.threadId !== null && hit.turnId !== null) {
        openTurnTarget(hit.threadId, hit.turnId, hit.projectId, opts);
      }
      return;
    case "card":
      openCardTarget(hit.cardId ?? hit.id, hit.projectId);
      return;
    case "file":
      if (hit.path !== null) openFileTarget(hit.path, hit.projectId, opts);
      return;
  }
};
