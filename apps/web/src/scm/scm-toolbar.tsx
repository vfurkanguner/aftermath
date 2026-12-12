import type { ScmBranchHeader } from "@aftermath/contracts";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Icon, type IconName } from "@/components/ui/icon";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { StatusBadge } from "@/components/ui/status";
import { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSeparator } from "@/components/ui/toolbar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { headerText, pushLabel } from "./scm-view";

/*
 * UI 2 (2026-12-08): the Source Control panel's header. The branch picker, ahead/behind chips,
 * Fetch / Pull / Push as icon buttons (tooltips with their keys), and Undo of the newest action.
 * UI 11: the branch in violet (as in the branch list and the history's chips), ahead in blue and
 * behind in amber, each with its arrow.
 * The keys work while focus is inside the panel (`scmKeyAction`).
 */

/** The panel's own keys: ⌥⌘F fetch, ⌥⌘↓ pull, ⌥⌘↑ push (no text field edits with these). */
export const SCM_KEYS = { fetch: ["⌥", "⌘", "F"], pull: ["⌥", "⌘", "↓"], push: ["⌥", "⌘", "↑"] } as const;

export const scmKeyAction = (e: Pick<KeyboardEvent, "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "code">): "fetch" | "pull" | "push" | null => {
  if (!e.altKey || !(e.metaKey || e.ctrlKey) || e.shiftKey) return null;
  if (e.code === "KeyF") return "fetch";
  if (e.code === "ArrowDown") return "pull";
  if (e.code === "ArrowUp") return "push";
  return null;
};

function Tip({ label, keys, children }: { readonly label: string; readonly keys?: ReadonlyArray<string>; readonly children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="flex items-center gap-2">
        {label}
        {keys === undefined ? null : (
          <KbdGroup>
            {keys.map((k) => (
              <Kbd key={k}>{k}</Kbd>
            ))}
          </KbdGroup>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

function ActionButton({
  testId,
  label,
  icon,
  keys,
  busy,
  disabled,
  onClick,
  children,
}: {
  readonly testId: string;
  readonly label: string;
  readonly icon: IconName;
  readonly keys?: ReadonlyArray<string>;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onClick: () => void;
  /** Visible text beside the icon (Publish); without it the button is icon-only. */
  readonly children?: ReactNode;
}) {
  return (
    <Tip label={label} keys={keys}>
      <ToolbarButton
        data-testid={testId}
        data-busy={busy || undefined}
        aria-label={children === undefined ? label : undefined}
        disabled={disabled}
        onClick={onClick}
        className={children === undefined ? "w-7 px-0" : undefined}
      >
        {busy ? <Spinner className="size-icon-md" /> : <Icon name={icon} />}
        {children}
      </ToolbarButton>
    </Tip>
  );
}

export function ScmToolbar({
  header,
  project,
  busy,
  readOnly,
  branchOpen,
  undoLabel,
  onBranch,
  onFetch,
  onPull,
  onPush,
  onUndo,
}: {
  readonly header: ScmBranchHeader;
  /** The project checkout (branches, fetch, pull and push are its own; a card worktree only commits). */
  readonly project: boolean;
  readonly busy: string | null;
  readonly readOnly: boolean;
  readonly branchOpen: boolean;
  /** The newest action Undo would take back, or null. */
  readonly undoLabel: string | null;
  readonly onBranch: () => void;
  readonly onFetch: () => void;
  readonly onPull: () => void;
  readonly onPush: () => void;
  readonly onUndo: () => void;
}) {
  const branch = header.branch ?? (header.oid === null ? "detached" : `detached ${header.oid.slice(0, 7)}`);
  const unpublished = header.branch !== null && header.oid !== null && (header.upstream === null || header.upstreamGone);
  const publish = pushLabel(header) === "Publish";
  return (
    <Toolbar aria-label="Source Control" className="px-3">
      <ToolbarGroup className="min-w-0">
        <span data-testid="scm-header" className="sr-only">
          {headerText(header)}
        </span>
        {project ? (
          <Tip label="Switch or create a branch">
            <ToolbarButton
              data-testid="scm-branch-button"
              data-state={branchOpen ? "on" : "off"}
              aria-expanded={branchOpen}
              disabled={busy !== null}
              onClick={onBranch}
              className="min-w-0 text-text"
            >
              <Icon name="branch" className="text-hue-violet" />
              <span className="min-w-0 truncate font-mono">{branch}</span>
              <Icon name="chevronDown" size="sm" className="text-text-muted" />
            </ToolbarButton>
          </Tip>
        ) : (
          <span className="flex min-w-0 items-center gap-1.5 px-2 text-ui-base text-text">
            <Icon name="branch" className="text-hue-violet" />
            <span className="min-w-0 truncate font-mono">{branch}</span>
          </span>
        )}
        {header.ahead > 0 && !unpublished ? (
          <Badge data-testid="scm-ahead" hue="blue" aria-label={`${header.ahead} to push`} className="h-5 text-ui-xs tabular-nums">
            <Icon name="arrowUp" size="sm" />
            {header.ahead}
          </Badge>
        ) : null}
        {header.behind > 0 && !unpublished ? (
          <Badge data-testid="scm-behind" hue="amber" aria-label={`${header.behind} to pull`} className="h-5 text-ui-xs tabular-nums">
            <Icon name="arrowDown" size="sm" />
            {header.behind}
          </Badge>
        ) : null}
        {unpublished ? (
          <StatusBadge data-testid="scm-unpublished" tone={header.upstreamGone ? "warning" : "neutral"}>
            <Icon name={header.upstreamGone ? "cloudOff" : "cloud"} />
            {header.upstreamGone ? "Upstream gone" : "Not published"}
          </StatusBadge>
        ) : null}
      </ToolbarGroup>
      <ToolbarGroup align="end">
        {project ? (
          <>
            <ActionButton testId="scm-fetch" label="Fetch" icon="refresh" keys={SCM_KEYS.fetch} busy={busy === "fetch"} disabled={busy !== null} onClick={onFetch} />
            <ActionButton
              testId="scm-pull"
              label={header.behind > 0 ? `Pull ${header.behind}` : "Pull"}
              icon="pull"
              keys={SCM_KEYS.pull}
              busy={busy === "pull"}
              disabled={readOnly}
              onClick={onPull}
            />
            <ActionButton
              testId="scm-push"
              label={publish ? "Publish the branch" : header.ahead > 0 ? `Push ${header.ahead}` : "Push"}
              icon={publish ? "publish" : "push"}
              keys={SCM_KEYS.push}
              busy={busy === "push"}
              disabled={readOnly || header.branch === null || header.oid === null}
              onClick={onPush}
            >
              {publish ? "Publish" : undefined}
            </ActionButton>
            <ToolbarSeparator />
          </>
        ) : null}
        <ActionButton
          testId="scm-undo"
          label={undoLabel === null ? "Nothing to undo" : `Undo: ${undoLabel}`}
          icon="discard"
          busy={busy === "undo"}
          disabled={readOnly || undoLabel === null}
          onClick={onUndo}
        />
      </ToolbarGroup>
    </Toolbar>
  );
}
