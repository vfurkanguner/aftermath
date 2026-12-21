import { PLAN_TOOL, QUESTION_TOOL } from "@aftermath/contracts";
import { useEffect } from "react";
import type { PartView, ThreadView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { setPendingApprovals } from "@/voice/voice-targets";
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
  // Questions and plans are a conversation, not a warning.
  const onlyQuestions = pending.every((p) => p.toolName === QUESTION_TOOL || p.toolName === PLAN_TOOL);
  return (
    // A tray docked on the composer (UI v2, ApprovalTray.dc.html): inset from its edges, rounded on
    // top only, open at the bottom so the composer's own top border is the seam. The sidebar's
    // quiet fill, not a warning tint: the needs-you lamp on each request says it waits for you.
    <section
      data-testid="pending-approvals"
      aria-label="Pending approvals"
      data-kind={onlyQuestions ? "questions" : "approvals"}
      // UI v3 (ChatSlack `.s3-ask`): the surface with the sidebar hairline, 12 px round on top.
      className="mx-3 flex max-h-[60vh] flex-col overflow-hidden rounded-t-card border border-b-0 border-sidebar-line bg-surface"
    >
      {pending.length > 1 ? (
        <div data-testid="pending-approvals-count" className="shrink-0 px-4 pt-2.5 text-ui-xs text-text-muted">
          {pending.length} requests waiting
        </div>
      ) : null}
      <div className="flex min-h-0 flex-col divide-y divide-sidebar-line overflow-y-auto">
        {pending.map((part) => (
          <ApprovalCard key={part.requestId} threadId={threadId} part={part} agentLabel={agentLabel} turnState="running" pinned />
        ))}
      </div>
    </section>
  );
}
