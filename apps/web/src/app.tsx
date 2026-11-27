import { useEffect } from "react";
import { ChatArea } from "@/chat/chat-area";
import { startStore, useSelection } from "@/data/store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAppInfo } from "@/rpc/use-app-info";
import { ConnectionBanner } from "@/shell/connection-banner";
import { EmptyThread } from "@/shell/empty-thread";
import { Sidebar } from "@/shell/sidebar";

export function App() {
  const app = useAppInfo();
  const selection = useSelection();
  useEffect(startStore, []);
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
    <TooltipProvider delayDuration={150}>
      <div className="flex h-full w-full bg-bg text-text">
        <Sidebar app={app} />
        <main className="relative flex min-w-0 flex-1 flex-col">
          <div className="drag-region h-7 shrink-0" />
          {app.status === "disconnected" ? <ConnectionBanner /> : null}
          {selection.kind === "none" ? (
            <EmptyThread />
          ) : (
            <ChatArea
              key={selection.kind === "draft" ? `draft:${selection.projectId}` : selection.threadId}
              selection={selection}
            />
          )}
        </main>
      </div>
    </TooltipProvider>
  );
}
