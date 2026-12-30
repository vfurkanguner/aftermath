import { isGeneralProject, MOVE_COPY, type Project, type Thread, type ThreadMoveView, triageOf } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";
import { waitingOf } from "@/lib/first-name";
import { childState } from "./sidebar-tree";

/*
 * The bell's list (Needs-you-items.dc.html): everything that waits for the owner in every project,
 * each with what it asks in plain words and the one button that moves it on. Pure.
 */

export type NeedsYouTone = "ask" | "decide" | "review" | "failed";

export interface NeedsYouItem {
  readonly threadId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly text: string;
  readonly tone: NeedsYouTone;
  readonly action: "Allow" | "Answer" | "Review" | "Open";
  /** What an Allow would allow: shown in full before it is allowed. Set only with the "Allow" action. */
  readonly ask?: { readonly requestId: string; readonly detail: string };
  readonly updatedAt: string;
}

export const NEEDS_YOU_ICON: Readonly<Record<NeedsYouTone, IconName>> = { ask: "trusted", decide: "ask", review: "review", failed: "failed" };

type Words = Pick<NeedsYouItem, "text" | "tone" | "action" | "ask">;

const wordsOf = (thread: Thread, now: number): Words | null => {
  if (thread.status === "awaiting-approval") {
    const w = thread.waiting;
    // A bot someone shared with whoever looks waits for its owner.
    if (w === undefined && thread.bot !== undefined) return null;
    if (w === undefined) return { text: "Waiting for approval", tone: "ask", action: "Open" };
    if (w.by !== undefined) return { text: waitingOf(w, w.by), tone: "ask", action: "Open" };
    if (w.kind === "question") return { text: w.text, tone: "decide", action: "Answer" };
    if (w.kind === "plan") return { text: w.text, tone: "review", action: "Review" };
    return w.detail === undefined
      ? { text: w.text, tone: "ask", action: "Open" }
      : { text: w.text, tone: "ask", action: "Allow", ask: { requestId: w.requestId, detail: w.detail } };
  }
  if (thread.status === "running") return null;
  const card = thread.card;
  if (card !== undefined) {
    const badge = card.badge ?? null;
    if (badge === "needs-decision") return { text: "Waits for your decision", tone: "decide", action: "Answer" };
    if (badge === "rule-file" || (badge === null && card.held === true)) return { text: "Ready for your review", tone: "review", action: "Review" };
    const state = childState(thread);
    if (state.failed) return { text: state.text, tone: "failed", action: "Open" };
  }
  // A mark the owner put on it answers the error: it lapses when something changes.
  if (thread.lastTurnErrored === true && triageOf(thread, now) === null) return { text: "Stopped on an error", tone: "failed", action: "Open" };
  return null;
};

/**
 * A thread that works on another machine, as it stands there: what it asks there waits for the owner
 * like anything here. `answered`: requests answered here whose machine has not said so yet.
 */
export const asThere = (thread: Thread, moves: ReadonlyArray<ThreadMoveView>, answered: ReadonlyArray<string>): Thread => {
  if (thread.move === undefined) return thread;
  const mine = moves.find((m) => m.direction === "out" && m.threadId === thread.id);
  if (thread.move.state === "moving" && mine?.waits === "agent") {
    return { ...thread, status: "awaiting-approval", waiting: { requestId: mine.moveId, kind: "approval", text: MOVE_COPY.there.signIn.replace("{name}", mine.peer.name) } };
  }
  const away = thread.move.state === "moved" && mine?.state === "done" ? mine.away : undefined;
  if (mine === undefined || away === undefined) return thread;
  // What the copy here last knew of it: said by the other machine now.
  const { waiting: _waiting, lastTurnErrored: _errored, ...rest } = thread;
  if (away.state === "failed") return { ...rest, lastTurnErrored: true };
  if (away.state !== "asking" || (away.waiting !== undefined && answered.includes(away.waiting.requestId))) return rest;
  // An older host says one line of it: answered in its own window.
  const waiting = away.waiting ?? (away.line === null ? undefined : { requestId: mine.moveId, kind: "approval" as const, text: away.line });
  return { ...rest, status: "awaiting-approval", ...(waiting === undefined ? {} : { waiting }) };
};

/** Every project's threads, those on another machine as they stand there. */
export const withThere = <P extends { readonly threads: ReadonlyArray<Thread> }>(projects: ReadonlyArray<P>, moves: ReadonlyArray<ThreadMoveView>, answered: ReadonlyArray<string>): ReadonlyArray<P> =>
  moves.some((m) => m.direction === "out") ? projects.map((p) => ({ ...p, threads: p.threads.map((t) => asThere(t, moves, answered)) })) : projects;

type Projects = ReadonlyArray<{ readonly project: Project; readonly threads: ReadonlyArray<Thread> }>;

/** What waits: requests first, then what failed or is ready, each newest first. */
export const needsYouItems = (projects: Projects, now: number): ReadonlyArray<NeedsYouItem> =>
  projects
    .flatMap(({ project, threads }) =>
      threads.flatMap((t): NeedsYouItem[] => {
        const words = t.hidden ? null : wordsOf(t, now);
        if (words === null) return [];
        return [{ threadId: t.id, projectId: t.projectId, projectName: isGeneralProject(project) ? "Daily thread" : project.name, title: t.card?.title ?? t.title, updatedAt: t.updatedAt, ...words }];
      }),
    )
    .sort((a, b) => Number(b.tone === "ask" || b.tone === "decide") - Number(a.tone === "ask" || a.tone === "decide") || b.updatedAt.localeCompare(a.updatedAt));
