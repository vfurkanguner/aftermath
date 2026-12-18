import { CARD_TITLE_MAX, type BoardColumn } from "@aftermath/contracts";
import type { ReactNode, RefObject } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { StatusDot } from "@/components/ui/status";
import { cn } from "@/lib/utils";
import { pushNoticeToast } from "../toast-store";
import type { DrawerStatus } from "./drawer-status";

/** Each column's mark: the same one wherever a column is named in the board. */
export const COLUMN_ICON: Readonly<Record<BoardColumn, IconName>> = {
  backlog: "backlog",
  todo: "todo",
  in_progress: "inProgress",
  review: "review",
  test: "test",
  merge: "merge",
  done: "done",
};

export interface DrawerHeaderProps {
  readonly title: string;
  readonly titleRef: RefObject<HTMLInputElement | null>;
  readonly onTitleChange: (title: string) => void;
  readonly onTitleBlur: () => void;
  readonly onClose: () => void;
  /** Open the card's chat; null when it has none yet. */
  readonly onOpenThread: (() => void) | null;
  /** The `…` menu. */
  readonly menu: ReactNode;
  /** The card's column (its mark) and its status line; null until the card is known. */
  readonly column: BoardColumn | null;
  readonly status: DrawerStatus | null;
  /** The one action for the card's state, at the status line's end. */
  readonly primary: ReactNode;
  /** UI 12: a child card's link to its goal, first on the top row. */
  readonly goal?: ReactNode;
  /** Where the card lives, after the goal chip: the project's name and the board's kind. */
  readonly place?: string | null;
  /** Card keys: the card's key ("AFT-12"), first on the top row; a click copies it. */
  readonly cardKey?: string | undefined;
  /** Who works the card (agent and owner), on the status line. */
  readonly agent?: ReactNode;
  /** Under the status line: the last error, the last action's notes. */
  readonly children?: ReactNode;
  /** The header's own classes (the goal drawer tints it in the goal's hue). */
  readonly className?: string;
}

const OPEN_THREAD = "Open thread";
const CLOSE = "Close card";
const COPY_KEY = "Copy key";

const copyCardKey = (key: string): void => {
  void navigator.clipboard.writeText(key).then(
    () => pushNoticeToast(`${key} copied`, "done"),
    () => pushNoticeToast("Could not copy the key"),
  );
};

/**
 * The drawer's fixed top (UI v2): a row with the goal chip, the project and board, then Open
 * thread, `…` and Close; the editable title; one status line (the column, the state as a chip,
 * `1 of 7 specs failed`, who works the card) with the one action for that state; then what went
 * wrong, when something did.
 */
export function DrawerHeader({
  title,
  titleRef,
  onTitleChange,
  onTitleBlur,
  onClose,
  onOpenThread,
  menu,
  column,
  status,
  primary,
  goal = null,
  place = null,
  cardKey,
  agent = null,
  children,
  className,
}: DrawerHeaderProps) {
  return (
    <header className={cn("flex shrink-0 flex-col gap-3 pt-4 pr-4 pb-3 pl-6", className)}>
      <div className="flex min-h-7 items-center gap-2">
        {cardKey !== undefined ? (
          <button
            type="button"
            data-testid="drawer-card-key"
            title={COPY_KEY}
            aria-label={`${cardKey}, ${COPY_KEY.toLowerCase()}`}
            onClick={() => copyCardKey(cardKey)}
            className="shrink-0 rounded-md px-1 font-mono text-ui-sm text-text-muted outline-none hover:bg-s3-fill hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {cardKey}
          </button>
        ) : null}
        {goal}
        {place !== null ? (
          <span data-testid="drawer-place" className="min-w-0 truncate text-ui-sm text-text-muted">
            {place}
          </span>
        ) : null}
        <span className="flex-1" />
        {onOpenThread !== null ? (
          <Button
            type="button"
            size="row"
            variant="outline"
            data-testid="drawer-open-thread"
            title={OPEN_THREAD}
            onClick={onOpenThread}
            className="shrink-0 px-2.5 has-[>svg]:px-2.5"
          >
            <Icon name="chat" size="sm" aria-hidden="true" />
            {OPEN_THREAD}
          </Button>
        ) : null}
        {menu}
        <Button type="button" size="icon-sm" variant="ghost" data-testid="drawer-close" aria-label={CLOSE} title={CLOSE} onClick={onClose}>
          <Icon name="close" aria-hidden="true" />
        </Button>
      </div>
      <input
        ref={titleRef}
        data-testid="drawer-title"
        aria-label="Title"
        value={title}
        maxLength={CARD_TITLE_MAX}
        onChange={(e) => onTitleChange(e.target.value)}
        onBlur={onTitleBlur}
        className="-mx-1.5 min-w-0 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-ui-page font-bold text-text outline-none hover:border-border focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
      />
      {status !== null && column !== null ? (
        <div data-testid="drawer-status" data-tone={status.tone} className="flex min-h-8 flex-wrap items-center gap-x-2.5 gap-y-1.5 text-ui-base">
          <span className="inline-flex items-center gap-1.5 text-ui-base text-text">
            <Icon name={COLUMN_ICON[column]} size="sm" className="text-text-muted" aria-hidden="true" />
            <span data-testid="drawer-meta-column" data-state={column}>
              {status.column}
            </span>
          </span>
          <span
            data-slot="status-badge"
            data-tone={status.tone}
            title={status.state}
            className="inline-flex h-5 max-w-full min-w-0 items-center gap-1.5 rounded-md bg-s3-fill px-2 text-ui-xs font-medium whitespace-nowrap text-text"
          >
            <StatusDot tone={status.tone} className="size-1.5" />
            <span data-testid="drawer-meta-status" className="min-w-0 truncate">
              {status.state}
            </span>
            {status.extra !== null ? (
              <span data-testid="drawer-status-extra" className="font-normal text-text-muted tabular-nums">
                {`· ${status.extra}`}
              </span>
            ) : null}
          </span>
          {agent}
          {primary !== null ? <div className="ml-auto">{primary}</div> : null}
        </div>
      ) : null}
      {children}
    </header>
  );
}

/** The card's last error, said once under the status line (agent or harness words: plain text). */
export function DrawerLastError({ error }: { error: string }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-lg border border-status-danger-border bg-status-danger-bg px-3 py-2"
    >
      <Icon name="error" size="sm" className="mt-0.5 text-status-danger" aria-hidden="true" />
      <p
        data-testid="drawer-last-error"
        className="max-h-32 min-w-0 flex-1 overflow-y-auto text-ui-base break-words whitespace-pre-wrap text-text"
      >
        {error}
      </p>
    </div>
  );
}
