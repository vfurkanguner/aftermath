import { accountLabel, type AgentInfo, type PermissionMode, type ProjectHead, type UsageTotals } from "@aftermath/contracts";
import { memo, useEffect, useState } from "react";
import { useAccounts } from "@/data/accounts";
import { useDiffSummary } from "@/data/diff";
import { useProjectHead } from "@/data/project-head";
import { useThreadMeta } from "@/data/store";
import { AgentMark } from "@/components/agent-mark";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { prefetchReviewPane } from "@/review/load";
import { SandboxChip, SandboxControl } from "./sandbox-toggle";
import { MoveMenu } from "./thread-move";
import { WorktreeMenu } from "./worktree-menu";
import { formatCost, formatCostExact, formatTokens, formatTokensExact } from "@/usage/format";

export const MODE_LABEL: Record<PermissionMode, string> = { auto: "Auto", ask: "Ask", plan: "Plan" };

const FOLDER_MISSING = "Folder missing";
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
}: {
  additions: number;
  deletions: number;
  approximate?: boolean;
  muted?: boolean;
}) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 font-mono tabular-nums">
      {approximate ? <span title="Some line counts are unknown">~</span> : null}
      <span className={muted ? undefined : "text-ok"}>{`+${additions}`}</span>{" "}
      <span className={muted ? undefined : "text-danger-text"}>{`\u2212${deletions}`}</span>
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
        "inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded px-1.5 py-0.5 text-ui-sm transition-opacity hover:bg-surface-2",
        review.open && "bg-surface-2",
        stale ? "opacity-50" : refreshing && "opacity-70",
      )}
    >
      <DiffCounts
        additions={totals.additions}
        deletions={totals.deletions}
        approximate={totals.approximate}
        muted={totals.files === 0}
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
      className="shrink-0 tabular-nums @max-[420px]/panel:hidden"
    >
      {`${formatTokens(tokens)} tokens · ${formatCost(usage.costUsd, partial)}`}
    </span>
  );
});

/** The thread's account by name, as muted text, with a warning dot when its init reported another credential source. */
const AccountChip = memo(function AccountChip({ accountId }: { accountId: string }) {
  const accounts = useAccounts();
  const account = accounts?.find((a) => a.id === accountId);
  if (accounts === null) return null;
  return (
    <span
      data-testid="account-chip"
      data-account-id={accountId}
      title={
        account?.credentialWarning === true
          ? `${accountLabel(account)}: not this account's login`
          : (account === undefined ? "Removed account" : accountLabel(account))
      }
      className="inline-flex min-w-0 max-w-[10rem] shrink items-center gap-1 @max-[420px]/panel:max-w-[5rem]"
    >
      <span className="truncate">{account === undefined ? "Removed account" : accountLabel(account)}</span>
      {account?.credentialWarning === true ? (
        <span data-testid="account-chip-warning" aria-label="Not this account's login" className="size-1.5 shrink-0 rounded-full bg-warn" />
      ) : null}
    </span>
  );
});

/**
 * The thin per-chat top bar, one line of muted meta: project, branch, diff counts, agent · model,
 * account. Memoised: its props are the
 * thread's and project's stable records, so a workspace emit that changes neither skips it.
 */
export const ChatHeader = memo(function ChatHeader({
  projectId,
  threadId,
  running,
  projectName,
  agent,
  modelId,
  review,
  usage,
}: {
  projectId: string;
  threadId: string | null;
  running: boolean;
  projectName: string;
  agent: AgentInfo | undefined;
  modelId: string;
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
  const modelLabel = agent?.models.find((m) => m.id === modelId)?.label ?? modelId;
  // Each ellipsized name keeps its whole text as a tooltip (a crowded header truncates them).
  const agentText = `${agent?.label ?? "Agent"} · ${modelLabel}`;
  return (
    <header
      data-testid="chat-header"
      className="flex h-9 shrink-0 items-center gap-2 px-4 text-ui-base text-text-muted"
    >
      <span data-testid="chat-project" title={projectName} className="truncate font-medium text-text">
        {projectName}
      </span>
      {isWorktree ? (
        <span data-testid="chat-worktree-badge" title="This chat works in its own git worktree" className={BADGE}>
          Worktree
        </span>
      ) : null}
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
        <span className="flex min-w-0 items-center gap-1">
          <Icon name="branch" size="sm" />
          <span data-testid="chat-branch" title={branch} className="min-w-0 truncate">
            {branch}
          </span>
        </span>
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
          className="shrink-0 text-ui-sm @max-[520px]/panel:hidden"
        >
          {DIRTY_BASE}
        </span>
      ) : null}
      {chatWorktree !== null && threadId !== null ? (
        <WorktreeMenu
          threadId={threadId}
          projectId={projectId}
          branch={chatWorktree.branch}
          running={running}
          onChanged={() => setWorktreeRev((n) => n + 1)}
        />
      ) : null}
      {/* Thread move: hand the chat to another machine, or take a host's chat here. */}
      {meta !== undefined && meta.parentThreadId === null ? <MoveMenu thread={meta} running={running} /> : null}
      {/* The composer names the agent and model too; a narrow panel shows them only there. */}
      <span className="flex min-w-0 items-center gap-1.5 @max-[420px]/panel:hidden">
        {/* The agent's real logo (UI v2), never a letter tile; the text keeps its name. */}
        {agent !== undefined ? <AgentMark kind={agent.id} className="size-4 [&_svg]:size-3" /> : null}
        <span data-testid="chat-agent" title={agentText} className="truncate">
          {agentText}
        </span>
      </span>
      {threadId !== null && meta !== undefined ? (
        <>
          <span aria-hidden className="@max-[420px]/panel:hidden">
            ·
          </span>
          <AccountChip accountId={meta.accountId} />
        </>
      ) : null}
      {threadId !== null ? <SandboxChip threadId={threadId} /> : null}
      {/* The permission mode lives in the composer only (audit 2026-11-30, item 7). */}
      <span aria-hidden className="ml-auto" />
      {showUsage ? (
        <span className="flex shrink-0 items-center">
          <ThreadUsage usage={usage} />
        </span>
      ) : null}
      {threadId !== null ? <SandboxControl threadId={threadId} /> : null}
    </header>
  );
});
