import "./server-card.css";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { interrupt, stopBackgroundJob, useThreadMeta } from "@/data/store";
import type { ThreadView, TurnView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { cn } from "@/lib/utils";
import { bridge, showPage } from "@/side/browser/browser-store";
import { useLeaving } from "./leaving";
import { say } from "./leaving-send";
import { ServerDrawing, type ServerLook } from "./server-drawing";
import { FIND_OUT, type ThreadServer, threadServer } from "./server-of-thread";
import { useThreadPlace } from "./thread-place";

/** The page server under a thread's last reply, while the thread works in the cloud; null: none to show. */
function useThreadServer(threadId: string, turn: TurnView): ThreadServer | null {
  const meta = useThreadMeta(threadId);
  const away = meta?.move?.state === "moved";
  const jobs = meta?.backgroundJobs;
  // One string for what is shown, so the thread's other events never render this again.
  const shown = useThreadSelector(
    threadId,
    useCallback(
      (view: ThreadView): string | null => {
        if (!away || view.turns.at(-1)?.turnId !== turn.turnId) return null;
        const server = threadServer(view.turns, jobs ?? []);
        return server === null ? null : JSON.stringify(server);
      },
      [turn.turnId, away, jobs],
    ),
  );
  return shown === null ? null : (JSON.parse(shown) as ThreadServer);
}

const STOP_AGAIN_MS = 10_000;

const DOT: Readonly<Record<ServerLook, string>> = {
  stopped: "bg-(--sv-led)",
  starting: "bg-(--sv-ok)",
  running: "bg-(--sv-ok)",
  asleep: "bg-(--sv-sleep)",
  failed: "bg-hue-red",
};

/** The card of the page server a thread's end is about; `otherwise` where there is none. */
export function ThreadServerCard({ threadId, turn, otherwise }: { threadId: string; turn: TurnView; otherwise: ReactNode }) {
  const server = useThreadServer(threadId, turn);
  return server === null ? otherwise : <ServerCard threadId={threadId} server={server} otherwise={otherwise} />;
}

/** How it is, and the one thing to do about it. On a Mac of the owner's it is no cloud: no card. */
function ServerCard({ threadId, server, otherwise }: { threadId: string; server: ThreadServer; otherwise: ReactNode }) {
  const meta = useThreadMeta(threadId);
  const place = useThreadPlace(threadId);
  const leaving = useLeaving(threadId);
  const [stopping, setStopping] = useState<string | null>(null);
  // Asked to stop and still here: it can be asked again.
  useEffect(() => {
    if (stopping === null) return;
    const timer = setTimeout(() => setStopping(null), STOP_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [stopping]);
  if (place === null || !place.cloud) return otherwise;
  const name = meta?.move?.peer?.name ?? place.name;
  const projectId = meta?.projectId;
  const { start, port, jobId } = server;
  /** Said, and on its way there: the turn it starts takes the card over. One that did not go gives the button back. */
  const onItsWay = leaving.filter((m) => m.failed === undefined);
  const asking = onItsWay.some((m) => m.text === start);

  // Asleep, or woken for something else: what ran there runs no more.
  const away = place.state === "asleep" || place.state === "waking";
  const look: ServerLook = asking ? "starting" : away ? "asleep" : server.state;
  const under = {
    stopped: `Stopped on ${name}`,
    starting: away ? `Waking ${name}` : `Starting on ${name}`,
    running: `Running on ${name}`,
    asleep: place.state === "waking" ? `Waking ${name}` : `${name} is asleep`,
    failed: "It did not start",
  }[look];

  const canOpen = port !== null && projectId !== undefined && bridge() !== undefined;
  return (
    <div
      role="group"
      aria-label="Page server"
      data-testid="server-card"
      data-state={look}
      className="not-prose flex h-30 w-full max-w-124 shrink-0 items-center gap-3.5 overflow-hidden rounded-2xl bg-s3-fill pr-5"
    >
      <ServerDrawing look={look} className="w-34 shrink-0 self-stretch" />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate text-ui-md font-medium text-text">Page server</span>
        <span data-testid="server-card-under" role="status" className="flex min-w-0 items-center gap-2 text-ui-base text-text-muted">
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", DOT[look])} />
          <span className="truncate">{under}</span>
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-1">
        {look === "stopped" || look === "asleep" ? (
          <Button size="sm" variant="primary" data-testid="server-start" disabled={onItsWay.length > 0} onClick={() => void say(threadId, start)}>
            <Icon name="play" aria-hidden />
            {place.state === "asleep" ? "Wake and start" : "Start"}
          </Button>
        ) : null}
        {look === "starting" && !asking ? (
          <Button size="sm" variant="chip" data-testid="server-cancel" onClick={() => void interrupt(threadId)}>
            Cancel
          </Button>
        ) : null}
        {look === "failed" ? (
          <Button size="sm" variant="chip" data-testid="server-find-out" disabled={onItsWay.length > 0} onClick={() => void say(threadId, FIND_OUT)}>
            Find out why
          </Button>
        ) : null}
        {look === "running" && canOpen ? (
          <Button size="sm" variant="primary" data-testid="server-open" onClick={() => showPage(threadId, projectId, `http://localhost:${port}/`)}>
            Open
          </Button>
        ) : null}
        {look === "running" && jobId !== null ? (
          <Button
            size="icon-sm"
            variant="ghost"
            data-testid="server-stop"
            aria-label="Stop the page server"
            title="Stop"
            disabled={stopping === jobId}
            onClick={() => {
              setStopping(jobId);
              void stopBackgroundJob(threadId, jobId).then((ok) => ok || setStopping(null));
            }}
          >
            <Icon name="stop" aria-hidden />
          </Button>
        ) : null}
      </span>
    </div>
  );
}
