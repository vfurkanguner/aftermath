import type { Thread } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { respond, useChildThreads } from "@/data/store";
import type { ThreadView, TurnView } from "@/data/thread-view";
import { useThreadLease, useThreadSelector } from "@/data/use-thread";
import { cn } from "@/lib/utils";
import { openSideThread, type SideThreadRef, useOpenSideThread } from "@/side/thread/open-side-thread";
import { PLAN_TOOL, QUESTION_TOOL } from "@aftermath/contracts";
import { StepGlyph, type StepMarkState } from "./step-row";
import { spentTime, type ToolPart } from "./steps";
import { askOf, childRow, isSettled, settledText, spanOf, subagentRow, subagentState, subagentTitle, type SubagentSegment, type SubThreadRow, type SubThreadState } from "./sub-threads";
import { Fold } from "./turn-steps";
import { useElapsed } from "./turn-chrome";

/*
 * The card that lists the threads a turn handed work to. A row says how its thread stands and
 * opens it in the side panel; one that waits for the owner is answered right here. Once all of
 * them ended the card folds into one line.
 */

const STATE_WORDS: Readonly<Record<Exclude<SubThreadState, "running">, string>> = {
  "needs-you": "Needs you",
  queued: "Queued",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};
const GLYPH: Readonly<Record<Exclude<SubThreadState, "running" | "needs-you">, StepMarkState>> = {
  queued: "pending",
  done: "done",
  failed: "error",
  stopped: "stopped",
};

function Mark({ state }: { state: SubThreadState }) {
  return (
    <span className="flex h-5 w-4 shrink-0 items-center justify-center">
      {state === "running" ? (
        <Spinner aria-hidden="true" role={undefined} aria-label={undefined} />
      ) : state === "needs-you" ? (
        <span aria-hidden="true" className="size-1.75 rounded-full bg-status-warning" />
      ) : (
        <StepGlyph state={GLYPH[state]} />
      )}
    </span>
  );
}

function Clock({ id, startedAt }: { id: string; startedAt: number | null }) {
  return <span className="tabular-nums">{spentTime(useElapsed(`sub:${id}`, startedAt ?? undefined))}</span>;
}

