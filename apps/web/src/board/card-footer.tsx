import { accountLabel, type BoardCard, priorityOf, sourceOf } from "@aftermath/contracts";
import { memo } from "react";
import { AgentMark } from "@/components/agent-mark";
import { BOARD_SOURCE_NAME, SourceGlyph } from "@/components/source-logos";
import { Avatar } from "@/components/ui/avatar";
import { Icon } from "@/components/ui/icon";
import { useAccounts } from "@/data/accounts";
import { cn } from "@/lib/utils";
import { PRIORITY_ICON, priorityTitle } from "./card-drawer/fields-view";
import { assigneeText, cardRefText, ownerFirstName, pullRequestLabel } from "./card-footer-view";

/*
 * Shared board (UI v2, `docs/design/ui-v2/BoardCard.dc.html`): the card's footer. Where it comes
 * from (the source's logo, then the branch, or a tracker card's issue key), its open pull request,
 * its priority bars, then who works on it: the agent's logo with the owner's avatar over it
 * ("Claude for Furkan"), or the person alone.
 */

/** The owner of the card: the account its runs use, by the name that account goes by. */
function useOwnerName(accountId: string): string | null {
  const account = (useAccounts() ?? []).find((a) => a.id === accountId);
  return account === undefined ? null : accountLabel(account);
}

/** The assignee: the agent's mark, the owner's avatar overlapping its lower right (or alone). */
export function CardAssignee({ agent, accountId }: { agent: string | null; accountId: string }) {
  const owner = useOwnerName(accountId);
  const label = assigneeText(agent, owner);
  if (label === "") return null;
  return (
    <span
      data-testid="card-agent"
      data-agent={agent ?? undefined}
      role="img"
      aria-label={`Assigned to ${label}`}
      title={label}
      className="ml-0.5 inline-flex shrink-0 items-center"
    >
      {agent !== null ? <AgentMark kind={agent === "claude" ? "claude" : "codex"} className="ring-2 ring-surface [&_svg]:size-3.5" /> : null}
      {owner !== null ? (
        <Avatar
          data-testid="card-owner"
          name={ownerFirstName(owner)}
          seed={accountId}
          size="xs"
          className={cn("ring-2 ring-surface", agent !== null && "-ml-2 size-4.5 self-end")}
        />
      ) : null}
    </span>
  );
}

export const CardFooter = memo(function CardFooter({ card }: { card: BoardCard }) {
  const source = sourceOf(card);
  const ref = cardRefText(card);
  const priority = priorityOf(card);
  const shown = card.agedPriority ?? priority;
  const priorityLabel = priorityTitle(priority, card.agedPriority);
  return (
    <div data-testid="card-footer" className="mt-2.5 flex min-w-0 items-center gap-2 text-text-muted">
      <span data-testid="card-source" data-source={source} title={BOARD_SOURCE_NAME[source]} className="inline-flex shrink-0">
        <SourceGlyph source={source} />
        <span className="sr-only">{BOARD_SOURCE_NAME[source]}</span>
      </span>
      <span data-testid="card-ref" title={ref ?? undefined} className="min-w-0 flex-1 truncate font-mono text-ui-xs">
        {ref ?? ""}
      </span>
      {card.pullRequest !== undefined ? (
        <span
          data-testid="card-pr"
          data-number={card.pullRequest.number}
          role="img"
          aria-label={pullRequestLabel(card.pullRequest.number)}
          title={pullRequestLabel(card.pullRequest.number)}
          className="inline-flex shrink-0 items-center"
        >
          <Icon name="pullRequest" size="auto" className="size-3.5" aria-hidden="true" />
        </span>
      ) : null}
      <span
        data-testid="card-priority"
        data-priority={priority}
        data-aged={card.agedPriority}
        role="img"
        aria-label={priorityLabel}
        title={priorityLabel}
        className={cn("inline-flex shrink-0 items-center", shown === "urgent" && "text-status-danger", shown === "high" && "text-text")}
      >
        <Icon name={PRIORITY_ICON[shown]} size="auto" className="size-3.5" aria-hidden="true" />
      </span>
      <CardAssignee agent={card.agent} accountId={card.accountId} />
    </div>
  );
});
