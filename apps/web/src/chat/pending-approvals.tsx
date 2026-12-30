import { PLAN_TOOL, QUESTION_TOOL } from "@aftermath/contracts";
import { useEffect } from "react";
import type { PartView, ThreadView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { setPendingApprovals } from "@/voice/voice-targets";
import { BotAsked } from "@/bots/bot-asked";
import { isKeyAsk } from "@/bots/bot-key-asks";
import { isShared } from "@/bots/bot-people";
import { useBotOf } from "@/bots/bots-store";
import { ApprovalCard } from "./approval-card";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

const EMPTY_APPROVALS: ApprovalPart[] = [];

const selectPendingApprovals = (view: ThreadView): ApprovalPart[] => {
  let out: ApprovalPart[] | null = null;
  for (const turn of view.turns) {
    // A view's own call (MCP Apps) waits for the owner whether or not its turn still runs.
    for (const part of turn.parts) {
      if (part.kind === "approval" && part.decision === null && (turn.state === "running" || part.app === true)) {
        out ??= [];
        out.push(part);
      }
    }
  }
  return out ?? EMPTY_APPROVALS;
};

const sameApprovals = (a: ApprovalPart[], b: ApprovalPart[]): boolean => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
};

/**
 * The thread's unanswered approvals, pinned just above its composer, oldest first and stacked.
 * Inline in the turn they scrolled away under later output and were easy to miss; here they stay
 * in view until answered. Only a running turn's pending request counts (one in a turn that ended
 * can never be answered and reads "Cancelled" in its turn); once decided, the card leaves this
 * stack and shows its decision in the turn instead (see `Part` in turn.tsx).
 *
 * It reads the view the panel's turn list holds (`useThreadSnapshot`), never a hold of its own:
 * a second lease would count a hidden chat twice against the hidden-tab budget.
 */
export function PendingApprovals({ threadId, agentLabel }: { threadId: string; agentLabel: string }) {
  const pending = useThreadSelector(threadId, selectPendingApprovals, sameApprovals);
  const bot = useBotOf(threadId);
  if (bot !== undefined && pending.length > 0 && (isShared(bot) || pending.some(isKeyAsk))) return <BotAsked bot={bot} pending={pending} other={(part) => <ApprovalCard threadId={threadId} part={part} agentLabel={agentLabel} turnState="running" pinned />} />;
  return <ApprovalStack threadId={threadId} agentLabel={agentLabel} pending={pending} />;
}

/** The cards themselves: this machine's, or what a thread asks on the machine it went to (`MoveAway.asks`). */
export function ApprovalStack({ threadId, agentLabel, pending }: { threadId: string; agentLabel: string; pending: ReadonlyArray<ApprovalPart> }) {
  // Voice "approve" / "deny" answer the oldest of these: permission requests only. A question or a
  // plan (AskUserQuestion, ExitPlanMode) is answered in its card, never by a spoken "approve".
  const requestIds = pending
    .filter((p) => p.toolName !== QUESTION_TOOL && p.toolName !== PLAN_TOOL)
    .map((p) => p.requestId)
    .join("\n");
  useEffect(() => {
    setPendingApprovals(threadId, requestIds === "" ? [] : requestIds.split("\n"));
    return () => setPendingApprovals(threadId, []);
  }, [threadId, requestIds]);
  if (pending.length === 0) return null;
  const onlyQuestions = pending.every((p) => p.toolName === QUESTION_TOOL || p.toolName === PLAN_TOOL);
  return (
    <section
      data-testid="pending-approvals"
      aria-label="Pending approvals"
      data-kind={onlyQuestions ? "questions" : "approvals"}
      className="mb-2 flex max-h-[60vh] flex-col gap-2 overflow-y-auto rounded-card"
    >
      {pending.length > 1 ? (
        <div data-testid="pending-approvals-count" className="shrink-0 px-1 text-ui-sm text-text-muted">
          {pending.length} requests waiting
        </div>
      ) : null}
      {pending.map((part) => (
        <ApprovalCard key={part.requestId} threadId={threadId} part={part} agentLabel={agentLabel} turnState="running" pinned />
      ))}
    </section>
  );
}
