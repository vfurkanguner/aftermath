import { ArtifactCard } from "./artifact-card";
import { DesignBuildCard } from "./design-build-card";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, useReasoning } from "@/components/ai-elements/reasoning";
import { PickChanges, SentPicks } from "@/picks/picks-view";
import { SentLineComments } from "@/comments/composer-comments";
import { commentsProgress } from "@/comments/sent-comments";
import { accountLabel, actorLine, type AgentId, type CommandSource, designBuildOf, designNoteOf, lineCommentsOf, pagePicksOf, parseCommand, PLAN_TOOL, pullFixWord, QUESTION_TOOL, type MediaSource, type StoredAttachmentRef } from "@aftermath/contracts";
import type { AgentSwitchedView, PartView, ThreadView, TurnState, TurnView } from "@/data/thread-view";
import { memo, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AgentImage, agentTextExtraRemarkPlugins, AgentMediaProvider, AgentMediaStrip } from "@/media/agent-media";
import { mediaLoadFailed, useMediaGrant } from "@/media/grants";
import { MediaView } from "@/media/media-view";
import { useAccounts } from "@/data/accounts";
import { useProjectHead } from "@/data/project-head";
import { getThreadMeta, interrupt, useAgents, useThreadMeta, useWorkspaceSelector } from "@/data/store";
import { useThreadSelector } from "@/data/use-thread";
import { openThread } from "@/dock/dock-store";
import { AgentMark } from "@/components/agent-mark";
import { modelLabelOf } from "./composer-controls";
import { ApprovalCard } from "./approval-card";
import { sentTags, splitTags } from "./attachment-tags";
import { CommandIcon, commandTone } from "./command-menu";
import { copySentWords, MentionChip } from "./mention-chip";
import { splitMentions } from "./mentions";
import { Token } from "./token";
import { AttachmentTag } from "./attachment-tray";
import { fileIconOf, formatBytes } from "./attachment-kind";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon, type IconName } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { isRemoteWindow } from "@/remote/remote-config";
import { DIAGNOSTICS_ENABLED } from "@/diagnostics-gate";
import { cn } from "@/lib/utils";
import { schedulePreloadHighlighter } from "./highlighter-preload";
import { CodeRunThreadContext, PageThereContext, ReaderJumpContext, SourceNumbersContext, sourceKey } from "@/markdown/contexts";
import { PathScopeContext } from "@/markdown/local-lookups";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { splitQuote } from "./quote";
import { announceReaderJump } from "./reveal";
import { liveCall, type PartSegment, roleOf, segmentParts, splitTurn } from "./segments";
import { PageCard } from "./page-card";
import { inPageCard, pageOfTurn } from "./page-of-turn";
import { SourceCards } from "./source-cards";
import { turnSources, webWorkText } from "./sources";
import { activityLine } from "./step-line";
import { PlainSteps, StepTrigger, StepWordsLine, WorkGlyph } from "./step-row";
import { spentTime, stringField, type ToolPart, workedText } from "./steps";
import { subagentTitle, type SubagentSegment } from "./sub-threads";
import { SubThreads } from "./sub-threads-card";
import { BatchRow, SubagentGroup, ToolRow } from "./tool-row";
import { usePageThere } from "@/side/browser/browser-store";
import { ArrivalsContext, useArrival, useArrivals } from "@/motion/arrivals";
import { isConsultPart } from "./consult";
import { ConsultGroup, ConsultRow, TurnAgentContext } from "./consult-row";
import { PeerAskedNotes } from "./peer-asked";
import { doneOf, TaskCard, TaskProgress } from "./task-card";
import { segmentsByTask, turnTasks } from "./task-work";
import { Fold, StepsBox } from "./turn-steps";
import { HtmlFileRender } from "@/frames/html-render";
import { McpAppView } from "@/frames/mcp-app-view";
import { AnsweredInSlack, SourceCard, useSource } from "@/automations/source-card";
import { FromOutside, OutsideHasAnswer } from "@/outside/outside-marks";
import { MessageEditor } from "./message-edit";
import { JobEnded } from "./job-ended";
import { LastTurnPulls } from "@/repos/thread-pulls";
import { BotAfterTurn, BotTalkTurn } from "@/bots/bot-setup";
import { BotAuthorAvatar, BotAuthorName, isShared } from "@/bots/bot-people";
import { BotCauseLine, BotShown, KeysUsed, useSetupPlace } from "@/bots/bot-turn";
import { useBotOf } from "@/bots/bots-store";
import { MessageActions, TurnFoot, UserActions } from "./turn-actions";
import { assistantText, forgetTurnStart, TurnRunning } from "./turn-chrome";
import { useAfterEdit, useEdit } from "./turn-editing";
import { turnEndMarker } from "./turn-end";
import { TurnEnd } from "./turn-end-card";
import { TurnUsage } from "./turn-usage";

/** Test-only: how many times each turn rendered, in first-render order (counts only, no ids). */
const turnRenders = new Map<string, number>();
export const turnRenderDiagnostics = (): number[] => [...turnRenders.values()];

/** An image in agent text renders through the grant path, never as a raw `<img src>`. */
const agentImages = { img: AgentImage };

function UserAttachment({ attachment }: { attachment: StoredAttachmentRef }) {
  const source = useMemo((): MediaSource => ({ kind: "attachment", attachmentId: attachment.id }), [attachment.id]);
  const grant = useMediaGrant(source);
  if (grant.state === "ready") {
    return (
      <MediaView
        grant={grant.grant}
        src={grant.src}
        alt={attachment.name}
        testId="message-attachment"
        onFailed={() => mediaLoadFailed(source, grant.src)}
      />
    );
  }
  return (
    <div
      data-testid="message-attachment-placeholder"
      className="flex h-16 min-w-16 items-center justify-center rounded-md bg-surface px-2 text-xs text-text-muted"
    >
      {grant.state === "unavailable" ? attachment.name : null}
    </div>
  );
}

const PREVIEW_LABEL = "Preview";
const HIDE_PREVIEW_LABEL = "Hide preview";
const PREVIEW_FAILED_COPY = "The preview could not be loaded.";

