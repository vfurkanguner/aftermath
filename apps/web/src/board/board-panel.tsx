import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useMemo, useState } from "react";
import { useBoard } from "@/data/board";

/*
 * The board's dock panel. This file stays small and is the only board module the dock imports:
 * the board itself (`board-view`, `@dnd-kit`, the drawer, `board.css`) is a separate chunk loaded
 * on first open, so the chat-only first paint does not grow. The chunk is loaded with a plain
 * dynamic import rather than `React.lazy`, as the review pane is (see `dock/chat-panel.tsx`): a
 * Suspense boundary holds revealed content back for its throttle window (about 300 ms in React
 * 19), which would sit inside the 400 ms open budget.
 */

type BoardViewModule = typeof import("./board-view");

let loaded: BoardViewModule | null = null;
let loading: Promise<BoardViewModule> | null = null;
const loadBoardView = (): Promise<BoardViewModule> => {
  loading ??= import("./board-view").then(
    (m) => (loaded = m),
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
};

function useBoardView(): { View: BoardViewModule["BoardView"] | null; failed: boolean; retry: () => void } {
  const [mod, setMod] = useState(loaded);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (mod !== null) return;
    let alive = true;
    setFailed(false);
    loadBoardView().then(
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
  return { View: mod?.BoardView ?? null, failed, retry: () => setAttempt((n) => n + 1) };
}

function BoardPanelBody({ projectId, visible }: { projectId: string; visible: boolean }) {
  // A panel dockview hides releases its `WatchBoard`; shown again, it subscribes again.
  const meta = useBoard(projectId, visible);
  const { View, failed, retry } = useBoardView();
  const state = meta.state === "missing" ? "missing" : meta.state === "ready" && View !== null ? "ready" : "loading";
  return (
    <div
      data-testid="board-panel"
      data-project-id={projectId}
      data-state={state}
      className="relative flex h-full min-h-0 flex-col bg-bg"
    >
      {state === "missing" ? (
        <div className="flex h-full items-center justify-center text-[13px] text-text-muted">
          This project no longer exists.
        </div>
      ) : View !== null ? (
        <View projectId={projectId} meta={meta} />
      ) : failed ? (
        <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-text-muted">
          <span>Could not load the board</span>
          <button
            type="button"
            data-testid="board-load-retry"
            onClick={retry}
            className="h-7 rounded-md bg-surface-2 px-3 text-[12px] text-text hover:bg-surface"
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
  return <BoardPanelBody key={params.projectId} projectId={params.projectId} visible={visible} />;
}
