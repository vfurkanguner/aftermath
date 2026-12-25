import { BOARD_COLUMN_LABELS, type Note, type SearchHit } from "@aftermath/contracts";
import { Fragment, useEffect, useMemo, useRef } from "react";
import { Icon } from "@/components/ui/icon";
import { useBoardCard } from "@/data/board";
import { noteTitleOf } from "@/data/notes";
import { useWorkspaceSelector } from "@/data/store";
import { cn } from "@/lib/utils";
import { fileIconOf as pathIconOf } from "@/scm/file-icon";
import { longAgo } from "@/shell/sidebar-details";
import { useSearch } from "@/spotlight/use-search";
import { fileIconOf } from "./attachment-kind";
import { AttachmentTag } from "./attachment-tray";
import type { TrayItem } from "./attachments";

/** A row of the `@` menu: an attachment in the tray, a note, or a file, thread or card the search found. */
export type MentionItem =
  | { readonly kind: "file"; readonly item: TrayItem }
  | { readonly kind: "note"; readonly note: Note }
  | { readonly kind: "hit"; readonly hit: SearchHit };

/** Ids under the composer's own `useId`: several chat panels show at once. */
export const mentionOptionId = (menuId: string, i: number): string => `${menuId}-${i}`;

const mentionKey = (m: MentionItem): string => (m.kind === "file" ? m.item.localId : m.kind === "note" ? `note:${m.note.id}` : `${m.hit.kind}:${m.hit.id}`);

const GROUP_LIMIT = 4;
export const NO_HITS: readonly MentionItem[] = [];
const NO_SEARCH_HITS: readonly SearchHit[] = [];
const HERE = ["file", "card"] as const;
const THREADS = ["thread"] as const;
const HIT_GROUP = { file: "Files", thread: "Threads", card: "Cards", turn: "Threads" } as const;
const groupOf = (m: MentionItem): string => (m.kind === "file" ? "Attachments" : m.kind === "note" ? "Notes" : HIT_GROUP[m.hit.kind]);

/** What a pick writes: a path the agent can open, or the name it can look up with its own tools. */
export const mentionText = (hit: SearchHit): string => (hit.kind === "file" ? `\`${hit.path ?? hit.title}\`` : `the ${hit.kind} “${hit.title}”`);

/** This project's files and cards, and any project's threads, once something is typed after the `@`. */
const useMentionHits = (query: string, projectId: string | null, threadId: string | null, worktree: boolean): readonly MentionItem[] => {
  const here = useSearch(projectId === null ? "" : query, HERE, projectId, worktree ? threadId : null).result?.hits ?? NO_SEARCH_HITS;
  const threads = useSearch(query, THREADS, null).result?.hits ?? NO_SEARCH_HITS;
  return useMemo(() => {
    const of = (kind: SearchHit["kind"]) => here.filter((h) => h.kind === kind).slice(0, GROUP_LIMIT);
    return [...of("file"), ...threads.filter((h) => h.threadId !== threadId).slice(0, GROUP_LIMIT), ...of("card")].map((hit) => ({ kind: "hit", hit }));
  }, [here, threads, threadId]);
};

/** Searches while it is mounted (something is typed after an `@`), so a composer at rest asks nothing. */
export function MentionSearch({
  query,
  projectId,
  threadId,
  worktree,
  onHits,
}: {
  readonly query: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
  readonly worktree: boolean;
  readonly onHits: (hits: readonly MentionItem[]) => void;
}) {
  const hits = useMentionHits(query, projectId, threadId, worktree);
  useEffect(() => onHits(hits), [hits, onHits]);
  useEffect(() => () => onHits(NO_HITS), [onHits]);
  return null;
}

function CardColumn({ hit }: { readonly hit: SearchHit }) {
  const card = useBoardCard(hit.projectId, hit.id);
  return card === undefined ? null : BOARD_COLUMN_LABELS[card.column];
}

