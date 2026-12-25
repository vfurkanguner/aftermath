import { ArtifactCard } from "./artifact-card";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { accountLabel, actorLine, parseCommand, PLAN_TOOL, QUESTION_TOOL, type MediaSource, type StoredAttachmentRef } from "@aftermath/contracts";
import type { AgentSwitchedView, PartView, TurnState, TurnView } from "@/data/thread-view";
import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { AgentImage, agentTextExtraRemarkPlugins, AgentMediaProvider, AgentMediaStrip } from "@/media/agent-media";
import { mediaLoadFailed, useMediaGrant } from "@/media/grants";
import { MediaView } from "@/media/media-view";
import { useAccounts } from "@/data/accounts";
import { send, useAgents, useThreadMeta } from "@/data/store";
import { AgentMark } from "@/components/agent-mark";
import { modelLabelOf } from "./composer-controls";
import { openAccountTerminal } from "@/dock/panel-openers";
import { ApprovalCard } from "./approval-card";
import { sentTags, splitTags } from "./attachment-tags";
import { AttachmentTag } from "./attachment-tray";
import { fileIconOf, formatBytes } from "./attachment-kind";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { isRemoteWindow } from "@/remote/remote-config";
import { requestSandboxToggle } from "./sandbox-toggle";
import { DIAGNOSTICS_ENABLED } from "@/diagnostics-gate";
import { schedulePreloadHighlighter } from "./highlighter-preload";
import { CodeRunThreadContext, ReaderJumpContext } from "@/markdown/contexts";
import { PathScopeContext } from "@/markdown/local-lookups";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { announceReaderJump } from "./reveal";
import { CommandGroup, SubagentGroup, ToolRow } from "./tool-row";
import { HtmlFileRender } from "@/frames/html-render";
import { McpAppView } from "@/frames/mcp-app-view";
import { assistantText, CopyAction, forgetTurnStart, type PartSegment, segmentParts, TurnRunning } from "./turn-chrome";
import { type TurnEndMarker, turnEndMarker } from "./turn-end";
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

function ReasoningPart({ text, streaming, scopeId, turnOpen }: { text: string; streaming: boolean; scopeId: string; turnOpen: boolean }) {
  // Frozen at mount: AI Elements auto-closes only while defaultOpen is true,
  // so a block that streamed live collapses once, and a historical one starts closed.
  const [openAtMount] = useState(streaming);
  return (
    <div data-testid="reasoning">
      <Reasoning isStreaming={streaming} defaultOpen={openAtMount}>
        <ReasoningTrigger />
        <ReasoningContent scopeId={scopeId} streaming={streaming} holdDiagrams={turnOpen}>
          {text}
        </ReasoningContent>
      </Reasoning>
    </div>
  );
}

const ACCOUNT_REMOVED_COPY = "This chat's account was removed.";
const RETRY_LABEL = "Retry";
const RETRY_WITHOUT_FILES_LABEL = "Retry without attachments";
const RETRY_WITHOUT_FILES_HINT = "The attachments cannot be sent again: attach them again if the agent needs them.";
const AWAITING_APPROVAL_COPY = "Waiting for your approval";
const AWAITING_ANSWER_COPY = "Waiting for your answer";
const AWAITING_PLAN_COPY = "Waiting for you to review the plan";
const SANDBOX_SWITCH_LABEL = "Switch this chat to Unsandboxed";
const ERROR_BUTTON_CLASS =
  "mt-2 h-7 rounded-md border border-border px-2.5 text-[12px] text-text hover:bg-surface-2";

/** "<account> needs login", with the button that opens that account's login terminal. Never shows credentials. */
function LoginRequired({ threadId, accountId }: { threadId: string; accountId: string | null }) {
  const threadAccount = useThreadMeta(threadId)?.accountId;
  const id = accountId ?? threadAccount ?? null;
  const found = useAccounts()?.find((a) => a.id === id);
  const name = found === undefined ? "This account" : accountLabel(found);
  return (
    <div data-testid="login-required-card" className="rounded-lg border border-border bg-surface px-3 py-2.5 text-text">
      <div>{`${name} needs login. Log in, then send your message again.`}</div>
      {id === null ? null : (
        <button
          type="button"
          data-testid="login-required-open"
          className={ERROR_BUTTON_CLASS}
          onClick={() => openAccountTerminal(id, "login")}
        >
          Log in
        </button>
      )}
    </div>
  );
}

