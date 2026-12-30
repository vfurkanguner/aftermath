import { type CSSProperties, useEffect } from "react";
import { cn } from "@/lib/utils";
import { startStore } from "@/data/store";
import { OverlayRootProvider, OverlayRootSlot } from "@/components/ui/overlay-root";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAppInfo } from "@/rpc/use-app-info";
import { ConnectionBanner } from "@/shell/connection-banner";
import { DockArea } from "@/dock/dock-area";
import { startShellEvents } from "@/shell/shell-events";
import { AgentCliNews } from "@/shell/agent-cli-news";
import { UpdateToast } from "@/shell/update-toast";
import { CloudWindowHost } from "@/machines/cloud-window";
import { NightWindowHost } from "@/night/night-window";
import { isRemoteWindow } from "@/remote/remote-config";
import { ToastMount } from "@/shell/toast-mount";
import { Sidebar } from "@/shell/sidebar";
import { StatusBar } from "@/shell/status-bar";
import { MotionRoot } from "@/motion/motion-root";
import { preloadSpotlightDialog, SpotlightHost } from "@/spotlight/spotlight-host";
import { preloadRichMarkdown } from "@/markdown/rich-markdown";
import { OnboardingHost } from "@/onboarding/onboarding-host";
import { OutsidePrompt } from "@/outside/outside-prompt";
import { PairingPrompt } from "@/settings/pairing-prompt";
import { ChromeImportHost } from "@/side/browser/chrome-import-host";
import { SettingsDialog } from "@/settings/settings-dialog-host";
import { AppLinkHost } from "@/org/join-link-sheet";
import { BoardSheets } from "@/board/board-sheets-host";
import { OrgSheets } from "@/org/org-sheets-host";
import { AddMacHost } from "@/remote/add-mac-host";
import { RemoteChrome } from "@/remote/link-overlay";
import { HostFolderPickerHost } from "@/remote/host-folder-picker";
import { NewProjectHost } from "@/repos/new-project-host";
import { RemoteChip } from "@/shell/remote-chip";
import { SidePanel } from "@/side/side-panel";
import { SideToggles } from "@/side/side-toggles";
import { installTasksAutoOpen } from "@/side/tasks/tasks-auto-open";
import { installBrowserEvents } from "@/side/browser/browser-store";
import { installSideReveal } from "@/side/side-reveal";
import { SIDE_REVEAL_TARGETS } from "@/side/side-reveal-targets";
import { followPanelEffect } from "@/side/panel-effects";
import { DOCK_INSET_VAR, useSideLayout } from "@/side/side-layout-store";
import { DesignGalleryHost } from "@/design/gallery-host";
import { dismissLaunchScreen } from "@/launch/launch-screen";

/** The overlaid column's inset, read from the root's CSS variable (never React state). */
const DOCK_INSET_STYLE = { paddingRight: `var(${DOCK_INSET_VAR}, 0px)` } as const;

/*
 * Inside the one rounded panel the dock's content is no card of its own (dock.css draws one from
 * these): no inset, no corners, no ring or shadow; the panel's hairline and corners frame it.
 */
const PANEL_STYLE = {
  "--shell-card-gap": "0px",
  "--shell-card-radius": "0px",
  "--shell-card-ring": "transparent",
  "--shell-content-shadow": "none",
} as CSSProperties;

