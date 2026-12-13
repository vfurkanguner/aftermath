import type { BoardCard, CardDetail, CardWorktree } from "@aftermath/contracts";
import { type ReactNode, useState } from "react";
import { DiffCounts } from "@/chat/chat-header";
import { Button } from "@/components/ui/button";
import { actionErrorCopy, isTerminalOpen } from "@/data/board";
import { call } from "@/data/connection";
import { useDiffSummary } from "@/data/diff";
import { useThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { closeChatTerminals } from "@/side/side-terminal-relief";
import { Icon } from "@/components/ui/icon";
import { DetailList, DetailRow } from "./detail-row";
import { DrawerSection } from "./drawer-section";

const SHORT_SHA = 7;
const COPY = {
  dirty: "The project had uncommitted changes; this worktree started from the last commit without them.",
  missing: "Worktree folder is missing",
  branchMissing: "The card's branch is gone, so its worktree cannot be recreated.",
  removed: "The worktree was removed. The branch is kept.",
  removing: "Removing the worktree…",
  removalFailed:
    "Removing the worktree did not finish, so it may be half-deleted. No agent runs there until you retry the removal or recreate it.",
  closeTerminals: "Close terminals",
  noBranch: "Made on the first run",
  behind: (n: number) => `${n} ${n === 1 ? "commit" : "commits"} behind`,
} as const;

const basename = (path: string): string =>
  path
    .split(/[\\/]/)
    .filter((p) => p !== "")
    .pop() ?? path;

export interface DrawerDiffStatProps {
  readonly threadId: string;
  readonly projectId: string;
}

export function DrawerDiffStat({ threadId, projectId }: DrawerDiffStatProps) {
  const worktree = useThreadMeta(threadId)?.worktree !== undefined;
  const { summary, stale } = useDiffSummary(threadId, projectId, worktree);
  if (summary === null || summary.state !== "ok") return null;
  const { totals } = summary;
  return (
    <span
      data-testid="drawer-diff-stat"
      data-stale={stale ? "true" : "false"}
      title={`${totals.files} changed files`}
      className={cn("text-ui-sm", stale && "opacity-50")}
    >
      <DiffCounts
        additions={totals.additions}
        deletions={totals.deletions}
        approximate={totals.approximate}
        muted={totals.files === 0}
      />
    </span>
  );
}

function RecreateButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <Button type="button" size="xs" variant="outline" data-testid="drawer-recreate" disabled={busy} onClick={onClick}>
      <Icon name="refresh" size="sm" aria-hidden="true" />
      Recreate worktree
    </Button>
  );
}

export interface WorktreeSectionProps {
  readonly card: BoardCard;
  readonly worktree: CardWorktree;
  readonly projectId: string;
  readonly onDetail: (d: CardDetail) => void;
}

/** The card's worktree: branch, folder, base commit, and the way back when it is missing. */
export function WorktreeSection({ card, worktree, projectId, onDetail }: WorktreeSectionProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A recreate refused while the card's chat has a terminal open: "Close terminals" retries it. */
  const [terminalBlocked, setTerminalBlocked] = useState(false);
  const sha = worktree.baseSha.slice(0, SHORT_SHA);
  const recreate = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setTerminalBlocked(false);
    const r = await call((c) => c.RecreateWorktree({ cardId: card.id }));
    setBusy(false);
    if (r.ok) onDetail(r.value);
    else {
      setError(actionErrorCopy(r.error));
      setTerminalBlocked(isTerminalOpen(r.error) && card.threadId !== null);
    }
  };
  const closeAndRecreate = async (): Promise<void> => {
    if (card.threadId === null) return;
    setBusy(true);
    await closeChatTerminals(card.threadId);
    await recreate();
  };
  const note = (testId: string, text: string, extra?: ReactNode, warn = true) => (
    <div data-testid={testId} role={testId === "drawer-worktree-removing" ? "status" : undefined} className="flex flex-wrap items-center gap-2 text-ui-base text-text">
      <Icon name={warn ? "warning" : "info"} size="sm" className={warn ? "text-status-warning" : "text-text-muted"} aria-hidden="true" />
      <span className="min-w-0 flex-1">{text}</span>
      {extra}
    </div>
  );
  return (
    <DrawerSection title="Worktree" data-testid="drawer-worktree" data-state={worktree.state}>
      <DetailList>
        <DetailRow label="Folder">
          <span data-testid="drawer-worktree-folder" title={worktree.path} className="min-w-0 truncate font-mono text-ui-sm">
            {basename(worktree.path)}
          </span>
        </DetailRow>
        <DetailRow label="Base">
          <span data-testid="drawer-base" title={`${worktree.baseRef ?? sha} @${sha}`} className="min-w-0 truncate font-mono text-ui-sm">
            {worktree.baseRef ?? sha}
          </span>
          {card.baseBehind !== null ? (
            <span data-testid="drawer-base-behind" className="text-ui-sm text-text-muted">
              {COPY.behind(card.baseBehind)}
            </span>
          ) : null}
        </DetailRow>
      </DetailList>
      {worktree.baseDirty ? (
        <p data-testid="drawer-dirty-warning" className="text-ui-base text-text-muted">
          {COPY.dirty}
        </p>
      ) : null}
      {worktree.state === "missing"
        ? note("drawer-worktree-missing", COPY.missing, <RecreateButton busy={busy} onClick={() => void recreate()} />)
        : worktree.state === "branch-missing"
          ? note("drawer-branch-missing", COPY.branchMissing)
          : worktree.state === "removing"
            ? note("drawer-worktree-removing", COPY.removing, undefined, false)
            : worktree.state === "removed"
              ? note("drawer-worktree-removed", COPY.removed, undefined, false)
              : worktree.state === "removal-failed"
                ? note("drawer-removal-failed", COPY.removalFailed, <RecreateButton busy={busy} onClick={() => void recreate()} />)
                : null}
      {error !== null ? (
        <p role="alert" className="text-ui-base text-status-danger">
          {error}
        </p>
      ) : null}
      {terminalBlocked ? (
        <span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="drawer-close-terminals"
            disabled={busy}
            onClick={() => void closeAndRecreate()}
          >
            <Icon name="terminal" size="sm" aria-hidden="true" />
            {COPY.closeTerminals}
          </Button>
        </span>
      ) : null}
    </DrawerSection>
  );
}

/** The Overview's Branch row value: the card's branch, and its diff counts while its worktree is there. */
export function BranchValue({
  card,
  worktree,
  projectId,
}: {
  card: Pick<BoardCard, "branch" | "threadId">;
  worktree: CardWorktree | null;
  projectId: string;
}) {
  const branch = worktree?.branch ?? card.branch;
  if (branch === null) return <span className="text-text-muted">{COPY.noBranch}</span>;
  return (
    <>
      <span data-testid="drawer-branch" className="min-w-0 truncate font-mono text-ui-sm" title={branch}>
        {branch}
      </span>
      {card.threadId !== null && worktree?.state === "active" ? <DrawerDiffStat threadId={card.threadId} projectId={projectId} /> : null}
    </>
  );
}
