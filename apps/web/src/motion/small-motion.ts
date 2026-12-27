import { motionAllowed } from "./reduced";
import { ENTER_OFFSET_PX, MOTION_BASE_MS, MOTION_EASING } from "./tokens";

/*
 * Small one-off movements for something that just changed in front of the owner. They run on the
 * element itself and leave nothing behind, so what is on screen afterwards is what the markup says.
 * Callers play them on a change only, never on a mount: a virtualised turn scrolled back in, or a
 * thread just opened, stands still.
 */

const canMove = (el: Element | null | undefined): el is Element => el != null && typeof el.animate === "function" && motionAllowed();

/** A glyph that took another's place grows into it. `scale`, not `transform`: a spinner's turn owns that. */
export const swapIn = (el: Element | null | undefined): void => {
  if (canMove(el)) el.animate([{ opacity: 0, scale: 0.6 }, { opacity: 1, scale: 1 }], { duration: MOTION_BASE_MS, easing: MOTION_EASING });
};

/** Something new in a row the owner is looking at: it fades in from a few pixels below, after `delay` ms. */
export const riseIn = (el: Element | null | undefined, delay = 0): void => {
  if (canMove(el)) el.animate([{ opacity: 0, translate: `0 ${ENTER_OFFSET_PX}px` }, { opacity: 1, translate: "0 0" }], { duration: MOTION_BASE_MS, easing: MOTION_EASING, delay, fill: "backwards" });
};
