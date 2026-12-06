import { PLAN_TOOL, QUESTION_TOOL } from "@aftermath/contracts";
import { useEffect, useMemo } from "react";
import type { PartView } from "@/data/thread-view";
import { useThreadSnapshot } from "@/data/use-thread";
import { setPendingApprovals } from "@/voice/voice-targets";
import { cn } from "@/lib/utils";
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
      // A view's own call (MCP Apps) waits for the owner whether or not its turn still runs.
      for (const part of turn.parts) {
        if (part.kind === "approval" && part.decision === null && (turn.state === "running" || part.app === true)) out.push(part);
      }
    }
    return out;
  }, [view.turns]);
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
    // A tray docked on the composer: inset from its edges, rounded on top only, open at the bottom
    // so the composer's own top border is the seam. Warm-tinted so it never reads as a second input.
    <section
      data-testid="pending-approvals"
      aria-label="Pending approvals"
      data-kind={onlyQuestions ? "questions" : "approvals"}
      // Questions are a conversation, not a warning: a neutral sheet. Permission requests keep the warm tint.
      className={cn(
        "mx-3 flex max-h-[60vh] flex-col overflow-hidden rounded-t-2xl border border-b-0",
        onlyQuestions
          ? "border-border bg-surface shadow-[0_-8px_24px_-12px_rgb(0_0_0/0.35)]"
          : "border-warn/20 bg-[color-mix(in_oklab,var(--surface)_96%,var(--warn))]",
      )}
    >
      {pending.length > 1 ? (
        <div data-testid="pending-approvals-count" className="shrink-0 px-4 pt-2.5 text-[11px] text-text-muted">
          {pending.length} requests waiting
        </div>
      ) : null}
      <div className={cn("flex min-h-0 flex-col divide-y overflow-y-auto", onlyQuestions ? "divide-border" : "divide-warn/10")}>
        {pending.map((part) => (
          <ApprovalCard key={part.requestId} threadId={threadId} part={part} agentLabel={agentLabel} turnState="running" pinned />
        ))}
      </div>
    </section>
  );
}
