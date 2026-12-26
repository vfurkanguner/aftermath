import { type DockPanelParams, isGeneralProject } from "@aftermath/contracts";
import { type DockviewApi, DockviewReact, type DockviewReadyEvent, type IDockviewPanelProps } from "dockview-react";
import { type FunctionComponent, useCallback, useEffect, useRef, useState } from "react";
import { agentName } from "@/board/card-footer-view";
import { CrashGuard } from "@/components/tab-crash";
import { BoardPanel } from "@/board/board-panel";
import { ScmPanel } from "@/scm/scm-panel";
import { ScmTab } from "@/scm/scm-tab";
import { setBoardHost } from "@/data/board-host";
import { getWorkspace, useHasWorkspace } from "@/data/store";
import { EmptyThread } from "@/shell/empty-thread";
import { installDictationHotkey } from "@/voice/dictation-hotkey";
import { VoiceCommandBar } from "@/voice/voice-command-bar";
import { setDockRunner } from "@/voice/voice-targets";
import { ChatPanel } from "./chat-panel";
import { BoardTab } from "./board-tab";
import { ChatTab } from "./chat-tab";
import {
  ACCOUNT_TERMINAL_COMPONENT,
  BOARD_COMPONENT,
  SCM_COMPONENT,
  PANEL_COMPONENT,
  SETTINGS_COMPONENT,
  TAB_COMPONENT,
  TERMINAL_COMPONENT,
  USAGE_COMPONENT,
  SCHEDULED_COMPONENT,
  FROM_TERMINAL_COMPONENT,
  DOCS_COMPONENT,
  PULL_REQUESTS_COMPONENT,
  SKILLS_COMPONENT,
  PLUGINS_COMPONENT,
  ARTIFACTS_COMPONENT,
  activeProjectId,
  boardShortcut,
  closeActivePanel,
  openDraft,
  openSettings,
  openThreadBesideBoard,
  openUsage,
  setDockApi,
  terminalShortcut,
} from "./dock-store";
import { GroupActions, GroupNewChat } from "./group-actions";
import { type RestoreResult, dropOwnerOnlyPanels, restoreLayoutAndSweep, startAutosave } from "./layout-persistence";
import { isRemoteWindow, useHostOwner } from "@/remote/remote-config";
import { withLinkBar } from "@/remote/link-bar";
import { type DockShortcutId, installShortcuts } from "./shortcuts";
import { installRowHints, runAppShortcut } from "@/shell/shortcut-actions";
import { toggleLeft, toggleRightWithFocus } from "@/side/side-layout-store";
import { sideColumnShortcut } from "@/side/side-keys";
import { modalDialogOpen } from "@/lib/modal-open";
import { installTabActions, moveActiveTab, reopenClosedTab } from "./tab-actions";
import { installLayoutScrollGuard } from "./layout-scroll-guard";
import { lazyComponent } from "@/lib/lazy-component";
import { RenameTabDialogHost } from "./tab-menu";
import { TerminalTab } from "./terminal-tab";
import { setDockReady } from "./dock-ready";
import { DOCK_THEME } from "./theme";
import { UsageTab } from "./usage-tab";
import { ArtifactsGalleryTab, DocsTab, FromTerminalTab, PluginsTab, PullRequestsTab, ScheduledTab, SkillsTab } from "./global-list-tabs";
import { startPresence } from "@/shell/presence";
import { AccountTerminalTab } from "./account-terminal-tab";
import { SettingsTab } from "./settings-tab";

/** Secondary dock panels load on first open so boot only parses Chat and shell chrome. */
const TerminalPanel = lazyComponent(() => import("./terminal-panel").then((m) => m.TerminalPanel));
const UsagePanel = lazyComponent(() => import("@/usage/usage-panel").then((m) => m.UsagePanel));
const ScheduledPanel = lazyComponent(() => import("@/shell/scheduled-tasks").then((m) => m.ScheduledPanel));
const FromTerminalPanel = lazyComponent(() => import("@/shell/from-terminal").then((m) => m.FromTerminalPanel));
const DocsPanel = lazyComponent(() => import("@/docs/docs-panel").then((m) => m.DocsPanel));
const PullRequestsPanel = lazyComponent(() => import("@/shell/pull-requests").then((m) => m.PullRequestsPanel));
const SkillsPanel = lazyComponent(() => import("@/skills/skills-panel").then((m) => m.SkillsPanel));
const PluginsPanel = lazyComponent(() => import("@/skills/plugins-panel").then((m) => m.PluginsPanel));
const ArtifactsGallery = lazyComponent(() => import("@/artifacts/artifacts-gallery").then((m) => m.ArtifactsGallery));
const AccountTerminalPanel = lazyComponent(() => import("./account-terminal-panel").then((m) => m.AccountTerminalPanel));

/** A retired panel kind: renders nothing until the restore drops it. */
const RetiredPanel = (): null => null;

