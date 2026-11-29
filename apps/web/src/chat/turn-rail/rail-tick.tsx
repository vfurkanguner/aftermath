import { memo, useRef } from "react";
import { TURN_RAIL_PITCH_PX } from "./constants";
import { countTickMount, countTickRender } from "./diagnostics";

/**
 * One turn's tick (phase 10, spec §11.7). Memoised on its turn id and bookmark state only: the
 * active state (`data-active`, `aria-current`) and the roving tab stop are flipped on the element
 * by the rail, never through props, so scrolling re-renders no tick. Events are handled by the
 * rail through delegation; the tick itself has no handlers.
 */
export const RailTick = memo(function RailTick({
  turnId,
  index,
  label,
  bookmarked,
}: {
  turnId: string;
  index: number;
  /** The prompt's first words. */
  label: string;
  bookmarked: boolean;
}) {
  // A tick scrolled into the rail's view mounts (P10-R23); only a second render of a mounted tick
  // is a re-render, which scrolling must never cause.
  const mounted = useRef(false);
  if (mounted.current) countTickRender();
  else countTickMount();
  mounted.current = true;
  return (
    <button
      type="button"
      data-testid="turn-rail-tick"
      data-turn-id={turnId}
      data-index={index}
      data-bookmarked={bookmarked ? "true" : undefined}
      tabIndex={-1}
      aria-label={label.length > 0 ? `Turn ${index + 1}: ${label}` : `Turn ${index + 1}`}
      aria-description={bookmarked ? "Bookmarked" : undefined}
      className="turn-rail-tick"
      style={{ top: index * TURN_RAIL_PITCH_PX }}
    >
      <span className="turn-rail-tick-line" aria-hidden="true" />
    </button>
  );
});
