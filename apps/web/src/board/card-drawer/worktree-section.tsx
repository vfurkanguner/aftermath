import type { BoardCard, CardDetail, CardWorktree } from "@aftermath/contracts";
import { FolderGit2, GitBranch, GitCommitHorizontal, Folder } from "lucide-react";
import { useState } from "react";
import { DiffCounts } from "@/chat/chat-header";
import { Button } from "@/components/ui/button";
import { actionErrorCopy, isTerminalOpen } from "@/data/board";
import { call } from "@/data/connection";
import { useDiffSummary } from "@/data/diff";
import { useThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { closeChatTerminals } from "@/side/side-terminal-relief";
import { IconLabel } from "../ui/icon-label";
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
      className={cn("text-[12px]", stale && "opacity-50")}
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
  return (
    <DrawerSection icon={FolderGit2} title="Worktree" data-testid="drawer-worktree" data-state={worktree.state}>
      <div className="flex flex-col gap-1 text-[12px]">
        <div className="flex min-w-0 items-center gap-2">
          <IconLabel icon={GitBranch} className="font-mono text-text">
            <span data-testid="drawer-branch">{worktree.branch}</span>
          </IconLabel>
          {card.threadId !== null && worktree.state === "active" ? (
            <DrawerDiffStat threadId={card.threadId} projectId={projectId} />
          ) : null}
        </div>
        <IconLabel icon={Folder} className="font-mono text-text-muted">
          <span data-testid="drawer-worktree-folder">{basename(worktree.path)}</span>
        </IconLabel>
        <IconLabel icon={GitCommitHorizontal} className="text-text-muted">
          <span data-testid="drawer-base">{`Based on ${worktree.baseRef ?? sha} @${sha}`}</span>
        </IconLabel>
      </div>
      {worktree.baseDirty ? (
        <p data-testid="drawer-dirty-warning" className="text-[12px] text-text-muted">
          {COPY.dirty}
        </p>
      ) : null}
      {worktree.state === "missing" ? (
        <div data-testid="drawer-worktree-missing" className="flex items-center gap-2 text-[12px] text-text-muted">
          <span>{COPY.missing}</span>
          <RecreateButton busy={busy} onClick={() => void recreate()} />
        </div>
      ) : worktree.state === "branch-missing" ? (
        <p data-testid="drawer-branch-missing" className="text-[12px] text-text-muted">
          {COPY.branchMissing}
        </p>
      ) : worktree.state === "removing" ? (
        <p data-testid="drawer-worktree-removing" role="status" className="text-[12px] text-text-muted">
          {COPY.removing}
        </p>
      ) : worktree.state === "removed" ? (
        <p data-testid="drawer-worktree-removed" className="text-[12px] text-text-muted">
          {COPY.removed}
        </p>
      ) : worktree.state === "removal-failed" ? (
        <div data-testid="drawer-removal-failed" className="flex flex-col gap-1.5 text-[12px] text-text-muted">
          <span>{COPY.removalFailed}</span>
          <span>
            <RecreateButton busy={busy} onClick={() => void recreate()} />
          </span>
        </div>
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-[12px] text-danger">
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
            {COPY.closeTerminals}
          </Button>
        </span>
      ) : null}
    </DrawerSection>
  );
}