/** What is safe when a thread's tab breaks: its agent runs in the server, not in the tab. */
const threadCrashNote = (threadId: string | undefined): string => {
  const thread = threadId === undefined ? undefined : getWorkspace()?.projects.flatMap((p) => p.threads).find((t) => t.id === threadId);
  if (thread === undefined) return "Nothing you saved is lost.";
  return thread.status === "running" ? `The thread itself is safe, and ${agentName(thread.agent)} is still running.` : "The thread itself is safe.";
};

/** A panel behind its own crash guard. Its scope names the kind, never what it shows. */
const guarded = (scope: string, Panel: FunctionComponent<IDockviewPanelProps<DockPanelParams>>) =>
  function GuardedPanel(props: IDockviewPanelProps<DockPanelParams>) {
    return (
      <CrashGuard scope={scope} note={() => threadCrashNote((props.params as { readonly threadId?: string }).threadId)}>
        <Panel {...props} />
      </CrashGuard>
    );
  };

const PANELS = {
  [PANEL_COMPONENT]: ChatPanel,
  [TERMINAL_COMPONENT]: TerminalPanel,
  [USAGE_COMPONENT]: UsagePanel,
  [SCHEDULED_COMPONENT]: ScheduledPanel,
  [FROM_TERMINAL_COMPONENT]: FromTerminalPanel,
  [DOCS_COMPONENT]: DocsPanel,
  [PULL_REQUESTS_COMPONENT]: PullRequestsPanel,
  [SKILLS_COMPONENT]: SkillsPanel,
  [PLUGINS_COMPONENT]: PluginsPanel,
  [ARTIFACTS_COMPONENT]: ArtifactsGallery,
  [BOARD_COMPONENT]: BoardPanel,
  [SCM_COMPONENT]: ScmPanel,
  // Settings is a modal now: an older layout's Settings panel restores empty and is dropped.
  [SETTINGS_COMPONENT]: RetiredPanel,
  [ACCOUNT_TERMINAL_COMPONENT]: AccountTerminalPanel,
};
const GUARDED = Object.fromEntries(Object.entries(PANELS).map(([kind, Panel]) => [kind, guarded(kind, Panel)]));
/** A host's window says in each pane, under the tabs, that the link to the host is down. */
const COMPONENTS = isRemoteWindow() ? withLinkBar(GUARDED) : GUARDED;
const TAB_COMPONENTS = {
  [TAB_COMPONENT]: ChatTab,
  [TERMINAL_COMPONENT]: TerminalTab,
  [USAGE_COMPONENT]: UsageTab,
  [SCHEDULED_COMPONENT]: ScheduledTab,
  [FROM_TERMINAL_COMPONENT]: FromTerminalTab,
  [DOCS_COMPONENT]: DocsTab,
  [PULL_REQUESTS_COMPONENT]: PullRequestsTab,
  [SKILLS_COMPONENT]: SkillsTab,
  [PLUGINS_COMPONENT]: PluginsTab,
  [ARTIFACTS_COMPONENT]: ArtifactsGalleryTab,
  [BOARD_COMPONENT]: BoardTab,
  [SCM_COMPONENT]: ScmTab,
  [SETTINGS_COMPONENT]: SettingsTab,
  [ACCOUNT_TERMINAL_COMPONENT]: AccountTerminalTab,
};

