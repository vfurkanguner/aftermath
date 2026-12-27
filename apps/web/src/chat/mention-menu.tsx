import { type AgentId, BOARD_COLUMN_LABELS, type Note, type SearchHit, type ThreadStatus } from "@aftermath/contracts";
import { type ReactNode, useEffect, useMemo } from "react";
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import { RUN_LAMP_LABEL, StatusGlyph } from "@/components/run-lamp";
import { HUE_TEXT, type Hue } from "@/components/ui/hue";
import { Icon, type IconName } from "@/components/ui/icon";
import { useBoardCard } from "@/data/board";
import { noteTitleOf } from "@/data/notes";
import { useAgents, useThreadMeta, useWorkspaceSelector } from "@/data/store";
import { cn } from "@/lib/utils";
import { fileIconOf as pathIconOf } from "@/scm/file-icon";
import { longAgo } from "@/shell/sidebar-details";
import { useSearch } from "@/spotlight/use-search";
import { fileIconOf } from "./attachment-kind";
import { AttachmentTag } from "./attachment-tray";
import type { TrayItem } from "./attachments";
import { PickMenu } from "./pick-menu";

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

/** A file's hue by its family; a family not named here keeps the muted text colour. */
export const FILE_HUE: Partial<Record<IconName, Hue>> = {
  fileCode: "blue",
  fileData: "amber",
  fileText: "teal",
  fileImage: "pink",
  fileVideo: "pink",
  filePdf: "red",
  fileConfig: "violet",
};

function KindIcon({ name, hue }: { readonly name: IconName; readonly hue: Hue | undefined }) {
  return <Icon name={name} size="sm" className={cn("shrink-0", hue === undefined ? "text-text-muted" : HUE_TEXT[hue])} aria-hidden="true" />;
}

/** The logo of the agent that runs a thread, named for a hover and a screen reader. */
function AgentOf({ agent }: { readonly agent: AgentId }) {
  const label = useAgents().find((a) => a.id === agent)?.label ?? agent;
  return (
    <span role="img" aria-label={label} title={label} data-testid="mention-agent" data-agent={agent} className="inline-flex shrink-0">
      <BrandLogo id={agentLogoId(agent)} size="sm" />
    </span>
  );
}

/** What a thread's agent is doing now, in its colour; else where the thread or card is. */
export function NowOr({ status, children }: { readonly status: ThreadStatus | undefined; readonly children: ReactNode }) {
  if (status === undefined || status === "idle") return children;
  const state = status === "running" ? "running" : "needs-you";
  const tone = state === "running" ? "text-status-running" : "text-status-waiting";
  return (
    <span data-testid="mention-status" data-status={status} className={cn("flex items-center gap-1.5", tone)}>
      <StatusGlyph state={state} aria-hidden="true" className={tone} />
      {RUN_LAMP_LABEL[state]}
    </span>
  );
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
        <KindIcon name={fileIconOf(m.item.kind, m.item.name)} hue={FILE_HUE[fileIconOf(m.item.kind, m.item.name)]} />
        <AttachmentTag tag={m.item.tag} />
        <span className="min-w-0 truncate">{m.item.name}</span>
      </>
    );
  }
  if (m.kind === "note") {
    return (
      <>
        <KindIcon name={m.note.pinned ? "pin" : "note"} hue="amber" />
        <span className="min-w-0 truncate font-medium">{noteTitleOf(m.note)}</span>
        <span className="shrink-0 text-text-muted">{m.note.projectId === null ? "Global note" : "Note"}</span>
      </>
    );
  }
  return m.hit.kind === "file" ? <FileRow hit={m.hit} /> : <WorkRow hit={m.hit} />;
}

function FileRow({ hit }: { readonly hit: SearchHit }) {
  const path = hit.path ?? hit.title;
  const slash = path.lastIndexOf("/");
  const icon = pathIconOf(path);
  return (
    <>
      <KindIcon name={icon} hue={FILE_HUE[icon]} />
      <span className="min-w-0 truncate font-medium">{path.slice(slash + 1)}</span>
      <span className="min-w-0 shrink-2 truncate text-text-muted">{path.slice(0, Math.max(0, slash))}</span>
    </>
  );
}

/** A thread (its agent's logo first) or a card (the logo beside its column): the title gives way, never who runs it. */
function WorkRow({ hit }: { readonly hit: SearchHit }) {
  const thread = useThreadMeta(hit.threadId);
  const card = hit.kind === "card";
  const agent = thread === undefined ? null : <AgentOf agent={thread.agent} />;
  return (
    <>
      {card ? <KindIcon name="card" hue="violet" /> : (agent ?? <KindIcon name="chat" hue={undefined} />)}
      <span className="min-w-0 truncate font-medium">{hit.title}</span>
      <span className="flex max-w-2/5 shrink-0 items-center gap-1.5 text-text-muted">
        {card ? agent : null}
        <span className="min-w-0 truncate">
          <NowOr status={thread?.status}>{card ? <CardColumn hit={hit} /> : <ThreadPlace hit={hit} />}</NowOr>
        </span>
      </span>
    </>
  );
}

/** The `@` menu, by kind: the tray's attachments, then what the search found, then the notes (attached as a text file when chosen). */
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
  return (
    <PickMenu
      name="mention"
      label="Mention"
      id={id}
      optionId={(i) => mentionOptionId(id, i)}
      rows={items.map((m) => ({
        key: mentionKey(m),
        group: groupOf(m),
        data: { "data-kind": m.kind === "hit" ? m.hit.kind : m.kind, "data-note-id": m.kind === "note" ? m.note.id : undefined },
        content: <Row m={m} />,
      }))}
      active={active}
      onHover={onHover}
      onChoose={(i) => onChoose(items[i]!)}
    />
  );
}
