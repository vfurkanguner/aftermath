import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useMemo, useState } from "react";

/*
 * The board's dock panel. This file stays tiny and is the only board module the dock imports:
 * the board itself (its store, `board-view`, `@dnd-kit`, the drawer, `board.css`) is a separate
 * chunk loaded on first open, so the chat-only first paint does not grow. The chunk is loaded with
 * a plain dynamic import rather than `React.lazy`, as the review pane is (see `dock/chat-panel.tsx`):
 * a Suspense boundary holds revealed content back for its throttle window (about 300 ms in React
 * 19), which would sit inside the 400 ms open budget.
 */

type BodyModule = typeof import("./board-panel-body");

let loaded: BodyModule | null = null;
let loading: Promise<BodyModule> | null = null;
const loadBody = (): Promise<BodyModule> => {
  loading ??= import("./board-panel-body").then(
    (m) => (loaded = m),
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
};

function useBody(): { Body: BodyModule["BoardPanelBody"] | null; failed: boolean; retry: () => void } {
  const [mod, setMod] = useState(loaded);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (mod !== null) return;
    let alive = true;
    setFailed(false);
    loadBody().then(
      (m) => {
        if (alive) setMod(m);
      },
      () => {
        if (alive) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [mod, attempt]);
  return { Body: mod?.BoardPanelBody ?? null, failed, retry: () => setAttempt((n) => n + 1) };
}

function BoardPanelShell({ projectId, visible }: { projectId: string; visible: boolean }) {
  const { Body, failed, retry } = useBody();
  if (Body !== null) return <Body projectId={projectId} visible={visible} />;
  return (
    <div
      data-testid="board-panel"
      data-project-id={projectId}
      data-state="loading"
      className="relative flex h-full min-h-0 flex-col bg-bg"
    >
      {failed ? (
        <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 text-ui-base text-text-muted">
          <span>Could not load the board</span>
          <button
            type="button"
            data-testid="board-load-retry"
            onClick={retry}
            className="h-7 rounded-md px-3 text-ui-sm text-text shadow-outline hover:bg-s3-fill"
          >
            Retry
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** The `board` dock panel of one project (panel id `board:<projectId>`). */
export function BoardPanel(props: IDockviewPanelProps<DockPanelParams>) {
  const params = useMemo(() => decodeDockPanelParams(props.params), [props.params]);
  const [visible, setVisible] = useState(props.api.isVisible);
  useEffect(() => {
    setVisible(props.api.isVisible);
    const sub = props.api.onDidVisibilityChange((e) => setVisible(e.isVisible));
    return () => sub.dispose();
  }, [props.api]);
  if (params?.kind !== "board") return null;
  return <BoardPanelShell key={params.projectId} projectId={params.projectId} visible={visible} />;
}
