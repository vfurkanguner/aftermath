import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { useThreadMeta } from "@/data/store";
import { StatusGlyph } from "@/components/run-lamp";
import { DockTab } from "./dock-tab";

const DRAFT_TITLE = "New chat";

/** A chat's dock tab: the thread's title (or `New chat`) after its status glyph; no kind icon (UI v2). */
export function ChatTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const p = decodeDockPanelParams(params);
  const threadId = p?.kind === "thread" ? p.threadId : undefined;
  const thread = useThreadMeta(threadId ?? null);
  // A thread converted a moment ago may not be in the workspace stream yet.
  const title = thread?.title ?? DRAFT_TITLE;

  if (p?.kind === "terminal" || p?.kind === "usage" || p?.kind === "scheduled" || p?.kind === "from-terminal" || p?.kind === "docs" || p?.kind === "prs" || p?.kind === "skills" || p?.kind === "plugins" || p?.kind === "board" || p?.kind === "scm") return null;

  return (
    <DockTab
      api={api}
      icon="chat"
      title={title}
      attrs={{ "data-thread-id": threadId }}
      leading={
        thread !== undefined && thread.status !== "idle" ? (
          <StatusGlyph
            data-testid="dock-tab-status"
            data-status={thread.status}
            state={thread.status === "running" ? "running" : "needs-you"}
          />
        ) : null
      }
    />
  );
}