/**
 * A sent attachment that is not an image or a video (owner request 2026-12-10): its kind's icon,
 * name and size; Open and Show in Finder on this Mac (the file is stored on the host, so a remote
 * window gets neither); a text file's first lines on demand.
 */
function FileCard({ attachment, tag }: { attachment: StoredAttachmentRef; tag: string }) {
  const [preview, setPreview] = useState<{ text: string; truncated: boolean } | "loading" | "failed" | null>(null);
  const local = !isRemoteWindow();
  const open = (reveal: boolean): void => {
    void call((c) => c.OpenAttachment({ attachmentId: attachment.id, reveal }));
  };
  const togglePreview = (): void => {
    if (preview !== null) {
      setPreview(null);
      return;
    }
    setPreview("loading");
    void call((c) => c.PreviewAttachment({ attachmentId: attachment.id })).then((r) => setPreview(r.ok ? r.value : "failed"));
  };
  const icon = fileIconOf(attachment.kind, attachment.name);
  return (
    <div
      data-testid="message-file"
      data-kind={attachment.kind}
      className="col-span-2 flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-surface p-2 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span data-icon={icon} className="flex size-9 shrink-0 items-center justify-center rounded-md bg-surface-2 text-text-muted">
          <Icon name={icon} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
          <span className="flex min-w-0 max-w-full items-center gap-1.5">
            <AttachmentTag tag={tag} />
            <span data-testid="message-file-name" className="truncate text-text" title={attachment.name}>
              {attachment.name}
            </span>
          </span>
          <span data-testid="message-file-size" className="text-text-muted">
            {formatBytes(attachment.size)}
          </span>
        </span>
        <span className="flex shrink-0 items-center">
          {attachment.kind === "text" ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="message-file-preview"
              aria-label={preview === null ? PREVIEW_LABEL : HIDE_PREVIEW_LABEL}
              aria-expanded={preview !== null}
              title={preview === null ? PREVIEW_LABEL : HIDE_PREVIEW_LABEL}
              onClick={togglePreview}
            >
              <Icon name="preview" />
            </Button>
          ) : null}
          {local ? (
            <>
              <Button type="button" variant="ghost" size="icon-sm" data-testid="message-file-open" aria-label={`Open ${attachment.name}`} title="Open" onClick={() => open(false)}>
                <Icon name="external" />
              </Button>
              <Button type="button" variant="ghost" size="icon-sm" data-testid="message-file-reveal" aria-label={`Show ${attachment.name} in Finder`} title="Show in Finder" onClick={() => open(true)}>
                <Icon name="folderOpen" />
              </Button>
            </>
          ) : null}
        </span>
      </div>
      {preview === null || preview === "loading" ? null : (
        <pre
          data-testid="message-file-preview-text"
          className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-2 p-2 font-mono text-ui-xs leading-4 text-text"
        >
          {preview === "failed" ? PREVIEW_FAILED_COPY : `${preview.text}${preview.truncated ? "\n…" : ""}`}
        </pre>
      )}
    </div>
  );
}

/** A thought's row, quieter than a step's. The turn's live line says "Thinking"; the row only names itself meanwhile. */
function ReasoningRow() {
  const { isStreaming, duration } = useReasoning();
  const words = isStreaming || duration === 0 ? "Reasoning" : duration === undefined ? "Thought" : `Thought for ${spentTime(duration * 1000)}`;
  return <StepTrigger quiet glyph={<WorkGlyph icon="thought" />} words={<StepWordsLine label={words} />} />;
}

function ReasoningPart({ id, text, streaming, scopeId, turnOpen }: { id: string; text: string; streaming: boolean; scopeId: string; turnOpen: boolean }) {
  // Frozen at mount: AI Elements auto-closes only while defaultOpen is true,
  // so a block that streamed live collapses once, and a historical one starts closed.
  const plain = useContext(PlainSteps);
  const [openAtMount] = useState(streaming && !plain);
  const row = useRef<HTMLDivElement>(null);
  useArrival(id, row);
  return (
    <div ref={row} data-rail="quiet" data-testid="reasoning">
      <Reasoning isStreaming={streaming} defaultOpen={openAtMount} className="flex flex-col">
        <ReasoningRow />
        <ReasoningContent className={plain ? "px-4 pb-3" : undefined} scopeId={scopeId} streaming={streaming} holdDiagrams={turnOpen}>
          {text}
        </ReasoningContent>
      </Reasoning>
    </div>
  );
}

const AWAITING_APPROVAL_COPY = "Waiting for your approval";
const AWAITING_ANSWER_COPY = "Waiting for your answer";
const AWAITING_PLAN_COPY = "Waiting for you to review the plan";
const Part = memo(function Part({
  threadId,
  turnId,
  part,
  streaming,
  agentLabel,
  turnState,
}: {
  threadId: string;
  turnId: string;
  part: PartView;
  /** This part is the one still receiving deltas. */
  streaming: boolean;
  agentLabel: string;
  turnState: TurnState;
}) {
  // Diagrams wait for the whole turn; partial-syntax handling and disabled copy buttons apply only
  // to the part receiving deltas, so a finished part's code and tables stay copyable meanwhile.
  const turnOpen = turnState === "running";
  // Paths in the text are read from this chat's checkout. One object per thread: a new one every
  // render would re-render every consumer below on each streamed delta.
  const pathScope = useMemo(() => ({ projectId: null, threadId }), [threadId]);
  const pageThere = usePageThere(threadId);
  switch (part.kind) {
    case "text":
      return (
        // Not resolved while its own text still streams, so a half-typed path is never requested.
        <AgentMediaProvider threadId={threadId} resolve={!streaming}>
          <CodeRunThreadContext.Provider value={threadId}>
          <PathScopeContext.Provider value={pathScope}>
          <PageThereContext.Provider value={pageThere}>
          <RichMarkdown
            text={part.text}
            scopeId={`${turnId}-${part.partId}`}
            streaming={streaming}
            holdDiagrams={turnOpen}
            variant="turn"
            components={agentImages}
            extraRemarkPlugins={agentTextExtraRemarkPlugins}
          />
          </PageThereContext.Provider>
          </PathScopeContext.Provider>
          </CodeRunThreadContext.Provider>
          <AgentMediaStrip text={part.text} />
        </AgentMediaProvider>
      );
    case "reasoning":
      return (
        <ReasoningPart id={part.partId} text={part.text} streaming={streaming} scopeId={`${turnId}-${part.partId}`} turnOpen={turnOpen} />
      );
    case "tool":
      return (
        <>
          {isConsultPart(part) ? <ConsultRow part={part} turnOpen={turnOpen} /> : <ToolRow part={part} turnOpen={turnOpen} />}
          {/* A page the agent wrote or published: behind the live line or the fold only its row stays, its Render or card stands in the turn. */}
          {part.parent !== undefined ? (
            <>
              <HtmlFileRender threadId={threadId} part={part} />
              <ArtifactCard threadId={threadId} part={part} />
            </>
          ) : null}
          {/* MCP Apps: the call's view, as soon as the tool runs. */}
          {part.app !== undefined ? <McpAppView threadId={threadId} part={part} turnState={turnState} /> : null}
        </>
      );
    case "approval":
      // An unanswered request in a running turn is pinned above the composer (`PendingApprovals`);
      // the turn keeps only the answered (or cancelled) card, in its place in the history.
      if (part.decision === null && (turnOpen || part.app === true)) return null;
      return <ApprovalCard threadId={threadId} part={part} agentLabel={agentLabel} turnState={turnState} />;
    case "notice":
      if (part.job !== undefined) return <JobEnded threadId={threadId} job={part.job} />;
      return (
        <div data-testid="turn-notice" className="text-sm text-text-muted">
          {part.text}
        </div>
      );
  }
});

