import type { ThreadSummary } from "@aftermath/contracts";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { hideSummaryOffer, summarizeThread, type SummaryEntry, useSummaryEntry } from "@/data/thread-summary";
import type { ThreadView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { useNow } from "@/lib/use-now";
import { useIsHostOwner } from "@/remote/remote-config";
import { shortAgo } from "@/shell/sidebar-details";
import { announceCopy, CopyAction } from "./turn-chrome";

/** How long a thread rests before coming back to it is worth a summary. */
export const AWAY_MS = 3 * 60 * 60_000;

/** The turn the thread rests on, `turnId|endedAt`; null while one runs, or when it never ended. */
export const restingTurn = (view: Pick<ThreadView, "turns">): string | null => {
  const last = view.turns.at(-1);
  return last === undefined || last.state === "running" || last.endedAt === undefined ? null : `${last.turnId}|${last.endedAt}`;
};

const useRestingTurn = (threadId: string): { readonly turnId: string; readonly endedAt: number } | null => {
  const key = useThreadSelector(threadId, restingTurn);
  if (key === null) return null;
  const sep = key.lastIndexOf("|");
  return { turnId: key.slice(0, sep), endedAt: Number(key.slice(sep + 1)) };
};

/** The offer stands once the thread rested long enough, until it is hidden or answered. */
export const offersSummary = (resting: { readonly turnId: string; readonly endedAt: number } | null, now: number, entry: SummaryEntry | undefined): boolean =>
  resting !== null && now - resting.endedAt >= AWAY_MS && (entry === undefined || entry.turnId !== resting.turnId || entry.state === "loading");

/** Over the composer of a thread come back to after hours: when it last moved, and "Summarize for me". */
export function ThreadReturn({ threadId }: { threadId: string }) {
  const resting = useRestingTurn(threadId);
  const entry = useSummaryEntry(threadId);
  const now = useNow(resting !== null);
  // It spends the owner's account.
  const owner = useIsHostOwner();
  if (!owner || resting === null || !offersSummary(resting, now, entry)) return null;
  const loading = entry?.turnId === resting.turnId && entry.state === "loading";
  const ago = shortAgo(new Date(resting.endedAt).toISOString(), now);
  return (
    <div data-testid="thread-return" role="group" aria-label="Back in this thread" className="mb-2 flex h-11 items-center gap-2.5 rounded-xl bg-surface pr-2 pl-4 text-ui-sm text-text-muted shadow-hairline">
      <Icon name="clock" size="sm" className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">{/^\d/.test(ago) ? `Last active ${ago} ago` : `Last active ${ago}`}</span>
      <Button type="button" variant="chip" size="sm" data-testid="thread-summarize" className="shrink-0" disabled={loading} aria-busy={loading} onClick={() => void summarizeThread(threadId, resting.turnId)}>
        {loading ? "Summarizing…" : "Summarize for me"}
      </Button>
      <Button type="button" variant="ghost" size="icon-sm" data-testid="thread-return-hide" className="shrink-0 text-text-muted" aria-label="Hide" title="Hide" onClick={() => hideSummaryOffer(threadId, resting.turnId)}>
        <Icon name="close" size="sm" aria-hidden="true" />
      </Button>
    </div>
  );
}

/** The summary as plain text, for the clipboard. */
export const summaryText = (s: ThreadSummary): string =>
  [s.about, ...sections(s).map(([label, items]) => `${label}\n${items.map((i) => `- ${i}`).join("\n")}`)].filter((p) => p !== "").join("\n\n");

const sections = (s: ThreadSummary): ReadonlyArray<readonly [string, ReadonlyArray<string>]> =>
  ([["Done", s.done], ["Left", s.left]] as const).filter(([, items]) => items.length > 0);

/** The summaries already brought into view: only a new one moves the reader. */
const shown = new WeakSet<ThreadSummary>();

/** The answer, under the thread's last turn. It leaves with the next message. */
export function ThreadSummaryCard({ threadId }: { threadId: string }) {
  const resting = useRestingTurn(threadId);
  const entry = useSummaryEntry(threadId);
  if (resting === null || entry?.state !== "done" || entry.turnId !== resting.turnId) return null;
  return <SummaryCard summary={entry.summary} />;
}

export function SummaryCard({ summary }: { summary: ThreadSummary }) {
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (shown.has(summary)) return;
    shown.add(summary);
    card.current?.scrollIntoView({ block: "nearest" });
    announceCopy("Summary ready");
    // The button that asked is gone and its focus with it: the answer takes it. Never from a field.
    if (document.activeElement === null || document.activeElement === document.body) card.current?.focus({ preventScroll: true });
  }, [summary]);
  return (
    <section ref={card} tabIndex={-1} data-testid="thread-summary" aria-label="Summary" className="flex flex-col gap-4 rounded-xl bg-surface px-4.5 py-4 text-ui-base text-text shadow-hairline outline-none">
      <div className="flex h-5 items-center">
        <h3 className="m-0 flex-1 text-ui-base font-semibold">Summary</h3>
        <span className="text-ui-sm text-text-muted">Only you see this</span>
        <CopyAction text={summaryText(summary)} label="Copy summary" testId="thread-summary-copy" className="-mr-1.5 ml-1.5" />
      </div>
      {summary.about === "" ? null : <p className="m-0 leading-relaxed">{summary.about}</p>}
      {sections(summary).map(([label, items]) => (
        <div key={label} className="flex flex-col gap-1.5">
          <h4 className="m-0 text-ui-sm font-normal text-text-muted">{label}</h4>
          <ul className="m-0 flex list-disc flex-col gap-1 pl-4.5 leading-relaxed">
            {items.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
