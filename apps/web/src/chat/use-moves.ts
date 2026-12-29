import type { ThreadMoveView } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { onConnected } from "@/data/connection";
import { isRemoteWindow, watchLocal } from "@/remote/remote-config";

let latest: ReadonlyArray<ThreadMoveView> = [];
/** This Mac's moves as last seen, for a shortcut: the sidebar's bell keeps them read. */
export const latestMoves = (): ReadonlyArray<ThreadMoveView> => latest;

/** This Mac's moves: its own (`WatchThreadMoves`), or in a host's window its moves from that host. */
export function useMoves(on = true): ReadonlyArray<ThreadMoveView> {
  const [moves, setMoves] = useState<ReadonlyArray<ThreadMoveView>>([]);
  useEffect(() => {
    if (!on) return;
    if (isRemoteWindow()) return watchLocal((client) => client.WatchHostMoves({}).pipe(Stream.runForEach((v) => Effect.sync(() => setMoves(v)))));
    return onConnected((client) => client.WatchThreadMoves({}).pipe(Stream.runForEach((v) => Effect.sync(() => {
      latest = v;
      setMoves(v);
    }))));
  }, [on]);
  return moves;
}
