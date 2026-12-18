import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { RunLamp } from "@/components/run-lamp";
import { Button } from "@/components/ui/button";
import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { Toolbar, ToolbarGroup, ToolbarOverflow } from "@/components/ui/toolbar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { type BoardMeta, resumeAllPaused, retryBoard, setAutoPull } from "@/data/board";
import { useProject } from "@/data/store";
import {
  type BoardDialog,
  type BoardDialogSignals,
  BoardSettingsDialogs,
  changeMaxRunning,
  MAX_RUNNING_MAX,
  MAX_RUNNING_MIN,
} from "./settings/sheet";
import { clearBoardDialogRequest, useBoardDialogRequest } from "./board-dialog-request";
import { BoardMembers, BoardPresence, useBoardSharing } from "./board-presence";
import { BoardSources } from "./board-sources";
import { TicketImportDialog } from "./import/ticket-import-dialog";
import { type BoardView, openTicketImport, requestNewCard, requestNewGoal, setBoardFilter, setBoardView, useBoardFilter, useBoardView } from "./board-ui-store";
import { GoalsStrip } from "./goals-strip";
import { MergeQueueChip } from "./merge-column-tools";
import { NeedsYouStrip } from "./needs-you-strip";

/*
 * UI v3 (BoardCardsSlack): the board's two rows. The title row: "Board", the project and where it
 * lives ("Local board · only you" / "Shared board"), the running meta and the filter; at the end
 * the people of a shared board, Flat / By goal, Share, New card, New goal, Auto-pull, the merge
 * queue chip and `…` (the board's settings and the rarely used actions). (Narrow, under 48rem:
 * icon-only buttons and tighter gaps, so the row fits a 760 px dock.) Under it, the filter row
 * (`board-sources`: Everyone / Mine / My agents on a shared board, Import, and at its end "N cards
 * need you"); then, only when there is something to say, the goals strip and the stale-updates line.
 */

const STALE_TEXT = "The board may be out of date: its live updates stopped.";
/** What follows the count in "1 needs approval" (its leading space included). */
const needsApprovalWords = (n: number): string => ` need${n === 1 ? "s" : ""} approval`;

export const AUTO_PULL_COPY = "Auto-pull from Todo";
const AUTO_PULL_SHORT = "Auto-pull";
const AUTO_PULL_HINT =
  "On: Todo cards start by themselves, in order, when a slot is free and their dependencies are in.";
export const AUTO_PULL_UNREAD_COPY = "Couldn't read auto-pull.";
const FILTER_LABEL = "Filter cards";
const FILTER_PLACEHOLDER = "Filter";
const NEW_CARD = "New card";
const BOARD_TITLE = "Board";
const SHARE = "Share";
const NEW_GOAL = "New goal";
const VIEW_LABEL = "Board view";
const VIEWS: ReadonlyArray<{ readonly value: BoardView; readonly label: string; readonly icon: IconName }> = [
  { value: "flat", label: "Flat", icon: "board" },
  { value: "goals", label: "By goal", icon: "goal" },
];

