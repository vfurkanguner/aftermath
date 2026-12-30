import { MOVE_COPY, NIGHT_COPY, type MoveRefusal, type Thread, type ThreadMoveView } from "@aftermath/contracts";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { call } from "@/data/connection";
import { followThread, openThread, openThreadReview } from "@/dock/dock-store";
import { isRemoteWindow, localCall } from "@/remote/remote-config";
import { CloudCard, CloudMachineCard } from "./cloud-card";
import { startLookOf } from "./cloud-look";
import { COMPOSER_COLUMN as COLUMN } from "./composer-tray";
import { AgentTile, isSignInAgent } from "./draft-machine";
import { fill, isLiveMove, isOf, movesOf, moveStep, reachingWords, refusalOf, startingOf } from "./moves";
import { useMachines } from "./move-targets";
import { useMoves } from "./use-moves";
import { useDiffSummary } from "@/data/diff";
import { useThreadSelector } from "@/data/use-thread";
import { backLine } from "@/night/night";
import { connectAgentsOn } from "@/machines/cloud-setup";
import { useAgents, useAnsweredThere, useProject } from "@/data/store";
import { approvalPart } from "@/data/thread-view";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { ApprovalStack } from "./pending-approvals";
import { ThreadEmpty } from "./thread-empty";
import { TurnRunning } from "./turn-chrome";
import { sleeperOf } from "./wake-early";

/*
 * Thread move (spec 2026-12-07-thread-move-design). The move starts under the
 * composer (`machine-picker.tsx`): in this Mac's own
 * window, picking a paired host pushes the thread there; in a host's window, picking "This Mac"
 * pulls it here. While it moves, and once it moved or is still arriving, a banner stands where the
 * composer was: its progress with Cancel, then where it went, with the way back. A new thread that
 * starts on another machine keeps its composer: how far it is stands under its first message
 * (`ThreadStart`). Copy is fixed text (`MOVE_COPY`).
 */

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

/** A thread that came back stays marked so until it is looked at, or goes on. */
const BACK_MS = 24 * 60 * 60_000;

/** Over the composer of a thread that came back: what is here again (Cloud-morning-3-thread.dc.html). */
export function BackBanner({ thread }: { readonly thread: Thread }) {
  const moves = useMoves();
  const [dismissed, setDismissed] = useState(readDismissed);
  const move = moves.find((m) => m.direction === "in" && m.threadId === thread.id && m.state === "done");
  // It came back, rather than came: this Mac has the thread it left as.
  const returned = move !== undefined && moves.some((m) => m.direction === "out" && m.peerThreadId !== undefined && m.peerThreadId === move.sourceThreadId);
  const began = useThreadSelector(thread.id, (v) => v.turns.at(-1)?.startedAt ?? 0);
  const shown = move !== undefined && returned && !isRemoteWindow() && !dismissed.includes(move.moveId) && Date.now() - (move.at ?? 0) < BACK_MS && began < (move.at ?? 0);
  return shown ? <BackHere thread={thread} onDismiss={() => {
    const next = [...readDismissed(), move.moveId];
    writeDismissed(next);
    setDismissed(next);
  }} /> : null;
}

function BackHere({ thread, onDismiss }: { readonly thread: Thread; readonly onDismiss: () => void }) {
  const branch = thread.worktree !== undefined;
  const summary = useDiffSummary(thread.id, thread.projectId, branch).summary;
  const files = summary?.state === "ok" ? summary.totals.files : null;
  const copy = NIGHT_COPY.back;
  return (
    <Banner state="back" icon="check" tone="text-status-success" title={copy.title} text={backLine(branch, files)}>
      {files === null || files === 0 ? (
        <Button type="button" variant="chip" size="sm" data-testid="thread-back-dismiss" onClick={onDismiss}>
          {copy.dismiss}
        </Button>
      ) : (
        <Button
          type="button"
          variant="chip"
          size="sm"
          data-testid="thread-back-review"
          onClick={() => {
            onDismiss();
            openThreadReview(thread.id);
          }}
        >
          {copy.review}
        </Button>
      )}
    </Banner>
  );
}

const percentOf = (m: ThreadMoveView): number => (m.bytesTotal === 0 ? 0 : Math.min(100, Math.floor((100 * m.bytesDone) / m.bytesTotal)));

/** Where a thread that works on another machine does so, for the composer that writes to it there. */
export interface There {
  readonly name: string;
  readonly cloud: boolean;
  readonly working: boolean;
  readonly bringing: boolean;
  /** Its id while it is a cloud host asleep: writing to it wakes it. */
  readonly sleeper: string | null;
  /** It has not begun there: nothing can be sent or changed yet. */
  readonly waiting: boolean;
  readonly onBringBack: () => void;
}

