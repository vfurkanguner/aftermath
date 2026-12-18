import { useBoard } from "@/data/board";
import { BoardView } from "./board-view";

/*
 * The loaded half of the board panel: everything that needs the board store, `@dnd-kit` and the
 * board's CSS. `board-panel.tsx` imports this file only dynamically, so it is one lazy chunk.
 */

export function BoardPanelBody({ projectId, visible }: { projectId: string; visible: boolean }) {
  // A panel dockview hides releases its `WatchBoard`; shown again, it subscribes again.
  const meta = useBoard(projectId, visible);
  const state = meta.state;
  return (
    <div
      data-testid="board-panel"
      data-project-id={projectId}
      data-state={state}
      className="relative flex h-full min-h-0 flex-col bg-bg"
    >
      {state === "missing" ? (
        <div className="flex h-full items-center justify-center text-ui-base text-text-muted">
          This project no longer exists.
        </div>
      ) : (
        <BoardView projectId={projectId} meta={meta} />
      )}
    </div>
  );
}
