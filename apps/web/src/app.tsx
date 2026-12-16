import { useEffect } from "react";
import { cn } from "@/lib/utils";
import { startStore } from "@/data/store";
import { OverlayRootProvider, OverlayRootSlot } from "@/components/ui/overlay-root";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAppInfo } from "@/rpc/use-app-info";
import { ConnectionBanner } from "@/shell/connection-banner";
import { DockArea } from "@/dock/dock-area";
import { startShellEvents } from "@/shell/shell-events";
import { ToastMount } from "@/shell/toast-mount";
import { Rail } from "@/shell/rail";
import { Sidebar } from "@/shell/sidebar";
import { StatusBar } from "@/shell/status-bar";
import { MotionRoot } from "@/motion/motion-root";
import { SpotlightHost } from "@/spotlight/spotlight-host";
import { OnboardingHost } from "@/onboarding/onboarding";
import { PairingPrompt } from "@/settings/pairing-prompt";
import { ChromeImportHost } from "@/side/browser/chrome-import-dialogs";
import { SettingsDialog } from "@/settings/settings-dialog";
import { RemoteChrome } from "@/remote/link-overlay";
import { RemoteChip } from "@/shell/remote-chip";
import { SidePanel } from "@/side/side-panel";
import { SideToggles } from "@/side/side-toggles";
import { installTasksAutoOpen } from "@/side/tasks/tasks-auto-open";
import { installBrowserEvents } from "@/side/browser/browser-store";
import { installSideReveal } from "@/side/side-reveal";
import { SIDE_REVEAL_TARGETS } from "@/side/side-reveal-targets";
import { DOCK_INSET_VAR, useSideLayout } from "@/side/side-layout-store";
import { DesignGalleryHost } from "@/design/gallery-host";
import { dismissLaunchScreen } from "@/launch/launch-screen";

/** The overlaid column's inset, read from the root's CSS variable (never React state). */
const DOCK_INSET_STYLE = { paddingRight: `var(${DOCK_INSET_VAR}, 0px)` } as const;

/** The title strip with the sidebar hidden: down to the sidebar card's top row's foot. */
const TITLE_STRIP_HIDDEN_STYLE = { height: "calc(var(--shell-card-gap) + var(--sidebar-top-row))" } as const;

export function App() {
  const app = useAppInfo();
  const { rightMaximised, leftOpen } = useSideLayout();
  useEffect(startStore, []);
  // The desktop launch screen (in index.html) fades out once the server has answered, or failed to:
  // the app behind it then shows its real state (its content, or the connection banner).
  const settled = app.status !== "connecting";
  useEffect(() => {
    if (settled) dismissLaunchScreen();
  }, [settled]);
  // Notification clicks (focus-thread) for the app's life.
  useEffect(startShellEvents, []);
  // A thread's first task list opens its Tasks tab in the background, whichever chat is shown.
  useEffect(installTasksAutoOpen, []);
  // The browser pane: the main's state of each chat's browser, and an agent's first use opening its tab.
  useEffect(installBrowserEvents, []);
  // An agent's side-panel tool (browser_open, device_open, ...): its tab shows what it opened, and
  // the column opens on it unless the call says show: false (card AFT-548).
  useEffect(() => installSideReveal(SIDE_REVEAL_TARGETS), []);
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
          The window frame (README "The window layout"): the chrome holds two cards, the sidebar
          (rail and panel in one) and the content surface; the status bar runs full width under both.
        */}
        <div data-testid="window-frame" className="relative flex h-full w-full flex-col bg-shell-chrome text-text">
          <div className="flex min-h-0 flex-1">
          <div
            data-testid="sidebar-card"
            className="my-(--shell-card-gap) ml-(--shell-card-gap) flex shrink-0 overflow-hidden rounded-shell-card bg-sidebar shadow-shell-sidebar"
          >
            <Rail />
            <Sidebar app={app} />
          </div>
          {/* The content: the title strip and the dock's tabs on the chrome, the panels in the content card (dock.css). */}
          <main className="relative flex min-w-0 flex-1 flex-col">
            {/*
              The title bar; on a host, its "{n} connected: {names}" chip (remote access). With the
              sidebar hidden it is as tall as the sidebar card's top row, down to its foot: the
              traffic lights and the sidebar toggle stand in it, above the dock's tabs.
            */}
            <div
              data-testid="title-strip"
              style={leftOpen ? undefined : TITLE_STRIP_HIDDEN_STYLE}
              className="drag-region flex h-7 shrink-0 items-start justify-end pr-3 transition-[height] duration-(--motion-base) ease-(--motion-easing)"
            >
              <div className="flex h-7 items-center">
                <RemoteChip />
              </div>
            </div>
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
          {/* The status bar: full width on the chrome under both cards (its 30 px is --status-bar-height). */}
          <StatusBar />
          <SideToggles />
          <ToastMount />
          <SpotlightHost />
          <PairingPrompt />
          <ChromeImportHost />
          <SettingsDialog />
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
