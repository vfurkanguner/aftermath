import type { PermissionMode, ProjectHead, UsageTotals } from "@aftermath/contracts";
import { type ComponentProps, memo, useEffect, useState } from "react";
import { useDiffSummary } from "@/data/diff";
import { useProjectHead } from "@/data/project-head";
import { useThreadMeta } from "@/data/store";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { prefetchReviewPane } from "@/review/load";
import { SandboxChip, SandboxControl } from "./sandbox-toggle";
import { MoveStatus } from "./thread-move";
import { WorktreeMenu } from "./worktree-menu";
import { formatCost, formatCostExact, formatTokens, formatTokensExact } from "@/usage/format";

export const MODE_LABEL: Record<PermissionMode, string> = { auto: "Auto", ask: "Ask", plan: "Plan" };

const FOLDER_MISSING = "Folder missing";
const DRAFT_TITLE = "New chat";
/** A header badge (UI v2): one shape for every kind, sentence case, the theme's smallest size. */
const BADGE = "shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-ui-xs text-text-muted";
const DIRTY_BASE = "Started from the last commit";
const DIRTY_BASE_HINT =
  "The project had uncommitted changes; this worktree started from the last commit without them.";

const branchLabel = (head: ProjectHead | null): string | null => {
  if (head === null) return null;
  if (head.state === "branch") return head.name;
  if (head.state === "detached") return `detached @${head.sha}`;
  return null;
};

/** `+a −d` (U+2212), `~` first when some counts are unknown; muted when nothing changed. */
export function DiffCounts({
  additions,
  deletions,
  approximate = false,
  muted = false,
  quiet = false,
}: {
  additions: number;
  deletions: number;
  approximate?: boolean;
  muted?: boolean;
  /** UI v2's header stat: "+N" in the text colour, "−N" muted, no green or red. */
  quiet?: boolean;
}) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 font-mono tabular-nums">
      {approximate ? <span title="Some line counts are unknown">~</span> : null}
      <span className={muted ? undefined : quiet ? "text-text" : "text-ok"}>{`+${additions}`}</span>{" "}
      <span className={muted ? undefined : quiet ? "text-text-muted" : "text-danger-text"}>{`\u2212${deletions}`}</span>
    </span>
  );
}

export interface ReviewToggle {
  readonly open: boolean;
  readonly onToggle: () => void;
}

/**
 * The working tree's diff stat; toggles the review pane. Shown only when the summary is `ok`:
 * never on a folder that is missing or not a git repository, and never before the first read
 * (an unknown tree is not `+0 −0`). A failed refresh keeps the last numbers, dimmed as stale.
 */
const DiffStat = memo(function DiffStat({
  threadId,
  projectId,
  review,
  worktree,
}: {
  threadId: string;
  projectId: string;
  review: ReviewToggle;
  worktree: boolean;
}) {
  const { summary, stale, refreshing } = useDiffSummary(threadId, projectId, worktree);
  const shown = summary !== null && summary.state === "ok";
  // A stat on screen may be clicked: have the review's code ready by then.
  useEffect(() => {
    if (shown) prefetchReviewPane();
  }, [shown]);
  if (summary === null || summary.state !== "ok") return null;
  const { totals } = summary;
  const counts = `${totals.approximate ? "about " : ""}${totals.additions} added, ${totals.deletions} removed`;
  return (
    <button
      type="button"
      data-testid="chat-diff-stat"
      data-stale={stale ? "true" : "false"}
      data-loading={refreshing ? "true" : "false"}
      aria-pressed={review.open}
      aria-label={`Review changes: ${counts}${stale ? " (out of date)" : ""}`}
      title={stale ? "Out of date: the last refresh failed" : `${totals.files} changed files`}
      onClick={review.onToggle}
      onPointerEnter={() => prefetchReviewPane(true)}
      className={cn(
        "inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded-md px-1.5 py-0.5 text-ui-xs transition-opacity hover:bg-sidebar-hover",
        review.open && "bg-sidebar-hover",
        stale ? "opacity-50" : refreshing && "opacity-70",
      )}
    >
      <DiffCounts
        additions={totals.additions}
        deletions={totals.deletions}
        approximate={totals.approximate}
        muted={totals.files === 0}
        quiet
      />
    </button>
  );
});