const cancelMove = (moveId: string): void => void (isRemoteWindow() ? localCall((c) => c.CancelHostMove({ moveId })) : call((c) => c.CancelThreadMove({ moveId })));

/** This thread's start on another machine (`startingOf`), from the moves already read. */
function useStarting(thread: Thread | undefined, moves: ReadonlyArray<ThreadMoveView>, empty = false): ThreadMoveView | null {
  const before = useRef<ThreadMoveView | null>(null);
  const now = startingOf(thread?.move?.state, thread === undefined ? undefined : movesOf(moves, thread.id).mine, before.current, empty);
  useEffect(() => {
    before.current = now;
  });
  return now;
}

/**
 * A new thread on its way whose move is not read yet: nothing is said about it for that moment. A host's
 * window only reads the moves with this Mac, so there it may never be.
 */
const startUnread = (thread: Thread, moves: ReadonlyArray<ThreadMoveView>): boolean =>
  !isRemoteWindow() && thread.move?.state === "moving" && thread.lastSeq === 0 && movesOf(moves, thread.id).mine === undefined;

/** Stops a thread that is still on its way to where it starts, as Esc does for a turn; null: there is none. */
export function useCancelStart(thread: Thread | undefined): (() => void) | null {
  const on = thread?.move?.state === "moving";
  const moves = useMoves(on);
  const mine = on ? movesOf(moves, thread.id).mine : undefined;
  return mine?.message !== undefined && mine.waits !== "agent" && isLiveMove(mine) ? () => cancelMove(mine.moveId) : null;
}

/** What a machine is called where a thread runs on it: a cloud host is Aftermath Cloud. */
const placeOf = (machines: ReturnType<typeof useMachines>, hostId: string | null, name: string) => {
  const machine = machines?.find((m) => m.id === hostId);
  const kind = machine?.kind;
  const cloud = kind !== "server" && kind !== "mac";
  return { cloud, name: cloud ? MOVE_COPY.picker.cloud : name, sleeper: sleeperOf(machine) };
};

/** A thread with no turn here yet: its first message, and under it what it waits for on the machine it starts on. */
export function ThreadStart({ thread }: { readonly thread: Thread }) {
  const moves = useMoves();
  const starting = useStarting(thread, moves, true);
  if (startUnread(thread, moves)) return null;
  if (starting === null) return <ThreadEmpty branch={thread.worktree?.branch ?? null} />;
  return (
    <>
      <FirstMessage text={starting.message ?? ""} />
      <StartLine thread={thread} move={starting} />
    </>
  );
}

function StartLine({ thread, move }: { readonly thread: Thread; readonly move: ThreadMoveView }) {
  const agentLabel = useAgents().find((a) => a.id === thread.agent)?.label ?? "Claude";
  const project = useProject(thread.projectId)?.name ?? null;
  const machines = useMachines(true);
  const { moveId, waits } = move;
  const hostId = thread.move?.peer?.hostId ?? move.peer.hostId;
  const live = isLiveMove(move);
  const copy = MOVE_COPY.start;
  if (waits === "agent") {
    const agent = isSignInAgent(thread.agent) ? thread.agent : null;
    return (
      <Box state="waits-agent" mark={<AgentTile agent={thread.agent} />} title={fill(copy.connect.here, { agent: agentLabel })} text={fill(copy.connect.note, { agent: agentLabel })}>
        <CancelMove moveId={moveId} />
        {agent === null || hostId === null ? null : (
          <Button type="button" size="sm" data-testid="thread-move-connect" onClick={() => connectAgentsOn(hostId, { project, text: move.message ?? "", start: () => undefined, agent })}>
            {copy.connect.action}
          </Button>
        )}
      </Box>
    );
  }
  // Not read yet: what kind of machine it is, is not known. A window of another Mac never reads them.
  if (machines === null && !isRemoteWindow()) return null;
  const { name } = placeOf(machines, hostId, move.peer.name);
  const machine = machines?.find((m) => m.id === hostId) ?? null;
  if (machine?.kind === "cloud") {
    return (
      <div data-testid="thread-move-banner" data-state={waits === "host" ? "waits-host" : "moving"}>
        <CloudMachineCard look={waits === "host" ? startLookOf(machine) : "moving"} machine={machine} thread={thread}>
          {live ? <CancelMove moveId={moveId} /> : null}
        </CloudMachineCard>
      </div>
    );
  }
  return (
    <div data-testid="thread-move-banner" data-state={waits === "host" ? "waits-host" : "moving"} role="status">
      <TurnRunning
        turnId={moveId}
        agent={thread.agent}
        {...(move.at === undefined || isRemoteWindow() ? {} : { startedAt: move.at })}
        label={waits !== "host" ? fill(copy.on, { name }) : reachingWords(machines?.find((m) => m.id === hostId))}
        onCancel={live ? () => cancelMove(moveId) : undefined}
      />
      <p className="pl-6.5 text-ui-sm text-text-muted">{waits === "host" ? copy.waitsHost : moveStep(live ? move.state : "committing", thread.worktree !== undefined)}</p>
    </div>
  );
}

