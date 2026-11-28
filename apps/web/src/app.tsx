import { useEffect } from "react";
import { startStore } from "@/data/store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAppInfo } from "@/rpc/use-app-info";
import { ConnectionBanner } from "@/shell/connection-banner";
import { DockArea } from "@/dock/dock-area";
import { startShellEvents } from "@/shell/shell-events";
import { ToastMount } from "@/shell/toast-mount";
import { Sidebar } from "@/shell/sidebar";
import { MotionRoot } from "@/motion/motion-root";
import { SpotlightHost } from "@/spotlight/spotlight-host";

export function App() {
  const app = useAppInfo();
  useEffect(startStore, []);
  // Notification clicks (focus-thread) for the app's life.
  useEffect(startShellEvents, []);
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
      <TooltipProvider delayDuration={150}>
        <div className="flex h-full w-full bg-bg text-text">
          <Sidebar app={app} />
          <main className="relative flex min-w-0 flex-1 flex-col">
            <div className="drag-region h-7 shrink-0" />
            {app.status === "disconnected" ? <ConnectionBanner /> : null}
            <DockArea />
          </main>
          <ToastMount />
          <SpotlightHost />
        </div>
      </TooltipProvider>
    </MotionRoot>
  );
}
