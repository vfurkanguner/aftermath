import {
  type BuiltInContextMenuItem,
  type DockviewApi,
  DockviewReact,
  type DockviewReadyEvent,
  type GetTabContextMenuItemsParams,
} from "dockview-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkspace } from "@/data/store";
import { EmptyThread } from "@/shell/empty-thread";
import { ChatPanel } from "./chat-panel";
import { ChatTab } from "./chat-tab";
import {
  PANEL_COMPONENT,
  TAB_COMPONENT,
  activeProjectId,
  closeActivePanel,
  openDraft,
  setDockApi,
} from "./dock-store";
import { GroupActions } from "./group-actions";
import { type RestoreOutcome, layoutBody, restoreLayout, startAutosave } from "./layout-persistence";
import { type ShortcutId, installShortcuts } from "./shortcuts";
import { DOCK_THEME } from "./theme";

const COMPONENTS = { [PANEL_COMPONENT]: ChatPanel };
const TAB_COMPONENTS = { [TAB_COMPONENT]: ChatTab };
const TAB_MENU = (_params: GetTabContextMenuItemsParams): BuiltInContextMenuItem[] => [
  "close",
  "closeOthers",
  "closeAll",
];

/** The main area: every open chat, as dockview tabs in groups. */
export function DockArea() {
  const workspace = useWorkspace();
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const [api, setApi] = useState<DockviewApi | null>(null);
  /** One restore per dockview instance, even when an effect runs twice. */
  const restoreRef = useRef<{ api: DockviewApi; outcome: Promise<RestoreOutcome> } | null>(null);
  const hasWorkspace = workspace !== null;

  const onReady = useCallback((event: DockviewReadyEvent) => {
    setDockApi(event.api);
    setApi(event.api);
  }, []);

  useEffect(() => {
    if (api === null) return;
    setDockApi(api);
    return () => setDockApi(null);
  }, [api]);

  // Restore once the first workspace has arrived, then (and only then) start saving.
  useEffect(() => {
    const ws = workspaceRef.current;
    if (api === null || ws === null) return;
    if (restoreRef.current?.api !== api) {
      restoreRef.current = { api, outcome: restoreLayout(api, ws) };
    }
    let cancelled = false;
    let stopAutosave: (() => void) | null = null;
    void restoreRef.current.outcome.then((outcome) => {
      if (cancelled) return;
      console.info("[aftermath] layout restore:", outcome);
      const restoredBody = outcome === "restored" || outcome === "empty" ? layoutBody(api) : null;
      stopAutosave = startAutosave(api, restoredBody);
    });
    return () => {
      cancelled = true;
      stopAutosave?.();
    };
  }, [api, hasWorkspace]);

  useEffect(
    () =>
      installShortcuts((id: ShortcutId) => {
        if (id === "close-tab") {
          closeActivePanel();
          return;
        }
        const projectId = activeProjectId() ?? workspaceRef.current?.projects[0]?.project.id;
        if (projectId === undefined) return;
        if (id === "split-right") openDraft(projectId, { split: "right", focusComposer: true });
        else if (id === "split-down") openDraft(projectId, { split: "below", focusComposer: true });
        else openDraft(projectId, { focusComposer: true });
      }),
    [],
  );

  return (
    <div data-testid="dock" className="min-h-0 flex-1">
      <DockviewReact
        theme={DOCK_THEME}
        disableFloatingGroups
        keyboardNavigation={false}
        noPanelsOverlay="watermark"
        closeEmptyGroups
        defaultRenderer="onlyWhenVisible"
        getTabContextMenuItems={TAB_MENU}
        components={COMPONENTS}
        tabComponents={TAB_COMPONENTS}
        defaultTabComponent={ChatTab}
        watermarkComponent={EmptyThread}
        rightHeaderActionsComponent={GroupActions}
        onReady={onReady}
      />
    </div>
  );
}
