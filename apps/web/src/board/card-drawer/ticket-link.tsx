import { type BoardCard, sourceOf } from "@aftermath/contracts";
import { BOARD_SOURCE_NAME, SourceGlyph } from "@/components/source-logos";
import { Icon } from "@/components/ui/icon";

/*
 * Ticket import (2026-12-14): an imported card's ticket in the drawer: the tracker's logo, the
 * key, and (when the ticket came with one) a link to its page. Read-only: Aftermath never writes
 * back to Jira or Linear.
 */

export const ticketLinkLabel = (card: Pick<BoardCard, "source" | "issueKey">): string =>
  `${BOARD_SOURCE_NAME[sourceOf(card)]} ticket ${card.issueKey ?? ""}`.trim();

export function TicketLink({ card }: { card: BoardCard }) {
  const source = sourceOf(card);
  const body = (
    <>
      <SourceGlyph source={source} />
      <span className="font-mono text-ui-xs">{card.issueKey}</span>
      {card.sourceUrl !== undefined ? <Icon name="external" size="sm" aria-hidden="true" /> : null}
    </>
  );
  const cls = "inline-flex h-6 w-fit items-center gap-1.5 rounded-md px-1.5 text-ui-sm text-text-muted";
  return card.sourceUrl !== undefined ? (
    <a
      data-testid="drawer-ticket"
      data-source={source}
      href={card.sourceUrl}
      target="_blank"
      rel="noreferrer noopener"
      aria-label={`Open ${ticketLinkLabel(card)}`}
      title={card.sourceUrl}
      className={`${cls} outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50`}
    >
      {body}
    </a>
  ) : (
    <span data-testid="drawer-ticket" data-source={source} aria-label={ticketLinkLabel(card)} className={cls}>
      {body}
    </span>
  );
}
