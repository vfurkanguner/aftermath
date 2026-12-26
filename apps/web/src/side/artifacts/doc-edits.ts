import type { Artifact } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { artifactPublished } from "@/data/artifacts";

/*
 * One version of an artifact that is a single document (a whiteboard, a spreadsheet), and the
 * owner's changes to it: shown at once, stored one after the other, undone by the edits that turn
 * the document back. It is read again as an agent changes it, never while a change is on its way.
 */

export interface DocIo<D, E> {
  readonly read: (id: string, version: number) => Promise<{ readonly ok: true; readonly value: D } | { readonly ok: false }>;
  readonly store: (id: string, edits: readonly E[]) => Promise<{ readonly ok: boolean }>;
  /** Throws when the edits do not fit. */
  readonly apply: (doc: D, edits: readonly E[]) => D;
  /** The smallest edits that make `to` of `from`: what is stored, so an agent's change beside it stays, and what undoes it. */
  readonly diff: (from: D, to: D) => readonly E[];
  /** The edits say no more than what was changed: stored as they are, not as a difference. */
  readonly asGiven?: boolean;
  /** The most edits one call takes. */
  readonly max: number;
}
export interface DocState<D, E> {
  /** Null while it loads. */
  readonly doc: D | null;
  readonly failed: boolean;
  /** A change is on its way. */
  readonly saving: boolean;
  readonly edit: (edits: readonly E[]) => void;
  readonly undo: () => void;
  readonly redo: () => void;
}

const FAILED = "Couldn't store your change. An agent may have changed it meanwhile.";
const STEPS_MAX = 200;

/** `io` must stay the same object. */
export const useDoc = <D, E>(artifact: Artifact, version: number, attempt: number, io: DocIo<D, E>): DocState<D, E> => {
  const [state, setState] = useState<{ readonly doc: D | null; readonly failed: boolean }>({ doc: null, failed: false });
  const now = useRef(state.doc);
  const show = useCallback((doc: D | null, failed = false): void => {
    now.current = doc;
    setState({ doc, failed });
  }, []);
  const waiting = useRef(0);
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const [settled, setSettled] = useState(0);
  const [saving, setSaving] = useState(false);
  const { id, updatedMs } = artifact;
  useEffect(() => {
    let stale = false;
    void io.read(id, version).then((r) => {
      if (stale || waiting.current > 0) return;
      if (r.ok) show(r.value);
      else show(null, true);
    });
    return () => {
      stale = true;
    };
  }, [io, id, version, updatedMs, attempt, settled, show]);

  const done = useRef<(readonly E[])[]>([]);
  const undone = useRef<(readonly E[])[]>([]);
  /** Shows and stores them; what turns them back, or null when they do not fit. */
  const change = useCallback(
    (edits: readonly E[]): readonly E[] | null => {
      const before = now.current;
      if (before === null || edits.length === 0) return null;
      let next: D;
      try {
        next = io.apply(before, edits);
      } catch {
        pushNoticeToast(FAILED);
        return null;
      }
      const back = io.diff(next, before);
      if (back.length === 0) return null;
      const mine = io.asGiven === true ? edits : io.diff(before, next);
      show(next);
      waiting.current++;
      setSaving(true);
      const store = async (): Promise<void> => {
        let ok = true;
        for (let i = 0; ok && i < mine.length; i += io.max) ok = await io.store(id, mine.slice(i, i + io.max)).then((r) => r.ok, () => false);
        waiting.current--;
        if (!ok) {
          pushNoticeToast(FAILED);
          done.current = [];
          undone.current = [];
        }
        if (waiting.current > 0) return;
        setSaving(false);
        await artifactPublished(id);
        setSettled((n) => n + 1);
      };
      line.current = line.current.then(store);
      return back;
    },
    [io, id, show],
  );
  const edit = useCallback(
    (edits: readonly E[]): void => {
      const back = change(edits);
      if (back === null || back.length === 0) return;
      undone.current = [];
      done.current = [...done.current.slice(1 - STEPS_MAX), back];
    },
    [change],
  );
  const step = useCallback(
    (from: typeof done, to: typeof done): void => {
      const edits = from.current.pop();
      const back = edits === undefined ? null : change(edits);
      if (back !== null) to.current.push(back);
    },
    [change],
  );
  return { ...state, saving, edit, undo: useCallback(() => step(done, undone), [step]), redo: useCallback(() => step(undone, done), [step]) };
};