/** Goals 2: Flat (the columns, the default) or Group by goal (a swimlane per goal); kept per project. */
function ViewToggle({ projectId }: { projectId: string }) {
  const view = useBoardView(projectId);
  return (
    <SegmentedControl
      data-testid="board-view-toggle"
      data-view={view}
      aria-label={VIEW_LABEL}
      value={view}
      onValueChange={(v) => setBoardView(projectId, v === "goals" ? "goals" : "flat")}
      className="h-7.5 shrink-0 bg-s3-fill"
    >
      {VIEWS.map((v) => (
        <SegmentedControlItem
          key={v.value}
          value={v.value}
          data-testid="board-view"
          data-view={v.value}
          aria-label={v.label}
          title={v.label}
          className="h-6.5 rounded-md px-2.5 text-ui-sm font-medium @max-5xl:px-1.5"
        >
          {/* The words; a narrow row keeps the icon only (UI audit: overflow-clipped). */}
          <Icon name={v.icon} size="sm" weight={view === v.value ? "fill" : "regular"} aria-hidden="true" className="hidden @max-5xl:inline" />
          <span className="@max-5xl:sr-only">{v.label}</span>
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/**
 * "Auto-pull from Todo" (C1 dispatcher): on, Todo cards start by themselves, in order, when a
 * slot is free and their dependencies are in. The value comes with each board snapshot, so a
 * change from another window shows here too; off and disabled until the first one. If the live
 * updates fail before it is known, the switch says so and offers Retry.
 */
export function AutoPullToggle({ projectId, meta }: { projectId: string; meta: BoardMeta }) {
  const [busy, setBusy] = useState(false);
  const onChange = useCallback(
    (next: boolean) => {
      setBusy(true);
      void setAutoPull(projectId, next).then(() => setBusy(false));
    },
    [projectId],
  );
  const unread = meta.autoPull === null && meta.stale;
  return (
    <span className="flex shrink-0 items-center gap-2 text-ui-sm text-text-muted">
      {unread ? (
        <span data-testid="board-auto-pull-error" role="status" className="flex items-center gap-1.5">
          {AUTO_PULL_UNREAD_COPY}
          <Button type="button" variant="secondary" size="xs" data-testid="board-auto-pull-retry" onClick={() => retryBoard(projectId)}>
            Retry
          </Button>
        </span>
      ) : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <label className="flex h-7 items-center gap-2 rounded-md px-1">
            <span aria-hidden="true" className="@max-4xl:hidden">
              {AUTO_PULL_SHORT}
            </span>
            <Switch
              data-testid="board-auto-pull"
              data-checked={meta.autoPull === true ? "true" : "false"}
              aria-label={AUTO_PULL_COPY}
              checked={meta.autoPull === true}
              disabled={meta.autoPull === null || busy}
              onCheckedChange={onChange}
            />
          </label>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-64">
          {AUTO_PULL_HINT}
        </TooltipContent>
      </Tooltip>
    </span>
  );
}

export const resumeAllPausedText = (count: number): string => `Resume all paused (${count})`;

/**
 * 2026-12-07 "Resume all paused": shown while two or more runs of one account wait on a retry or
 * its rate-limit reset. Each starts as soon as a slot is free; one still limited is paused again.
 */
function ResumeAllPaused({ projectId, meta }: { projectId: string; meta: BoardMeta }) {
  const [busy, setBusy] = useState(false);
  const paused = meta.paused;
  if (paused === null) return null;
  return (
    <Button
      type="button"
      variant="secondary"
      size="xs"
      data-testid="board-resume-all-paused"
      data-count={paused.count}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void resumeAllPaused(projectId, paused.accountId).then(() => setBusy(false));
      }}
    >
      <Icon name="play" aria-hidden="true" />
      {resumeAllPausedText(paused.count)}
    </Button>
  );
}

/** The filter: cards whose title does not hold it are hidden; Escape clears it. */
function BoardFilter({ projectId }: { projectId: string }) {
  const query = useBoardFilter(projectId);
  // A board that goes away leaves no filter behind for the next time it opens.
  useEffect(() => () => setBoardFilter(projectId, ""), [projectId]);
  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Escape" && query !== "") {
        e.preventDefault();
        e.stopPropagation();
        setBoardFilter(projectId, "");
      }
    },
    [projectId, query],
  );
  return (
    <InputGroup
      className={cn(
        // UI v3 (`.s3-quiet`): a quiet "Filter" that takes a soft wash on hover and while typed in.
        "h-7 w-32 min-w-20 shrink rounded-md border-0 bg-transparent shadow-none hover:bg-s3-fill has-[input:focus]:bg-s3-fill @max-3xl:w-24",
        query !== "" && "bg-s3-fill",
      )}
    >
      <InputGroupAddon className="pl-2 text-s3-muted">
        <Icon name="filter" size="sm" aria-hidden="true" />
      </InputGroupAddon>
      <InputGroupInput
        data-testid="board-filter"
        type="search"
        aria-label={FILTER_LABEL}
        placeholder={FILTER_PLACEHOLDER}
        value={query}
        onChange={(e) => setBoardFilter(projectId, e.target.value)}
        onKeyDown={onKeyDown}
        className="h-7 px-1 text-ui-sm placeholder:text-s3-muted [&::-webkit-search-cancel-button]:hidden"
      />
      {query !== "" ? (
        <InputGroupAddon align="inline-end" className="pr-1">
          <InputGroupButton
            size="icon-xs"
            data-testid="board-filter-clear"
            aria-label="Clear the filter"
            onClick={() => setBoardFilter(projectId, "")}
          >
            <Icon name="close" size="sm" aria-hidden="true" />
          </InputGroupButton>
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
}

/** Ticket import: the menu's way to the Import dialog (the row's Import button is the other). */
const IMPORT_ITEM = "Import tickets…";

const DIALOG_ITEMS: ReadonlyArray<{ readonly key: BoardDialog; readonly label: string; readonly icon: IconName; readonly testId: string }> = [
  { key: "share", label: "Share board…", icon: "cloud", testId: "board-share-open" },
  { key: "tests", label: "Test settings…", icon: "test", testId: "board-test-settings-open" },
  { key: "agents", label: "Agent settings…", icon: "agent", testId: "board-agent-settings-open" },
  { key: "environment", label: "Environment…", icon: "terminal", testId: "board-environment-open" },
  { key: "pipeline", label: "Pipeline…", icon: "review", testId: "board-pipeline-open" },
  { key: "merge", label: "Merge settings…", icon: "merge", testId: "board-merge-settings-open" },
  { key: "cardKey", label: "Card key…", icon: "tag", testId: "board-card-key-open" },
  { key: "folders", label: "Allowed folders…", icon: "approveFolder", testId: "board-allowed-folders-open" },
  { key: "orphans", label: "Worktrees…", icon: "worktree", testId: "board-orphans-open" },
];

/** The `…` menu: agents at once (a stepper that keeps the menu open), then each settings dialog. */
function BoardMenu({ projectId, maxRunning, onOpenDialog }: { projectId: string; maxRunning: number; onOpenDialog: (key: BoardDialog) => void }) {
  const [busy, setBusy] = useState(false);
  // An item that opens a dialog keeps the focus there: the menu does not take it back.
  const toDialog = useRef(false);
  const step = (e: Event, next: number): void => {
    e.preventDefault();
    if (busy) return;
    const sent = changeMaxRunning(projectId, next);
    if (sent === null) return;
    setBusy(true);
    void sent.finally(() => setBusy(false));
  };
  return (
    <ToolbarOverflow
      label="Board settings"
      data-testid="board-menu"
      contentProps={{
        className: "w-56",
        onCloseAutoFocus: (e) => {
          if (toDialog.current) e.preventDefault();
          toDialog.current = false;
        },
      }}
    >
      {/*
        A menu owns only menu items, groups and separators: no child here carries an ARIA
        attribute of its own (axe aria-required-children), so the value is plain text in the
        label, and each stepper item says it in its name.
      */}
      <DropdownMenuLabel className="flex items-center gap-2 text-ui-xs font-normal text-text-muted">
        <span>Agents at once, every project</span>
        <span data-testid="board-settings-value" className="ml-auto text-ui-base text-text tabular-nums">
          {maxRunning}
        </span>
      </DropdownMenuLabel>
      <DropdownMenuGroup data-testid="board-settings" aria-label="Agents running at once" className="flex items-center gap-1 px-2 pb-1">
        <DropdownMenuItem
          data-testid="board-settings-dec"
          aria-label={`Fewer agents at once (now ${maxRunning})`}
          disabled={busy || maxRunning <= MAX_RUNNING_MIN}
          onSelect={(e) => step(e, maxRunning - 1)}
          className="size-7 justify-center p-0"
        >
          <Icon name="minus" size="sm" aria-hidden="true" />
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="board-settings-inc"
          aria-label={`More agents at once (now ${maxRunning})`}
          disabled={busy || maxRunning >= MAX_RUNNING_MAX}
          onSelect={(e) => step(e, maxRunning + 1)}
          className="size-7 justify-center p-0"
        >
          <Icon name="add" size="sm" aria-hidden="true" />
        </DropdownMenuItem>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        data-testid="board-import-open"
        onSelect={() => {
          toDialog.current = true;
          openTicketImport(projectId);
        }}
        className="text-ui-base"
      >
        <Icon name="fileData" size="sm" aria-hidden="true" />
        {IMPORT_ITEM}
      </DropdownMenuItem>
      {DIALOG_ITEMS.map((item) => (
        <DropdownMenuItem
          key={item.key}
          data-testid={item.testId}
          onSelect={() => {
            toDialog.current = true;
            onOpenDialog(item.key);
          }}
          className="text-ui-base"
        >
          <Icon name={item.icon} size="sm" aria-hidden="true" />
          {item.label}
        </DropdownMenuItem>
      ))}
    </ToolbarOverflow>
  );
}

export function BoardToolbar({
  projectId,
  meta,
  onReveal,
}: {
  projectId: string;
  meta: BoardMeta;
  onReveal: (cardId: string, focus: boolean) => void;
}) {
  const project = useProject(projectId);
  const sharing = useBoardSharing(projectId);
  const [signals, setSignals] = useState<BoardDialogSignals>({});
  const openDialog = useCallback((key: BoardDialog) => setSignals((s) => ({ ...s, [key]: (s[key] ?? 0) + 1 })), []);
  // The status bar's Resources › "Clean up workspaces" asks for the orphaned worktrees dialog.
  const dialogRequest = useBoardDialogRequest(projectId);
  useEffect(() => {
    if (dialogRequest === null) return;
    openDialog(dialogRequest.dialog);
    clearBoardDialogRequest(projectId, dialogRequest.nonce);
  }, [dialogRequest, openDialog, projectId]);
  // A card that newly needs approval is scrolled into view (never focused: the owner may be typing).
  const seen = useRef(meta.needsApproval);
  useEffect(() => {
    if (meta.needsApproval > seen.current && meta.firstNeedsApproval !== null) onReveal(meta.firstNeedsApproval, false);
    seen.current = meta.needsApproval;
  }, [meta.needsApproval, meta.firstNeedsApproval, onReveal]);
  return (
    <header data-testid="board-toolbar" className="@container shrink-0">
      {/* UI v3 (BoardCardsSlack `.s3-head`): "Board", the project and where it lives, then the
          actions. 48 px with its hairline (the one-row specs hold it to 49). */}
      <Toolbar aria-label="Board" className="h-12 gap-3 border-b border-sidebar-line pr-3.5 pl-5 @max-3xl:pl-4">
        <ToolbarGroup className="gap-2.5 @max-3xl:gap-2">
          <h2 data-testid="board-title" className="flex shrink-0 items-center gap-1.5 text-ui-dialog font-bold text-text">
            <Icon name="board" className="text-s3-muted" aria-hidden="true" />
            {BOARD_TITLE}
          </h2>
          {/* The project, then where the board lives: the project's name gives way first. */}
          <span className="flex min-w-0 items-center gap-1.5 text-ui-base text-s3-muted">
            <Icon name="folder" size="sm" className="shrink-0" aria-hidden="true" />
            <span data-testid="board-project" title={project?.name} className="min-w-0 truncate">
              {project?.name ?? ""}
            </span>
            <span aria-hidden="true">·</span>
            <BoardPresence sharing={sharing} />
          </span>
          {/* Below a 1280 px row (1440 px windows since the sidebar rail) the meta goes to assistive
              tech only, so the row's controls still fit in one line (UI audit: overflow-clipped).
              Above it, a row still short of room truncates it (its title says it whole). */}
          <span
            data-testid="board-running"
            title="Agents running now, of the most allowed at once"
            className="min-w-0 truncate font-mono text-ui-xs text-s3-muted tabular-nums @max-7xl:sr-only"
          >
            {`Running ${meta.runningAll} of ${meta.maxRunning}`}
          </span>
          {meta.needsApproval > 0 && meta.firstNeedsApproval !== null ? (
            <button
              type="button"
              data-testid="board-needs-approval"
              data-count={meta.needsApproval}
              onClick={() => onReveal(meta.firstNeedsApproval as string, true)}
              className="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-ui-sm text-text outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <RunLamp state="needs-you" aria-hidden="true" />
              {/* Under a 48rem row the count stays; the words go to assistive tech. */}
              <span>
                {meta.needsApproval}
                <span className="@max-3xl:sr-only">{needsApprovalWords(meta.needsApproval)}</span>
              </span>
            </button>
          ) : null}
          <BoardFilter projectId={projectId} />
        </ToolbarGroup>
        {/* The actions never shrink: a tight row takes its room from the start group (the title
            and the running meta truncate), not by pushing the actions past the row's end. */}
        <ToolbarGroup align="end" className="shrink-0 gap-2 @max-3xl:gap-1">
          <ResumeAllPaused projectId={projectId} meta={meta} />
          <BoardMembers sharing={sharing} />
          <ViewToggle projectId={projectId} />
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="board-share"
            onClick={() => openDialog("share")}
            className="h-7 gap-1.5 px-3 text-ui-sm font-semibold @max-4xl:px-1.5"
          >
            <Icon name="accounts" aria-hidden="true" />
            <span className="@max-4xl:sr-only">{SHARE}</span>
          </Button>
          <Button
            type="button"
            variant="primary"
            size="xs"
            data-testid="board-new-card"
            onClick={() => requestNewCard(projectId, "backlog")}
            className="h-7 gap-1.5 px-3 text-ui-sm font-semibold @max-4xl:px-1.5"
          >
            <Icon name="add" aria-hidden="true" />
            <span className="@max-4xl:sr-only">{NEW_CARD}</span>
          </Button>
          {/* Not in the design's row: a quiet icon beside New card (the goals specs press it). */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="quiet"
                size="icon-compact"
                data-testid="board-new-goal"
                aria-label={NEW_GOAL}
                onClick={() => requestNewGoal(projectId)}
                className="size-7"
              >
                <Icon name="goal" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{NEW_GOAL}</TooltipContent>
          </Tooltip>
          <AutoPullToggle projectId={projectId} meta={meta} />
          <MergeQueueChip projectId={projectId} />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="board-settings-open"
            aria-label="Board settings"
            title="Board settings"
            onClick={() => openDialog("settings")}
            className="size-7"
          >
            <Icon name="settings" aria-hidden="true" />
          </Button>
          <BoardMenu projectId={projectId} maxRunning={meta.maxRunning} onOpenDialog={openDialog} />
        </ToolbarGroup>
      </Toolbar>
      {/* The filter row (`.s3-bookmarks`): whose cards and Import, then "N cards need you". */}
      <BoardSources projectId={projectId} sharing={sharing} end={<NeedsYouStrip projectId={projectId} cardIds={meta.needsYou} />} />
      <TicketImportDialog projectId={projectId} />
      <BoardSettingsDialogs projectId={projectId} signals={signals} />
      <GoalsStrip projectId={projectId} />
      {meta.stale ? (
        <div
          data-testid="board-stale"
          role="status"
          className="mx-4 mt-2 flex h-8 items-center gap-2 rounded-lg bg-s3-fill px-3 text-ui-sm text-s3-muted"
        >
          <span>{STALE_TEXT}</span>
          <Button type="button" variant="secondary" size="xs" data-testid="board-stale-retry" onClick={() => retryBoard(projectId)} className="ml-auto">
            Retry
          </Button>
        </div>
      ) : null}
    </header>
  );
}
