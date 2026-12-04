import { QUESTION_TOOL } from "@aftermath/contracts";
import { useEffect, useMemo } from "react";
import type { PartView } from "@/data/thread-view";
import { useThreadSnapshot } from "@/data/use-thread";
import { setPendingApprovals } from "@/voice/voice-targets";
import { ApprovalCard } from "./approval-card";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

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
  const view = useThreadSnapshot(threadId);
  const pending = useMemo(() => {
    const out: ApprovalPart[] = [];
    for (const turn of view.turns) {
      if (turn.state !== "running") continue;
      for (const part of turn.parts) if (part.kind === "approval" && part.decision === null) out.push(part);
    }
    return out;
  }, [view.turns]);
  // Voice "approve" / "deny" answer the oldest of these: permission requests only. A question
  // (Claude's AskUserQuestion) is answered in its card, never by a spoken "approve".
  const requestIds = pending
    .filter((p) => p.toolName !== QUESTION_TOOL)
    .map((p) => p.requestId)
    .join("\n");
  useEffect(() => {
    setPendingApprovals(threadId, requestIds === "" ? [] : requestIds.split("\n"));
    return () => setPendingApprovals(threadId, []);
  }, [threadId, requestIds]);
  if (pending.length === 0) return null;
  return (
    // A tray docked on the composer: inset from its edges, rounded on top only, open at the bottom
    // so the composer's own top border is the seam. Warm-tinted so it never reads as a second input.
    <section
      data-testid="pending-approvals"
      aria-label="Pending approvals"
      className="mx-3 flex max-h-[50vh] flex-col overflow-hidden rounded-t-2xl border border-b-0 border-warn/20 bg-[color-mix(in_oklab,var(--surface)_96%,var(--warn))]"
    >
      {pending.length > 1 ? (
        <div data-testid="pending-approvals-count" className="shrink-0 px-4 pt-2.5 text-[11px] text-text-muted">
          {pending.length} requests waiting
        </div>
      ) : null}
      <div className="flex min-h-0 flex-col divide-y divide-warn/10 overflow-y-auto">
        {pending.map((part) => (
          <ApprovalCard key={part.requestId} threadId={threadId} part={part} agentLabel={agentLabel} turnState="running" pinned />
        ))}
      </div>
    </section>
  );
}