/** The thread's token and cost total; the title holds the exact numbers. Nothing for a thread without usage. */
const ThreadUsage = memo(function ThreadUsage({ usage }: { usage: UsageTotals }) {
  const tokens = usage.inputTokens + usage.outputTokens;
  const partial = usage.unknownCostTurns > 0;
  const turns = `${usage.turns} ${usage.turns === 1 ? "turn" : "turns"}`;
  const cost =
    usage.costUsd === null
      ? "cost unknown"
      : `${formatCostExact(usage.costUsd)}${partial ? " or more" : ""}`;
  const exact = `${formatTokensExact(tokens)} tokens (${formatTokensExact(usage.inputTokens)} in, ${formatTokensExact(usage.outputTokens)} out) · ${cost} · ${turns}`;
  return (
    <span
      data-testid="chat-usage"
      title={exact}
      aria-label={exact}
      className="shrink-0 font-mono text-ui-xs tabular-nums @max-[420px]/panel:hidden"
    >
      {`${formatTokens(tokens)} tokens · ${formatCost(usage.costUsd, partial)}`}
    </span>
  );
});

const BRANCH_CLASS =
  "inline-flex h-6 min-w-0 shrink items-center gap-1.5 rounded-md px-2 text-ui-sm text-text-muted shadow-hairline";

/**
 * The branch as one outlined control (UI v2, Chat.dc.html): a git-branch glyph, the branch in mono,
 * then "worktree" when the chat works in its own worktree. A chat's own worktree makes it the
 * worktree menu's trigger (Remove, Recreate); otherwise it only reads.
 */
function BranchControl({
  branch,
  worktree,
  menu = false,
  ...rest
}: {
  branch: string;
  worktree: boolean;
  /** It opens the worktree menu (Radix's trigger passes its handlers and ref through `rest`). */
  menu?: boolean;
} & Omit<ComponentProps<"button">, "children">) {
  const name = worktree ? `Branch ${branch}, in a worktree` : `Branch ${branch}`;
  const label = menu ? `${name}. Worktree options` : name;
  const inner = (
    <>
      <Icon name="branch" size="auto" className="size-3" aria-hidden="true" />
      <span data-testid="chat-branch" title={branch} className="min-w-0 truncate font-mono text-ui-xs text-text">
        {branch}
      </span>
      {worktree ? (
        <span data-testid="chat-worktree-badge" title="This chat works in its own git worktree" className="shrink-0 text-ui-xs">
          worktree
        </span>
      ) : null}
    </>
  );
  if (!menu) {
    return (
      <span data-testid="chat-branch-control" aria-label={name} role="group" className={BRANCH_CLASS}>
        {inner}
      </span>
    );
  }
  return (
    <button
      type="button"
      data-testid="chat-branch-control"
      aria-label={label}
      {...rest}
      className={cn(BRANCH_CLASS, "cursor-default hover:bg-sidebar-hover hover:text-text")}
    >
      {inner}
    </button>
  );
}

/**
 * The chat's header (UI v2, Chat.dc.html <header>): the thread's title as the heading, the branch
 * control, the diff stat, then the usage at the end; 48 px with the sidebar-line hairline below.
 *
 * What the design does not draw in the header, and where it went (UI v2 card c90b89fd):
 * - the agent's logo and model, and the account: the composer already shows and switches both
 *   (agent, model and account pickers), so the header no longer repeats them;
 * - the worktree menu: the branch control opens it (a chat's own worktree);
 * - kept, because nothing else says them: the scheduled / from-terminal badges, "Folder missing",
 *   the dirty-base note, the unsandboxed chip, the thread move menu and the "⋯" chat menu.
 * Memoised: its props are the thread's and project's stable records.
 */
