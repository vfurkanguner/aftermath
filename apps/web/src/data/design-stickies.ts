import { ArtifactFailed, DESIGN_STICKIES_MAX, type DesignSticky } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { call, onConnected } from "./connection";

export interface DesignStickies {
  readonly all: readonly DesignSticky[];
  /** Shown at once; back as it was when it could not be stored. */
  readonly put: (sticky: DesignSticky) => Promise<boolean>;
  readonly remove: (stickyId: string) => Promise<boolean>;
}

const NONE: readonly DesignSticky[] = [];
const withOne = (all: readonly DesignSticky[], id: string, next: DesignSticky | null): readonly DesignSticky[] =>
  next === null ? all.filter((s) => s.id !== id) : all.some((s) => s.id === id) ? all.map((s) => (s.id === id ? next : s)) : [...all, next];

/** The owner's notes on a design, live; none until they are read (and without an id). */
export const useDesignStickies = (id: string | undefined): DesignStickies => {
  const [held, setHeld] = useState<{ readonly id: string; readonly all: readonly DesignSticky[] } | null>(null);
  /** What this window changed and the server has not answered yet, over what it told. */
  const [ahead, setAhead] = useState<readonly { readonly key: symbol; readonly design: string; readonly id: string; readonly next: DesignSticky | null }[]>([]);
  /** One after the other: a note put and then deleted stays deleted. */
  const line = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (id === undefined) return;
    return onConnected((client) => Stream.runForEach(client.WatchDesignStickies({ id }), (all) => Effect.sync(() => setHeld({ id, all }))).pipe(Effect.ignore));
  }, [id]);
  const change = useCallback(
    async (stickyId: string, next: DesignSticky | null): Promise<boolean> => {
      if (id === undefined) return false;
      const key = Symbol();
      setAhead((a) => [...a, { key, design: id, id: stickyId, next }]);
      const asked = line.current.then(() => call<void, unknown>((c) => (next === null ? c.RemoveDesignSticky({ id, stickyId }) : c.PutDesignSticky({ id, sticky: next }))));
      line.current = asked.catch(() => undefined);
      const r = await asked;
      if (r.ok) setHeld((h) => (h === null || h.id !== id ? h : { id, all: withOne(h.all, stickyId, next) }));
      else pushNoticeToast(r.error instanceof ArtifactFailed && r.error.reason === "refused" ? `A design holds ${DESIGN_STICKIES_MAX} notes. Delete one first.` : "Couldn't save the note. Try again.");
      setAhead((a) => a.filter((one) => one.key !== key));
      return r.ok;
    },
    [id],
  );
  const put = useCallback((sticky: DesignSticky) => change(sticky.id, sticky), [change]);
  const remove = useCallback((stickyId: string) => change(stickyId, null), [change]);
  const stored = held !== null && held.id === id ? held.all : NONE;
  return { all: ahead.filter((a) => a.design === id).reduce((all, a) => withOne(all, a.id, a.next), stored), put, remove };
};