/** The main area: every open chat, as dockview tabs in groups. */
export function DockArea() {
  const hasWorkspace = useHasWorkspace();
  const [api, setApi] = useState<DockviewApi | null>(null);
  /** One restore per dockview instance, even when an effect runs twice. */
  const restoreRef = useRef<{ api: DockviewApi; result: Promise<RestoreResult | null> } | null>(
    null,
  );

  const onReady = useCallback((event: DockviewReadyEvent) => {
    setDockApi(event.api);
    setApi(event.api);
  }, []);

  useEffect(() => {
    if (api === null) return;
    setDockApi(api);
    return () => {
      setDockReady(false);
      setDockApi(null);
    };
  }, [api]);

  // A paired non-owner's window never shows the owner-only Scheduled and From terminal panels,
  // whether the restore brought them before or after the host said who this caller is.
  const hostOwner = useHostOwner();
  const hostOwnerRef = useRef(hostOwner);
  hostOwnerRef.current = hostOwner;
  useEffect(() => {
    if (api !== null && hostOwner === false) dropOwnerOnlyPanels(api);
  }, [api, hostOwner]);

  // Restore once the first workspace has arrived, then (and only then) start saving.
  useEffect(() => {
    const ws = getWorkspace();
    if (api === null || ws === null) return;
    if (restoreRef.current?.api !== api) {
      // A restore that throws still leads to autosave, with the dock counted as unsaved.
      const result = restoreLayoutAndSweep(api, ws).catch((e: unknown) => {
        console.warn("[aftermath] layout restore failed:", e instanceof Error ? e.name : "unknown");
        return null;
      });
      restoreRef.current = { api, result };
    }
    let cancelled = false;
    let stopAutosave: (() => void) | null = null;
    void restoreRef.current.result.then((result) => {
      if (cancelled) return;
      if (hostOwnerRef.current === false) dropOwnerOnlyPanels(api);
      if (result !== null) console.info("[aftermath] layout restore:", result.outcome);
      stopAutosave = startAutosave(api, result?.persistedBody ?? null);
      setDockReady(true);
    });
    return () => {
      cancelled = true;
      stopAutosave?.();
    };
  }, [api, hasWorkspace]);

  // UI 6: the tab menu's closed-tab memory and pinned-first order.
  useEffect(() => (api === null ? undefined : installTabActions(api)), [api]);

  // Preserve chat scroll positions when dockview reparents visible panes on split/move/close.
  useEffect(() => (api === null ? undefined : installLayoutScrollGuard(api)), [api]);

  // The app menu's File › Reopen Closed Tab (the desktop shell only).
  useEffect(
    () =>
      window.aftermathShell?.onMenuCommand?.((command) => {
        if (command === "reopen-closed-tab" && !modalDialogOpen()) reopenClosedTab();
      }),
    [],
  );

  // Presence: the thread panels the owner can see, reported on change only.
  useEffect(() => (api === null ? undefined : startPresence(api)), [api]);

  // The board opens a card's chat beside itself through this seam.
  useEffect(() => {
    setBoardHost({ openThreadBesideBoard });
    return () => setBoardHost(null);
  }, []);

  // The voice keys (Settings › Dictation): hold to talk into the active chat's composer, or to say a command.
  useEffect(() => installDictationHotkey(), []);

  // ⌘ held: the sidebar's rows show their number.
  useEffect(() => installRowHints(), []);

  useEffect(() => {
    const run = (id: DockShortcutId): boolean => {
      const ran = runAppShortcut(id);
      if (ran !== null) return ran;
      runDock(id);
      return true;
    };
    const runDock = (id: DockShortcutId): void => {
      // ⌘⌥S / ⌘⌥J under a modal dialog would move layout and focus behind it (final review
      // M7): they do nothing until it closes, as ⌘K does.
      if ((id === "toggle-sidebar" || id === "toggle-side-panel") && modalDialogOpen()) return;
      if (id === "toggle-sidebar") {
        toggleLeft();
        return;
      }
      if (id === "toggle-side-panel") {
        toggleRightWithFocus();
        return;
      }
      // ⌘T / ⌘W act on the column while focus is inside it, on the dock everywhere else.
      if ((id === "new-tab" || id === "close-tab") && sideColumnShortcut(id)) return;
      if (id === "close-tab") {
        closeActivePanel();
        return;
      }
      if (id === "reopen-tab" || id === "move-tab-left" || id === "move-tab-right") {
        // Behind a modal they would change the layout the owner cannot see (as ⌘⌥S does).
        if (modalDialogOpen()) return;
        if (id === "reopen-tab") reopenClosedTab();
        else moveActiveTab(id === "move-tab-left" ? -1 : 1);
        return;
      }
      if (id === "usage") {
        openUsage();
        return;
      }
      if (id === "settings") {
        openSettings();
        return;
      }
      const firstRealProject = getWorkspace()?.projects.find((e) => !isGeneralProject(e.project))?.project.id;
      if (id === "board") {
        // The active panel's project, else the first project; nothing without a project.
        boardShortcut(firstRealProject);
        return;
      }
      if (id === "terminal") {
        // On an empty dock: the first project's terminal, or nothing without a project.
        terminalShortcut(firstRealProject);
        return;
      }
      const activeId = activeProjectId();
      const activeIsGeneral =
        activeId !== null && isGeneralProject(getWorkspace()?.projects.find((e) => e.project.id === activeId)?.project);
      // If active panel is a general chat (or no projects exist), open a project-free daily chat directly.
      const projectId = activeIsGeneral ? null : (activeId ?? firstRealProject ?? null);
      if (id === "split-right") openDraft(projectId, { split: "right", focusComposer: true });
      else if (id === "split-down") openDraft(projectId, { split: "below", focusComposer: true });
      else openDraft(projectId, { focusComposer: true });
    };
    // Voice commands ("new chat", "open the board") run these exactly as their keys do.
    setDockRunner(run);
    const dispose = installShortcuts(run);
    return () => {
      dispose();
      setDockRunner(null);
    };
  }, []);

  return (
    <>
      {/* The content panel (dock.css `.dock-panel`): the strip and the groups on one surface. */}
      <div data-testid="dock" className="dock-panel min-h-0 flex-1">
        <DockviewReact
          theme={DOCK_THEME}
          disableFloatingGroups
          keyboardNavigation={false}
          noPanelsOverlay="watermark"
          closeEmptyGroups
          defaultRenderer="onlyWhenVisible"
          components={COMPONENTS}
          tabComponents={TAB_COMPONENTS}
          defaultTabComponent={ChatTab}
          watermarkComponent={EmptyThread}
          leftHeaderActionsComponent={GroupNewChat}
          rightHeaderActionsComponent={GroupActions}
          onReady={onReady}
        />
      </div>
      {/* Outside the panel's stacking context: the voice toasts float over the whole window. */}
      <VoiceCommandBar />
      <RenameTabDialogHost />
    </>
  );
}
