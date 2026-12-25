import { MOVE_COPY, type MoveRefusal, type Thread, type ThreadMoveView } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Progress } from "@/components/ui/progress";
import { call, onConnected } from "@/data/connection";
import { openThread } from "@/dock/dock-store";
import { isRemoteWindow, localCall, watchLocal } from "@/remote/remote-config";
import { fill, isLiveMove, isOf, movesOf, moveStep } from "./moves";

/*
 * Thread move (spec 2026-12-07-thread-move-design). The move starts in the header's Move
 * (`move-menu.tsx`) or the composer's machine picker (`machine-picker.tsx`): in this Mac's own
 * window, picking a paired host pushes the thread there; in a host's window, picking "This Mac"
 * pulls it here. While it moves, and once it moved or is still arriving, a banner stands where the
 * composer was: its progress with Cancel, then where it went, with the way back. Copy is fixed text
 * (`MOVE_COPY`).
 */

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

/** Whether this thread is on its way to another machine (or to this Mac, in a host's window). */
export function useMovingNow(threadId: string): boolean {
  return useMoves().some((m) => isOf(m, threadId) && isLiveMove(m));
}

/** Failed moves the person closed the notice of; kept on this Mac, since the list of moves is. */
const DISMISSED_KEY = "aftermath.moves.dismissed";
const readDismissed = (): ReadonlyArray<string> => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
};
const writeDismissed = (ids: ReadonlyArray<string>): void => {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(ids.slice(-50)));
  } catch {
    // Storage is full or off: the notice shows again after a restart.
  }
};

const percentOf = (m: ThreadMoveView): number => (m.bytesTotal === 0 ? 0 : Math.min(100, Math.floor((100 * m.bytesDone) / m.bytesTotal)));

/**
 * Where the composer was, on a thread that is moving, moved away or still arriving; above the
 * composer, on a thread whose move failed.
 */
