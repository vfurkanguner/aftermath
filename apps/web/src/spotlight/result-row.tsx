import type { SearchKind, SnippetSegment } from "@aftermath/contracts";
import {
  CommandIcon,
  FileIcon,
  HistoryIcon,
  MessageSquareIcon,
  SquareKanbanIcon,
  TextQuoteIcon,
  type LucideIcon,
} from "lucide-react";
import type { PointerEvent } from "react";
import { CommandItem, CommandShortcut } from "@/components/ui/command";
import { type ShortcutId, formatShortcut } from "@/dock/shortcuts";

/*
 * One Spotlight row (`spotlight-item`): an icon by kind, the title, the project's name, the
 * server's snippet as text runs (hits in `<mark>`), and a command's keys. Everything is set as
 * React text: search output never becomes HTML.
 */

export type RowKind = SearchKind | "command" | "recent";

const ICONS: Readonly<Record<RowKind, LucideIcon>> = {
  thread: MessageSquareIcon,
  turn: TextQuoteIcon,
  card: SquareKanbanIcon,
  file: FileIcon,
  command: CommandIcon,
  recent: HistoryIcon,
};

export function ResultRow({
  value,
  kind,
  title,
  projectName,
  snippet,
  shortcut,
  commandId,
  onSelect,
  onPointerDown,
}: {
  /** The row's stable id (cmdk's value), kept selected across list updates. */
  value: string;
  kind: RowKind;
  title: string;
  projectName?: string | undefined;
  snippet?: ReadonlyArray<SnippetSegment> | undefined;
  shortcut?: ShortcutId | null | undefined;
  commandId?: string | undefined;
  onSelect: () => void;
  onPointerDown?: ((e: PointerEvent<HTMLDivElement>) => void) | undefined;
}) {
  const Icon = ICONS[kind];
  return (
    <CommandItem
      value={value}
      data-testid="spotlight-item"
      data-row-id={value}
      data-kind={kind}
      data-command-id={commandId}
      data-shortcut={shortcut ?? undefined}
      onSelect={onSelect}
      onPointerDown={onPointerDown}
      className="items-start gap-2.5 rounded-md px-2.5 py-2 text-text data-[selected=true]:bg-surface-2 data-[selected=true]:text-text"
    >
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-text-muted" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-sm">{title}</span>
          {projectName !== undefined ? (
            <span className="shrink-0 truncate text-xs text-text-muted">{projectName}</span>
          ) : null}
        </div>
        {snippet !== undefined && snippet.length > 0 ? (
          <div className="truncate text-xs text-text-muted">
            {snippet.map((segment, i) =>
              segment.hit ? (
                <mark key={i} className="rounded-[2px] bg-transparent font-medium text-text">
                  {segment.text}
                </mark>
              ) : (
                <span key={i}>{segment.text}</span>
              ),
            )}
          </div>
        ) : null}
      </div>
      {shortcut !== undefined && shortcut !== null ? (
        <CommandShortcut className="mt-0.5 tracking-normal text-text-muted">
          {formatShortcut(shortcut)}
        </CommandShortcut>
      ) : null}
    </CommandItem>
  );
}
