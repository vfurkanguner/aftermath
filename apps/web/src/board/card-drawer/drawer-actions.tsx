import { LET_RULE_FILES_THROUGH_COPY, RETRY_REVIEW_COPY } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { RESUME, RUN_TESTS_AGAIN } from "../badge-view";
import { MERGE_NOW, MERGING_BUTTON } from "../merge-view";
import type { DrawerAction } from "./drawer-status";

export const RESUME_NOW_COPY = "Resume now";
const CLOSE_TERMINALS = "Close terminals";
const MORE = "More actions";
const DELETE = "Delete card";

export interface DrawerActionHandlers {
  /** Resume, retry review and run tests again all resume the card. */
  readonly onResume: () => void;
  readonly onStop: () => void;
  readonly onResumeNow: () => void;
  readonly onMerge: () => void;
  readonly onRemoveWorktree: () => void;
}

export interface DrawerActionWords {
  /** The retry is "Let rule files through & review" (a `rule-file` badge). */
  readonly ruleFile: boolean;
  /** The removal is a retry of one that did not finish. */
  readonly retryRemoval: boolean;
  readonly merging: boolean;
}

interface ActionView {
  readonly testId: string;
  readonly icon: IconName;
  readonly label: string;
  /** A go-ahead (the accent) or a stop/clean-up (a push button). */
  readonly go: boolean;
  readonly run: (h: DrawerActionHandlers) => void;
}

/** Each action's words, mark and test id (the ids the e2e specs hold on to). */
const actionView = (action: DrawerAction, w: DrawerActionWords): ActionView => {
  switch (action) {
    case "resume-now":
      return { testId: "drawer-resume-now", icon: "play", label: RESUME_NOW_COPY, go: true, run: (h) => h.onResumeNow() };
    case "resume":
      return { testId: "drawer-resume", icon: "play", label: RESUME, go: true, run: (h) => h.onResume() };
    case "retry-review":
      return {
        testId: "drawer-retry-review",
        icon: "undo",
        label: w.ruleFile ? LET_RULE_FILES_THROUGH_COPY : RETRY_REVIEW_COPY,
        go: true,
        run: (h) => h.onResume(),
      };
    case "run-tests":
      return { testId: "drawer-run-tests", icon: "test", label: RUN_TESTS_AGAIN, go: true, run: (h) => h.onResume() };
    case "merge":
      return { testId: "drawer-merge", icon: "merge", label: w.merging ? MERGING_BUTTON : MERGE_NOW, go: true, run: (h) => h.onMerge() };
    case "stop":
      return { testId: "drawer-stop", icon: "stop", label: "Stop", go: false, run: (h) => h.onStop() };
    case "remove-worktree":
      return {
        testId: "drawer-remove-worktree",
        icon: "folderMissing",
        label: w.retryRemoval ? "Retry removal" : "Remove worktree",
        go: false,
        run: (h) => h.onRemoveWorktree(),
      };
  }
};

/** The header's one action for the card's state (Resume now, Resume, Let through, Merge now…). */
export function DrawerPrimaryAction({
  action,
  busy,
  words,
  handlers,
}: {
  action: DrawerAction;
  busy: boolean;
  words: DrawerActionWords;
  handlers: DrawerActionHandlers;
}) {
  const view = actionView(action, words);
  return (
    <Button
      type="button"
      size="compact"
      className="px-3.5 has-[>svg]:px-3.5 [&_svg:not([class*='size-'])]:size-4"
      variant={view.go ? "default" : "outline"}
      data-testid={view.testId}
      data-primary="true"
      disabled={busy || (action === "merge" && words.merging)}
      onClick={() => view.run(handlers)}
    >
      <Icon name={view.icon} size="auto" aria-hidden="true" />
      {view.label}
    </Button>
  );
}

/** `…`: the actions besides the primary one, then Delete card (always last, in the danger colour). */
export function DrawerMoreMenu({
  actions,
  busy,
  words,
  handlers,
  onDelete,
}: {
  actions: ReadonlyArray<DrawerAction>;
  busy: boolean;
  words: DrawerActionWords;
  handlers: DrawerActionHandlers;
  onDelete: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="icon-sm" variant="ghost" data-testid="drawer-more" aria-label={MORE} title={MORE}>
          <Icon name="more" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid="drawer-more-menu" className="min-w-48">
        {actions.map((action) => {
          const view = actionView(action, words);
          return (
            <DropdownMenuItem key={action} data-testid={view.testId} disabled={busy} onSelect={() => view.run(handlers)} className="text-ui-base">
              <Icon name={view.icon} size="sm" aria-hidden="true" />
              {view.label}
            </DropdownMenuItem>
          );
        })}
        {actions.length > 0 ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem variant="destructive" data-testid="drawer-delete" disabled={busy} onSelect={onDelete} className="text-ui-base">
          <Icon name="delete" size="sm" aria-hidden="true" />
          {DELETE}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What the last action said: a removal's note, an action's error, and "Close terminals" when a terminal blocked it. */
export function DrawerNotices({
  removeNote,
  actionError,
  showCloseTerminals,
  busy,
  onCloseTerminals,
}: {
  removeNote: string | null;
  actionError: string | null;
  showCloseTerminals: boolean;
  busy: boolean;
  onCloseTerminals: () => void;
}) {
  if (removeNote === null && actionError === null && !showCloseTerminals) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {removeNote !== null ? (
        <p data-testid="drawer-remove-note" role="status" className="text-ui-base text-text">
          {removeNote}
        </p>
      ) : null}
      {actionError !== null ? (
        <p data-testid="drawer-action-error" role="alert" className="flex items-start gap-1.5 text-ui-base text-status-danger">
          <Icon name="error" size="sm" className="mt-0.5" aria-hidden="true" />
          <span className="min-w-0 break-words">{actionError}</span>
        </p>
      ) : null}
      {showCloseTerminals ? (
        <span>
          <Button type="button" size="xs" variant="outline" data-testid="drawer-close-terminals" disabled={busy} onClick={onCloseTerminals}>
            <Icon name="terminal" size="auto" aria-hidden="true" />
            {CLOSE_TERMINALS}
          </Button>
        </span>
      ) : null}
    </div>
  );
}
