import { MOVE_COPY, type MoveRefusal, type Thread, type ThreadMoveView } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { call, onConnected } from "@/data/connection";
import { isRemoteWindow, localCall, remoteHost, watchLocal } from "@/remote/remote-config";

/*
 * Thread move (spec 2026-12-07-thread-move-design). The move starts in the composer's machine
 * picker (`machine-picker.tsx`): in this Mac's own window, picking a paired host pushes the chat
 * there; in a host's window, picking "This Mac" pulls it here. The header shows the move's
 * progress, with Cancel. A thread that is moving, moved or arriving shows a banner where its
 * composer was. Copy is fixed text (`MOVE_COPY`).
 */

export const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");

const LIVE: ReadonlySet<ThreadMoveView["state"]> = new Set(["preparing", "transferring", "importing", "committing"]);

export const isLiveMove = (m: ThreadMoveView): boolean => LIVE.has(m.state);

/** This Mac's moves: its own (`WatchThreadMoves`), or in a host's window its moves from that host. */
export function useMoves(): ReadonlyArray<ThreadMoveView> {
  const [moves, setMoves] = useState<ReadonlyArray<ThreadMoveView>>([]);
  useEffect(() => {
    if (isRemoteWindow()) return watchLocal((client) => client.WatchHostMoves({}).pipe(Stream.runForEach((v) => Effect.sync(() => setMoves(v)))));
    return onConnected((client) => client.WatchThreadMoves({}).pipe(Stream.runForEach((v) => Effect.sync(() => setMoves(v)))));
  }, []);
  return moves;
}

export const refusalOf = (error: unknown): string => {
  const reason = typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "ThreadMoveRefused" ? (error as { reason: MoveRefusal }).reason : "failed";
  return MOVE_COPY.errors[reason] ?? MOVE_COPY.errors.failed;
};

const errorText = (error: string | null): string => (error !== null && error in MOVE_COPY.errors ? MOVE_COPY.errors[error as MoveRefusal] : MOVE_COPY.errors.failed);

/** The header's readout of this chat's move: its progress with Cancel, or why it failed. */
export function MoveStatus({ thread }: { thread: Thread }) {
  const moves = useMoves();
  const remote = isRemoteWindow();
  const mine = moves.find((m) => (m.direction === "out" ? m.threadId === thread.id : m.sourceThreadId === thread.id));
  if (mine === undefined) return null;
  const live = isLiveMove(mine);
  if (thread.move !== undefined && !live) return null;

  const cancel = (moveId: string) =>
    void (remote ? localCall((c) => c.CancelHostMove({ moveId })) : call((c) => c.CancelThreadMove({ moveId })));

  const pct = mine.bytesTotal === 0 ? 0 : Math.floor((100 * mine.bytesDone) / mine.bytesTotal);
  if (live)
    return (
      <span data-testid="thread-move-progress" data-state={mine.state} role="status" className="flex shrink-0 items-center gap-1.5 text-ui-sm">
        {remote ? fill(MOVE_COPY.arriving, { name: remoteHost()?.hostName ?? mine.peer.name }) : fill(MOVE_COPY.moving, { name: mine.peer.name, pct: String(pct) })}
        {/* Once imported, the source may already have committed: only it can still undo the move. */}
        {mine.state === "committing" ? null : (
          <Button type="button" variant="ghost" size="sm" data-testid="thread-move-cancel" className="h-6 px-2 text-ui-sm" onClick={() => cancel(mine.moveId)}>
            {MOVE_COPY.cancel}
          </Button>
        )}
      </span>
    );
  if (mine.state !== "failed") return null;
  return (
    <span data-testid="thread-move-failed" role="status" title={errorText(mine.error)} className="min-w-0 truncate text-ui-sm text-danger">
      {errorText(mine.error)}
    </span>
  );
}

/** Where the composer was, on a thread that is moving, moved away or still arriving. */
export function MoveBanner({ thread }: { thread: Thread }) {
  const move = thread.move;
  const [paired, setPaired] = useState(false);
  const hostId = move?.peer?.hostId ?? null;
  useEffect(() => {
    if (move?.state !== "moved" || hostId === null || isRemoteWindow() || window.aftermathShell?.openRemoteWindow === undefined) return;
    let alive = true;
    void call((c) => c.ListPairedHosts({})).then((r) => {
      if (alive && r.ok) setPaired(r.value.some((h) => h.hostId === hostId));
    });
    return () => {
      alive = false;
    };
  }, [move?.state, hostId]);
  if (move === undefined) return null;
  const name = move.peer?.name ?? "";
  const text =
    move.state === "moved" ? fill(MOVE_COPY.movedTo, { name }) : move.state === "arriving" ? fill(MOVE_COPY.arriving, { name }) : fill(MOVE_COPY.moving, { name, pct: "" }).replace(/\s*%$/, "");
  return (
    <div data-testid="thread-move-banner" data-state={move.state} className="mx-auto mb-4 flex w-full max-w-3xl items-center justify-between gap-3 rounded-lg border border-border bg-surface-2 px-4 py-3 text-ui-base">
      <div className="min-w-0">
        <div className="font-medium text-text">{text}</div>
        {move.state === "moved" ? <div className="text-text-muted">{fill(MOVE_COPY.movedHint, { name })}</div> : null}
      </div>
      {move.state === "moved" && paired && hostId !== null ? (
        <Button type="button" size="sm" data-testid="thread-move-open-on" onClick={() => void window.aftermathShell?.openRemoteWindow?.(hostId)}>
          {fill(MOVE_COPY.openOn, { name })}
        </Button>
      ) : null}
    </div>
  );
}
