import { useDiffSummary } from "@/data/diff";
import { useThreadMeta } from "@/data/store";
import { badgeLabel, badgeText } from "./changes-view";

/*
 * The Changes tab's badge in the column's tab strip: how many files the chat's checkout changed
 * (against the chat's own base: a worktree's branch point, else HEAD). The same shared summary
 * the chat header shows, so it follows every refresh of that checkout. A draft shows none. It
 * keeps that base when the tab is switched to Uncommitted (the chat header's count, which it
 * matches), and its label and tooltip say which base it counts.
 */

function ThreadBadge({ threadId, projectId, worktree }: { threadId: string; projectId: string; worktree: boolean }) {
  const { summary, stale } = useDiffSummary(threadId, projectId, worktree);
  const text = summary?.state === "ok" ? badgeText(summary.totals.files) : null;
  if (text === null) return null;
  const files = summary?.state === "ok" ? summary.totals.files : 0;
  const label = badgeLabel(files, worktree, stale);
  return (
    <span
      data-testid="changes-badge"
      data-count={files}
      aria-label={label}
      title={label}
      className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-surface-2 px-1 font-mono text-ui-xs text-text tabular-nums"
    >
      {text}
    </span>
  );
}

export function ChangesBadge({ chatKey }: { chatKey: string }) {
  const meta = useThreadMeta(chatKey);
  if (meta === undefined) return null;
  return <ThreadBadge threadId={meta.id} projectId={meta.projectId} worktree={meta.worktree !== undefined} />;
}
