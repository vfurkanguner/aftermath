import { ARCHIVE_LABEL, BOARD_COLUMN_LABELS, BOARD_COLUMNS, type BoardColumn } from "@aftermath/contracts";
import { MoreHorizontal } from "lucide-react";
import { forwardRef, type ComponentProps } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { setCardArchived } from "@/data/board";
import { useBoardActions } from "./board-context";

const stop = (e: { stopPropagation(): void }): void => e.stopPropagation();

const MenuButton = forwardRef<HTMLButtonElement, ComponentProps<"button"> & { title: string }>(
  function MenuButton({ title, ...props }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        data-testid="card-menu-button"
        aria-label={`Actions for “${title}”`}
        aria-haspopup="menu"
        onPointerDown={stop}
        className="flex size-6 shrink-0 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text"
        {...props}
      >
        <MoreHorizontal className="size-4" aria-hidden="true" />
      </button>
    );
  },
);

/**
 * The card's `…` menu (`card-move-menu`), also opened by ⇧F10 on the card: Open, and
 * `Move to ▸ <column>`, which puts the card at the top of that column, and in Backlog `Archive`
 * (the column's closed "Archived" group; "Restore to Backlog" there takes it back). A closed menu is a plain
 * button: a board of 200 cards mounts no menu machinery until one is opened. On close, focus
 * goes back to the card (`onClosed`).
 */
export function MoveMenu({
  cardId,
  column,
  title,
  open,
  onOpenChange,
  onOpenCard,
  onClosed,
}: {
  cardId: string;
  column: BoardColumn;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenCard: () => void;
  onClosed: () => void;
}) {
  const { requestMove } = useBoardActions();
  if (!open) {
    return (
      <MenuButton
        title={title}
        aria-expanded={false}
        onClick={(e) => {
          e.stopPropagation();
          onOpenChange(true);
        }}
      />
    );
  }
  return (
    <DropdownMenu open onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <MenuButton title={title} onClick={stop} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        data-testid="card-move-menu"
        align="end"
        onClick={stop}
        onKeyDown={stop}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          onClosed();
        }}
        className="min-w-44"
      >
        <DropdownMenuItem data-testid="card-menu-open" onSelect={onOpenCard}>
          Open
        </DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="card-move-to">Move to</DropdownMenuSubTrigger>
          <DropdownMenuSubContent data-testid="card-move-columns">
            {BOARD_COLUMNS.filter((c) => c !== column).map((c) => (
              <DropdownMenuItem
                key={c}
                data-testid="card-move-target"
                data-column={c}
                onSelect={() => requestMove(cardId, c, 0)}
              >
                {BOARD_COLUMN_LABELS[c]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {column === "backlog" ? (
          <DropdownMenuItem data-testid="card-menu-archive" onSelect={() => void setCardArchived(cardId, true)}>
            {ARCHIVE_LABEL}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