function CancelMove({ moveId }: { readonly moveId: string }) {
  return (
    <Button type="button" variant="chip" size="sm" data-testid="thread-move-cancel" onClick={() => cancelMove(moveId)}>
      {MOVE_COPY.cancel}
    </Button>
  );
}

function FirstMessage({ text }: { readonly text: string }) {
  return (
    <div data-testid="thread-first-message" className="flex flex-col items-end">
      <Message from="user" className="relative w-fit max-w-[72%]">
        <MessageContent className="group-[.is-user]:rounded-xl group-[.is-user]:bg-s3-fill group-[.is-user]:px-3.5 group-[.is-user]:py-2.5 group-[.is-user]:leading-5.25">
          <span className="whitespace-pre-wrap break-words">{text}</span>
        </MessageContent>
      </Message>
    </div>
  );
}

/**
 * A thread's composer with what a move says over it; the banner alone while the thread is moving,
 * moved away or still arriving. `composer` writes to the thread here (null), or where it works. It keeps
 * its place through all of these, so what is typed stays as the thread goes on or comes to rest here.
 */
export function MoveComposer({ threadId, thread, composer }: { threadId: string; thread: Thread | undefined; composer: (there: There | null) => ReactNode }) {
  const move = thread?.move;
  const moves = useMoves();
  const starting = useStarting(thread, moves);
  const remote = isRemoteWindow();
  const agentLabel = useAgents().find((a) => a.id === thread?.agent)?.label ?? "Claude";
  const { mine, back } = movesOf(moves, threadId);
  const away = remote || move?.state !== "moved" ? undefined : mine?.away;
  const machines = useMachines(!remote && (move !== undefined || starting !== null));
  const answered = useAnsweredThere();
  const awayAsks = away?.state === "asking" ? away.asks : undefined;
  // The same parts until another look brings other questions: a card half filled in keeps its answers.
  const asks = useMemo(() => awayAsks?.filter((a) => !answered.includes(a.requestId)).map(approvalPart) ?? null, [awayAsks, answered]);
  const [paired, setPaired] = useState(false);
  const [bringing, setBringing] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(readDismissed);
  const hostId = move?.peer?.hostId ?? null;
  const projectId = thread?.projectId;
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

  const dismiss = (moveId: string) => {
    const next = [...readDismissed(), moveId];
    writeDismissed(next);
    setDismissed(next);
  };

  // Seen coming back: the tab goes on with the thread that is here again.
  const cameBack = useRef(false);
  const returning = back !== undefined && isLiveMove(back);
  const returned = back?.state === "done" ? back.threadId : null;
  useEffect(() => {
    if (returning) cameBack.current = true;
    else if (returned !== null && cameBack.current) {
      cameBack.current = false;
      if (projectId !== undefined) followThread(threadId, returned, projectId);
    }
  }, [returning, returned, threadId, projectId]);

  /** A move under way: how far, and Cancel while it can still be undone. To or from the owner's cloud machine it is that machine's card. */
  const progress = (state: string, title: string, step: string, live: ThreadMoveView | undefined, look?: "moving" | "back") => {
    // Once imported, the source may already have committed: only it can still undo the move.
    const cancel = live === undefined || live.state === "committing" ? null : <CancelMove moveId={live.moveId} />;
    const peer = move?.peer?.hostId ?? live?.peer.hostId;
    // Not known yet for a moment: neither, rather than one and then the other.
    if (look !== undefined && !remote && machines === null) return null;
    if (look !== undefined && !remote && thread !== undefined && machines?.find((m) => m.id === peer)?.kind === "cloud")
      return (
        <div className={cn(COLUMN, "mx-auto pb-4")}>
          <div data-testid="thread-move-banner" data-state={state}>
            <CloudCard look={look} thread={thread} words={live?.state === "finishing" ? step : undefined} percent={live === undefined || live.bytesTotal === 0 ? undefined : percentOf(live)}>
              {cancel}
            </CloudCard>
          </div>
        </div>
      );
    return (
      <Banner state={state} icon="computer" title={title} text={step} {...(live === undefined ? {} : { percent: percentOf(live) })}>
        {cancel}
      </Banner>
    );
  };
  const branch = thread?.worktree !== undefined;
  const live = mine !== undefined && isLiveMove(mine) ? mine : undefined;

  if (thread === undefined || move === undefined) {
    return (
      <>
        {mine?.state !== "failed" || dismissed.includes(mine.moveId) ? null : (
          <Banner state="failed" icon="warning" tone="text-status-danger" title={MOVE_COPY.failedTitle} text={errorText(mine.error)}>
            <Button
              type="button"
              variant="chip"
              size="sm"
              data-testid="thread-move-dismiss"
              onClick={() => dismiss(mine.moveId)}
            >
              {MOVE_COPY.dismiss}
            </Button>
          </Banner>
        )}
        {thread === undefined ? null : <BackBanner thread={thread} />}
        {composer(null)}
      </>
    );
  }
  const name = move.peer?.name ?? mine?.peer.name ?? "";
  if (starting !== null)
    return (
      <>
        {null}
        {null}
        {composer({ ...placeOf(machines, hostId ?? starting.peer.hostId, starting.peer.name), working: false, bringing: false, waiting: true, onBringBack: () => undefined })}
      </>
    );
  if (startUnread(thread, moves)) return null;
  if (move.state === "arriving") return progress("arriving", fill(MOVE_COPY.arriving, { name }), MOVE_COPY.arrivingHint, undefined);
  if (move.state === "moving") return progress("moving", fill(MOVE_COPY.movingTo, { name }), moveStep(live?.state ?? "preparing", branch), live, "moving");

  if (back !== undefined && isLiveMove(back)) return progress("moved", fill(MOVE_COPY.bringingBack, { name }), moveStep(back.state, branch), back, "back");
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
  if (away !== undefined) {
    const words = MOVE_COPY.there;
    const { state } = away;
    // Its questions are answered here, on the same cards as a thread of this Mac.
    const openThere = window.aftermathShell?.openRemoteWindow;
    const failedBack = back?.state === "failed" && !dismissed.includes(back.moveId) ? back : null;
    const problem = refusal ?? (failedBack === null ? null : errorText(failedBack.error));
    // At work, done or stopped early, the thread says so itself (its last turn's end): a box only for what needs the person.
    return (
      <>
        {problem !== null ? (
          <Banner state="there-stays" icon="warning" tone="text-status-danger" title={MOVE_COPY.failedTitle} text={problem} error>
            <Button
              type="button"
              variant="chip"
              size="sm"
              data-testid="thread-move-dismiss"
              onClick={() => {
                setRefusal(null);
                if (failedBack !== null) dismiss(failedBack.moveId);
              }}
            >
              {MOVE_COPY.dismiss}
            </Button>
          </Banner>
        ) : null}
        {asks !== null ? (
          <div className={COLUMN}>
            <ApprovalStack threadId={thread.id} agentLabel={agentLabel} pending={asks} />
          </div>
        ) : state === "asking" ? (
          <Banner state="there-asking" icon="ask" tone="text-text" title={fill(words.asking, { agent: agentLabel })} text={away.line ?? ""}>
            {hostId !== null && openThere !== undefined ? (
              <Button type="button" size="sm" data-testid="thread-move-answer" onClick={() => void openThere(hostId)}>
                {words.answer}
              </Button>
            ) : null}
          </Banner>
        ) : null}
        {composer({ ...placeOf(machines, hostId, name), working: state === "working" || state === "asking", bringing, waiting: false, onBringBack: bringBack })}
      </>
    );
  }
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

interface BannerProps {
  readonly state: string;
  readonly icon?: IconName;
  readonly tone?: string | undefined;
  readonly title: string;
  readonly text: string;
  readonly error?: boolean;
  readonly percent?: number | undefined;
  readonly children?: ReactNode;
}

function Banner(props: BannerProps) {
  return (
    <div className={cn(COLUMN, "mx-auto pb-4")}>
      <Box {...props} />
    </div>
  );
}

/** `mark` stands in place of the icon and its tile. */
function Box({ state, icon = "computer", tone = "text-text", title, text, error = false, percent, mark, children }: BannerProps & { readonly mark?: ReactNode }) {
  return (
      <div data-testid="thread-move-banner" data-state={state} role={state === "failed" ? "alert" : "status"} className="flex flex-col gap-3.5 rounded-card border border-border bg-surface-2 px-4 py-3.5 text-ui-base">
        <div className="flex flex-wrap items-center gap-3">
          {mark ?? (
            <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-s3-fill">
              <Icon name={icon} size="md" className={tone} />
            </span>
          )}
          <div className="flex min-w-40 flex-1 flex-col gap-0.5">
            <span className="font-semibold text-text">{title}</span>
            <span className={error ? "text-ui-sm text-status-danger" : "text-ui-sm text-text-muted"}>{text}</span>
          </div>
          {percent === undefined ? null : <span data-testid="thread-move-percent" className="text-text-muted tabular-nums">{`${percent}%`}</span>}
          <span className="flex items-center gap-2">{children}</span>
        </div>
        {percent === undefined ? null : <Progress value={percent} aria-label={title} className="h-1" />}
      </div>
  );
}
