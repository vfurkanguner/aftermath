import { useId, useMemo, useState } from "react";
import { botAskIcon } from "@/bots/bot-words";
import { actorLine, ADD_REPO_TOOL, COMPUTER_ACCESS_TOOL, PLAN_TOOL, QUESTION_TOOL } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { respond, useThreadMeta } from "@/data/store";
import type { Decision, PartView, TurnState } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import { ASK_CARD_CLASS } from "./ask-card";
import { askWords, bashCommand, folderLine, reasonLine, worktreesLine } from "./approval-copy";
import { consultOf, isConsultTool } from "./consult";
import { AgentPair } from "./consult-row";
import { ComputerAccessCard, ComputerAccessDecided } from "./computer-access-card";
import { PlanCard, PlanDecided } from "./plan-card";
import { QuestionCard, QuestionDecided } from "./question-card";
import { ToolDetails } from "./tool-details";
import { toolSummary } from "./tool-summary";
import { Icon, type IconName } from "@/components/ui/icon";
import { AddRepoCard, AddRepoDecided } from "@/repos/add-repo-card";
import { AskedFromOutside } from "@/outside/outside-marks";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

const DECISION_LABEL: Record<Decision, string> = {
  approve: "Approved",
  "approve-always": "Approved for this thread",
  "approve-folder": "Approved for this folder",
  deny: "Denied",
  cancelled: "Cancelled",
};

/** The decided record's mark and its tone: what happened, at a glance. */
const DECISION_ICON: Record<Decision, IconName> = {
  approve: "approve",
  "approve-always": "trusted",
  "approve-folder": "approveFolder",
  deny: "deny",
  cancelled: "cancelled",
};
const DECISION_TONE: Record<Decision, string> = {
  approve: "text-ok",
  "approve-always": "text-ok",
  "approve-folder": "text-ok",
  deny: "text-danger",
  cancelled: "text-text-muted",
};

const TOOL_ICON: Readonly<Record<string, IconName>> = {
  Bash: "terminal",
  Edit: "fileEdit",
  MultiEdit: "fileEdit",
  Write: "fileAdd",
  Read: "fileText",
  NotebookEdit: "note",
  Glob: "search",
  Grep: "search",
  WebSearch: "search",
  WebFetch: "web",
  Task: "agent",
  Agent: "agent",
};

/** The tool's own icon: what kind of action is asked for, before any text is read. */
const toolIcon = (part: ApprovalPart): IconName =>
  part.reason === "device-install"
    ? "phone"
    : (TOOL_ICON[part.toolName] ?? botAskIcon(part.toolName) ?? (part.toolName.startsWith("mcp__") ? "mcp" : "tool"));

/**
 * One permission request. Pending, it is a card above the composer (`PendingApprovals`). Decided, it shrinks to a single quiet line in its turn. Tests read the
 * parts by test id (`approval-title` with `data-tool`, `approval-summary`, `approval-reason`,
 * `approval-decision`), never by position.
 */
export function ApprovalCard({
  threadId,
  part,
  agentLabel,
  turnState,
  pinned = false,
}: {
  threadId: string;
  part: ApprovalPart;
  agentLabel: string;
  turnState: TurnState;
  /** Above the composer (`PendingApprovals`), not a record inline in its turn. */
  pinned?: boolean;
}) {
  // A request still pending in a turn that ended can never be answered.
  const decision: Decision | null =
    part.decision ?? (turnState === "running" ? null : "cancelled");
  // Claude's questions have their own card: options to pick, not a call to allow.
  // Claude's plan (plan mode) has its own card too: read, then start in a mode or send it back.
  if (part.toolName === PLAN_TOOL) {
    return decision === null ? (
      <PlanCard threadId={threadId} part={part} agentLabel={agentLabel} />
    ) : (
      <PlanDecided part={part} decision={decision} />
    );
  }
  if (part.toolName === QUESTION_TOOL) {
    return decision === null ? (
      <QuestionCard threadId={threadId} part={part} agentLabel={agentLabel} />
    ) : (
      <QuestionDecided part={part} decision={decision} />
    );
  }
  // Computer use: the apps Claude asks for, each with its tier and its own switch.
  if (part.toolName === COMPUTER_ACCESS_TOOL) {
    return decision === null ? (
      <ComputerAccessCard threadId={threadId} part={part} agentLabel={agentLabel} />
    ) : (
      <ComputerAccessDecided part={part} decision={decision} />
    );
  }
  if (part.toolName === ADD_REPO_TOOL) {
    return decision === null ? <AddRepoCard threadId={threadId} part={part} agentLabel={agentLabel} /> : <AddRepoDecided part={part} decision={decision} />;
  }
  const reason = reasonLine(part);
  const summary = toolSummary(part.toolName, part.input, false);
  if (decision !== null) {
    return <DecidedLine part={part} agentLabel={agentLabel} summary={summary} reason={reason} decision={decision} />;
  }
  return <AskCard threadId={threadId} part={part} agentLabel={agentLabel} summary={summary} reason={reason} pinned={pinned} />;
}

