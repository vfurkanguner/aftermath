import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useMemo, useRef } from "react";
import { ChatArea } from "@/chat/chat-area";
import { convertDraft, focusComposerIn, hasFocusRequest, takeFocusRequest } from "./dock-store";

/** How many frames a focus request waits for the composer to mount. */
const FOCUS_MAX_FRAMES = 10;

/** One dock panel: one `ChatArea`, identified by its panel params. */
export function ChatPanel(props: IDockviewPanelProps<DockPanelParams>) {
  const panelId = props.api.id;
  const params = useMemo(() => decodeDockPanelParams(props.params), [props.params]);
  const rootRef = useRef<HTMLDivElement>(null);

  // Focus is asked for before the panel exists; take it once the composer is in the DOM,
  // retrying for a few frames in case the composer renders late.
  useEffect(() => {
    let frame = 0;
    let tries = 0;
    const attempt = (): void => {
      const root = rootRef.current;
      if (root !== null && focusComposerIn(root)) {
        takeFocusRequest(panelId);
        return;
      }
      tries += 1;
      if (tries < FOCUS_MAX_FRAMES) frame = requestAnimationFrame(attempt);
      else takeFocusRequest(panelId);
    };
    if (hasFocusRequest(panelId)) frame = requestAnimationFrame(attempt);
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
