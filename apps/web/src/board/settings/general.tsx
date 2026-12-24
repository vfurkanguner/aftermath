import { BOARD_ICONS, type BoardIcon, isBoardIcon, MAX_RUNNING_MAX, MAX_RUNNING_MIN, TRACKER_SOURCES, type TrackerSource } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { BOARD_SOURCE_NAME, SourceLogo } from "@/components/source-logos";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useAccounts } from "@/data/accounts";
import { duplicateBoard, setBoardArchived, setBoardIcon } from "@/data/board-admin";
import { openBoard } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { BoardMark } from "../board-mark";
import { ConfirmDialog } from "../confirm-dialog";
import { Section } from "@/components/ui/section";
import { actionErrorCopy, setMaxRunning } from "@/data/board";
import { call } from "@/data/connection";
import { useProject } from "@/data/store";
import { pickFolderForHost } from "@/remote/host-folder-picker";
import { PRESENCE_COPY, presenceText, useBoardSharing } from "../board-presence";
import { openBoardSetupSheet } from "../board-sheets";
import { openTicketImport } from "../board-ui-store";
import { HINT, Row, Stepper, useSettingsSheet } from "./rows";

/*
 * General and Sources (UI v3 BoardSettingsSheetSlack). The board is its project: name and folder
 * (read here), its icon, where its agents run (the account new cards run on, the board's; agents at
 * once, this Mac's), who sees it (the Share dialog manages it), and at the foot P8a's Duplicate and
 * Archive as quiet buttons.
 */

const GENERAL_COPY = {
  board: "Board",
  name: "Name",
  icon: "Icon",
  iconNone: "Aftermath",
  folder: "Project folder",
  setup: "Set up board",
  setupButton: "Set up…",
  notSetUp: "Not set up yet",
  lastScanned: (when: string) => `Last scanned ${when}`,
  where: "Where agents run",
  account: "Account",
  accountDefault: "Each agent's default",
  agentsAtOnce: "Agents at once (this Mac)",
  fewer: "Fewer agents at once",
  more: "More agents at once",
  sharing: "Sharing",
  whoSees: "Who can see it",
  manage: "Manage",
  duplicate: "Duplicate board",
  archive: "Archive board",
  restore: "Restore board",
  archiveTitle: "Archive this board?",
  archiveBody: "It leaves the board lists and no Todo card starts by itself. Its cards, threads and settings are kept; restore it from the boards menu or here.",
} as const;

