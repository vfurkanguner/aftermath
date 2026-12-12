import { actorLine, COMPUTER_ACCESS_TOOL, PLAN_TOOL, QUESTION_TOOL } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { respond } from "@/data/store";
import type { Decision, PartView, TurnState } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import { folderLine, reasonLine, worktreesLine } from "./approval-copy";
import { ComputerAccessCard, ComputerAccessDecided } from "./computer-access-card";
import { PlanCard, PlanDecided } from "./plan-card";
import { QuestionCard, QuestionDecided } from "./question-card";
import { toolSummary } from "./tool-summary";
import { Icon, type IconName } from "@/components/ui/icon";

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
    : (TOOL_ICON[part.toolName] ?? (part.toolName.startsWith("mcp__") ? "mcp" : "tool"));

/**
 * One permission request. Pending, it is a row of the tray docked on the composer
 * (`PendingApprovals` draws the tray): the tool's icon, who asks for what, the call itself, and the
 * answers on the same row. Decided, it shrinks to a single quiet line in its turn. Tests read the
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
  /** A row of the tray above the composer (`PendingApprovals`), not a record inline in its turn. */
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
  const reason = reasonLine(part);
  const summary = toolSummary(part.toolName, part.input, false);
  if (decision !== null) {
    return <DecidedLine part={part} agentLabel={agentLabel} summary={summary} reason={reason} decision={decision} />;
  }
  const decide = (decision: "approve" | "approve-always" | "approve-folder" | "approve-worktrees" | "deny") =>
    void respond(threadId, part.requestId, decision);
  const tool = toolIcon(part);
  // "Always allow this folder" (an outside-cwd ask the server offers to remember): the folder it
  // grants, maybe a whole repo, writes included, is spelled out under the request.
  const folder = part.allowAlways === "folder" ? part.folder : null;
  // A Claude Code worktree's ask also offers every worktree of its repo (`<repo>/.claude/worktrees`).
  const worktrees = folder === null ? null : part.worktreesFolder;
  return (
    <div
      data-testid="approval-card"
      data-pinned={pinned ? "" : undefined}
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2.5 px-4 py-3 text-sm"
    >
      <div className="flex min-w-[14rem] flex-1 items-start gap-2.5">
        <Icon name={tool} aria-hidden="true" className="mt-0.5 shrink-0 text-warn" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div data-testid="approval-title" data-tool={part.toolName} className="text-[12px] leading-5 text-text-muted">
            {agentLabel} wants to run <span className="text-text">{part.toolName}</span>
          </div>
          <div
            data-testid="approval-summary"
            title={summary}
            className="line-clamp-2 break-all font-mono text-[12px] leading-5 text-text"
          >
            {summary}
          </div>
          {reason === null ? null : (
            <div data-testid="approval-reason" className="break-all text-[12px] leading-5 text-warn">
              {reason}
            </div>
          )}
          {folder === null ? null : (
            <div data-testid="approval-folder" className="break-all text-[12px] leading-5 text-text-muted">
              {folderLine(folder)}
              {worktrees === null ? null : (
                <span data-testid="approval-worktrees" className="block">
                  {worktreesLine(worktrees)}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Button data-testid="approval-deny" size="sm" variant="ghost" className="text-text-muted" onClick={() => decide("deny")}>
          <Icon name="close" size="auto" aria-hidden="true" />
          Deny
        </Button>
        {folder === null ? null : (
          <Button
            data-testid="approval-allow-folder"
            size="sm"
            variant="ghost"
            className="text-text-muted"
            title={folder}
            aria-label="Always allow this folder"
            onClick={() => decide("approve-folder")}
          >
            <Icon name="approveFolder" size="auto" aria-hidden="true" />
            Allow folder
          </Button>
        )}
        {worktrees === null ? null : (
          <Button
            data-testid="approval-allow-worktrees"
            size="sm"
            variant="ghost"
            className="text-text-muted"
            title={worktrees}
            aria-label="Always allow all worktrees of this repo"
            onClick={() => decide("approve-worktrees")}
          >
            <Icon name="approveFolder" size="auto" aria-hidden="true" />
            All worktrees
          </Button>
        )}
        {part.allowAlways === true && part.reason !== "outside-cwd" ? (
          <Button
            data-testid="approval-approve-always"
            size="sm"
            variant="ghost"
            className="text-text-muted"
            title="Always allow this tool in this thread"
            onClick={() => decide("approve-always")}
          >
            <Icon name="trusted" size="auto" aria-hidden="true" />
            Always
          </Button>
        ) : null}
        <Button data-testid="approval-approve" size="sm" onClick={() => decide("approve")}>
          <Icon name="check" size="auto" aria-hidden="true" />
          Approve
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
    <div data-testid="approval-card" className="mb-4 flex items-start gap-2.5 text-[12px] leading-5 text-text-muted">
      <Icon name={mark} aria-hidden="true" className={cn("mt-0.5 shrink-0", DECISION_TONE[decision])} />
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
