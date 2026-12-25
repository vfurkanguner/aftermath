import { isGeneralProject, type Project, type Thread, triageOf } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";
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
    if (w === undefined) return { text: "Waiting for approval", tone: "ask", action: "Open" };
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