export const ChatHeader = memo(function ChatHeader({
  projectId,
  threadId,
  running,
  projectName,
  review,
  usage,
}: {
  projectId: string;
  threadId: string | null;
  running: boolean;
  /** Not drawn (UI v2 leads with the thread's title): named to assistive tech beside the title. */
  projectName: string;
  /** The review pane's state and toggle; null on a draft, which has no diff. */
  review: ReviewToggle | null;
  /** The thread's usage totals; absent on a draft or a thread without usage. */
  usage: UsageTotals | undefined;
}) {
  // The thread's status is the refresh key: the branch re-reads when each turn ends.
  const meta = useThreadMeta(threadId);
  const isWorktree = meta?.worktree !== undefined;
  // Phase 10 T12: a worktree chat's own worktree (a card thread's stays in its drawer).
  const chatWorktree = meta?.worktree?.origin === "chat" ? meta.worktree : null;
  // Bumped after a worktree chat's removal or Recreate: the head (and `missing`) is read again.
  const [worktreeRev, setWorktreeRev] = useState(0);
  // A card chat can open before the workspace stream has its record: no root branch until it does.
  const loadingThread = threadId !== null && meta === undefined;
  const head = useProjectHead(
    projectId,
    isWorktree ? threadId : null,
    `${threadId ?? ""}:${running}:${worktreeRev}`,
  );
  const branch = branchLabel(head);
  const showUsage = usage !== undefined && usage.turns > 0;
  const title = threadId === null ? DRAFT_TITLE : (meta?.title ?? DRAFT_TITLE);
  return (
    <header
      data-testid="chat-header"
      data-project-name={projectName}
      className="flex h-12 shrink-0 items-center gap-3 overflow-hidden border-b border-sidebar-line pr-4 pl-5 whitespace-nowrap text-ui-sm text-text-muted"
    >
      {meta?.card?.key !== undefined ? (
        <span data-testid="chat-card-key" className="shrink-0 font-mono text-ui-xs text-text-muted">
          {meta.card.key}
        </span>
      ) : null}
      <h2 data-testid="chat-title" title={title} className="m-0 min-w-0 truncate text-ui-md font-semibold text-text">
        {title}
      </h2>
      <span data-testid="chat-project" className="sr-only">
        {projectName}
      </span>
      {meta?.unattended === true ? (
        <span
          data-testid="chat-unattended-badge"
          title={`Opened by scheduled task “${meta.scheduledTask?.title ?? ""}”. It runs unattended, like a card, until you write in it.`}
          className={BADGE}
        >
          Scheduled · unattended
        </span>
      ) : meta?.scheduledTask !== undefined ? (
        <span data-testid="chat-scheduled-badge" title={`Opened by scheduled task “${meta.scheduledTask.title}”`} className={BADGE}>
          Scheduled
        </span>
      ) : null}
      {meta?.origin === "terminal" ? (
        <span data-testid="chat-terminal-badge" title="Continued from a Claude Code session started in the terminal" className={BADGE}>
          From terminal
        </span>
      ) : null}
      {loadingThread ? (
        <span data-testid="chat-branch-loading" aria-hidden="true" className="shrink-0">
          …
        </span>
      ) : branch !== null ? (
        chatWorktree !== null && threadId !== null ? (
          <WorktreeMenu
            threadId={threadId}
            projectId={projectId}
            branch={chatWorktree.branch}
            running={running}
            onChanged={() => setWorktreeRev((n) => n + 1)}
            trigger={<BranchControl branch={branch} worktree menu data-testid="chat-worktree-menu" />}
          />
        ) : (
          <BranchControl branch={branch} worktree={isWorktree} />
        )
      ) : chatWorktree !== null && threadId !== null ? (
        // The worktree's folder is gone (no head): its menu still offers Recreate.
        <WorktreeMenu
          threadId={threadId}
          projectId={projectId}
          branch={chatWorktree.branch}
          running={running}
          onChanged={() => setWorktreeRev((n) => n + 1)}
        />
      ) : null}
      {threadId !== null && review !== null ? (
        <DiffStat threadId={threadId} projectId={projectId} review={review} worktree={isWorktree} />
      ) : null}
      {head?.state === "missing" ? (
        <span data-testid="chat-folder-missing" className="shrink-0 text-danger">
          {FOLDER_MISSING}
        </span>
      ) : null}
      {chatWorktree !== null && chatWorktree.baseDirty ? (
        <span
          data-testid="chat-worktree-dirty-base"
          title={DIRTY_BASE_HINT}
          className="shrink-0 text-ui-xs @max-[520px]/panel:hidden"
        >
          {DIRTY_BASE}
        </span>
      ) : null}
      {threadId !== null ? <SandboxChip threadId={threadId} /> : null}
      {/* The permission mode lives in the composer only (audit 2026-11-30, item 7). */}
      <span aria-hidden className="ml-auto" />
      {showUsage ? <ThreadUsage usage={usage} /> : null}
      {/* Thread move: its progress (the composer's machine picker starts it). */}
      {meta !== undefined && meta.parentThreadId === null ? <MoveStatus thread={meta} /> : null}
      {threadId !== null ? <SandboxControl threadId={threadId} /> : null}
    </header>
  );
});