export function App() {
  const app = useAppInfo();
  const { rightMaximised, leftOpen } = useSideLayout();
  useEffect(startStore, []);
  // The desktop launch screen (in index.html) fades out once the server has answered, or failed to:
  // the app behind it then shows its real state (its content, or the connection banner).
  const settled = app.status !== "connecting";
  useEffect(() => {
    if (!settled) return;
    dismissLaunchScreen();
    // Prefetch RichMarkdown and Spotlight during idle time after first paint so opening a chat
    // or pressing ⌘K renders without waiting for a chunk fetch.
    const prefetch = () => {
      preloadRichMarkdown();
      preloadSpotlightDialog();
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(prefetch, { timeout: 1_500 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(prefetch, 250);
    return () => window.clearTimeout(id);
  }, [settled]);
  // Notification clicks (focus-thread) for the app's life.
  useEffect(startShellEvents, []);
  // A thread's first task list opens its Tasks tab in the background, whichever chat is shown.
  useEffect(installTasksAutoOpen, []);
  // The browser pane: the main's state of each chat's browser, and an agent's first use opening its tab.
  useEffect(installBrowserEvents, []);
  // An agent's side-panel tool (browser_open, device_open, ...): its tab shows what it opened, and
  // the column opens on it unless the call says show: false (card AFT-548).
  useEffect(() => installSideReveal(SIDE_REVEAL_TARGETS, followPanelEffect), []);
  // A stray file drop anywhere must never navigate the window to the file.
  useEffect(() => {
    const stop = (e: Event) => e.preventDefault();
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => {
      window.removeEventListener("dragover", stop);
      window.removeEventListener("drop", stop);
    };
  }, []);
  return (
    <MotionRoot>
      <OverlayRootProvider>
      <TooltipProvider delayDuration={150}>
        {/*
          The window frame (UI v3, ChatSlack.dc.html): on the chrome, the 32 px top bar (the traffic
          lights, the toggles and help: SideToggles), then ONE rounded panel (the
          sidebar and the content, a hairline between), then the status bar under the panel.
        */}
        <div data-testid="window-frame" className="relative flex h-full w-full flex-col bg-shell-chrome text-text">
          {/* The top bar drags the window; on a host, its "{n} connected: {names}" chip (remote access). */}
          <div data-testid="title-strip" className="drag-region flex h-(--top-bar-height) shrink-0 items-center justify-end pr-(--title-strip-end)">
            <RemoteChip />
          </div>
          <div className="flex min-h-0 flex-1">
          <div
            data-testid="shell-panel"
            style={PANEL_STYLE}
            className="mx-2 mb-1 flex min-w-0 flex-1 overflow-hidden rounded-panel bg-bg ring-1 ring-sidebar-line"
          >
          <div
            data-testid="sidebar-card"
            className={cn("flex shrink-0 bg-sidebar", leftOpen && "border-r border-sidebar-line")}
          >
            <Sidebar app={app} />
          </div>
          <main className="relative flex min-w-0 flex-1 flex-col">
            {/* A paired host's window: its chip, link overlay and `Access to {project} was removed` (remote access). */}
            <RemoteChrome />
            {/* The one level-one heading: the page names itself for assistive tech (audit G06). */}
            <h1 className="sr-only">Aftermath</h1>
            <div className="relative flex min-h-0 flex-1">
              {/* Maximised, the column covers the main area: the dock stays laid out but hidden and inert. */}
              <div
                data-testid="main-dock"
                inert={rightMaximised}
                // The overlaid column insets the dock: nothing of it sits under the column.
                style={DOCK_INSET_STYLE}
                className={cn("flex min-w-0 flex-1 flex-col", rightMaximised && "invisible")}
              >
                {app.status === "disconnected" ? <ConnectionBanner /> : null}
                <DockArea />
              </div>
              <SidePanel />
            </div>
            <OverlayRootSlot />
          </main>
          </div>
          </div>
          {/* The status bar: on the chrome under the panel, aligned to its edges (--status-bar-height). */}
          <StatusBar />
          <SideToggles />
          <ToastMount />
          <UpdateToast version={app.info?.version} />
          <AgentCliNews />
          <SpotlightHost />
          <PairingPrompt />
          <OutsidePrompt />
          <AddMacHost />
          {/* Aftermath Cloud: follows a purchase, and its one window over whatever asked for it. */}
          <CloudWindowHost />
          {isRemoteWindow() ? null : <NightWindowHost />}
          <ChromeImportHost />
          <SettingsDialog />
          {/* `aftermath://join/<token>`: what joining gives, then Join (UI v3 P8e). */}
          <AppLinkHost />
          <BoardSheets />
          {/* Create an organization and Share a project (the workspace menu, an empty organization, Settings). */}
          <OrgSheets />
          <HostFolderPickerHost />
          <NewProjectHost />
          {/* First launch: the setup steps (or, for an existing user, their one-time offer). */}
          <OnboardingHost />
          {/* Diagnostics runs only: the design-system gallery the UI audit checks in every theme. */}
          <DesignGalleryHost />
        </div>
      </TooltipProvider>
      </OverlayRootProvider>
    </MotionRoot>
  );
}
