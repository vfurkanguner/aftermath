import { type DesignLiveState, type DesignPeer, type DesignPoint, LIVE_POINT_MS } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { artifactPublished } from "@/data/artifacts";
import { call, onConnected } from "@/data/connection";

/*
 * The others who have a design open: people in other windows and on other Macs, and the agent that
 * draws. While this window has it open they see its pointer and what it took; a change by any of
 * them is read at once.
 */

export interface DesignLive {
  readonly peers: readonly DesignPeer[];
  /** Goes up when someone else changed the design: what an older version would take from them. */
  readonly others: () => number;
  /** Where this window's pointer is, and the screens taken in it. */
  readonly point: (at: DesignPoint | null, screens: readonly string[]) => void;
}

const NOBODY: readonly DesignPeer[] = [];

/** Reads the stream's states in turn: whether each brings a change by someone else. */
export const foreignChanges = (): ((state: Pick<DesignLiveState, "foreign" | "changes">) => { readonly theirs: boolean; readonly any: boolean }) => {
  let most: number | null = null;
  let changes = -1;
  return (state) => {
    // One of this window's own is counted a moment before it is stored: only more than ever is news.
    const theirs = most !== null && state.foreign > most;
    const any = state.changes !== changes;
    most = Math.max(most ?? state.foreign, state.foreign);
    changes = state.changes;
    return { theirs, any };
  };
};

export const useDesignLive = (id: string | undefined): DesignLive => {
  const [peers, setPeers] = useState(NOBODY);
  const others = useRef(0);
  const seen = useRef(false);
  useEffect(() => {
    if (id === undefined) return;
    const stop = onConnected((client) => {
      const read = foreignChanges();
      let first = true;
      return client.WatchDesign({ id }).pipe(
        Stream.runForEach((state) =>
          Effect.sync(() => {
            const { theirs, any } = read(state);
            // After a dropped connection nobody knows what was missed.
            if (theirs || (first && seen.current)) others.current++;
            if (theirs || (first && any)) void artifactPublished(id);
            first = false;
            seen.current = true;
            setPeers((was) => (was.length === 0 && state.peers.length === 0 ? was : state.peers));
          }),
        ),
      );
    });
    return () => {
      stop();
      seen.current = false;
      setPeers(NOBODY);
    };
  }, [id]);

  const last = useRef<{ at: DesignPoint | null; screens: readonly string[] }>({ at: null, screens: [] });
  const timer = useRef(0);
  const heard = useRef(false);
  const send = useCallback((): void => {
    timer.current = 0;
    if (id !== undefined && heard.current) void call((c) => c.PointInDesign({ id, at: last.current.at, screens: [...last.current.screens] }));
  }, [id]);
  const point = useCallback(
    (at: DesignPoint | null, screens: readonly string[]): void => {
      last.current = { at, screens };
      if (timer.current === 0 && heard.current) timer.current = window.setTimeout(send, LIVE_POINT_MS);
    },
    [send],
  );
  // Told only while someone looks; one who has just come hears what is so now.
  const people = peers.filter((p) => p.agent === null).map((p) => p.key).join(" ");
  useEffect(() => {
    heard.current = people !== "";
    if (heard.current) send();
  }, [people, send]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return useMemo(() => ({ peers, others: () => others.current, point }), [peers, point]);
};
