import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useMemo, useRef } from "react";
import { ChatArea } from "@/chat/chat-area";
import { convertDraft, focusComposerIn, takeFocusRequest } from "./dock-store";

/** One dock panel: one `ChatArea`, identified by its panel params. */
export function ChatPanel(props: IDockviewPanelProps<DockPanelParams>) {
  const panelId = props.api.id;
  const params = useMemo(() => decodeDockPanelParams(props.params), [props.params]);
  const rootRef = useRef<HTMLDivElement>(null);

  // Focus is asked for before the panel exists; take it once the composer is in the DOM.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const root = rootRef.current;
      if (root !== null && takeFocusRequest(panelId)) focusComposerIn(root);
    });
    return () => cancelAnimationFrame(frame);
  }, [panelId]);

  if (params === null) return null;
  const threadId = params.kind === "thread" ? params.threadId : undefined;
  // Task 5 switches this call site to `params={params} onThreadCreated={onThreadCreated}`.
  const onThreadCreated = (id: string): void => convertDraft(panelId, id);
  void onThreadCreated;
  return (
    <div
      ref={rootRef}
      data-testid="chat-panel"
      data-panel-id={panelId}
      data-panel-kind={params.kind}
      data-project-id={params.projectId}
      data-thread-id={threadId}
      className="flex h-full min-h-0 flex-col bg-bg"
    >
      <ChatArea key={threadId ?? panelId} selection={params} />
    </div>
  );
}