export function MoveBanner({ thread }: { thread: Thread }) {
  const move = thread.move;
  const moves = useMoves();
  const remote = isRemoteWindow();
  const { mine, back } = movesOf(moves, thread.id);
  const [paired, setPaired] = useState(false);
  const [bringing, setBringing] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(readDismissed);
  const hostId = move?.peer?.hostId ?? null;
  useEffect(() => {
    if (move?.state !== "moved" || hostId === null || isRemoteWindow()) return;
    let alive = true;
    void call((c) => c.ListPairedHosts({})).then((r) => {
      if (alive && r.ok) setPaired(r.value.some((h) => h.hostId === hostId));
    });
    return () => {
      alive = false;
    };
  }, [move?.state, hostId]);

  const cancel = (moveId: string) => void (remote ? localCall((c) => c.CancelHostMove({ moveId })) : call((c) => c.CancelThreadMove({ moveId })));
  /** A move under way: how far, and Cancel while it can still be undone. */
  const progress = (state: string, title: string, step: string, live: ThreadMoveView | undefined) => (
    <Banner state={state} icon="computer" title={title} text={step} {...(live === undefined ? {} : { percent: percentOf(live) })}>
      {/* Once imported, the source may already have committed: only it can still undo the move. */}
      {live === undefined || live.state === "committing" ? null : (
        <Button type="button" variant="chip" size="sm" data-testid="thread-move-cancel" onClick={() => cancel(live.moveId)}>
          {MOVE_COPY.cancel}
        </Button>
      )}
    </Banner>
  );
  const branch = thread.worktree !== undefined;
  const live = mine !== undefined && isLiveMove(mine) ? mine : undefined;

  if (move === undefined) {
    if (mine?.state !== "failed" || dismissed.includes(mine.moveId)) return null;
    return (
      <Banner state="failed" icon="warning" tone="text-status-danger" title={MOVE_COPY.failedTitle} text={errorText(mine.error)}>
        <Button
          type="button"
          variant="chip"
          size="sm"
          data-testid="thread-move-dismiss"
          onClick={() => {
            const next = [...dismissed, mine.moveId];
            writeDismissed(next);
            setDismissed(next);
          }}
        >
          {MOVE_COPY.dismiss}
        </Button>
      </Banner>
    );
  }
  const name = move.peer?.name ?? mine?.peer.name ?? "";
  if (move.state === "arriving") return progress("arriving", fill(MOVE_COPY.arriving, { name }), MOVE_COPY.arrivingHint, undefined);
  if (move.state === "moving") return progress("moving", fill(MOVE_COPY.movingTo, { name }), moveStep(live?.state ?? "preparing", branch), live);

  if (back !== undefined && isLiveMove(back)) return progress("moved", fill(MOVE_COPY.bringingBack, { name }), moveStep(back.state, branch), back);
  if (back?.state === "done" && back.threadId !== null) {
    const { threadId } = back;
    return (
      <Banner state="moved" icon="check" tone="text-status-success" title={MOVE_COPY.back} text={MOVE_COPY.backHint}>
        <Button type="button" size="sm" data-testid="thread-move-open-back" onClick={() => openThread(threadId, thread.projectId)}>
          {MOVE_COPY.openBack}
        </Button>
      </Banner>
    );
  }
  const bringBack = () => {
    setBringing(true);
    setRefusal(null);
    void call((c) => c.BringThreadBack({ threadId: thread.id })).then((r) => {
      setBringing(false);
      if (!r.ok) setRefusal(refusalOf(r.error));
    });
  };
  const problem = refusal ?? (back?.state === "failed" ? errorText(back.error) : null);
  return (
    <Banner state="moved" icon="check" tone="text-status-success" title={fill(MOVE_COPY.movedTo, { name })} text={problem ?? MOVE_COPY.movedHint} error={problem !== null}>
      {paired && hostId !== null ? (
        <>
          <Button type="button" variant="chip" size="sm" data-testid="thread-move-bring-back" disabled={bringing} onClick={bringBack}>
            {MOVE_COPY.bringBack}
          </Button>
          {window.aftermathShell?.openRemoteWindow === undefined ? null : (
            <Button type="button" size="sm" data-testid="thread-move-open-on" onClick={() => void window.aftermathShell?.openRemoteWindow?.(hostId)}>
              <Icon name="external" size="sm" />
              {fill(MOVE_COPY.openOn, { name })}
            </Button>
          )}
        </>
      ) : null}
    </Banner>
  );
}

function Banner({
  state,
  icon,
  tone = "text-text",
  title,
  text,
  error = false,
  percent,
  children,
}: {
  readonly state: string;
  readonly icon: IconName;
  readonly tone?: string;
  readonly title: string;
  readonly text: string;
  readonly error?: boolean;
  readonly percent?: number;
  readonly children?: ReactNode;
}) {
  return (
    <div className="mx-auto w-full max-w-3xl px-5 pb-4">
      <div data-testid="thread-move-banner" data-state={state} role={state === "failed" ? "alert" : "status"} className="flex flex-col gap-3.5 rounded-card border border-border bg-surface-2 px-4 py-3.5 text-ui-base">
        <div className="flex flex-wrap items-center gap-3">
          <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-s3-fill">
            <Icon name={icon} size="md" className={tone} />
          </span>
          <div className="flex min-w-40 flex-1 flex-col gap-0.5">
            <span className="font-semibold text-text">{title}</span>
            <span className={error ? "text-ui-sm text-status-danger" : "text-ui-sm text-text-muted"}>{text}</span>
          </div>
          {percent === undefined ? null : <span data-testid="thread-move-percent" className="text-text-muted tabular-nums">{`${percent}%`}</span>}
          <span className="flex items-center gap-2">{children}</span>
        </div>
        {percent === undefined ? null : <Progress value={percent} aria-label={title} className="h-1" />}
      </div>
    </div>
  );
}
