import { LET_RULE_FILES_THROUGH_COPY, RETRY_REVIEW_COPY } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { RUN_TESTS_AGAIN } from "../badge-view";
import { Icon } from "@/components/ui/icon";

export interface DrawerActionsProps {
  readonly busy: boolean;
  readonly canOpenThread: boolean;
  readonly canResume: boolean;
  readonly canRetryReview: boolean;
  /** The retry is "Let rule files through & review" (a `rule-file` badge). */
  readonly ruleFile: boolean;
  readonly canRunTests: boolean;
  readonly canStop: boolean;
  /** A queued run paused by a retry's backoff or a rate limit: "Resume now". */
  readonly canResumeNow: boolean;
  readonly canRemoveWorktree: boolean;
  /** The removal is a retry of one that did not finish. */
  readonly retryRemoval: boolean;
  readonly removeNote: string | null;
  readonly actionError: string | null;
  /** A removal was refused while the chat has a terminal open: offer to close them. */
  readonly showCloseTerminals: boolean;
  readonly onOpenThread: () => void;
  /** Resume, retry review and run tests again all resume the card. */
  readonly onResume: () => void;
  readonly onStop: () => void;
  readonly onResumeNow: () => void;
  readonly onRemoveWorktree: () => void;
  readonly onCloseTerminals: () => void;
  readonly onDelete: () => void;
}

const CLOSE_TERMINALS = "Close terminals";
export const RESUME_NOW_COPY = "Resume now";

/** The drawer's pinned footer: what went wrong last, then what can be done to the card now. */
export function DrawerActions({
  busy,
  canOpenThread,
  canResume,
  canRetryReview,
  ruleFile,
  canRunTests,
  canStop,
  canResumeNow,
  canRemoveWorktree,
  retryRemoval,
  removeNote,
  actionError,
  showCloseTerminals,
  onOpenThread,
  onResume,
  onStop,
  onResumeNow,
  onRemoveWorktree,
  onCloseTerminals,
  onDelete,
}: DrawerActionsProps) {
  const notices = removeNote !== null || actionError !== null || showCloseTerminals;
  return (
    <footer className="flex shrink-0 flex-col gap-2 border-t border-border px-4 py-3">
      {notices ? (
        <div className="flex flex-col gap-1.5">
          {removeNote !== null ? (
            <p data-testid="drawer-remove-note" className="text-[12px] text-text-muted">
              {removeNote}
            </p>
          ) : null}
          {actionError !== null ? (
            <p data-testid="drawer-action-error" role="alert" className="text-[12px] text-danger">
              {actionError}
            </p>
          ) : null}
          {showCloseTerminals ? (
            <span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="drawer-close-terminals"
                disabled={busy}
                onClick={onCloseTerminals}
              >
                <Icon name="terminal" size="auto" aria-hidden="true" />
                {CLOSE_TERMINALS}
              </Button>
            </span>
          ) : null}
        </div>
      ) : null}
      <div data-testid="drawer-actions" className="flex flex-wrap items-center gap-1.5">
        {canOpenThread ? (
          <Button type="button" size="sm" variant="outline" data-testid="drawer-open-thread" onClick={onOpenThread}>
            <Icon name="chat" size="auto" aria-hidden="true" />
            Open thread
          </Button>
        ) : null}
        {canResume ? (
          <Button type="button" size="sm" variant="outline" data-testid="drawer-resume" disabled={busy} onClick={onResume}>
            <Icon name="play" size="auto" aria-hidden="true" />
            Resume
          </Button>
        ) : null}
        {canRetryReview ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="drawer-retry-review"
            disabled={busy}
            onClick={onResume}
          >
            <Icon name="undo" size="auto" aria-hidden="true" />
            {ruleFile ? LET_RULE_FILES_THROUGH_COPY : RETRY_REVIEW_COPY}
          </Button>
        ) : null}
        {canRunTests ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="drawer-run-tests"
            disabled={busy}
            onClick={onResume}
          >
            <Icon name="test" size="auto" aria-hidden="true" />
            {RUN_TESTS_AGAIN}
          </Button>
        ) : null}
        {canResumeNow ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="drawer-resume-now"
            disabled={busy}
            onClick={onResumeNow}
          >
            <Icon name="play" size="auto" aria-hidden="true" />
            {RESUME_NOW_COPY}
          </Button>
        ) : null}
        {canStop ? (
          <Button type="button" size="sm" variant="outline" data-testid="drawer-stop" disabled={busy} onClick={onStop}>
            <Icon name="stop" size="auto" aria-hidden="true" />
            Stop
          </Button>
        ) : null}
        {canRemoveWorktree ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="drawer-remove-worktree"
            disabled={busy}
            onClick={onRemoveWorktree}
          >
            <Icon name="folderMissing" size="auto" aria-hidden="true" />
            {retryRemoval ? "Retry removal" : "Remove worktree"}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="drawer-delete"
          disabled={busy}
          onClick={onDelete}
          className="ml-auto text-danger hover:text-danger"
        >
          <Icon name="delete" size="auto" aria-hidden="true" />
          Delete card
        </Button>
      </div>
    </footer>
  );
}
