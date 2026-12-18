import { MAX_RUNNING_MAX, MAX_RUNNING_MIN } from "@aftermath/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { setMaxRunning } from "@/data/board";
import { useProject } from "@/data/store";
import { cn } from "@/lib/utils";
import { BoardMark } from "../board-mark";
import { ConfirmDialog } from "../confirm-dialog";
import { EnvironmentSettings } from "../environment-settings";
import { type OpenSignal, useOpenSignal } from "../open-signal";
import { ShareBoardButton } from "../share/share-board-button";
import { AdvancedPane } from "./advanced";
import { AutomationsPane } from "./automations";
import { AllowedFolders, OrphanWorktrees } from "./folder-dialogs";
import { GeneralPane, SourcesPane } from "./general";
import { SettingsSheetContext, type SettingsSheetApi } from "./rows";
import { WorkflowPane } from "./workflow";

/*
 * The board settings sheet (UI v3 BoardSettingsSheetSlack): a left nav (General, Workflow,
 * Automations, Sources, Advanced) and the chosen pane. Every pane stays mounted while the sheet is
 * open, so an edit is never lost by moving between them; each group saves on its own. Automations
 * holds the board's rules (P7f), each saved as it changes.
 *
 * It opens from the toolbar's gear (General) and from the board's `…` menu, whose items still go
 * straight to their group (Test settings…, Pipeline…, Merge settings…). Share, Environment,
 * Allowed folders and Worktrees stay small dialogs of their own, opened from the menu or over
 * the sheet from their rows.
 */

/** What the toolbar asks to open (`signals`): the sheet at a group, or one of the small dialogs. */
export type BoardDialog = "settings" | "share" | "tests" | "agents" | "environment" | "pipeline" | "merge" | "cardKey" | "folders" | "orphans";
export type BoardDialogSignals = Readonly<Partial<Record<BoardDialog, number>>>;

type Pane = "general" | "workflow" | "automations" | "sources" | "advanced";
const PANES: ReadonlyArray<{ readonly id: Pane; readonly label: string; readonly icon: IconName }> = [
  { id: "general", label: "General", icon: "settings" },
  { id: "workflow", label: "Workflow", icon: "board" },
  { id: "automations", label: "Automations", icon: "auto" },
  { id: "sources", label: "Sources", icon: "external" },
  { id: "advanced", label: "Advanced", icon: "tool" },
];

/** Where each sheet signal opens: its pane, and the group scrolled into view. */
const TARGET: Readonly<Partial<Record<BoardDialog, { readonly pane: Pane; readonly group: string | null }>>> = {
  settings: { pane: "general", group: null },
  pipeline: { pane: "workflow", group: "pipeline" },
  merge: { pane: "advanced", group: "merge" },
  tests: { pane: "advanced", group: "tests" },
  agents: { pane: "advanced", group: "agents" },
  cardKey: { pane: "advanced", group: "cardKey" },
};

/** Agents allowed at once across every project. Lowering it never stops anything. */
export const changeMaxRunning = (projectId: string, next: number): Promise<unknown> | null =>
  next < MAX_RUNNING_MIN || next > MAX_RUNNING_MAX ? null : setMaxRunning(projectId, next);
export { MAX_RUNNING_MAX, MAX_RUNNING_MIN };

type SubDialog = "share" | "environment" | "folders" | "orphans";

/** The sheet and the small dialogs, mounted in the toolbar without buttons of their own. */
export function BoardSettingsDialogs({ projectId, signals }: { projectId: string; signals: BoardDialogSignals }) {
  const [sheet, setSheet] = useState<{ readonly open: boolean; readonly pane: Pane; readonly group: string | null }>({
    open: false,
    pane: "general",
    group: null,
  });
  // The sheet's own rows open the small dialogs too: their signal is the menu's plus these.
  const [sub, setSub] = useState<Readonly<Record<SubDialog, number>>>({ share: 0, environment: 0, folders: 0, orphans: 0 });
  const openSub = useCallback((key: SubDialog) => setSub((s) => ({ ...s, [key]: s[key] + 1 })), []);

  const opener = (key: BoardDialog) => () => {
    const target = TARGET[key];
    if (target !== undefined) setSheet({ open: true, pane: target.pane, group: target.group });
  };
  useOpenSignal(signals.settings ?? 0, opener("settings"));
  useOpenSignal(signals.pipeline ?? 0, opener("pipeline"));
  useOpenSignal(signals.merge ?? 0, opener("merge"));
  useOpenSignal(signals.tests ?? 0, opener("tests"));
  useOpenSignal(signals.agents ?? 0, opener("agents"));
  useOpenSignal(signals.cardKey ?? 0, opener("cardKey"));

  const signal = (key: SubDialog): OpenSignal => (signals[key] ?? 0) + sub[key];
  return (
    <>
      <BoardSettingsSheet
        projectId={projectId}
        open={sheet.open}
        pane={sheet.pane}
        group={sheet.group}
        onPane={(pane) => setSheet((s) => ({ ...s, pane, group: null }))}
        onClose={() => setSheet((s) => ({ ...s, open: false }))}
        openSub={openSub}
      />
      <ShareBoardButton projectId={projectId} signal={signal("share")} />
      <EnvironmentSettings projectId={projectId} signal={signal("environment")} />
      <AllowedFolders projectId={projectId} signal={signal("folders")} />
      <OrphanWorktrees projectId={projectId} signal={signal("orphans")} />
    </>
  );
}

