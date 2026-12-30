import type { Thread, ThreadPull, ThreadPulls } from "@aftermath/contracts";
import { type ReactNode, useCallback, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { HUE_TEXT } from "@/components/ui/hue";
import { type CallResult, call } from "@/data/connection";
import { setThreadArchived, useWorkspaceSelector } from "@/data/store";
import { useThreadSelector } from "@/data/use-thread";
import { openOn } from "@/scm/place-words";
import { errorText } from "@/scm/scm-view";
import { cn } from "@/lib/utils";
import { allMerged, canTakeBack, headline, isOver, mergeLabel, standing } from "./pulls-words";
import { REPO_CARD } from "./repo-row";

/* The pull requests a thread opened, under its last turn: how each stands, and the one thing to do about it. */

export const useThreadPulls = (threadId: string): ThreadPulls | undefined =>
  useWorkspaceSelector(useCallback((w) => w?.projects.flatMap((p) => p.threads).find((t) => t.id === threadId)?.pulls, [threadId]));

function Mark({ pull }: { pull: ThreadPull }) {
  if (pull.fixing || pull.state === "checking" || pull.state === "queued") return <Spinner aria-hidden="true" role={undefined} aria-label={undefined} className="size-4 text-text-muted" />;
  if (pull.state === "merged") return <Icon name="merge" aria-hidden className={pull.back === null ? HUE_TEXT.violet : "text-text-muted"} />;
  if (pull.state === "passed" || pull.state === "review") return <Icon name="success" aria-hidden className="text-ok" />;
  return <Icon name="failed" aria-hidden className={pull.state === "closed" ? "text-text-muted" : "text-danger"} />;
}

function Row({ pull, set, children }: { pull: ThreadPull; set: ThreadPulls; children?: ReactNode }) {
  const line = standing(pull, set);
  return (
    <div data-testid="thread-pull" data-repo={pull.name} data-state={pull.state} className="flex min-h-14 items-center gap-3 px-3.5 py-2">
      <span className="flex size-5 shrink-0 items-center justify-center">
        <Mark pull={pull} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui-base font-medium text-text">
          {pull.name}{" "}
          <a href={pull.url} target="_blank" rel="noreferrer" title={openOn(pull.url)} className="font-normal text-text-muted hover:text-text hover:underline">
            #{pull.number}
          </a>
        </span>
        <span title={line} data-testid="thread-pull-line" className={cn("block text-ui-sm text-text-muted", pull.state === "stuck" ? "line-clamp-3" : "truncate")}>
          {line}
        </span>
      </span>
      {children}
    </div>
  );
}

export function ThreadPullsCard({ threadId, set }: { threadId: string; set: ThreadPulls }) {
  const running = useThreadSelector(threadId, (view) => view.turns.at(-1)?.state === "running");
  const [busy, setBusy] = useState<string | null>(null);
  const act = (what: string, run: () => Promise<CallResult<Thread, unknown>>): void => {
    setBusy(what);
    void run().then((r) => {
      setBusy(null);
      if (!r.ok) pushNoticeToast(errorText(r.error));
    });
  };
  const button = (what: string, label: string, run: () => Promise<CallResult<Thread, unknown>>, primary = false) => (
    <Button data-testid={`thread-pulls-${what}`} variant={primary ? "primary" : "chip"} size="sm" disabled={running || busy !== null} onClick={() => act(what, run)}>
      {label}
    </Button>
  );
  const merge = () => call((c) => c.MergeThreadPulls({ threadId }));
  const action = (p: ThreadPull): ReactNode => {
    if (p.fixing || p.back !== null) return null;
    if (p.state === "failed" || p.state === "conflict") return button("fix", "Fix it", () => call((c) => c.FixThreadPull({ threadId, repoId: p.repoId })), true);
    if (p.unpushed) return button("push", "Add them", () => call((c) => c.PushThreadPull({ threadId, repoId: p.repoId })));
    return p.state === "stuck" ? button("retry", "Try again", merge) : null;
  };
  const back = canTakeBack(set);
  const archivable = useWorkspaceSelector(useCallback((w) => w?.projects.flatMap((p) => p.threads).find((t) => t.id === threadId)?.archivedAt === undefined, [threadId]));
  return (
    <section data-testid="thread-pulls" aria-label="Pull requests" className="flex flex-col gap-4">
      <p data-testid="thread-pulls-headline" role="status" className="text-ui-lg text-text">
        {headline(set)}
      </p>
      <div className={REPO_CARD}>
        {set.pulls.map((p) => (
          <Row key={p.repoId} pull={p} set={set}>
            {action(p)}
          </Row>
        ))}
      </div>
      {set.asks || back.length > 0 || allMerged(set) ? (
        <div className="flex flex-wrap gap-2">
          {set.asks ? button("merge", mergeLabel(set), merge, true) : null}
          {back.map((p) => (
            <span key={p.repoId}>{button("back", `Take ${p.name} back`, () => call((c) => c.TakeBackThreadPull({ threadId, repoId: p.repoId })))}</span>
          ))}
          {allMerged(set) && archivable ? (
            <Button
              data-testid="thread-pulls-archive"
              variant="chip"
              size="sm"
              disabled={running}
              onClick={() =>
                void setThreadArchived(threadId, true).then((r) => {
                  if (!r.ok) pushNoticeToast(r.message);
                })
              }
            >
              Archive thread
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** The card, under the thread's last turn only. */
export function LastTurnPulls({ threadId, turnId, startedAt }: { threadId: string; turnId: string; startedAt: number | undefined }) {
  const set = useThreadPulls(threadId);
  const last = useThreadSelector(threadId, useCallback((view) => view.turns.at(-1)?.turnId === turnId, [turnId]));
  if (set === undefined || !last) return null;
  // Through, and the thread went on to something else.
  const mergedAt = Math.max(0, ...set.pulls.map((p) => p.mergedAt ?? 0));
  return isOver(set) && mergedAt > 0 && (startedAt ?? 0) > mergedAt ? null : <ThreadPullsCard threadId={threadId} set={set} />;
}