const partKey = (part: PartView): string => {
  switch (part.kind) {
    case "text":
    case "reasoning":
      return `${part.kind}:${part.partId}`;
    case "tool":
      return `tool:${part.toolCallId}`;
    case "approval":
      return `approval:${part.requestId}`;
    case "notice":
      return `notice:${part.seq}`;
  }
};

/** The small line above a message (UI v3 `.cm-label`): muted 12 px, medium. */
const LABEL_CLASS = "inline-flex min-w-0 items-center gap-1.5 text-ui-sm font-medium text-text-muted";

/**
 * AFT-651: the divider above the first turn on the agent the chat switched to: "Codex took over
 * from Claude". It opens to say what the new agent was given of the thread so far.
 */
function AgentSwitchedLine({ threadId, switched }: { threadId: string; switched: AgentSwitchedView }) {
  const agents = useAgents();
  const [open, setOpen] = useState(false);
  const name = (agent: AgentSwitchedView["fromAgent"]) => agents.find((a) => a.id === agent)?.label ?? agent;
  const thread = useThreadMeta(threadId);
  const project = useWorkspaceSelector((w) => w?.projects.find((p) => p.project.id === thread?.projectId)?.project.name);
  const head = useProjectHead(thread?.projectId ?? "", thread?.worktree === undefined ? null : threadId, open ? "open" : "closed");
  const handed: ReadonlyArray<{ icon: IconName; title: string; detail: ReactNode; testId?: string }> = [
    ...(switched.summarizedTurns === 0
      ? []
      : [{ icon: "edit" as const, title: `Summary of ${switched.summarizedTurns} earlier ${switched.summarizedTurns === 1 ? "message" : "messages"}`, detail: switched.summary, testId: "agent-switched-summary" }]),
    ...(switched.recentTurns === 0
      ? []
      : [{ icon: "chat" as const, title: switched.recentTurns === 1 ? "The last message and reply" : `The last ${switched.recentTurns} messages and replies`, detail: "Word for word" }]),
    {
      icon: "folder",
      title: "The same folder and branch",
      detail: (
        <>
          {project}
          {head?.state !== "branch" ? null : (
            <>
              , <span className="font-mono text-ui-sm">{head.name}</span>
            </>
          )}
        </>
      ),
    },
  ];
  const text = `${name(switched.toAgent)} took over from ${name(switched.fromAgent)}`;
  const rule = <span aria-hidden="true" className="h-px flex-1 bg-sidebar-line" />;
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid="agent-switched" className="group/switched flex flex-col gap-3">
      <div role="separator" aria-label={text} className="flex items-center gap-3">
        {rule}
        <CollapsibleTrigger
          data-testid="agent-switched-toggle"
          onClick={(e) => announceReaderJump(e.currentTarget)}
          className="flex min-h-6 min-w-0 items-center gap-2 rounded-sm px-1 text-ui-base text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring"
        >
          <AgentMark kind={switched.toAgent} className="size-4 [&_svg]:size-3" />
          <span className="min-w-0 truncate">{text}</span>
          <Icon name="chevronDown" size="sm" aria-hidden className="shrink-0 transition-transform duration-(--motion-fast) group-data-[state=open]/switched:rotate-180" />
        </CollapsibleTrigger>
        {rule}
      </div>
      <CollapsibleContent>
        <ul data-testid="agent-switched-details" className="flex flex-col divide-y divide-sidebar-line rounded-card border border-sidebar-line bg-surface">
          {handed.map((row) => (
            <li key={row.title} className="flex gap-3 px-4 py-3">
              <Icon name={row.icon} size="sm" aria-hidden className="mt-0.5 shrink-0 text-text-muted" />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-ui-base">
                <span className="font-medium text-text">{row.title}</span>
                <div data-testid={row.testId} className="max-h-64 overflow-auto break-words whitespace-pre-wrap text-text-muted">
                  {row.detail}
                </div>
              </div>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** "Claude · Opus 5.5" with the agent's mark, above a reply whose agent or model changed. */
function AgentLine({ agent, model }: { agent: NonNullable<TurnView["agent"]>; model: string | null }) {
  const info = useAgents().find((a) => a.id === agent);
  const name = info?.label ?? agent;
  const text = model === null ? name : `${name} · ${modelLabelOf(info, model)}`;
  return (
    <span data-testid="turn-agent-label" className={LABEL_CLASS}>
      <AgentMark kind={agent} className="size-4 [&_svg]:size-3" />
      <span className="truncate">{text}</span>
    </span>
  );
}

/** "W · Work account", above a message sent with another account than the one before. */
function AccountLine({ accountId }: { accountId: string }) {
  const found = useAccounts()?.find((a) => a.id === accountId);
  if (found === undefined) return null;
  const name = accountLabel(found);
  return (
    <span data-testid="turn-account-label" className={LABEL_CLASS}>
      <span
        aria-hidden="true"
        className="flex size-4 shrink-0 items-center justify-center rounded-sm bg-s3-fill-2 text-ui-xs leading-none font-bold text-text uppercase"
      >
        {name.slice(0, 1)}
      </span>
      <span className="truncate">{name}</span>
    </span>
  );
}

/** Under a sub-thread's first message: the thread it came from, a click away. */
function FromParent({ threadId, turnId }: { threadId: string; turnId: string }) {
  const parentId = useWorkspaceSelector(useCallback(() => getThreadMeta(threadId)?.parentThreadId ?? null, [threadId]));
  const parent = useThreadMeta(parentId);
  const first = useThreadSelector(threadId, useCallback((view: ThreadView) => view.turns[0]?.turnId === turnId, [turnId]));
  if (parent === undefined || !first) return null;
  return (
    <button type="button" data-testid="from-parent" className="mt-0.5 text-ui-sm text-text-muted outline-none in-data-[testid=side-thread]:hidden hover:text-text focus-visible:ring-1 focus-visible:ring-ring" onClick={() => openThread(parent.id, parent.projectId)}>
      From {parent.title}
    </button>
  );
}

const SUMMED_UP = "Older messages were summed up";

/** What sending the message being edited would take back. */
const FADED = "opacity-35 transition-opacity duration-(--motion-fast)";

interface DrawnIn {
  readonly threadId: string;
  readonly turn: TurnView;
  readonly agentLabel: string;
}

/** Whether a subagent's report adds to its steps: it is often their last message again. */
const hasReport = ({ part, children }: SubagentSegment): boolean => {
  const last = children.at(-1);
  return part.output !== null && !(last?.kind === "part" && last.part.kind === "text" && last.part.text.trim() === part.output.trim());
};

function SubagentReport({ turn, segment: { part } }: { turn: TurnView; segment: SubagentSegment }) {
  if (part.output === null) return null;
  if (part.isError) return <p className="whitespace-pre-wrap break-words text-sm text-danger">{part.output}</p>;
  return <RichMarkdown text={part.output} scopeId={`${turn.turnId}-report-${part.toolCallId}`} streaming={false} holdDiagrams={false} variant="turn" />;
}

/** A level of the turn: parts, folded commands, and a subagent's own subagents with their steps inside. */
const isConsult = (s: PartSegment): boolean => s.kind === "part" && isConsultPart(s.part);

/** Questions to other agents asked one after another, before anything else was done, are drawn as one. */
const consultRuns = (list: readonly PartSegment[]): readonly (PartSegment | { kind: "consults"; parts: ToolPart[] })[] => {
  const out: (PartSegment | { kind: "consults"; parts: ToolPart[] })[] = [];
  for (const s of list) {
    const last = out.at(-1);
    if (s.kind === "part" && isConsultPart(s.part) && last !== undefined) {
      if (last.kind === "consults") {
        last.parts.push(s.part);
        continue;
      }
      // At once: asked before the one above had its answer.
      if (last.kind === "part" && isConsultPart(last.part) && s.part.at !== undefined && (last.part.endedAt === undefined || last.part.endedAt > s.part.at)) {
        out[out.length - 1] = { kind: "consults", parts: [last.part, s.part] };
        continue;
      }
    }
    out.push(s);
  }
  return out;
};

/** Who works in a turn: its own agent, or the thread's while the turn does not name one. */
const useTurnAgent = (threadId: string, turn: TurnView | undefined): AgentId => {
  const agent = useWorkspaceSelector(useCallback(() => getThreadMeta(threadId)?.agent, [threadId]));
  return turn?.agent ?? agent ?? "claude";
};

const drawSegments = (at: DrawnIn, list: readonly PartSegment[]): ReactNode => {
  const { threadId, turn, agentLabel } = at;
  const running = turn.state === "running";
  const lastIndex = turn.parts.length - 1;
  return consultRuns(list).map((s) => {
    if (s.kind === "consults") return <ConsultGroup key={`consults:${s.parts[0]!.toolCallId}`} parts={s.parts} turnOpen={running} />;
    if (s.kind === "batch") return <BatchRow key={`batch:${s.parts[0]!.toolCallId}`} kind={s.batch} parts={s.parts} turnOpen={running} />;
    if (s.kind === "subagent") {
      return (
        <SubagentGroup
          key={`subagent:${s.part.toolCallId}`}
          part={s.part}
          steps={s.steps}
          turnOpen={running}
          report={hasReport(s) ? <SubagentReport turn={turn} segment={s} /> : null}
        >
          {drawSegments(at, s.children)}
        </SubagentGroup>
      );
    }
    return (
      <Part
        key={partKey(s.part)}
        threadId={threadId}
        turnId={turn.turnId}
        part={s.part}
        streaming={running && s.index === lastIndex}
        agentLabel={agentLabel}
        turnState={turn.state}
      />
    );
  });
};

/** A subagent on its own (the side panel): what it was asked, its steps, its report. */
export function SubagentPage({ threadId, toolCallId }: { threadId: string; toolCallId: string }) {
  const select = useCallback((view: ThreadView) => view.turns.findLast((t) => t.parts.some((p) => p.kind === "tool" && p.toolCallId === toolCallId)), [toolCallId]);
  const turn = useThreadSelector(threadId, select);
  const agent = useTurnAgent(threadId, turn);
  const own = useMemo(() => turn?.parts.filter((p) => "parent" in p && p.parent === toolCallId), [turn, toolCallId]);
  const segment = useMemo(() => (turn === undefined ? undefined : segmentParts(turn.parts, own === undefined || turn.state !== "running" ? null : liveCall(own, toolCallId)).find((s) => s.kind === "subagent" && s.part.toolCallId === toolCallId)), [turn, own, toolCallId]);
  if (turn === undefined || segment?.kind !== "subagent") return <p className="m-auto text-ui-base text-text-muted">This helper is gone.</p>;
  const { part } = segment;
  const prompt = stringField(part, "prompt");
  const running = part.output === null && turn.state === "running";
  return (
    <div data-testid="subagent-page" className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 py-5 text-ui-md selection:bg-text/20">
      {prompt === undefined ? null : (
        <p data-testid="subagent-prompt" className="m-0 ml-auto max-w-9/10 rounded-xl bg-s3-fill px-3.5 py-2.5 leading-5.25 break-words whitespace-pre-wrap text-text">
          {prompt}
        </p>
      )}
      <div data-testid="subagent-steps" className="am-rail flex min-w-0 flex-col text-text">
        {drawSegments({ threadId, turn, agentLabel: subagentTitle(part) }, segment.children)}
      </div>
      {!hasReport(segment) ? null : (
        <div data-testid="subagent-report" className="min-w-0 text-text">
          <SubagentReport turn={turn} segment={segment} />
        </div>
      )}
      {running ? <TurnRunning turnId={`sub:${toolCallId}`} agent={agent} startedAt={isRemoteWindow() ? undefined : part.at} {...activityLine(own ?? [])} /> : null}
    </div>
  );
}

const NO_SUBAGENTS: readonly SubagentSegment[] = [];

/** How far the agent's list got, at the far end of a finished turn's folded line. */
function TasksDone({ tasks }: { tasks: NonNullable<ReturnType<typeof turnTasks>>["tasks"] }) {
  return (
    <span data-testid="turn-tasks-summary" className="ml-auto flex shrink-0 items-center gap-2.5 pl-4 text-ui-sm text-text-muted tabular-nums">
      <TaskProgress tasks={tasks} className="w-22 @max-sm/panel:hidden" />
      {doneOf(tasks)}
    </span>
  );
}

/** "1 of 3 done" while the turn waits for several subagents; null when it does something else. */
const threadsLabel = (segments: readonly PartSegment[]): string | null => {
  const started = segments.filter((s) => s.kind === "subagent");
  const done = started.filter((s) => s.part.output !== null).length;
  return started.length < 2 || done === started.length ? null : `${done} of ${started.length} done`;
};

interface TurnProps {
  threadId: string;
  turn: TurnView;
  agentLabel: string;
  /** The turn's failure offers a Retry (see `isRetryable` in turn-list.tsx). */
  retryable: boolean;
  /** The agent or model changed since the turn before: the reply names them (`turnLabels`). */
  showAgent?: boolean;
  /** The account changed since the turn before: the message names it. */
  showAccount?: boolean;
  /** AFT-620: the thread's known command names; only these show as a command chip. */
  knownCommands?: ReadonlyMap<string, CommandSource>;
}

function TurnImpl({ threadId, turn, agentLabel, retryable, showAgent = false, showAccount = false, knownCommands }: TurnProps) {
  if (DIAGNOSTICS_ENABLED) turnRenders.set(turn.turnId, (turnRenders.get(turn.turnId) ?? 0) + 1);
  const running = turn.state === "running";
  const bot = useBotOf(threadId);
  const place = useSetupPlace(bot, threadId, turn.turnId);
  const agent = useTurnAgent(threadId, turn);
  const edit = useEdit(threadId, turn.turnId);
  const afterEdit = useAfterEdit(threadId, turn.turnId);
  const waitingOn = running ? turn.parts.filter((p) => p.kind === "approval" && p.decision === null) : [];
  const awaitingApproval = waitingOn.length > 0;
  // Only questions open (Claude's AskUserQuestion): it waits for an answer, not an approval.
  const awaitingAnswer = awaitingApproval && waitingOn.every((p) => p.kind === "approval" && p.toolName === QUESTION_TOOL);
  // Only a plan open (plan mode's ExitPlanMode): it waits for the owner to review it.
  const awaitingPlan = awaitingApproval && waitingOn.every((p) => p.kind === "approval" && p.toolName === PLAN_TOOL);
  const plan = useMemo(() => turnTasks(turn.parts), [turn.parts]);
  // On a task: its card says what goes on, for how long, and holds Stop. The live line is not drawn.
  const onTask = running && plan !== null && plan.tasks.some((t) => t.status === "in_progress");
  // The call the live line speaks for: its row takes that line's place once it is done.
  // While helpers work it counts them instead, and every other call keeps its row.
  const helpers = useMemo(() => threadsLabel(segmentParts(turn.parts)), [turn.parts]);
  const live = running && !awaitingApproval && !onTask && helpers === null ? liveCall(turn.parts) : null;
  const segments = useMemo(() => segmentParts(turn.parts, live), [turn.parts, live]);
  const rowIds = useMemo(() => turn.parts.flatMap((p) => (p === live ? [] : p.kind === "tool" ? [p.toolCallId] : p.kind === "reasoning" ? [p.partId] : [])), [turn.parts, live]);
  const arrived = useArrivals(running, rowIds);
  const doing = activityLine(turn.parts);
  const onComments = useMemo(() => (running ? commentsProgress(turn) : null), [running, turn]);
  const waiting = awaitingApproval ? (awaitingAnswer ? AWAITING_ANSWER_COPY : awaitingPlan ? AWAITING_PLAN_COPY : AWAITING_APPROVAL_COPY) : undefined;
  const page = useMemo(() => pageOfTurn(turn.parts, running), [turn.parts, running]);
  const byTask = useMemo(() => (plan === null ? null : segmentsByTask(segments, plan)), [segments, plan]);
  const renderSegments = (list: readonly PartSegment[]): ReactNode => drawSegments({ threadId, turn, agentLabel }, list);
  /**
   * One flat, keyed list, so the text a turn ends on keeps its place (and its element) when the
   * turn's work folds away above it.
   */
  const renderBody = (): ReactNode[] => {
    // A key of its own while it runs: the card stands elsewhere then, and one that moved would move an app's view.
    const pageCard = page === null ? null : <PageCard key={running ? `page-card:live:${page.at}` : "page-card"} threadId={threadId} page={page} running={running} />;
    if (!running) {
      const { work: all, threads, shown, answered, pages, artifacts } = splitTurn(segments);
      const tasks = plan === null ? null : segmentsByTask(all, plan);
      const work = tasks === null ? all : tasks.rest;
      // A turn that stopped early, or said nothing, opens on what it did, unless its card (a
      // restart, a limit, an account) already says why and what is kept.
      const explained = marker !== null && marker.kind !== "stopped" && marker.kind !== "no-reply" && !(marker.kind === "failed" && turn.failureReason === null);
      const open = all.length > 0 && !explained && (turn.state !== "completed" || !answered);
      return [
        all.length === 0 ? null : (
          <Fold key="work" id={turn.turnId} label={webWorkText(all) ?? workedText(turn)} byDefault={open} beside={bot === undefined ? undefined : <KeysUsed turn={turn} />} end={plan === null ? undefined : <TasksDone tasks={plan.tasks} />}>
            {work.length === 0 ? null : <StepsBox>{renderSegments(work)}</StepsBox>}
            {plan === null || tasks === null ? null : (
              <TaskCard id={turn.turnId} tasks={plan.tasks} stepsOf={tasks.of} turn={turn.state === "completed" ? "over" : "stopped"}>
                {renderSegments}
              </TaskCard>
            )}
          </Fold>
        ),
        <SubThreads key="threads" threadId={threadId} turn={turn} subagents={threads} children={false} />,
        ...pages.map((p) => <HtmlFileRender key={`page:${p.toolCallId}`} threadId={threadId} part={p} />),
        pageCard,
        ...artifacts.map((p) => <ArtifactCard key={`artifact:${p.toolCallId}`} threadId={threadId} part={p} />),
        ...(renderSegments(shown) as ReactNode[]),
        // Threads of their own work on after the turn: they follow what it said about them.
        <SubThreads key="own-threads" threadId={threadId} turn={turn} subagents={NO_SUBAGENTS} />,
        sources.length === 0 ? null : <SourceCards key="sources" sources={sources} />,
      ];
    }
    const out: ReactNode[] = [];
    let started: SubagentSegment[] = [];
    const flushThreads = (): void => {
      if (started.length === 0) return;
      out.push(<SubThreads key={`threads:${started[0]!.part.toolCallId}`} threadId={threadId} turn={turn} subagents={started} children={false} />);
      started = [];
    };
    let said: PartSegment[] = [];
    const flushSaid = (): void => {
      if (said.length === 0) return;
      out.push(...(renderSegments(said) as ReactNode[]));
      said = [];
    };
    // Pages and artifacts stay on show where they were made: only their rows are behind the live line.
    const kept = splitTurn(segments);
    const keepOnShow = (s: PartSegment): void => {
      const calls = s.kind === "batch" ? s.parts : s.kind === "part" && s.part.kind === "tool" ? [s.part] : [];
      if (calls.some((p) => kept.pages.includes(p) || kept.artifacts.includes(p))) {
        flushSaid();
        flushThreads();
      }
      // Keys of their own while it runs: a finished turn draws them over an app's view, which must not move.
      for (const p of calls) {
        if (kept.pages.includes(p)) out.push(<HtmlFileRender key={`page:live:${p.toolCallId}`} threadId={threadId} part={p} />);
        if (kept.artifacts.includes(p)) out.push(<ArtifactCard key={`artifact:live:${p.toolCallId}`} threadId={threadId} part={p} />);
      }
    };
    /** The agent's list has the live line's place: what is not under a task is one click away over it. */
    const pushCard = (): void => {
      if (onTask) stepsAt = out.length;
      out.push(card);
    };
    let stepsAt = 0;
    const card =
      plan === null || byTask === null ? null : (
        <TaskCard
          key="tasks"
          id={turn.turnId}
          tasks={plan.tasks}
          stepsOf={new Map([...byTask.of].map(([key, list]) => [key, list.filter((s) => !isConsult(s))]))}
          turn={awaitingApproval ? "waiting" : "running"}
          live={
            onTask
              ? {
                  turnId: turn.turnId,
                  startedAt: isRemoteWindow() ? undefined : turn.startedAt,
                  activity: waiting ?? doing.label,
                  doing: doing.label,
                  onStop: () => void interrupt(threadId),
                }
              : undefined
          }
        >
          {renderSegments}
        </TaskCard>
      );
    // Every task done: what the agent says next follows the card.
    const closed = plan !== null && plan.tasks.every((t) => t.status === "completed") ? turn.parts.findLastIndex((_, i) => plan.wrote(i)) : null;
    let drawn = card === null;
    let pageDrawn = pageCard === null;
    const rest = new Set(byTask?.rest ?? segments);
    const underTask = new Set([...(byTask?.of.values() ?? [])].flat());
    for (const s of segments) {
      if (underTask.has(s) && !isConsult(s)) {
        if (said.length > 0 && isConsult(said.at(-1)!)) flushSaid();
        keepOnShow(s);
        continue;
      }
      // A write of the list itself: the card shows it.
      if (!rest.has(s) && !underTask.has(s)) continue;
      if (!drawn && closed !== null && s.index > closed) {
        flushSaid();
        flushThreads();
        pushCard();
        drawn = true;
      }
      // An open request is drawn above the composer, not here: it never breaks a run of steps.
      if (s.kind === "part" && s.part.kind === "approval" && s.part.decision === null) continue;
      // The page's card stands where the first one opened, and speaks for what the agent does there.
      if (page !== null && s.kind === "part" && s.index >= page.at && inPageCard(s.part, page)) {
        if (!pageDrawn) {
          flushSaid();
          flushThreads();
          out.push(pageCard);
          pageDrawn = true;
        }
        continue;
      }
      if (s.kind === "subagent") {
        flushSaid();
        started.push(s);
        continue;
      }
      // Two agents talking stay in view; every other call is behind the live line.
      if (roleOf(s) === "work" && !isConsult(s)) {
        // Questions with work between them were not asked at once.
        if (said.length > 0 && isConsult(said.at(-1)!)) flushSaid();
        liveSteps.push(s);
        keepOnShow(s);
      } else {
        flushThreads();
        said.push(s);
      }
    }
    flushSaid();
    flushThreads();
    // Opened as part of a task, whose steps are in the task's card.
    if (!pageDrawn) out.push(pageCard);
    // The keys keep their order once the turn ends: a row that jumps ahead makes React move an app's
    // view (mcp-app-view.tsx), and a moved iframe loads again, empty.
    out.push(<SubThreads key="own-threads" threadId={threadId} turn={turn} subagents={NO_SUBAGENTS} />);
    if (!drawn) pushCard();
    if (onTask && liveSteps.length > 0) {
      out.splice(
        stepsAt,
        0,
        <Fold key="steps" id={`${turn.turnId}:live`} label={`${liveSteps.length} ${liveSteps.length === 1 ? "step" : "steps"}`} testId="turn-steps-so-far">
          <StepsBox live>{renderSegments(liveSteps)}</StepsBox>
        </Fold>,
      );
    }
    return out;
  };
  const sources = useMemo(() => (running ? [] : turnSources(turn.parts)), [running, turn.parts]);
  const sourceNumbers = useMemo(() => (sources.length === 0 ? null : new Map(sources.map((s, i) => [sourceKey(s.url), i + 1]))), [sources]);
  const copyText = useMemo(() => (running ? "" : assistantText(turn.parts)), [running, turn.parts]);
  const marker = useMemo(() => turnEndMarker(turn, agentLabel), [turn, agentLabel]);
  const source = useSource(threadId, turn.turnId);
  useEffect(() => {
    schedulePreloadHighlighter();
  }, []);
  useEffect(() => {
    if (!running) forgetTurnStart(turn.turnId);
  }, [running, turn.turnId]);
  // Derived, never stored: the composer compacted the tags to the attachments' order on send.
  const tags = useMemo(() => sentTags(turn.userAttachments), [turn.userAttachments]);
  // AFT-587 / AFT-620: a message that is a known command shows it as a chip, its arguments after it.
  // Plain text like `/tmp is full` is not in the thread's catalog and stays plain text.
  // Said on a design's canvas: where, over the owner's own words.
  const note = useMemo(() => designNoteOf(turn.userText), [turn.userText]);
  // A design handed to the agent: its card, over the owner's own note.
  const build = useMemo(() => designBuildOf(turn.userText), [turn.userText]);
  // What was selected on a page, with its pictures (not shown again with the files).
  const picked = useMemo(() => pagePicksOf(turn.userText), [turn.userText]);
  const pictures = useMemo(() => new Set(picked?.picks.map((p) => (p.image ?? 0) - 1)), [picked]);
  // Comments on changed lines, over what the owner said with them.
  const commented = useMemo(() => lineCommentsOf(turn.userText), [turn.userText]);
  /** "Fix it" on a pull request: the message itself is for the agent. */
  const fix = useMemo(() => pullFixWord(turn.userText), [turn.userText]);
  const { quote, text: userText } = useMemo(() => splitQuote(fix ?? build?.note ?? note?.text ?? commented?.text ?? picked?.text ?? turn.userText), [fix, build, note, commented, picked, turn.userText]);
  const userCommand = useMemo(() => {
    const parsed = parseCommand(userText);
    return parsed !== null && knownCommands !== undefined && knownCommands.has(parsed.name) ? parsed : null;
  }, [userText, knownCommands]);
  const userSegments = useMemo(
    () => splitTags(userCommand === null ? userText : userText.trim().slice(userCommand.name.length + 1).trimStart(), tags),
    [userText, tags, userCommand],
  );
  /** What a running turn did, outside its tasks: behind its live line. Filled as the body is drawn. */
  const liveSteps: PartSegment[] = [];
  const planning = bot !== undefined && place.talk;
  const body = planning ? null : renderBody();
  /** A shared bot's conversation says who wrote each message. */
  const beside = bot !== undefined && isShared(bot);
  return (
    <div className={cn("flex flex-col gap-5", afterEdit && FADED)} data-turn-state={turn.state}>
      {turn.switched === undefined ? null : <AgentSwitchedLine threadId={threadId} switched={turn.switched} />}
      {turn.cause === undefined ? null : turn.cause.kind !== "try" ? <BotCauseLine cause={turn.cause} at={turn.startedAt} /> : null}
      <div className={cn("group/user flex flex-col items-end gap-1", turn.cause !== undefined && "hidden")}>
      {showAccount && turn.accountId !== null ? <AccountLine accountId={turn.accountId} /> : null}
      {edit === null ? null : <MessageEditor threadId={threadId} edit={edit} attachments={turn.userAttachments.length} />}
      {note === null || edit !== null ? null : (
        <span data-testid="message-design-note" className="flex max-w-[72%] items-center gap-1.5 text-ui-sm text-text-muted">
          <Icon name={note.commentId === undefined ? "select" : "chatCircle"} size="sm" aria-hidden />
          <span className="truncate">{note.label}</span>
        </span>
      )}
      {source === undefined || edit !== null ? null : <SourceCard source={source} />}
      {/* A soft fill, 14 px round, at most 72 % of the column. */}
      {beside && edit === null && source === undefined ? <BotAuthorName bot={bot} actor={turn.userActor} /> : null}
      <Message from="user" data-testid="message-user" className={cn("relative w-fit max-w-[72%]", beside && "mr-10", (edit !== null || source !== undefined) && "hidden")}>
        <MessageContent className="group-[.is-user]:rounded-xl group-[.is-user]:bg-s3-fill group-[.is-user]:px-3.5 group-[.is-user]:py-2.5 group-[.is-user]:leading-5.25">
          {build === null ? null : <DesignBuildCard threadId={threadId} build={build} />}
          {picked === null ? null : <SentPicks picks={picked.picks} attachments={turn.userAttachments} />}
          {turn.userAttachments.length > pictures.size ? (
            <div className="mb-2 grid grid-cols-2 gap-2">
              {turn.userAttachments.map((a, i) =>
                pictures.has(i) ? null : a.kind === "image" || a.kind === "video" ? (
                  <div key={a.id} className="relative min-w-0">
                    <UserAttachment attachment={a} />
                    <AttachmentTag tag={tags[i] ?? ""} className="pointer-events-none absolute left-1.5 top-1.5" />
                  </div>
                ) : (
                  <FileCard key={a.id} attachment={a} tag={tags[i] ?? ""} />
                ),
              )}
            </div>
          ) : null}
          {commented === null ? null : <SentLineComments threadId={threadId} comments={commented.comments} />}
          {quote === null ? null : (
            <span data-testid="message-quote" className="flex items-start gap-2 text-ui-base text-text-muted" title={quote}>
              <Icon name="reply" size="sm" aria-hidden className="mt-0.5" />
              <span className="line-clamp-2 min-w-0">{quote}</span>
            </span>
          )}
          {userText === "" ? null : (
            <span data-testid="message-user-text" className="whitespace-pre-wrap break-words" onCopy={copySentWords}>
              {userCommand === null ? null : (
                <span data-testid="message-command" className="mr-1.5 inline-flex align-middle">
                  <Token tone={commandTone(knownCommands?.get(userCommand.name) ?? "builtin", turn.agent ?? undefined)} icon={<CommandIcon source={knownCommands?.get(userCommand.name) ?? "builtin"} agent={turn.agent ?? "claude"} />}>
                    /{userCommand.name}
                  </Token>
                </span>
              )}
              {userSegments.map((s, i) => (s.tag ? <AttachmentTag key={i} tag={s.text} /> : splitMentions(s.text).map((m, n) => (m.mention === null ? m.text : <MentionChip key={`${i}:${n}`} mention={m.mention} />))))}
            </span>
          )}
          {/* Attribution (remote-access Task 11): a message another Mac sent, named as this Mac stored it. */}
          {turn.userActor === null || beside ? null : (
            <span data-testid="message-actor" className="mt-1 block text-xs text-text-muted">
              {actorLine(turn.userActor)}
            </span>
          )}
        </MessageContent>
        <UserActions threadId={threadId} turn={turn} />
        {beside ? <BotAuthorAvatar bot={bot} actor={turn.userActor} /> : null}
      </Message>
      <FromParent threadId={threadId} turnId={turn.turnId} />
      <FromOutside turnId={turn.turnId} />
      </div>
      <div className={cn("flex flex-col gap-5", edit !== null && FADED)}>
      <SourceNumbersContext.Provider value={sourceNumbers}>
      <ReaderJumpContext.Provider value={announceReaderJump}>
        {showAgent && turn.agent !== null ? (
          <div className="-mb-2.5 flex">
            <AgentLine agent={turn.agent} model={turn.model} />
          </div>
        ) : null}
        <Message from="assistant" data-testid="message-assistant" className="max-w-full">
          <MessageContent className="w-full gap-4 overflow-visible">
            <TurnAgentContext.Provider value={agent}>
              <ArrivalsContext.Provider value={arrived}>{body}</ArrivalsContext.Provider>
            </TurnAgentContext.Provider>
            {planning ? <BotTalkTurn bot={bot} turn={turn} said={running ? null : renderSegments(splitTurn(segments).shown)} /> : null}
            {bot === undefined || planning ? null : <BotShown bot={bot} turn={turn} last={place.last} />}
            {running && !onTask && !planning && !(beside && awaitingApproval) ? (
              <TurnRunning
                turnId={turn.turnId}
                agent={agent}
                startedAt={isRemoteWindow() ? undefined : turn.startedAt}
                label={helpers ?? (onComments === null ? doing.label : `Working on your comments, ${onComments.done} of ${onComments.of} done`)}
                steps={liveSteps.length === 0 ? null : <ArrivalsContext.Provider value={arrived}><StepsBox live>{renderSegments(liveSteps)}</StepsBox></ArrivalsContext.Provider>}
                onStop={() => void interrupt(threadId)}
                waiting={waiting}
              />
            ) : null}
            {picked === null ? null : <PickChanges turnId={turn.turnId} text={turn.userText} running={running} agent={agentLabel} />}
            {running ? null : <OutsideHasAnswer turnId={turn.turnId} />}
            {running ? null : <AnsweredInSlack source={source} />}
            <LastTurnPulls threadId={threadId} turnId={turn.turnId} startedAt={turn.startedAt} />
            {running ? null : <TurnFoot threadId={threadId} turn={turn} />}
            {/* The bot says itself that it stopped, unless the account is why. */}
            {marker === null || (planning && bot?.setup.problem != null && marker.kind !== "rate-limited" && turn.failureReason == null) ? null : <TurnEnd threadId={threadId} turn={turn} marker={marker} live={retryable} />}
          </MessageContent>
        </Message>
      </ReaderJumpContext.Provider>
      </SourceNumbersContext.Provider>
      {/* A turn cut short ends in its card, with the ways on; its actions show only where they carry its usage. */}
      {bot === undefined ? null : <BotAfterTurn bot={bot} turn={turn} place={place} />}
      {running || bot !== undefined || (turn.usage === null && (copyText === "" || (marker !== null && marker.kind !== "stopped"))) ? null : (
        <MessageActions threadId={threadId} turn={turn} copyText={copyText}>
          <TurnUsage usage={turn.usage} endedAt={turn.endedAt} />
        </MessageActions>
      )}
      {turn.asked === undefined ? null : <PeerAskedNotes threadId={threadId} asked={turn.asked} />}
      {turn.summedUp !== true ? null : (
        <div role="separator" aria-label={SUMMED_UP} data-testid="thread-summed-up" className="flex items-center gap-3 text-ui-base text-text-muted">
          <span aria-hidden="true" className="h-px flex-1 bg-sidebar-line" />
          {SUMMED_UP}
          <span aria-hidden="true" className="h-px flex-1 bg-sidebar-line" />
        </div>
      )}
      </div>
    </div>
  );
}

/** A turn re-renders only when its own view, thread or agent label changed: a delta in the last turn leaves every earlier one alone. */
export const Turn = memo(
  TurnImpl,
  (a, b) =>
    a.turn === b.turn &&
    a.threadId === b.threadId &&
    a.agentLabel === b.agentLabel &&
    a.retryable === b.retryable &&
    a.showAgent === b.showAgent &&
    a.showAccount === b.showAccount,
);
