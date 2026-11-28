import { BOARD_COLUMN_LABELS, type BoardColumn as BoardColumnId } from "@aftermath/contracts";
import { useDroppable } from "@dnd-kit/react";
import { memo } from "react";
import { useColumnIds } from "@/data/board";
import { cn } from "@/lib/utils";
import { BoardCard } from "./board-card";
import { NewCard } from "./new-card";

/** Below a card's own priority, so a card under the pointer wins over its column. */
const COLUMN_COLLISION_PRIORITY = 1;
const COLUMN_ACCEPT = "card";

/**
 * One column: its label and count, `+` in Backlog and To Do, and its cards. It re-renders only
 * when its own id list changes (a drag over it, a snapshot that moved a card in or out).
 */
export const BoardColumn = memo(function BoardColumn({
  projectId,
  column,
}: {
  projectId: string;
  column: BoardColumnId;
}) {
  const ids = useColumnIds(projectId, column);
  const { ref, isDropTarget } = useDroppable({
    id: column,
    type: "column",
    accept: COLUMN_ACCEPT,
    collisionPriority: COLUMN_COLLISION_PRIORITY,
  });
  const label = BOARD_COLUMN_LABELS[column];
  const headingId = `board-col-${projectId}-${column}`;
  return (
    <section
      data-testid="board-column"
      data-column={column}
      aria-labelledby={headingId}
      className="flex max-h-full min-h-0 max-w-[320px] min-w-[260px] flex-1 flex-col rounded-xl bg-sidebar"
    >
      <header className="relative flex h-10 shrink-0 items-center gap-2 px-3">
        <h3 id={headingId} className="text-[12px] font-medium text-text">
          {label}
        </h3>
        <span data-testid="board-column-count" className="text-[12px] text-text-muted tabular-nums">
          {ids.length}
        </span>
        <div className="ml-auto">
          {column === "backlog" || column === "todo" ? (
            <NewCard projectId={projectId} column={column} label={label} />
          ) : null}
        </div>
      </header>
      <div
        ref={ref}
        data-testid="board-column-body"
        className={cn(
          "flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2",
          isDropTarget && "bg-surface/40",
        )}
      >
        {ids.length === 0 ? (
          <div data-testid="board-column-empty" className="px-1 py-3 text-center text-[12px] text-text-muted">
            No cards
          </div>
        ) : (
          ids.map((id, index) => (
            <BoardCard key={id} projectId={projectId} id={id} index={index} column={column} />
          ))
        )}
      </div>
    </section>
  );
});