function ThreadPlace({ hit }: { readonly hit: SearchHit }) {
  const project = useWorkspaceSelector((w) => w?.projects.find((p) => p.project.id === hit.projectId)?.project.name);
  return [project, hit.atMs === null ? undefined : longAgo(new Date(hit.atMs).toISOString(), Date.now())].filter((t) => t !== undefined).join(", ");
}

function Row({ m }: { readonly m: MentionItem }) {
  if (m.kind === "file") {
    return (
      <>
        <Icon name={fileIconOf(m.item.kind, m.item.name)} size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
        <AttachmentTag tag={m.item.tag} />
        <span className="min-w-0 truncate">{m.item.name}</span>
      </>
    );
  }
  if (m.kind === "note") {
    return (
      <>
        <Icon name={m.note.pinned ? "pin" : "note"} size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
        <span className="min-w-0 truncate font-medium">{noteTitleOf(m.note)}</span>
        <span className="shrink-0 text-text-muted">{m.note.projectId === null ? "Global note" : "Note"}</span>
      </>
    );
  }
  const { hit } = m;
  const path = hit.path ?? hit.title;
  const slash = path.lastIndexOf("/");
  return (
    <>
      <Icon name={hit.kind === "file" ? pathIconOf(path) : hit.kind === "card" ? "card" : "chat"} size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
      <span className="min-w-0 truncate font-medium">{hit.kind === "file" ? path.slice(slash + 1) : hit.title}</span>
      <span className="min-w-0 shrink-2 truncate text-text-muted">
        {hit.kind === "file" ? path.slice(0, Math.max(0, slash)) : hit.kind === "card" ? <CardColumn hit={hit} /> : <ThreadPlace hit={hit} />}
      </span>
    </>
  );
}

/**
 * The `@` menu, by kind: the tray's attachments, then what the search found, then the notes
 * (attached as a text file when chosen). The input keeps focus throughout (the arrows, Enter and
 * Escape are read there, `aria-activedescendant` names the active row), so a row is chosen on mouse
 * down before the input could blur.
 */
export function MentionMenu({
  id,
  items,
  active,
  onHover,
  onChoose,
}: {
  readonly id: string;
  readonly items: ReadonlyArray<MentionItem>;
  readonly active: number;
  readonly onHover: (i: number) => void;
  readonly onChoose: (item: MentionItem) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  // The list scrolls past its height; the arrows must never move the active row out of sight.
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, items.length]);
  return (
    <div
      ref={list}
      id={id}
      role="listbox"
      aria-label="Mention"
      data-testid="mention-menu"
      className="absolute bottom-full left-0 z-20 mb-2 flex max-h-80 w-full flex-col overflow-y-auto rounded-card border border-control-ring bg-surface p-1.5 shadow-lg [scrollbar-width:none]"
    >
      {items.map((m, i) => (
        <Fragment key={mentionKey(m)}>
          {i > 0 && groupOf(items[i - 1]!) === groupOf(m) ? null : (
            <div role="presentation" className="flex h-7.5 shrink-0 items-center px-2.5 text-ui-base text-text-muted">
              {groupOf(m)}
            </div>
          )}
          <div
            id={mentionOptionId(id, i)}
            role="option"
            aria-selected={i === active}
            data-testid="mention-option"
            data-kind={m.kind === "hit" ? m.hit.kind : m.kind}
            data-note-id={m.kind === "note" ? m.note.id : undefined}
            className={cn("flex h-8.5 shrink-0 cursor-default items-center gap-2.5 rounded-lg px-2.5 text-ui-base text-text", i === active && "bg-s3-fill")}
            onMouseEnter={() => onHover(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              onChoose(m);
            }}
          >
            <Row m={m} />
            {i === active ? <Icon name="enter" size="sm" aria-hidden="true" className="ml-auto shrink-0 text-text-muted" /> : null}
          </div>
        </Fragment>
      ))}
    </div>
  );
}
