/*
 * A note's autosave: every edit (re)starts a short timer and the latest text is saved when it
 * fires; ⌘S, leaving the note and closing its tab save at once (`flush`). One save is in flight at
 * a time; edits made meanwhile wait for it and go in the next. A failed save keeps the text as
 * unsaved and is retried by the next edit or flush. Kept per note id outside React, so a draft
 * outlives its tab being hidden or closed while its save is still running.
 */

export interface NoteDraft {
  readonly title: string;
  readonly body: string;
}

export type SaveStatus = "saved" | "dirty" | "saving" | "failed";

export interface Autosave {
  /** The text the owner has now (unsaved included), `null` when nothing is waiting. */
  readonly pending: () => NoteDraft | null;
  readonly status: () => SaveStatus;
  readonly edit: (draft: NoteDraft) => void;
  /** Saves now whatever is unsaved; resolves once nothing is in flight. */
  readonly flush: () => Promise<void>;
  /** Drops the unsaved text (a save in flight still ends); the status is `saved` again. */
  readonly discard: () => void;
  readonly subscribe: (cb: () => void) => () => void;
}

export interface AutosaveOptions {
  readonly delayMs: number;
  /** True when stored. */
  readonly save: (draft: NoteDraft) => Promise<boolean>;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/** How long after the last keystroke a note is saved. */
export const AUTOSAVE_MS = 600;

export const makeAutosave = (opts: AutosaveOptions): Autosave => {
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let pending: NoteDraft | null = null;
  let status: SaveStatus = "saved";
  let timer: unknown = null;
  let inFlight: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const setStatus = (next: SaveStatus): void => {
    if (status === next) return;
    status = next;
    for (const l of listeners) l();
  };
  const run = async (): Promise<void> => {
    while (pending !== null) {
      const draft = pending;
      setStatus("saving");
      let ok = false;
      try {
        ok = await opts.save(draft);
      } catch {
        ok = false;
      }
      if (!ok) {
        setStatus("failed");
        return;
      }
      // Edits made during the save stay pending and go in the next round.
      if (pending === draft) pending = null;
    }
    setStatus("saved");
  };
  const flush = async (): Promise<void> => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    while (inFlight !== null) await inFlight;
    if (pending === null) return;
    inFlight = run().finally(() => {
      inFlight = null;
    });
    await inFlight;
  };
  return {
    pending: () => pending,
    status: () => status,
    edit: (draft) => {
      pending = draft;
      if (status !== "saving") setStatus("dirty");
      if (timer !== null) clearTimer(timer);
      timer = setTimer(() => {
        timer = null;
        void flush();
      }, opts.delayMs);
    },
    flush,
    discard: () => {
      if (timer !== null) clearTimer(timer);
      timer = null;
      pending = null;
      if (inFlight === null) setStatus("saved");
    },
    subscribe: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
};