/**
 * Retry resends the prompt through the ordinary send path. Only the thread's last failed turn
 * offers it (an older one would resend an old prompt at the end), never for a removed account,
 * and not while a press is still in flight. Stored attachments cannot be re-staged from the
 * renderer (no byte read: the CSP allows no fetch of a media URL), so a turn that had some says
 * so on the button instead of dropping them silently.
 */
function RetryButton({ threadId, turn }: { threadId: string; turn: TurnView }) {
  const [pending, setPending] = useState(false);
  const withFiles = turn.userAttachments.length > 0;
  return (
    <button
      type="button"
      data-testid="turn-retry"
      disabled={pending}
      title={withFiles ? RETRY_WITHOUT_FILES_HINT : undefined}
      className={ERROR_BUTTON_CLASS}
      onClick={() => {
        if (pending) return;
        setPending(true);
        void send(threadId, turn.userText).finally(() => setPending(false));
      }}
    >
      {withFiles ? RETRY_WITHOUT_FILES_LABEL : RETRY_LABEL}
    </button>
  );
}

/**
 * How a turn that ended without a reply says so (`turnEndMarker`): the reason in place under the
 * owner's message, then Retry when it offers one. An account or sandbox failure keeps its own card.
 */
function TurnEnd({ threadId, turn, marker, retryable }: { threadId: string; turn: TurnView; marker: TurnEndMarker; retryable: boolean }) {
  const reason = turn.failureReason;
  // Retry sits after the marker, never inside it: the marker's text is the reason alone.
  return (
    <>
      {marker.kind === "stopped" || marker.kind === "app-restart" || marker.kind === "watchdog" ? (
        <div data-testid="turn-interrupted" data-kind={marker.kind} className={marker.kind === "stopped" ? "text-text-muted" : "text-danger"}>
          {marker.text}
          {turn.interruptActor === null ? null : (
            <>
              {" "}
              <span data-testid="interrupt-actor">{actorLine(turn.interruptActor)}</span>
            </>
          )}
        </div>
      ) : (
        <div data-testid="turn-error" data-kind={marker.kind} data-reason={reason ?? undefined} className="text-danger">
          {reason === "account-login-required" ? (
            <LoginRequired threadId={threadId} accountId={turn.failureAccountId} />
          ) : reason === "account-removed" ? (
            ACCOUNT_REMOVED_COPY
          ) : reason === "sandbox-unavailable" ? (
            <>
              <div>{marker.text}</div>
              <button type="button" className={ERROR_BUTTON_CLASS} onClick={() => requestSandboxToggle(threadId)}>
                {SANDBOX_SWITCH_LABEL}
              </button>
            </>
          ) : (
            marker.text
          )}
        </div>
      )}
      {retryable ? (
        <div>
          <RetryButton threadId={threadId} turn={turn} />
        </div>
      ) : null}
    </>
  );
}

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
  switch (part.kind) {
    case "text":
      return (
        // Not resolved while its own text still streams, so a half-typed path is never requested.
        <AgentMediaProvider threadId={threadId} resolve={!streaming}>
          <CodeRunThreadContext.Provider value={threadId}>
          <PathScopeContext.Provider value={pathScope}>
          <RichMarkdown
            text={part.text}
            scopeId={`${turnId}-${part.partId}`}
            streaming={streaming}
            holdDiagrams={turnOpen}
            variant="turn"
            components={agentImages}
            extraRemarkPlugins={agentTextExtraRemarkPlugins}
          />
          </PathScopeContext.Provider>
          </CodeRunThreadContext.Provider>
          <AgentMediaStrip text={part.text} />
        </AgentMediaProvider>
      );
    case "reasoning":
      return (
        <ReasoningPart text={part.text} streaming={streaming} scopeId={`${turnId}-${part.partId}`} turnOpen={turnOpen} />
      );
    case "tool":
      return (
        <>
          <ToolRow part={part} />
          <HtmlFileRender threadId={threadId} part={part} />
          <ArtifactCard threadId={threadId} part={part} />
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

/**
 * The running turn's one live indicator says what the agent is doing now, from its latest part.
 * The parts themselves stay quiet about it (a streaming reasoning block reads "Reasoning", not a
 * second "Thinking"), so the turn never shows two spinners saying the same thing.
 */
const activityLabel = (last: PartView | undefined): string => {
  if (last?.kind === "text") return "Writing…";
  if (last?.kind === "tool" && last.output === null) return "Running a tool…";
  return "Thinking…";
};

/** The small line above a message (UI v3 `.cm-label`): muted 12 px, medium. */
const LABEL_CLASS = "inline-flex min-w-0 items-center gap-1.5 text-ui-sm font-medium text-text-muted";

/**
 * AFT-651: the divider above the first turn on the agent the chat switched to: "Switched from
 * Claude · Opus 5.5 to Codex · GPT-5.5 · context handed over (summary + last 12 turns)". It opens
 * to show the summary of the older turns the new agent was given.
 */
function AgentSwitchedLine({ switched }: { switched: AgentSwitchedView }) {
  const agents = useAgents();
  const side = (agent: AgentSwitchedView["fromAgent"], model: string) => {
    const info = agents.find((a) => a.id === agent);
    return `${info?.label ?? agent} · ${modelLabelOf(info, model)}`;
  };
  const handed =
    switched.recentTurns + switched.summarizedTurns === 0
      ? "no earlier turns to hand over"
      : switched.summarizedTurns === 0
        ? `context handed over (last ${switched.recentTurns} ${switched.recentTurns === 1 ? "turn" : "turns"})`
        : `context handed over (summary + last ${switched.recentTurns} ${switched.recentTurns === 1 ? "turn" : "turns"})`;
  const text = `Switched from ${side(switched.fromAgent, switched.fromModel)} to ${side(switched.toAgent, switched.toModel)} · ${handed}`;
  const line = (
    <span className="flex min-w-0 items-center gap-2">
      <AgentMark kind={switched.toAgent} className="size-4 [&_svg]:size-3" />
      <span className="min-w-0 truncate">{text}</span>
    </span>
  );
  return (
    <div data-testid="agent-switched" role="separator" aria-label={text} className="flex items-center gap-3 text-ui-sm text-text-muted">
      <span aria-hidden="true" className="h-px flex-1 bg-sidebar-line" />
      {switched.summary === "" ? (
        line
      ) : (
        <details className="group max-w-[80%]">
          <summary className="cursor-pointer list-none hover:text-text">{line}</summary>
          <pre data-testid="agent-switched-summary" className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-surface-2 p-2 text-left font-sans text-ui-sm">
            {switched.summary}
          </pre>
        </details>
      )}
      <span aria-hidden="true" className="h-px flex-1 bg-sidebar-line" />
    </div>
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
  knownCommands?: ReadonlySet<string>;
}

function TurnImpl({ threadId, turn, agentLabel, retryable, showAgent = false, showAccount = false, knownCommands }: TurnProps) {
  if (DIAGNOSTICS_ENABLED) turnRenders.set(turn.turnId, (turnRenders.get(turn.turnId) ?? 0) + 1);
  const running = turn.state === "running";
  const lastIndex = turn.parts.length - 1;
  const waitingOn = running ? turn.parts.filter((p) => p.kind === "approval" && p.decision === null) : [];
  const awaitingApproval = waitingOn.length > 0;
  // Only questions open (Claude's AskUserQuestion): it waits for an answer, not an approval.
  const awaitingAnswer = awaitingApproval && waitingOn.every((p) => p.kind === "approval" && p.toolName === QUESTION_TOOL);
  // Only a plan open (plan mode's ExitPlanMode): it waits for the owner to review it.
  const awaitingPlan = awaitingApproval && waitingOn.every((p) => p.kind === "approval" && p.toolName === PLAN_TOOL);
  const segments = useMemo(() => segmentParts(turn.parts), [turn.parts]);
  /** A level of the turn: parts, folded commands, and subagents with their own steps inside. */
  const renderSegments = (list: readonly PartSegment[]): ReactNode =>
    list.map((s) => {
      if (s.kind === "commands") return <CommandGroup key={`commands:${s.parts[0]!.toolCallId}`} parts={s.parts} />;
      if (s.kind === "subagent") {
        // The report is the subagent's last message, which is often already its last step.
        const lastChild = s.children.at(-1);
        const repeats =
          lastChild?.kind === "part" &&
          lastChild.part.kind === "text" &&
          s.part.output !== null &&
          lastChild.part.text.trim() === s.part.output.trim();
        return (
          <SubagentGroup
            key={`subagent:${s.part.toolCallId}`}
            part={s.part}
            steps={s.steps}
            turnOpen={running}
            report={
              s.part.output === null || repeats ? null : s.part.isError ? (
                <p className="whitespace-pre-wrap break-words text-sm text-danger">{s.part.output}</p>
              ) : (
                <RichMarkdown
                  text={s.part.output}
                  scopeId={`${turn.turnId}-report-${s.part.toolCallId}`}
                  streaming={false}
                  holdDiagrams={false}
                  variant="turn"
                />
              )
            }
          >
            {renderSegments(s.children)}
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
  const copyText = useMemo(() => (running ? "" : assistantText(turn.parts)), [running, turn.parts]);
  const marker = useMemo(() => turnEndMarker(turn), [turn]);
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
  const userCommand = useMemo(() => {
    const parsed = parseCommand(turn.userText);
    return parsed !== null && knownCommands !== undefined && knownCommands.has(parsed.name) ? parsed : null;
  }, [turn.userText, knownCommands]);
  const userSegments = useMemo(
    () => splitTags(userCommand === null ? turn.userText : turn.userText.trim().slice(userCommand.name.length + 1).trimStart(), tags),
    [turn.userText, tags, userCommand],
  );
  return (
    <div className="flex flex-col gap-5" data-turn-state={turn.state}>
      {turn.switched === undefined ? null : <AgentSwitchedLine switched={turn.switched} />}
      <div className="group/user flex flex-col items-end gap-1">
      {showAccount && turn.accountId !== null ? <AccountLine accountId={turn.accountId} /> : null}
      {/* UI v3 (ChatSlack `.cm-bubble`): a soft fill, 18 px round, at most 72 % of the column. */}
      <Message from="user" data-testid="message-user" className="max-w-[72%]">
        <MessageContent className="group-[.is-user]:rounded-bubble group-[.is-user]:bg-s3-fill-2 group-[.is-user]:px-3.5 group-[.is-user]:py-2.25 group-[.is-user]:leading-5.5">
          {turn.userAttachments.length > 0 ? (
            <div className="mb-2 grid grid-cols-2 gap-2">
              {turn.userAttachments.map((a, i) =>
                a.kind === "image" || a.kind === "video" ? (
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
          {turn.userText === "" ? null : (
            <span data-testid="message-user-text" className="whitespace-pre-wrap break-words">
              {userCommand === null ? null : (
                <span
                  data-testid="message-command"
                  className="mr-1 inline-flex items-center rounded-md bg-surface-2 px-1.5 py-px font-mono text-ui-sm text-text"
                >
                  /{userCommand.name}
                </span>
              )}
              {userSegments.map((s, i) => (s.tag ? <AttachmentTag key={i} tag={s.text} /> : s.text))}
            </span>
          )}
          {/* Attribution (remote-access Task 11): a message another Mac sent, named as this Mac stored it. */}
          {turn.userActor === null ? null : (
            <span data-testid="message-actor" className="mt-1 block text-xs text-text-muted">
              {actorLine(turn.userActor)}
            </span>
          )}
        </MessageContent>
      </Message>
      {/* Shown on hover or focus only, so a column of questions stays a column of questions. */}
      {turn.userText === "" ? null : (
        <CopyAction
          text={turn.userText}
          label="Copy message"
          testId="message-user-copy"
          className="opacity-0 focus:opacity-100 group-hover/user:opacity-100"
        />
      )}
      </div>
      <ReaderJumpContext.Provider value={announceReaderJump}>
        {showAgent && turn.agent !== null ? (
          <div className="-mb-2.5 flex">
            <AgentLine agent={turn.agent} model={turn.model} />
          </div>
        ) : null}
        <Message from="assistant" data-testid="message-assistant" className="max-w-full">
          <MessageContent className="w-full overflow-visible">
            {renderSegments(segments)}
            {running ? (
              <TurnRunning turnId={turn.turnId} label={activityLabel(turn.parts.at(-1))}>
                {awaitingApproval ? (
                  <span data-testid="turn-awaiting-approval">{awaitingAnswer ? AWAITING_ANSWER_COPY : awaitingPlan ? AWAITING_PLAN_COPY : AWAITING_APPROVAL_COPY}</span>
                ) : undefined}
              </TurnRunning>
            ) : null}
            {marker === null ? null : <TurnEnd threadId={threadId} turn={turn} marker={marker} retryable={retryable} />}
          </MessageContent>
        </Message>
      </ReaderJumpContext.Provider>
      {/* Pulled up from the gap-5 stack so it reads as part of the message (8 px). */}
      {running || (copyText === "" && turn.usage === null) ? null : (
        <div data-testid="message-actions" className="-mt-3 flex items-start gap-1.5">
          {copyText === "" ? null : <CopyAction text={copyText} label="Copy response" className="-my-1 -ml-1" />}
          {turn.usage === null ? null : <TurnUsage usage={turn.usage} />}
        </div>
      )}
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