/** Who asks whom, on a request to ask another agent. */
function ConsultPair({ threadId, part }: { threadId: string; part: ApprovalPart }) {
  const from = useThreadMeta(threadId)?.agent ?? "claude";
  const said = consultOf({ name: part.toolName, input: part.input, output: null, isError: false });
  const thread = useThreadMeta(said?.threadId ?? null);
  return <AgentPair from={from} to={said?.agent ?? thread?.agent ?? null} />;
}

const DETAILS_LABEL = { command: "command", change: "change", details: "details" } as const;

/** A pending request: what the agent wants to do as a question, the call itself behind a toggle, the answers. */
function AskCard({ threadId, part, agentLabel, summary, reason, pinned }: { threadId: string; part: ApprovalPart; agentLabel: string; summary: string; reason: string | null; pinned: boolean }) {
  const ask = useMemo(() => askWords(part), [part]);
  const [open, setOpen] = useState(ask.open);
  // On another machine the answer takes a moment to arrive.
  const [sending, setSending] = useState(false);
  const detailsId = useId();
  const decide = (decision: "approve" | "approve-always" | "approve-folder" | "approve-worktrees" | "deny") => {
    if (sending) return;
    setSending(true);
    void respond(threadId, part.requestId, decision).finally(() => setSending(false));
  };
  const command = bashCommand(part);
  // "Always allow this folder" (an outside-cwd ask the server offers to remember): the folder it
  // grants, maybe a whole repo, writes included, is spelled out under the request.
  const folder = part.allowAlways === "folder" ? part.folder : null;
  // A Claude Code worktree's ask also offers every worktree of its repo (`<repo>/.claude/worktrees`).
  const worktrees = folder === null ? null : part.worktreesFolder;
  return (
    <div data-testid="approval-card" data-pinned={pinned ? "" : undefined} className={cn(ASK_CARD_CLASS, "gap-3")}>
      <div className="flex min-w-0 gap-3">
        {isConsultTool(part.toolName) ? <ConsultPair threadId={threadId} part={part} /> : <Icon name={toolIcon(part)} aria-hidden="true" className="mt-0.5 shrink-0 text-text" />}
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div data-testid="approval-title" data-tool={part.toolName} className="text-ui-md font-semibold break-words text-text">
            <span className="sr-only">{`${agentLabel} asks: `}</span>
            {ask.title}
          </div>
          {ask.line === null ? null : (
            <div data-testid="approval-line" className={cn("text-ui-base whitespace-pre-wrap", ask.note !== undefined ? "break-words text-text" : ask.prose === true ? "break-words text-text-muted" : "break-all text-text-muted")}>
              {ask.line}
            </div>
          )}
          {ask.note === undefined ? null : (
            <div data-testid="approval-note" className="text-ui-base text-text-muted">
              {ask.note}
            </div>
          )}
          <AskedFromOutside threadId={threadId} />
          {/* The exact call, for screen readers and for the guards that approve only that exact text. */}
          <span data-testid="approval-summary" className="sr-only">
            {summary}
          </span>
          {reason === null ? null : (
            <div data-testid="approval-reason" className="text-ui-base break-all text-warn">
              {reason}
            </div>
          )}
          {folder === null ? null : (
            <div data-testid="approval-folder" className="text-ui-sm break-all text-text-muted">
              {folderLine(folder)}
              {worktrees === null ? null : (
                <span data-testid="approval-worktrees" className="block">
                  {worktreesLine(worktrees)}
                </span>
              )}
            </div>
          )}
          {open ? (
            <div id={detailsId} data-testid={command === null ? "approval-details" : "approval-command"} className="pt-1">
              <ToolDetails part={{ kind: "tool", toolCallId: part.requestId, name: part.toolName, input: part.input, output: null, isError: false }} />
            </div>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 pl-5">
        <Button data-testid="approval-details-toggle" size="sm" variant="quiet" aria-expanded={open} aria-controls={open ? detailsId : undefined} onClick={() => setOpen((o) => !o)}>
          {`${open ? "Hide" : "Show"} ${DETAILS_LABEL[ask.details]}`}
          <Icon name="chevronRight" size="sm" aria-hidden="true" className={cn("transition-transform duration-(--motion-fast)", open && "rotate-90")} />
        </Button>
        <span className="flex-1" />
        {folder === null ? null : (
          <Button data-testid="approval-allow-folder" disabled={sending} size="sm" variant="quiet" title={folder} aria-label="Always allow this folder" onClick={() => decide("approve-folder")}>
            Allow folder
          </Button>
        )}
        {worktrees === null ? null : (
          <Button data-testid="approval-allow-worktrees" disabled={sending} size="sm" variant="quiet" title={worktrees} aria-label="Always allow all worktrees of this repo" onClick={() => decide("approve-worktrees")}>
            All worktrees
          </Button>
        )}
        {part.allowAlways === true && part.reason !== "outside-cwd" ? (
          <Button data-testid="approval-approve-always" disabled={sending} size="sm" variant="quiet" title="Always allow this tool in this thread" onClick={() => decide("approve-always")}>
            Always allow
          </Button>
        ) : null}
        <Button data-testid="approval-deny" disabled={sending} size="sm" variant="chip" onClick={() => decide("deny")}>
          Don't allow
        </Button>
        <Button data-testid="approval-approve" disabled={sending} size="sm" variant="primary" onClick={() => decide("approve")}>
          Allow
        </Button>
      </div>
    </div>
  );
}

/**
 * An answered (or cancelled) request in its turn: one muted line, the answer's mark first. The
 * title stays for screen readers only. `approval-decision`'s text is the label (and actor) only.
 */
function DecidedLine({
  part,
  agentLabel,
  summary,
  reason,
  decision,
}: {
  part: ApprovalPart;
  agentLabel: string;
  summary: string;
  reason: string | null;
  decision: Decision;
}) {
  const mark = DECISION_ICON[decision];
  return (
    <div data-testid="approval-card" className="flex min-h-8 items-start gap-3 py-1.5 text-ui-base text-text-muted">
      <Icon name={mark} aria-hidden="true" className={cn("mt-px shrink-0", DECISION_TONE[decision])} />
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        <span data-testid="approval-title" data-tool={part.toolName} className="sr-only">
          {agentLabel} wants to run {part.toolName}
        </span>
        <span data-testid="approval-summary" title={summary} className="min-w-0 truncate font-mono text-text">
          {summary}
        </span>
        <span data-testid="approval-decision">
          {DECISION_LABEL[decision]}
          {/* Attribution (remote-access Task 11): an answer another Mac gave. */}
          {part.decidedBy === null ? null : (
            <>
              {" "}
              <span data-testid="approval-actor">{actorLine(part.decidedBy)}</span>
            </>
          )}
        </span>
        {reason === null ? null : (
          <span data-testid="approval-reason" className="basis-full break-all">
            {reason}
          </span>
        )}
      </div>
    </div>
  );
}
