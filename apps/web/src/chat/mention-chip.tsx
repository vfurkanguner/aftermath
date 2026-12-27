import { type AgentId, BOARD_COLUMN_LABELS, type Thread } from "@aftermath/contracts";
import type { ClipboardEvent, ReactNode } from "react";
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import type { Hue } from "@/components/ui/hue";
import { Icon, type IconName } from "@/components/ui/icon";
import { useBoardCard } from "@/data/board";
import { useAgents, useThreadMeta, useWorkspaceSelector } from "@/data/store";
import { fileIconOf } from "@/scm/file-icon";
import { FILE_HUE, NowOr } from "./mention-menu";
import { type Mention, mentionName, mentionText } from "./mentions";
import { modelLabelOf } from "./composer-controls";
import { agentTone, Token, type TokenTone } from "./token";

/** How a mention looks wherever it stands. `gone`: it named a thread that is no longer there. */
export interface MentionLook {
  readonly tone: TokenTone;
  readonly icon: ReactNode;
  readonly gone: boolean;
}

const glyph = (name: IconName): ReactNode => <Icon name={name} size="sm" aria-hidden="true" />;

const fileTone = (icon: IconName): Hue | "plain" => FILE_HUE[icon] ?? "plain";

/** A mention read back from words has no id: the newest thread of that name is meant. */
const useNamedThread = (m: Mention): Thread | undefined => {
  const byId = useThreadMeta(m.kind === "thread" ? (m.threadId ?? null) : null);
  const named = useWorkspaceSelector((w) => {
    if (m.kind !== "thread" || m.threadId !== undefined || w === null) return undefined;
    return w.projects.flatMap((p) => p.threads).findLast((t) => t.title === m.title);
  });
  return byId ?? named;
};

export const useMentionLook = (m: Mention): MentionLook & { readonly thread: Thread | undefined } => {
  const thread = useNamedThread(m);
  const ready = useWorkspaceSelector((w) => w !== null);
  if (m.kind === "file") {
    const icon = fileIconOf(m.path);
    return { tone: fileTone(icon), icon: glyph(icon), gone: false, thread };
  }
  if (m.kind === "card") return { tone: "violet", icon: glyph("card"), gone: false, thread };
  if (m.kind === "note") return { tone: "amber", icon: glyph("note"), gone: false, thread };
  const gone = ready && m.threadId !== undefined && thread === undefined;
  return { tone: agentTone(thread?.agent), icon: thread === undefined ? glyph("chat") : <BrandLogo id={agentLogoId(thread.agent)} size="sm" />, gone, thread };
};

function ThreadFacts({ thread }: { thread: Thread }) {
  const project = useWorkspaceSelector((w) => w?.projects.find((p) => p.project.id === thread.projectId)?.project.name);
  const agent = useAgents().find((a) => a.id === (thread.agent as AgentId));
  return (
    <>
      <NowOr status={thread.status}>{null}</NowOr>
      <span className="min-w-0 truncate">{modelLabelOf(agent, thread.model)}</span>
      {project === undefined ? null : <span className="min-w-0 truncate">{project}</span>}
    </>
  );
}

function CardFacts({ projectId, cardId }: { projectId: string; cardId: string }) {
  const card = useBoardCard(projectId, cardId);
  return card === undefined ? null : <span>{BOARD_COLUMN_LABELS[card.column]}</span>;
}

/** What rests on a chip shows: the whole name, and where it is or what it is doing. */
export function MentionHover({ mention, children }: { mention: Mention; children: ReactNode }) {
  return (
    <HoverCard openDelay={350} closeDelay={80}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent side="top" align="start" sideOffset={8} data-testid="mention-hover" className="w-auto max-w-84 rounded-card border-control-ring bg-surface px-3.5 py-3 text-ui-base text-text">
        <MentionFacts mention={mention} />
      </HoverCardContent>
    </HoverCard>
  );
}

function MentionFacts({ mention: m }: { mention: Mention }) {
  const { icon, gone, thread } = useMentionLook(m);
  return (
    <>
      <div className="flex min-w-0 items-center gap-2 font-medium">
        <span className="flex shrink-0">{icon}</span>
        <span className="min-w-0 break-words">{m.kind === "card" ? m.title : mentionName(m)}</span>
      </div>
      <div className="mt-1.5 flex min-w-0 items-center gap-3 text-ui-sm text-text-muted empty:hidden">
        {m.kind === "file" ? <span className="min-w-0 break-all">{m.path}</span> : null}
        {m.kind === "note" ? "Goes along as a text file" : null}
        {m.kind === "card" && m.key !== undefined ? <span>{m.key}</span> : null}
        {m.kind === "card" && m.projectId !== undefined && m.cardId !== undefined ? <CardFacts projectId={m.projectId} cardId={m.cardId} /> : null}
        {thread === undefined ? null : <ThreadFacts thread={thread} />}
        {gone ? "This thread is no longer there" : null}
      </div>
    </>
  );
}

/** A copy out of one sent message: its words as they were sent, without the line breaks a chip's box adds. */
export const copySentWords = (e: ClipboardEvent<HTMLElement>): void => {
  const selection = getSelection();
  if (selection === null || selection.rangeCount === 0) return;
  const range = selection.getRangeAt(0);
  if (!e.currentTarget.contains(range.commonAncestorContainer)) return;
  const picked = range.cloneContents();
  if (picked.querySelector("[data-testid=mention-chip]") === null) return;
  for (const drawn of picked.querySelectorAll("[aria-hidden=true]")) drawn.remove();
  e.preventDefault();
  e.clipboardData.setData("text/plain", picked.textContent ?? "");
};

/** A mention in a sent message. */
export function MentionChip({ mention }: { mention: Mention }) {
  const { tone, icon, gone } = useMentionLook(mention);
  return (
    <MentionHover mention={mention}>
      <span data-testid="mention-chip" data-kind={mention.kind} className="relative inline-flex max-w-full align-middle">
        {/* What a copy, a quote and a screen reader get: the words as they were sent. */}
        <span className="sr-only">{mentionText(mention)}</span>
        <span aria-hidden="true" className="inline-flex min-w-0 select-none">
          <Token tone={gone ? "plain" : tone} icon={icon}>
            {mentionName(mention)}
          </Token>
        </span>
      </span>
    </MentionHover>
  );
}