function BoardSettingsSheet({
  projectId,
  open,
  pane,
  group,
  onPane,
  onClose,
  openSub,
}: {
  projectId: string;
  open: boolean;
  pane: Pane;
  group: string | null;
  onPane: (pane: Pane) => void;
  onClose: () => void;
  openSub: (key: SubDialog) => void;
}) {
  const project = useProject(projectId);
  const dirty = useRef(new Set<string>());
  const close = useRef(onClose);
  close.current = onClose;
  const api = useMemo<SettingsSheetApi>(
    () => ({
      projectId,
      setDirty: (g, is) => {
        if (is) dirty.current.add(g);
        else dirty.current.delete(g);
      },
      saved: (g) => {
        dirty.current.delete(g);
        if (dirty.current.size === 0) close.current();
      },
      close: () => close.current(),
    }),
    [projectId],
  );

  // Opened at a group (from the `…` menu): scroll it into view once the pane shows.
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open || group === null) return;
    const id = requestAnimationFrame(() => body.current?.querySelector(`[data-settings-group="${group}"]`)?.scrollIntoView({ block: "start" }));
    return () => cancelAnimationFrame(id);
  }, [open, pane, group]);

  // Closing with unsaved edits (Esc, the overlay, the X) asks first: nothing is lost silently.
  const [confirmClose, setConfirmClose] = useState(false);
  const requestClose = () => (dirty.current.size > 0 ? setConfirmClose(true) : onClose());

  const title = PANES.find((p) => p.id === pane)?.label ?? "";
  return (
    <>
    <ConfirmDialog
      open={confirmClose}
      title="Discard unsaved changes?"
      description="Your edits in these settings are not saved."
      confirmLabel="Discard"
      danger
      testId="board-settings-discard"
      onConfirm={() => {
        dirty.current.clear();
        setConfirmClose(false);
        onClose();
      }}
      onCancel={() => setConfirmClose(false)}
    />
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : requestClose())}>
      <DialogContent
        data-testid="board-settings-sheet"
        data-pane={pane}
        aria-describedby={undefined}
        className="flex h-190 max-h-11/12 w-full max-w-5xl flex-col gap-0 overflow-hidden bg-bg p-0 sm:max-w-5xl"
      >
        <header className="flex h-14 shrink-0 items-center border-b border-sidebar-line px-6">
          <DialogTitle className="text-ui-md font-semibold text-text">{title}</DialogTitle>
        </header>
        <div className="flex min-h-0 flex-1">
          <nav aria-label="Board settings" className="flex w-55 shrink-0 flex-col gap-1 border-r border-sidebar-line bg-s3-side p-2.5">
            <div className="mb-2 flex items-center gap-2.5 px-2 py-2">
              <BoardMark icon={project?.icon} className="size-8 rounded-lg" testId="board-settings-mark" />
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-ui-base font-semibold text-text">{project?.name ?? ""}</span>
                <span className="text-ui-sm text-text-muted">Board</span>
              </span>
            </div>
            {PANES.map((p) => (
              <button
                key={p.id}
                type="button"
                data-testid={`board-settings-nav-${p.id}`}
                aria-current={p.id === pane ? "page" : undefined}
                onClick={() => onPane(p.id)}
                className={cn(
                  "flex h-8 items-center gap-2.5 rounded-md px-2.5 text-left text-ui-base outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50",
                  p.id === pane ? "bg-s3-fill-2 text-text" : "text-text-muted hover:bg-s3-fill hover:text-text",
                )}
              >
                <Icon name={p.icon} size="sm" aria-hidden="true" />
                {p.label}
              </button>
            ))}
          </nav>
          <SettingsSheetContext.Provider value={api}>
            <div ref={body} className="min-w-0 flex-1 overflow-y-auto px-8 py-6">
              <div hidden={pane !== "general"}>
                <GeneralPane projectId={projectId} openShare={() => openSub("share")} />
              </div>
              <div hidden={pane !== "workflow"} className="min-h-full">
                <WorkflowPane projectId={projectId} />
              </div>
              <div hidden={pane !== "automations"} className="min-h-full">
                <AutomationsPane projectId={projectId} openWorkflow={() => onPane("workflow")} />
              </div>
              <div hidden={pane !== "sources"}>
                <SourcesPane projectId={projectId} />
              </div>
              <div hidden={pane !== "advanced"}>
                <AdvancedPane projectId={projectId} openDialog={openSub} />
              </div>
            </div>
          </SettingsSheetContext.Provider>
        </div>
      </DialogContent>
    </Dialog>
    </>
  );
}
