import { BOARD_JOIN_COPY, type BoardSharing, boardJoinTitle, type SharedBoard } from "@aftermath/contracts";
import { Avatar, initialsOf } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";

/** The board a banner offers: a local board's offer, else none (already shared, or nothing to join). */
export const offerOf = (sharing: BoardSharing | undefined): SharedBoard | null => (sharing?.mode === "local" ? sharing.offer : null);

/**
 * The banner itself, from its offer (nothing without one). Design: `docs/design/ui-v2/Board.dc.html`
 * (scope "join"): the organization's tile, "Acme shares a board for this repo", the repo · people ·
 * "Your 4 local cards come along", a few members' faces, Keep local and Join board.
 */
export function BoardJoinBannerView({
  offer,
  localCards,
  busy,
  onJoin,
  onKeepLocal,
}: {
  offer: SharedBoard | null;
  localCards: number;
  busy: boolean;
  onJoin: () => void;
  onKeepLocal: () => void;
}) {
  if (offer === null) return null;
  const title = boardJoinTitle(offer.orgName);
  return (
    <section data-testid="board-join-banner" data-board-id={offer.boardId} aria-label={title} className="px-4 pb-3">
      <div role="status" className="board-join-banner flex items-center gap-3.5 rounded-card py-3 pr-3 pl-3.5 text-text">
        <span
          aria-hidden="true"
          data-testid="board-join-org"
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg bg-tint-fill text-ui-md font-semibold text-tint-foreground"
        >
          {initialsOf(offer.orgName).slice(0, 1)}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span data-testid="board-join-title" className="truncate text-ui-base font-medium" title={title}>
            {title}
          </span>
          <span data-testid="board-join-body" className="truncate text-ui-sm text-text-muted">
            {offer.remote !== "" ? (
              <>
                <span data-testid="board-join-remote" className="font-mono">
                  {offer.remote}
                </span>
                {" · "}
              </>
            ) : null}
            {offer.people > 0 ? `${BOARD_JOIN_COPY.people(offer.people)} · ` : null}
            {BOARD_JOIN_COPY.localCards(localCards)}
          </span>
        </span>
        {offer.members.length > 0 ? (
          <span data-testid="board-join-faces" className="board-join-faces mr-1.5 inline-flex shrink-0 items-center">
            {offer.members.map((member) => (
              <Avatar key={member} name={member} seed={member} size="xs" />
            ))}
          </span>
        ) : null}
        <Button type="button" variant="outline" size="compact" className="px-3" data-testid="board-join-keep-local" disabled={busy} onClick={onKeepLocal}>
          {BOARD_JOIN_COPY.keepLocal}
        </Button>
        <Button type="button" size="compact" className="px-3.5" data-testid="board-join-join" disabled={busy} onClick={onJoin}>
          {BOARD_JOIN_COPY.join}
        </Button>
      </div>
    </section>
  );
}
