import {
  type AgentInfo,
  CARD_DESCRIPTION_MAX_BYTES,
  CARD_IMAGES_MAX,
  CARD_TITLE_MAX,
  type CardDetail,
  type PermissionMode,
  mediaKindOf,
} from "@aftermath/contracts";
import { type ChangeEvent, type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { uploadAttachment } from "@/chat/attachments";
import {
  actionErrorCopy,
  isTerminalOpen,
  markDrawerMounted,
  openCardThread,
  resumeCard,
  resumeCardNow,
  stopCard,
  useBoardCard,
} from "@/data/board";
import { call } from "@/data/connection";
import { closeChatTerminals } from "@/side/side-terminal-relief";
import type { DescriptionMode } from "./description-section";

/** Title and description edits are saved this long after the last keystroke (and on blur and close). */
const SAVE_DEBOUNCE_MS = 400;
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
export const DRAWER_COPY = {
  titleRequired: "A title is required.",
  descriptionTooLarge: "The description is too long.",
  imagesFull: `Up to ${CARD_IMAGES_MAX} images per card.`,
  notImage: "Only images can be added to a card (PNG, JPEG, GIF, WebP).",
  alreadyRemoving: "The worktree is already being removed. Wait for it to finish.",
  removalStopped: "The removal did not finish. The worktree may be half-deleted: retry the removal or recreate it.",
  edited: "Edits will be sent when the card next runs.",
  removeTitle: "Remove the worktree folder?",
  removeDirty: "The worktree has uncommitted or untracked changes. Removing it deletes them.",
  removeLocked: "The worktree is locked, so it was not removed.",
  deleteBranch: "Also delete the branch (only if merged)",
  branchKeptUnmerged: "Branch kept: it has unmerged commits.",
  branchKeptCheckedOut: "Branch kept: it is checked out elsewhere.",
  branchDeleted: "Worktree and branch removed.",
  worktreeRemoved: "Worktree removed.",
  deleteTitle: "Delete this card?",
  deleteText:
    "The card is deleted. Its thread and worktree are kept; remove the worktree later from the board's Orphaned worktrees list.",
} as const;

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

interface Pending {
  title?: string;
  description?: string;
}

export type RemoveStep = "closed" | "confirm" | "dirty";

export interface CardPatch {
  agent?: AgentInfo["id"];
  model?: string;
  permissionMode?: PermissionMode;
  accountId?: string;
  dependsOn?: ReadonlyArray<string>;
}

/**
 * Everything the card drawer holds: the `GetCard` read (on open and whenever the card's snapshot
 * `updatedAt` or worktree state changes), the debounced title and description save (flushed on blur
 * and on close), image upload, worktree removal, delete, and the focus trap. The parts it feeds are
 * presentational.
 */
export function useCardDrawer({
  projectId,
  cardId,
  onClose,
}: {
  projectId: string;
  cardId: string;
  onClose: () => void;
}) {
  const card = useBoardCard(projectId, cardId);
  const rootRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [detail, setDetail] = useState<CardDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pending, setPendingState] = useState<Pending>({});
  const pendingRef = useRef<Pending>({});
  /** The last value of each field sent to the server. */
  const sentRef = useRef<Pending>({});
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** The description's view once picked (or once typed in); `null`: rendered when it has text. */
  const [pickedMode, setPickedMode] = useState<DescriptionMode | null>(null);
  const [uploading, setUploading] = useState(0);
  const [imageError, setImageError] = useState<string | null>(null);
  const [removeStep, setRemoveStep] = useState<RemoveStep>("closed");
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [removeNote, setRemoveNote] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  /** A removal refused while the card's chat has a terminal open (`force` of that try). */
  const [terminalBlocked, setTerminalBlocked] = useState<{ force: boolean } | null>(null);
  const alive = useRef(true);
  const readSeq = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seenCard = useRef(false);
  const dialogOpen = removeStep !== "closed" || deleting;

  useEffect(() => {
    alive.current = true;
    const unmark = markDrawerMounted();
    return () => {
      alive.current = false;
      unmark();
    };
  }, []);

  /** A detail from any call: the newest read or write wins over an older read. */
  const takeDetail = useCallback((d: CardDetail) => {
    if (!alive.current) return;
    readSeq.current += 1;
    setDetail(d);
  }, []);

  // Read on open and whenever the card's snapshot says it changed (its row, or its worktree's
  // state: a removal starting or ending does not touch the card row).
  const updatedAt = card?.updatedAt;
  const worktreeState = card?.worktree;
  useEffect(() => {
    readSeq.current += 1;
    const seq = readSeq.current;
    void call((c) => c.GetCard({ cardId })).then((r) => {
      if (!alive.current || seq !== readSeq.current) return;
      if (r.ok) {
        setDetail(r.value);
        setLoadError(null);
      } else setLoadError(actionErrorCopy(r.error));
    });
  }, [cardId, updatedAt, worktreeState]);

  // The card was deleted (here or elsewhere): nothing left to show.
  useEffect(() => {
    if (card !== undefined) seenCard.current = true;
    else if (seenCard.current) onClose();
  }, [card, onClose]);

  // Focus the title once open.
  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const setPending = useCallback((next: Pending) => {
    pendingRef.current = next;
    setPendingState(next);
  }, []);

  /** Sends what is pending now; an invalid field is kept back with an error. */
  const flush = useCallback(() => {
    if (saveTimer.current !== null) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const p = pendingRef.current;
    const sent = sentRef.current;
    const patch: { title?: string; description?: string } = {};
    if (p.title !== undefined) {
      const trimmed = p.title.trim();
      if (trimmed.length === 0 || trimmed.length > CARD_TITLE_MAX) {
        if (alive.current) setFieldError(DRAWER_COPY.titleRequired);
      } else if (trimmed !== sent.title) patch.title = trimmed;
    }
    if (p.description !== undefined) {
      if (utf8Bytes(p.description) > CARD_DESCRIPTION_MAX_BYTES) {
        if (alive.current) setFieldError(DRAWER_COPY.descriptionTooLarge);
      } else if (p.description !== sent.description) patch.description = p.description;
    }
    if (patch.title === undefined && patch.description === undefined) return;
    // A flush on blur followed by one on close sends each value once.
    sentRef.current = { ...sent, ...patch };
    void call((c) => c.UpdateCard({ cardId, ...patch })).then((r) => {
      if (!r.ok) {
        // Not saved: the next flush may send it again.
        const now = sentRef.current;
        if (patch.title !== undefined && now.title === patch.title) delete now.title;
        if (patch.description !== undefined && now.description === patch.description) delete now.description;
      }
      if (!alive.current) return;
      if (r.ok) {
        // Only what was sent and not edited again since is settled.
        const now = pendingRef.current;
        const left: Pending = { ...now };
        if (patch.title !== undefined && now.title !== undefined && now.title.trim() === patch.title) delete left.title;
        if (patch.description !== undefined && now.description === patch.description) delete left.description;
        setPending(left);
        setFieldError(null);
        takeDetail(r.value);
      } else setFieldError(actionErrorCopy(r.error));
    });
  }, [cardId, setPending, takeDetail]);

  const edit = useCallback(
    (patch: Pending) => {
      setPending({ ...pendingRef.current, ...patch });
      if (saveTimer.current !== null) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => {
        saveTimer.current = null;
        flush();
      }, SAVE_DEBOUNCE_MS);
    },
    [flush, setPending],
  );

  const editTitle = useCallback((title: string) => edit({ title }), [edit]);
  const editDescription = useCallback(
    (description: string) => {
      // Typing pins the editor: the view never flips to the rendered text under the cursor.
      setPickedMode("edit");
      edit({ description });
    },
    [edit],
  );

  // Closing (or the board going away) saves what was typed.
  useEffect(() => () => flush(), [flush]);

  const close = useCallback(() => {
    flush();
    onClose();
  }, [flush, onClose]);

  const update = useCallback(
    async (patch: CardPatch): Promise<boolean> => {
      setActionError(null);
      const r = await call((c) => c.UpdateCard({ cardId, ...patch }));
      if (r.ok) takeDetail(r.value);
      else if (alive.current) setActionError(actionErrorCopy(r.error));
      return r.ok;
    },
    [cardId, takeDetail],
  );

  const images = detail?.images ?? [];
  const room = CARD_IMAGES_MAX - images.length - uploading;

  const onFiles = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const files = [...(e.target.files ?? [])];
      e.target.value = "";
      if (files.length === 0) return;
      setImageError(files.length > room ? DRAWER_COPY.imagesFull : null);
      const taken = files.slice(0, Math.max(0, room));
      setUploading((n) => n + taken.length);
      for (const file of taken) {
        if (mediaKindOf(file.type) !== "image") {
          setUploading((n) => n - 1);
          setImageError(DRAWER_COPY.notImage);
          continue;
        }
        const up = await uploadAttachment(file, { dropped: () => !alive.current });
        if (!alive.current) return;
        setUploading((n) => n - 1);
        if (!up.ok) {
          if (!up.dropped) {
            // The card never took it: nothing else will discard it.
            const leftover = up.attachmentId;
            if (leftover !== null) void call((c) => c.DiscardAttachment({ attachmentId: leftover }));
            setImageError(up.error);
          }
          continue;
        }
        const attachmentId = up.ref.id;
        const added = await call((c) => c.AddCardImage({ cardId, attachmentId }));
        if (added.ok) takeDetail(added.value);
        else {
          void call((c) => c.DiscardAttachment({ attachmentId }));
          if (alive.current) setImageError(actionErrorCopy(added.error));
        }
      }
    },
    [cardId, room, takeDetail],
  );

  const removeImage = useCallback(
    async (attachmentId: string) => {
      setImageError(null);
      const r = await call((c) => c.RemoveCardImage({ cardId, attachmentId }));
      if (r.ok) takeDetail(r.value);
      else if (alive.current) setImageError(actionErrorCopy(r.error));
    },
    [cardId, takeDetail],
  );

  const runAction = useCallback(async (fn: () => Promise<boolean>) => {
    setBusy(true);
    await fn();
    if (alive.current) setBusy(false);
  }, []);

  const removeWorktree = useCallback(
    async (force: boolean) => {
      setBusy(true);
      setTerminalBlocked(null);
      const r = await call((c) => c.RemoveWorktree({ cardId, force, deleteBranch }));
      if (!alive.current) return;
      setBusy(false);
      if (!r.ok) {
        setRemoveStep("closed");
        if (isTerminalOpen(r.error)) {
          setActionError(actionErrorCopy(r.error));
          setTerminalBlocked({ force });
          return;
        }
        // The server's row decides the copy: `removal-failed` only when git had started
        // deleting; a refusal before that left the tree intact (and the row as it was).
        const fresh = await call((c) => c.GetCard({ cardId }));
        if (!alive.current) return;
        if (fresh.ok) takeDetail(fresh.value);
        const stopped = fresh.ok && fresh.value.worktree?.state === "removal-failed";
        const removingNow =
          typeof r.error === "object" && r.error !== null && "reason" in r.error && r.error.reason === "removing";
        setActionError(
          stopped ? DRAWER_COPY.removalStopped : removingNow ? DRAWER_COPY.alreadyRemoving : actionErrorCopy(r.error),
        );
        return;
      }
      const result = r.value;
      if (result.refused === "dirty") {
        setRemoveStep("dirty");
        return;
      }
      setRemoveStep("closed");
      if (result.refused === "locked") setRemoveNote(DRAWER_COPY.removeLocked);
      else if (result.branchKept === "unmerged") setRemoveNote(DRAWER_COPY.branchKeptUnmerged);
      else if (result.branchKept === "checked-out") setRemoveNote(DRAWER_COPY.branchKeptCheckedOut);
      else setRemoveNote(result.branchDeleted ? DRAWER_COPY.branchDeleted : DRAWER_COPY.worktreeRemoved);
      const fresh = await call((c) => c.GetCard({ cardId }));
      if (fresh.ok) takeDetail(fresh.value);
    },
    [cardId, deleteBranch, takeDetail],
  );

  const deleteCard = useCallback(async () => {
    setBusy(true);
    const r = await call((c) => c.DeleteCard({ cardId }));
    if (!alive.current) return;
    setBusy(false);
    setDeleting(false);
    if (r.ok) onClose();
    else setActionError(actionErrorCopy(r.error));
  }, [cardId, onClose]);

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      const root = rootRef.current;
      // Keys from a portaled popup (a select, a dialog) are theirs.
      if (root === null || !(e.target instanceof Node) || !root.contains(e.target) || dialogOpen) return;
      if (e.key === "Escape" && !e.nativeEvent.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      if (e.key === "Tab") {
        const focusables = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
          (el) => el.offsetParent !== null || el === document.activeElement,
        );
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (first === undefined || last === undefined) return;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    },
    [close, dialogOpen],
  );

  const shown = detail?.card ?? card;
  const title = pending.title ?? shown?.title ?? "";
  const description = pending.description ?? detail?.description ?? "";
  const live = card ?? detail?.card;
  const badge = live?.badge ?? null;
  const worktree = detail?.worktree ?? null;
  // Until the card is read the view is the rendered one (nothing flashes); after, an empty
  // description opens in the editor (a new card is written straight away).
  const descriptionMode: DescriptionMode =
    pickedMode ?? (detail !== null && description.trim() === "" ? "edit" : "preview");
  // In progress: the agent resumes (a tests-failed card's Resume sends the failure report). Test:
  // "Run tests again" on a card whose test stopped short, errored, or was never run since its
  // e2e set-up. Nowhere else.
  const canResume =
    live?.column === "in_progress" &&
    (badge === "interrupted" ||
      badge === "failed" ||
      badge === "tests-failed" ||
      badge === "test-error" ||
      badge === "rounds-exhausted" ||
      badge === "secret-found" ||
      badge === "harness-error");
  // Review: the review run is started again (the server's Resume on a Review card).
  const canRetryReview =
    live?.column === "review" &&
    (badge === "review-error" ||
      badge === "interrupted" ||
      badge === "rounds-exhausted" ||
      badge === "rule-file" ||
      badge === "harness-error");
  const canRunTests =
    live?.column === "test" &&
    (badge === null || badge === "interrupted" || badge === "failed" || badge === "test-error");
  // C1 §2: a retry waiting for its time is stopped (cancelled) too.
  const canStop =
    badge === "running" ||
    badge === "needs-approval" ||
    badge === "reviewing" ||
    (badge === "queued" && live?.waitingFor === "retry");
  // 2026-12-07: a run paused by a retry's backoff or a rate limit starts now.
  const canResumeNow = badge === "queued" && (live?.waitingFor === "retry" || live?.waitingFor === "rate-limit");
  const retryRemoval = worktree?.state === "removal-failed";
  const canRemoveWorktree = (live?.column === "done" && worktree?.state === "active") || retryRemoval;

  const resume = useCallback(() => void runAction(() => resumeCard(cardId)), [runAction, cardId]);
  const stop = useCallback(() => void runAction(() => stopCard(cardId)), [runAction, cardId]);
  const resumeNow = useCallback(() => void runAction(() => resumeCardNow(cardId)), [runAction, cardId]);
  const openThread = useCallback(() => {
    if (live?.threadId != null) openCardThread(live.threadId, projectId);
  }, [live?.threadId, projectId]);
  const askRemoveWorktree = useCallback(() => {
    setDeleteBranch(false);
    setRemoveNote(null);
    setRemoveStep("confirm");
  }, []);
  const closeTerminalsAndRemove = useCallback(() => {
    const threadId = live?.threadId ?? null;
    const retry = terminalBlocked;
    if (threadId === null || retry === null) return;
    setBusy(true);
    void closeChatTerminals(threadId).then(() => {
      if (!alive.current) return;
      setActionError(null);
      void removeWorktree(retry.force);
    });
  }, [live?.threadId, terminalBlocked, removeWorktree]);

  return {
    refs: { rootRef, titleRef, descriptionRef, fileRef },
    detail,
    loadError,
    shown,
    live,
    title,
    description,
    descriptionMode,
    setDescriptionMode: setPickedMode,
    fieldError,
    actionError,
    setActionError,
    images,
    uploading,
    room,
    imageError,
    busy,
    worktree,
    removeStep,
    setRemoveStep,
    deleteBranch,
    setDeleteBranch,
    removeNote,
    deleting,
    setDeleting,
    terminalBlocked,
    editTitle,
    editDescription,
    flush,
    close,
    update,
    onFiles,
    removeImage,
    removeWorktree,
    deleteCard,
    onKeyDown,
    takeDetail,
    actions: {
      canResume,
      canRetryReview,
      ruleFile: badge === "rule-file",
      canRunTests,
      canStop,
      canResumeNow,
      canRemoveWorktree,
      retryRemoval,
      resume,
      stop,
      resumeNow,
      openThread,
      askRemoveWorktree,
      closeTerminalsAndRemove,
    },
  };
}
