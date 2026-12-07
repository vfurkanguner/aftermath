import { MOVE_COPY, type MoveRefusal, type PairedHost, type Thread, type ThreadMoveView } from "@aftermath/contracts";
import { ArrowRightLeftIcon } from "lucide-react";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { call, onConnected } from "@/data/connection";
import { isRemoteWindow, localCall, remoteHost, watchLocal } from "@/remote/remote-config";

/*
 * Thread move (spec 2026-12-07-thread-move-design). In a host's window the header offers "Continue
 * on this Mac" (this Mac pulls the host's thread); in this Mac's own window, "Move to <host>" for
 * each paired host (a push). The move's progress shows beside it, with Cancel. A thread that is
 * moving, moved or arriving shows a banner where its composer was. Copy is fixed text (`MOVE_COPY`).
 */

const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");

const LIVE: ReadonlySet<ThreadMoveView["state"]> = new Set(["preparing", "transferring", "importing", "committing"]);

/** This Mac's moves: its own (`WatchThreadMoves`), or in a host's window its moves from that host. */
function useMoves(): ReadonlyArray<ThreadMoveView> {
  const [moves, setMoves] = useState<ReadonlyArray<ThreadMoveView>>([]);
  useEffect(() => {
    if (isRemoteWindow()) return watchLocal((client) => client.WatchHostMoves({}).pipe(Stream.runForEach((v) => Effect.sync(() => setMoves(v)))));
    return onConnected((client) => client.WatchThreadMoves({}).pipe(Stream.runForEach((v) => Effect.sync(() => setMoves(v)))));
  }, []);
  return moves;
}

/** The paired hosts this Mac may push to (none in a host's window: that is the host's list). */
function usePairedHosts(open: boolean): ReadonlyArray<PairedHost> {
  const [hosts, setHosts] = useState<ReadonlyArray<PairedHost>>([]);
  useEffect(() => {
    if (!open || isRemoteWindow()) return;
    let alive = true;
    void call((c) => c.ListPairedHosts({})).then((r) => {
      if (alive && r.ok) setHosts(r.value);
    });
    return () => {
      alive = false;
    };
  }, [open]);
  return hosts;
}

const refusalOf = (error: unknown): string => {
  const reason = typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "ThreadMoveRefused" ? (error as { reason: MoveRefusal }).reason : "failed";
  return MOVE_COPY.errors[reason] ?? MOVE_COPY.errors.failed;
};

const errorText = (error: string | null): string => (error !== null && error in MOVE_COPY.errors ? MOVE_COPY.errors[error as MoveRefusal] : MOVE_COPY.errors.failed);

/** The header's Move menu and the move's progress. Not shown on a thread that already moves. */
export function MoveMenu({ thread, running }: { thread: Thread; running: boolean }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const hosts = usePairedHosts(open);
  const moves = useMoves();
  const remote = isRemoteWindow();
  const mine = moves.find((m) => (m.direction === "out" ? m.threadId === thread.id : m.sourceThreadId === thread.id));
  const live = mine !== undefined && LIVE.has(mine.state);

  const start = (run: () => Promise<{ ok: boolean; error?: unknown }>) => {
    setBusy(true);
    setNote(null);
    void run().then((r) => {
      setBusy(false);
      if (!r.ok) setNote(refusalOf(r.error));
    });
  };

  const cancel = (moveId: string) =>
    void (remote ? localCall((c) => c.CancelHostMove({ moveId })) : call((c) => c.CancelThreadMove({ moveId })));

  if (thread.move !== undefined && !live) return null;
  const pct = mine === undefined || mine.bytesTotal === 0 ? 0 : Math.floor((100 * mine.bytesDone) / mine.bytesTotal);
  return (
    <>
      {live ? (
        <span data-testid="thread-move-progress" data-state={mine.state} role="status" className="flex shrink-0 items-center gap-1.5 text-[12px]">
          {remote ? fill(MOVE_COPY.arriving, { name: remoteHost()?.hostName ?? mine.peer.name }) : fill(MOVE_COPY.moving, { name: mine.peer.name, pct: String(pct) })}
          {/* Once imported, the source may already have committed: only it can still undo the move. */}
          {mine.state === "committing" ? null : (
            <Button type="button" variant="ghost" size="sm" data-testid="thread-move-cancel" className="h-6 px-2 text-[12px]" onClick={() => cancel(mine.moveId)}>
              {MOVE_COPY.cancel}
            </Button>
          )}
        </span>
      ) : (
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="thread-move-menu"
              aria-label={MOVE_COPY.move}
              title={MOVE_COPY.move}
              disabled={running || busy}
              className="h-6 shrink-0 gap-1 px-1.5 text-[12px]"
            >
              <ArrowRightLeftIcon className="size-3.5" aria-hidden />
              {MOVE_COPY.move}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {remote ? (
              <DropdownMenuItem data-testid="thread-move-continue-here" onSelect={() => start(() => localCall((c) => c.ContinueThreadHere({ threadId: thread.id })))}>
                {MOVE_COPY.continueHere}
              </DropdownMenuItem>
            ) : hosts.length === 0 ? (
              <DropdownMenuItem disabled data-testid="thread-move-no-hosts">
                {MOVE_COPY.noHosts}
              </DropdownMenuItem>
            ) : (
              hosts.map((h) => (
                <DropdownMenuItem
                  key={h.hostId}
                  data-testid="thread-move-to"
                  data-host-id={h.hostId}
                  onSelect={() => start(() => call((c) => c.MoveThreadTo({ threadId: thread.id, hostId: h.hostId })))}
                >
                  {fill(MOVE_COPY.moveTo, { name: h.name })}
                </DropdownMenuItem>
              ))
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {note !== null || (mine !== undefined && mine.state === "failed") ? (
        <span data-testid="thread-move-note" role="status" title={note ?? errorText(mine?.error ?? null)} className="min-w-0 truncate text-[12px] text-danger">
          {note ?? errorText(mine?.error ?? null)}
        </span>
      ) : null}
    </>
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
    <div data-testid="thread-move-banner" data-state={move.state} className="mx-auto mb-4 flex w-full max-w-3xl items-center justify-between gap-3 rounded-lg border border-border bg-surface-2 px-4 py-3 text-[13px]">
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
