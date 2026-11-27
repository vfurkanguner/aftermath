import { useEffect } from "react";
import { startStore } from "@/data/store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAppInfo } from "@/rpc/use-app-info";
import { ConnectionBanner } from "@/shell/connection-banner";
import { EmptyThread } from "@/shell/empty-thread";
import { Sidebar } from "@/shell/sidebar";

export function App() {
  const app = useAppInfo();
  useEffect(startStore, []);
  return (
    <TooltipProvider delayDuration={150}>
      <div className="flex h-full w-full bg-bg text-text">
        <Sidebar app={app} />
        <main className="relative flex min-w-0 flex-1 flex-col">
          <div className="drag-region h-7 shrink-0" />
          {app.status === "disconnected" ? <ConnectionBanner /> : null}
          {/* Task 8 swaps the draft/thread selections for <ChatArea />. */}
          <EmptyThread />
        </main>
      </div>
    </TooltipProvider>
  );
}
