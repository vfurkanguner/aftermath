import {
  ARCHIVE_LABEL,
  BOARD_COLUMN_LABELS,
  BOARD_DISPLAY_COLUMNS,
  type BoardColumn,
  CARD_PRIORITIES,
  CARD_PRIORITY_LABELS,
  CARD_TYPE_LABELS,
  CARD_TYPES,
  type CardPriority,
  type CardType,
  displayColumnOf,
} from "@aftermath/contracts";
import { forwardRef, memo, type ComponentProps } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { closeMergedCard, setCardArchived, setCardFields } from "@/data/board";
import { FIELDS_COPY, PRIORITY_ICON, TYPE_ICON } from "./card-drawer/fields-view";
import { useBoardActions } from "./board-context";
import { canMarkMergedFromMenu, MARK_MERGED_AND_CLOSE } from "./merge-view";
import { Icon } from "@/components/ui/icon";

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
        className="flex size-6 shrink-0 items-center justify-center rounded text-text-muted hover:bg-s3-fill hover:text-text"
        {...props}
      >
        <Icon name="more" aria-hidden="true" />
      </button>
    );
  },
);

/**
 * The card's `…` menu (`card-move-menu`), also opened by ⇧F10 on the card: Open, and
 * `Move to ▸ <column>`, which puts the card at the top of that column, and in Backlog `Archive`
 * (the column's closed "Archived" group; "Restore to Backlog" there takes it back). AFT-581: in Code
 * Review and Test (AFT-605: and In progress), "Mark merged and close" (`card-menu-close-merged`): the server closes the card as
 * already merged only when its work is already in its base, else says why. A closed menu is a plain
 * button: a board of 200 cards mounts no menu machinery until one is opened. On close, focus
 * goes back to the card (`onClosed`).
 */
const RUN_E2E_TESTS = "Run e2e tests";
const REVIEW_AGAIN = "Back to review";

export const MoveMenu = memo(function MoveMenu({
  cardId,
  column,
  title,
  open,
  onOpenChange,
  onOpenCard,
  onClosed,
  priority,
  type,
}: {
  cardId: string;
  column: BoardColumn;
  title: string;
  /** Card fields: the card's priority and type (Priority ▸ and Type ▸ mark the current one). */
  priority?: CardPriority;
  type?: CardType | null;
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
            {BOARD_DISPLAY_COLUMNS.filter((c) => c !== displayColumnOf(column)).map((c) => (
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
        {/* Verify is one column with two stages: the step between them is asked for by name. */}
        {column === "review" ? (
          <DropdownMenuItem data-testid="card-menu-run-e2e" onSelect={() => requestMove(cardId, "test", 0)}>
            {RUN_E2E_TESTS}
          </DropdownMenuItem>
        ) : null}
        {column === "test" ? (
          <DropdownMenuItem data-testid="card-menu-review-again" onSelect={() => requestMove(cardId, "review", 0)}>
            {REVIEW_AGAIN}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="card-menu-priority">{FIELDS_COPY.priority}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent data-testid="card-menu-priorities">
            {CARD_PRIORITIES.map((p) => (
              <DropdownMenuItem
                key={p}
                data-testid="card-menu-priority-option"
                data-priority={p}
                data-current={p === priority ? "true" : undefined}
                onSelect={() => {
                  if (p !== priority) void setCardFields(cardId, { priority: p });
                }}
              >
                <Icon name={PRIORITY_ICON[p]} size="sm" aria-hidden="true" />
                {CARD_PRIORITY_LABELS[p]}
                {p === priority ? <Icon name="check" size="sm" className="ml-auto" aria-label="Current" /> : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="card-menu-type">{FIELDS_COPY.type}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent data-testid="card-menu-types">
            {CARD_TYPES.map((t) => (
              <DropdownMenuItem
                key={t}
                data-testid="card-menu-type-option"
                data-type={t}
                data-current={t === type ? "true" : undefined}
                onSelect={() => {
                  if (t !== type) void setCardFields(cardId, { type: t });
                }}
              >
                <Icon name={TYPE_ICON[t]} size="sm" aria-hidden="true" />
                {CARD_TYPE_LABELS[t]}
                {t === type ? <Icon name="check" size="sm" className="ml-auto" aria-label="Current" /> : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {canMarkMergedFromMenu(column) ? (
          <DropdownMenuItem data-testid="card-menu-close-merged" onSelect={() => void closeMergedCard(cardId)}>
            {MARK_MERGED_AND_CLOSE}
          </DropdownMenuItem>
        ) : null}
        {column === "backlog" ? (
          <DropdownMenuItem data-testid="card-menu-archive" onSelect={() => void setCardArchived(cardId, true)}>
            {ARCHIVE_LABEL}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
