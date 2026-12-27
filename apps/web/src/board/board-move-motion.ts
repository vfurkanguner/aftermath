import { onBeforeCardsMove } from "@/data/board";
import { motionAllowed } from "@/motion/reduced";
import { MOTION_EASING, MOTION_SLOW_MS, MOTION_TRAVEL_MS } from "@/motion/tokens";

/*
 * A card an agent (or the card's own menu) moves to another column slides there, and the cards it
 * leaves and joins close and open the gap. The columns clip what is in them, so a copy of the card
 * makes the trip over the board while the card itself, already in its new place, waits unseen.
 * Nothing here runs during a drag: the drag library moves that card.
 */

/** More cards than this at once is a board catching up, not something to follow. */
const MAX_MOVING = 3;
/** Measured longer ago than this (a window that was not painting): the places are stale. */
const STALE_MS = 200;
const CARD = '[data-testid="board-card"]';
/** What stands in a column: its cards, and the goals above or (in Done) between them, which close the gap too. */
const ENTRY = `${CARD}, [data-testid="board-parent-card"]`;

interface Place {
  readonly el: HTMLElement;
  readonly rect: DOMRect;
}

const bodyOf = (el: Element): HTMLElement | null => el.closest<HTMLElement>('[data-testid="board-column-body"]');

/** The cards of a column that are in its view. They stand in order, so it stops at the first one below. */
const inView = (body: HTMLElement, into: Map<string, Place>): void => {
  const view = body.getBoundingClientRect();
  for (const el of body.querySelectorAll<HTMLElement>(ENTRY)) {
    const rect = el.getBoundingClientRect();
    if (rect.top >= view.bottom) return;
    if (rect.height > 0 && rect.bottom > view.top) into.set(el.dataset["cardId"] ?? `goal:${el.dataset["goalId"]}`, { el, rect });
  }
};

const cardIn = (root: HTMLElement, id: string): HTMLElement | null => root.querySelector<HTMLElement>(`${CARD}[data-card-id="${CSS.escape(id)}"]`);

/** A picture of the card, over the board: nothing in it can be found, focused or pressed. */
const pictureOf = (card: HTMLElement): HTMLElement => {
  const copy = card.cloneNode(true) as HTMLElement;
  for (const el of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) {
    for (const name of el.getAttributeNames()) if (name === "id" || name === "role" || name === "tabindex" || name.startsWith("aria-") || name === "data-testid" || name === "data-card-id") el.removeAttribute(name);
  }
  copy.setAttribute("aria-hidden", "true");
  copy.inert = true;
  copy.classList.add("board-card-traveller");
  return copy;
};

/** Follows the moves on `root`'s board until the returned call. `still`: a drag is on, or just ended. */
export const watchBoardMoves = (projectId: string, root: HTMLElement, still: () => boolean): (() => void) => {
  /** The trips under way, by card: a card moved again leaves the first one. */
  const travellers = new Map<string, { readonly trip: Animation; readonly picture: HTMLElement }>();
  /** The cards still closing or opening a gap. */
  const sliding = new Map<HTMLElement, Animation>();
  let frame = 0;

  const play = (moved: readonly string[], before: ReadonlyMap<string, Place>, pictures: ReadonlyMap<string, HTMLElement>): void => {
    const after = new Map<string, Place>();
    const bodies = new Set<HTMLElement>();
    for (const place of before.values()) {
      const body = place.el.isConnected ? bodyOf(place.el) : null;
      if (body !== null) bodies.add(body);
    }
    for (const id of moved) {
      const el = cardIn(root, id);
      const body = el === null ? null : bodyOf(el);
      if (body !== null) bodies.add(body);
    }
    // Measured with the last slide off: `before` had it on, so each card goes on from where it was.
    // Other columns' slides go on: nothing here plays them again.
    for (const [el, slide] of sliding) {
      const body = bodyOf(el);
      if (body !== null && !bodies.has(body)) continue;
      slide.cancel();
      sliding.delete(el);
    }
    for (const id of moved) {
      const last = travellers.get(id);
      // Its picture goes now: `oncancel` comes a frame later, with the picture at its journey's end.
      last?.picture.remove();
      last?.trip.cancel();
    }
    for (const body of bodies) inView(body, after);
    const base = root.getBoundingClientRect();
    for (const [id, { el, rect }] of after) {
      const old = before.get(id);
      if (old === undefined) continue;
      const dx = old.rect.left - rect.left;
      const dy = old.rect.top - rect.top;
      const picture = pictures.get(id);
      if (picture === undefined) {
        // A goal that went to another column with its card is simply there.
        if (Math.abs(dy) < 0.5 || Math.abs(dx) > 1) continue;
        const slide = el.animate([{ translate: `0 ${dy}px` }, { translate: "0 0" }], { duration: MOTION_SLOW_MS, easing: MOTION_EASING });
        sliding.set(el, slide);
        slide.onfinish = () => {
          if (sliding.get(el) === slide) sliding.delete(el);
        };
        continue;
      }
      picture.style.left = `${rect.left - base.left}px`;
      picture.style.top = `${rect.top - base.top}px`;
      picture.style.width = `${rect.width}px`;
      picture.style.height = `${old.rect.height}px`;
      root.append(picture);
      el.animate([{ opacity: 0 }, { opacity: 0 }], { duration: MOTION_TRAVEL_MS });
      const trip = picture.animate([{ translate: `${dx}px ${dy}px` }, { translate: "0 0" }], { duration: MOTION_TRAVEL_MS, easing: MOTION_EASING, fill: "both" });
      travellers.set(id, { trip, picture });
      const arrived = (): void => {
        if (travellers.get(id)?.trip === trip) travellers.delete(id);
        picture.remove();
      };
      trip.onfinish = arrived;
      trip.oncancel = arrived;
    }
  };

  const off = onBeforeCardsMove(projectId, (moved) => {
    if (moved.length > MAX_MOVING || still() || document.hidden || !motionAllowed()) return;
    // One change while another waits for its frame: the second shows at once.
    if (frame !== 0) return;
    const before = new Map<string, Place>();
    const pictures = new Map<string, HTMLElement>();
    for (const { id, to } of moved) {
      const el = cardIn(root, id);
      const body = el === null ? null : bodyOf(el);
      if (el === null || body === null) continue;
      inView(body, before);
      if (before.has(id)) pictures.set(id, pictureOf(el));
      for (const joined of root.querySelectorAll<HTMLElement>(`[data-testid="board-column"][data-column="${to}"] [data-testid="board-column-body"]`)) inView(joined, before);
    }
    if (before.size === 0) return;
    const at = performance.now();
    // React puts the new lists in the page before the next frame is drawn.
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (performance.now() - at < STALE_MS && !still()) play(moved.map((m) => m.id), before, pictures);
    });
  });
  return () => {
    off();
    cancelAnimationFrame(frame);
    for (const { trip, picture } of travellers.values()) {
      picture.remove();
      trip.cancel();
    }
    for (const slide of sliding.values()) slide.cancel();
  };
};
