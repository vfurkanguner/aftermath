import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { XIcon } from "lucide-react";
import { type MouseEvent, useEffect, useState } from "react";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";

const DRAFT_TITLE = "New chat";
const MIDDLE_BUTTON = 1;

/** A dock tab: the thread's title (or `New chat`), its status dot and a close button. */
export function ChatTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const workspace = useWorkspace();
  const [active, setActive] = useState(api.isActive);
  useEffect(() => {
    setActive(api.isActive);
    const sub = api.onDidActiveChange((e) => setActive(e.isActive));
    return () => sub.dispose();
  }, [api]);

  const p = decodeDockPanelParams(params);
  const threadId = p?.kind === "thread" ? p.threadId : undefined;
  const thread =
    threadId === undefined
      ? undefined
      : workspace?.projects.flatMap((e) => e.threads).find((t) => t.id === threadId);
  // A thread converted a moment ago may not be in the workspace stream yet.
  const title = thread?.title ?? DRAFT_TITLE;

  const close = (e: MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    api.close();
  };

  return (
    <div
      data-testid="dock-tab"
      data-panel-id={api.id}
      data-thread-id={threadId}
      data-active={active ? "true" : "false"}
      title={title}
      className="group/tab flex h-full max-w-[220px] items-center gap-2 pr-1.5 pl-3 text-[13px]"
      onMouseDown={(e) => {
        // No autoscroll cursor on a middle press.
        if (e.button === MIDDLE_BUTTON) e.preventDefault();
      }}
      onAuxClick={(e) => {
        if (e.button === MIDDLE_BUTTON) close(e);
      }}
    >
      {thread !== undefined && thread.status !== "idle" ? (
        <span
          data-testid="dock-tab-status"
          data-status={thread.status}
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            thread.status === "running" ? "bg-ok" : "bg-accent",
          )}
        />
      ) : null}
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <button
        type="button"
        data-testid="dock-tab-close"
        aria-label="Close tab"
        className="flex size-5 shrink-0 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text"
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={close}
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
}
