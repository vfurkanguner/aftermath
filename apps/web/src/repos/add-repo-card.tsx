import { addRepoAsk } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { respond } from "@/data/store";
import type { Decision, PartView } from "@/data/thread-view";
import { ASK_CARD_CLASS } from "@/chat/ask-card";
import { cn } from "@/lib/utils";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

/** The agent asks to change one more of the project's repositories. */
export function AddRepoCard({ threadId, part, agentLabel }: { threadId: string; part: ApprovalPart; agentLabel: string }) {
  const { repo, why } = addRepoAsk(part.input);
  return (
    <div data-testid="approval-card" className={cn(ASK_CARD_CLASS, "gap-3")}>
      <div className="flex items-center gap-3">
        <Icon name="folder" aria-hidden="true" className="shrink-0 text-text" />
        <div className="min-w-0 flex-1">
          <div data-testid="approval-title" data-tool={part.toolName} className="text-ui-md font-semibold break-words text-text">
            <span className="sr-only">{`${agentLabel} asks: `}</span>
            {`Change ${repo} too?`}
          </div>
          <div data-testid="approval-line" className="text-ui-base break-words text-text-muted">
            {`${why}${why === "" ? "" : " "}It is not part of this thread yet.`}
          </div>
        </div>
        <Button data-testid="approval-deny" size="sm" variant="quiet" onClick={() => void respond(threadId, part.requestId, "deny")}>
          No
        </Button>
        <Button data-testid="approval-approve" size="sm" variant="primary" onClick={() => void respond(threadId, part.requestId, "approve")}>
          Allow
        </Button>
      </div>
    </div>
  );
}

export function AddRepoDecided({ part, decision }: { part: ApprovalPart; decision: Decision }) {
  const { repo } = addRepoAsk(part.input);
  const [icon, tone, text] =
    decision === "cancelled" ? (["cancelled", "text-text-muted", `Asked to change ${repo}`] as const) : decision === "deny" ? (["deny", "text-text-muted", `${repo} stays as it is`] as const) : (["approve", "text-ok", `${repo} joined this thread`] as const);
  return (
    <div data-testid="approval-card" className="flex min-h-8 items-start gap-3 py-1.5 text-ui-base text-text-muted">
      <Icon name={icon} aria-hidden="true" className={cn("mt-0.5 shrink-0", tone)} />
      <span data-testid="approval-decision" className="min-w-0 break-words">
        {text}
      </span>
    </div>
  );
}