export function GeneralPane({ projectId, openShare }: { projectId: string; openShare: () => void }) {
  const project = useProject(projectId);
  const sharing = useBoardSharing(projectId);
  const sheet = useSettingsSheet();
  const accounts = useAccounts();
  const [max, setMax] = useState<number | null>(null);
  const [defaultAccount, setDefaultAccount] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  /** Board setup (`DetectBoardSetup`, the kept scan): when the checkout was read, or null if not set up. */
  const [setup, setSetup] = useState<{ readonly setUp: boolean; readonly scannedAt: string } | null>(null);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetBoardSettings({})).then((r) => {
      if (live && r.ok) setMax(r.value.maxRunning);
    });
    void call((c) => c.GetBoardAgents({ projectId })).then((r) => {
      if (live && r.ok) setDefaultAccount(r.value.defaultAccountId ?? null);
    });
    void call((c) => c.DetectBoardSetup({ projectId })).then((r) => {
      if (!live || !r.ok) return;
      const v = r.value;
      // Set up: something the setup sheet writes is stored (an e2e command, a worktree setup, a profile).
      setSetup({ setUp: v.e2e.command !== "" || v.worktreeSetup.current !== "" || v.profileEdited, scannedAt: v.scannedAt });
    });
    return () => {
      live = false;
    };
  }, [projectId]);
  const change = async (next: number): Promise<void> => {
    setBusy(true);
    const ok = await setMaxRunning(projectId, next);
    setBusy(false);
    if (ok) setMax(next);
  };
  const pickAccount = async (value: string): Promise<void> => {
    const next = value === NO_ACCOUNT ? null : value;
    setBusy(true);
    const r = await call((c) => c.SetBoardAgents({ projectId, defaultAccountId: next }));
    setBusy(false);
    if (r.ok) {
      setError(null);
      setDefaultAccount(r.value.defaultAccountId ?? null);
    } else setError(actionErrorCopy(r.error));
  };
  const pickIcon = async (icon: BoardIcon | null): Promise<void> => {
    setBusy(true);
    const r = await setBoardIcon(projectId, icon);
    setBusy(false);
    setError(r.ok ? null : r.error);
  };
  const duplicate = async (): Promise<void> => {
    const path = await pickFolderForHost();
    if (!path) return;
    setBusy(true);
    const r = await duplicateBoard(projectId, path);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setError(null);
    sheet.close();
    openBoard(r.value.id);
  };
  const archived = project?.archivedAt !== undefined;
  const archive = async (next: boolean): Promise<void> => {
    setBusy(true);
    const r = await setBoardArchived(projectId, next);
    setBusy(false);
    setConfirmArchive(false);
    setError(r.ok ? null : r.error);
  };
  return (
    <div className="flex flex-col gap-7">
      <ConfirmDialog
        open={confirmArchive}
        title={GENERAL_COPY.archiveTitle}
        description={GENERAL_COPY.archiveBody}
        confirmLabel={GENERAL_COPY.archive}
        busy={busy}
        testId="board-archive-confirm"
        onConfirm={() => void archive(true)}
        onCancel={() => setConfirmArchive(false)}
      />
      <Section title={GENERAL_COPY.board}>
        <Row label={GENERAL_COPY.name}>
          <span data-testid="board-settings-name" className="truncate text-ui-base text-text">
            {project?.name ?? ""}
          </span>
        </Row>
        <Row label={GENERAL_COPY.icon}>
          <IconPicker value={project?.icon} disabled={busy} onPick={(icon) => void pickIcon(icon)} />
        </Row>
        <Row label={GENERAL_COPY.folder}>
          <code className="max-w-96 truncate font-mono text-ui-sm text-text-muted select-text" title={project?.path}>
            {project?.path ?? ""}
          </code>
        </Row>
        {/* Older boards (cards already there) reach Board setup here; the empty board and New board too. */}
        <Row
          label={GENERAL_COPY.setup}
          testId="board-settings-setup"
          hint={
            setup === null ? undefined : (
              <span data-testid="board-settings-setup-state">
                {setup.setUp ? GENERAL_COPY.lastScanned(new Date(setup.scannedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })) : GENERAL_COPY.notSetUp}
              </span>
            )
          }
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="board-settings-setup-open"
            onClick={() => {
              sheet.close();
              openBoardSetupSheet(projectId);
            }}
          >
            {GENERAL_COPY.setupButton}
          </Button>
        </Row>
      </Section>
      <Section title={GENERAL_COPY.where}>
        <Row label={GENERAL_COPY.account}>
          <Combobox
            data-testid="board-settings-account"
            aria-label={GENERAL_COPY.account}
            size="sm"
            className="max-w-60"
            disabled={busy || defaultAccount === undefined || accounts === null}
            value={defaultAccount ?? NO_ACCOUNT}
            options={[
              { value: NO_ACCOUNT, label: GENERAL_COPY.accountDefault },
              ...(accounts ?? []).map((a) => ({ value: a.id, label: a.name, description: AGENT_NAME[a.kind] ?? a.kind, testId: "board-settings-account-option" })),
              // A stored account that is gone is still shown as chosen (the server ignores it).
              ...(defaultAccount != null && accounts !== null && !accounts.some((a) => a.id === defaultAccount) ? [{ value: defaultAccount, label: defaultAccount }] : []),
            ]}
            onValueChange={(v) => void pickAccount(v)}
          />
        </Row>
        {/* The board's old `…` menu stepper (`board-settings`, `-value`, `-dec`, `-inc`). */}
        <Row label={GENERAL_COPY.agentsAtOnce} testId="board-settings">
          <Stepper
            testId="board-settings-value"
            ids={{ dec: "board-settings-dec", inc: "board-settings-inc" }}
            value={max}
            min={MAX_RUNNING_MIN}
            max={MAX_RUNNING_MAX}
            disabled={busy}
            fewer={GENERAL_COPY.fewer}
            more={GENERAL_COPY.more}
            onChange={(n) => void change(n)}
          />
        </Row>
      </Section>
      <Section title={GENERAL_COPY.sharing}>
        <Row label={GENERAL_COPY.whoSees}>
          <span className={HINT}>{sharing === null ? PRESENCE_COPY.local : presenceText(sharing)}</span>
          <Button type="button" size="sm" variant="outline" data-testid="board-settings-share" onClick={openShare}>
            {GENERAL_COPY.manage}
          </Button>
        </Row>
      </Section>
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="outline" data-testid="board-settings-duplicate" disabled={busy} onClick={() => void duplicate()}>
          <Icon name="duplicate" aria-hidden="true" />
          {GENERAL_COPY.duplicate}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="board-settings-archive"
          data-archived={archived ? "true" : "false"}
          disabled={busy}
          onClick={() => (archived ? void archive(false) : setConfirmArchive(true))}
        >
          <Icon name="archive" aria-hidden="true" />
          {archived ? GENERAL_COPY.restore : GENERAL_COPY.archive}
        </Button>
      </div>
      {error === null ? null : (
        <p role="alert" data-testid="board-settings-general-error" className="text-ui-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

const NO_ACCOUNT = "__default";
const AGENT_NAME: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", muse: "Muse" };

/** The board's icon: the Aftermath mark or one of `BOARD_ICONS`, in a small grid. */
function IconPicker({ value, disabled, onPick }: { value: string | undefined; disabled: boolean; onPick: (icon: BoardIcon | null) => void }) {
  const [open, setOpen] = useState(false);
  const choose = (icon: BoardIcon | null): void => {
    setOpen(false);
    onPick(icon);
  };
  const cell = (on: boolean) =>
    cn(
      "flex size-8 items-center justify-center rounded-md outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50",
      on && "bg-s3-fill-2 ring-1 ring-text",
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="board-settings-icon"
          aria-label={GENERAL_COPY.icon}
          disabled={disabled}
          className="flex h-8 items-center gap-2 rounded-md border border-sidebar-line px-2 text-ui-sm text-text hover:bg-s3-fill disabled:opacity-50"
        >
          <BoardMark icon={value} />
          <Icon name="chevronDown" size="sm" className="text-text-muted" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto p-2" data-testid="board-icon-picker">
        <div role="radiogroup" aria-label={GENERAL_COPY.icon} className="grid grid-cols-6 gap-1">
          <button
            type="button"
            role="radio"
            aria-checked={!isBoardIcon(value)}
            aria-label={GENERAL_COPY.iconNone}
            data-testid="board-icon-option"
            data-icon="none"
            className={cell(!isBoardIcon(value))}
            onClick={() => choose(null)}
          >
            <BoardMark icon={undefined} />
          </button>
          {BOARD_ICONS.map((icon) => (
            <button
              key={icon}
              type="button"
              role="radio"
              aria-checked={value === icon}
              aria-label={icon}
              data-testid="board-icon-option"
              data-icon={icon}
              className={cell(value === icon)}
              onClick={() => choose(icon)}
            >
              <Icon name={icon} size="sm" />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

const SOURCES_COPY = {
  title: "Sources",
  aftermath: "Aftermath",
  aftermathHint: "Cards made on this board",
  alwaysOn: "Always on",
  trackerHint: "Import a CSV export. Aftermath never connects to it.",
  import: "Import",
} as const;

/**
 * Where the board's cards come from: its own, and Jira or Linear through the CSV import (the
 * import dialog; nothing syncs). The sheet closes and the board's Import dialog opens.
 */
export function SourcesPane({ projectId }: { projectId: string }) {
  const sheet = useSettingsSheet();
  const importFrom = (tracker: TrackerSource): void => {
    sheet.close();
    openTicketImport(projectId, tracker);
  };
  return (
    <Section title={SOURCES_COPY.title} data-testid="board-settings-sources">
      <Row
        label={
          <span className="flex items-center gap-2.5">
            <SourceLogo source="aftermath" className="size-6 rounded-md" />
            {SOURCES_COPY.aftermath}
          </span>
        }
        hint={SOURCES_COPY.aftermathHint}
      >
        <span className="rounded-md bg-s3-fill px-2 py-0.5 text-ui-sm text-text-muted">{SOURCES_COPY.alwaysOn}</span>
      </Row>
      {TRACKER_SOURCES.map((t) => (
        <Row
          key={t}
          label={
            <span className="flex items-center gap-2.5">
              <SourceLogo source={t} className="size-6 rounded-md" />
              {BOARD_SOURCE_NAME[t]}
            </span>
          }
          hint={SOURCES_COPY.trackerHint}
        >
          <Button type="button" size="sm" variant="outline" data-testid="board-settings-source-import" data-source={t} onClick={() => importFrom(t)}>
            {SOURCES_COPY.import}
          </Button>
        </Row>
      ))}
    </Section>
  );
}