/** One thread. The whole row opens it; an answer's buttons sit above that. */
function Row({ parent, thread, title, row, note, children, testId }: { parent: string; thread: SideThreadRef; title: string; row: SubThreadRow; note?: ReactNode; children?: ReactNode; testId: string }) {
  const shown = useOpenSideThread(parent, thread);
  const pct = row.progress === null ? 0 : Math.round((row.progress.done / row.progress.total) * 100);
  return (
    <div
      data-testid={testId}
      data-run-state={row.state}
      data-thread-id={thread.toolCallId === undefined ? thread.threadId : undefined}
      className={cn("relative flex items-start gap-3 border-b border-sidebar-line px-4 py-3 last:border-b-0 hover:bg-s3-fill", shown && "bg-s3-fill")}
    >
      <Mark state={row.state} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-ui-md text-text">
          <button
            type="button"
            data-testid="sub-thread-open"
            aria-expanded={shown}
            title={title}
            className="min-w-0 truncate text-left font-medium outline-none after:absolute after:inset-0 focus-visible:after:ring-1 focus-visible:after:ring-ring focus-visible:after:ring-inset"
            onClick={() => openSideThread(parent, thread, title)}
          >
            {title}
          </button>
          <span data-testid="sub-thread-state" className="ml-auto flex shrink-0 items-center gap-2 text-ui-base text-text-muted">
            {row.state === "running" ? <Clock id={thread.toolCallId ?? thread.threadId} startedAt={row.startedAt} /> : STATE_WORDS[row.state]}
            <Icon name="chevronRight" size="sm" aria-hidden />
          </span>
        </div>
        {note === undefined && row.note === null ? null : (
          <div data-testid="sub-thread-note" className="mt-0.5 line-clamp-2 text-ui-base text-text-muted">
            {note ?? row.note}
          </div>
        )}
        {row.progress === null ? null : (
          <div role="progressbar" aria-label={title} aria-valuenow={row.progress.done} aria-valuemin={0} aria-valuemax={row.progress.total} className="mt-2.5 h-1 overflow-hidden rounded-full bg-s3-fill">
            <div className="h-full rounded-full bg-text transition-[width] duration-(--motion-base)" style={{ width: `${pct}%` }} />
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

function SubagentItem({ parent, segment, turn }: { parent: string; segment: SubagentSegment; turn: TurnView }) {
  const { part } = segment;
  const own = turn.parts.filter((p) => "parent" in p && p.parent === part.toolCallId);
  return <Row testId="subagent-group" parent={parent} thread={{ threadId: parent, toolCallId: part.toolCallId }} title={subagentTitle(part)} row={subagentRow(part, own, turn.state === "running")} />;
}

const sameJson = <T,>(a: T, b: T): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/** A thread of its own: its events are read while its row is on show. */
function ChildItem({ parent, thread, onState }: { parent: string; thread: Thread; onState: (id: string, state: SubThreadState) => void }) {
  useThreadLease(thread.id);
  const select = useCallback((view: ThreadView) => ({ row: childRow(thread, view), ask: askOf(view) }), [thread]);
  const { row, ask } = useThreadSelector(thread.id, select, sameJson);
  useEffect(() => onState(thread.id, row.state), [onState, thread.id, row.state]);
  // A question or a plan is answered in the thread itself: it needs more than yes or no.
  const answerable = ask !== null && ask.toolName !== QUESTION_TOOL && ask.toolName !== PLAN_TOOL;
  return (
    <Row
      testId="sub-thread"
      parent={parent}
      thread={{ threadId: thread.id }}
      title={thread.title}
      row={row}
      note={
        row.state !== "needs-you" || ask === null ? undefined : (
          <>
            <span className="text-text">{ask.title}</span>
            {ask.line === null ? null : ` ${ask.line}`}
          </>
        )
      }
    >
      {row.state === "needs-you" && answerable ? (
        <div className="relative z-10 mt-3 flex w-fit gap-2">
          <Button type="button" size="sm" variant="primary" data-testid="sub-thread-allow" onClick={() => void respond(thread.id, ask.requestId, "approve")}>
            Allow
          </Button>
          <Button type="button" size="sm" variant="chip" data-testid="sub-thread-deny" onClick={() => void respond(thread.id, ask.requestId, "deny")}>
            Don't allow
          </Button>
        </div>
      ) : null}
    </Row>
  );
}

const metaState = (t: Thread): SubThreadState =>
  t.status === "awaiting-approval" ? "needs-you" : t.status !== "idle" ? "running" : t.lastSeq === 0 || typeof t.card?.queuePosition === "number" ? "queued" : "done";

/** The threads made under this one while `turn` was its latest. */
const useTurnChildren = (threadId: string, turn: TurnView): readonly Thread[] => {
  const all = useChildThreads(threadId);
  const from = turn.startedAt;
  const select = useCallback(
    (view: ThreadView): number | null => {
      if (all.length === 0) return null;
      const i = view.turns.findIndex((t) => t.turnId === turn.turnId);
      return view.turns[i + 1]?.startedAt ?? null;
    },
    [all, turn.turnId],
  );
  const until = useThreadSelector(threadId, select);
  if (all.length === 0 || from === undefined) return NONE;
  return all.filter((t) => {
    const at = Date.parse(t.createdAt);
    return at >= from && (until === null || at < until);
  });
};
const NONE: readonly Thread[] = [];

const CARD = "not-prose my-2 w-full min-w-0 overflow-hidden rounded-card border border-sidebar-line bg-surface";

/** `subagents`: the turn's own, all of them once it ended. `children`: also the threads made under this one. */
export function SubThreads({ threadId, turn, subagents, children: withChildren = true }: { threadId: string; turn: TurnView; subagents: readonly SubagentSegment[]; children?: boolean }) {
  const children = useTurnChildren(threadId, turn);
  const threads = withChildren ? children : NONE;
  const [seen, setSeen] = useState<Readonly<Record<string, SubThreadState>>>({});
  const onState = useCallback((id: string, state: SubThreadState) => setSeen((s) => (s[id] === state ? s : { ...s, [id]: state })), []);
  if (subagents.length + threads.length === 0) return null;
  const open = turn.state === "running";
  const parts: ToolPart[] = subagents.map((s) => s.part);
  const states = [...parts.map((p) => subagentState(p, open)), ...threads.map((t) => (metaState(t) === "done" ? (seen[t.id] ?? "done") : metaState(t)))];
  const card = (
    <div data-testid="sub-threads" className={CARD}>
      {subagents.map((s) => (
        <SubagentItem key={s.part.toolCallId} parent={threadId} segment={s} turn={turn} />
      ))}
      {threads.map((t) => (
        <ChildItem key={t.id} parent={threadId} thread={t} onState={onState} />
      ))}
    </div>
  );
  if (open) return card;
  if (states.every(isSettled)) {
    const allDone = states.every((s) => s === "done");
    return (
      <Fold id={`threads:${turn.turnId}`} testId="sub-threads-toggle" label={settledText(states, threads.length === 0 ? spanOf(parts) : null)} icon={<Icon name={allDone ? "check" : "minus"} size="sm" aria-hidden className={allDone ? "text-ok" : undefined} />}>
        {card}
      </Fold>
    );
  }
  const waiting = states.includes("needs-you");
  return (
    <div className="flex flex-col gap-2">
      {card}
      <div role="status" data-testid="sub-threads-status" className="flex items-center gap-2.5 text-ui-base text-text">
        <Mark state={waiting ? "needs-you" : "running"} />
        {waiting ? "Waiting for your answer" : `${states.filter(isSettled).length} of ${states.length} done`}
      </div>
    </div>
  );
}
