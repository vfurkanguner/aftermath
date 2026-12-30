import { Icon } from "@/components/ui/icon";
import { useThreadSelector } from "@/data/use-thread";
import { OutsideIcon } from "./outside-icon";
import { outsideFrom, useOutsideTurn } from "./outside-store";

/* What a thread says about an outside agent: who asked, that it has the answer, and who decides. */

/** Under the message an outside agent sent. */
export function FromOutside({ turnId }: { readonly turnId: string }) {
  const turn = useOutsideTurn(turnId);
  if (turn === undefined) return null;
  return (
    <span data-testid="from-outside" className="mt-1 flex items-center gap-1.5 text-ui-sm text-text-muted">
      <OutsideIcon kind={turn.kind} size="sm" />
      From {outsideFrom(turn.kind, turn.name)}
    </span>
  );
}

/** After the reply, once the agent has read it. */
export function OutsideHasAnswer({ turnId }: { readonly turnId: string }) {
  const turn = useOutsideTurn(turnId);
  if (turn?.answered !== true) return null;
  return (
    <span data-testid="outside-has-answer" className="flex items-center gap-2 text-ui-base text-text-muted">
      <Icon name="reply" size="sm" aria-hidden="true" />
      {turn.kind === "terminal" ? "Your terminal" : turn.name} has the answer
    </span>
  );
}

/** On a request to allow a step of work an outside agent started. */
export function AskedFromOutside({ threadId }: { readonly threadId: string }) {
  const turn = useOutsideTurn(useThreadSelector(threadId, (view) => view.turns.at(-1)?.turnId));
  if (turn === undefined) return null;
  return (
    <div data-testid="approval-outside" className="text-ui-base text-text-muted">
      {turn.kind === "terminal" ? "Your terminal" : turn.name} asked for it. Only you can say yes.
    </div>
  );
}
