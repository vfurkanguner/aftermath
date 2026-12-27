import { motionAllowed } from "@/motion/reduced";

/*
 * Hiding and showing the composer. It grows out of its floating button and goes back into it: an
 * empty box (the shell) travels between the two places, and the composer's own parts, cut to the
 * same box, arrive inside it. The state is flipped at once; all of this is drawn over it.
 */

const OPEN_MS = 380;
const CLOSE_MS = 300;
/** Its words leave before the box does. */
const LEAVE_MS = 110;
const OPEN_EASING = "cubic-bezier(0.2, 0.9, 0.25, 1)";
const CLOSE_EASING = "cubic-bezier(0.4, 0, 0.2, 1)";
const PART_MS = 200;
const FIRST_PART_MS = 130;
const PART_STEP_MS = 28;

export interface Box {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

export const boxOf = (el: Element | null | undefined): Box | null => {
  const r = el?.getBoundingClientRect();
  return r === undefined || r.width === 0 || r.height === 0 ? null : { top: r.top, left: r.left, width: r.width, height: r.height };
};

/** `inner` cut out of `outer`; negative where it reaches past it. */
export const cutTo = (outer: Box, inner: Box, radius: number): string => {
  const right = outer.left + outer.width - inner.left - inner.width;
  const bottom = outer.top + outer.height - inner.top - inner.height;
  return `inset(${inner.top - outer.top}px ${right}px ${bottom}px ${inner.left - outer.left}px round ${radius}px)`;
};

/** The travelling box, behind everything else in `host` (the composer's column, positioned). */
const shell = (host: HTMLElement, from: Box, to: Box, radii: readonly [number, number], opening: boolean): Animation => {
  const el = document.createElement("div");
  el.className = "am-composer-shell";
  el.setAttribute("aria-hidden", "true");
  const glow = document.createElement("i");
  el.append(glow);
  host.prepend(el);
  const origin = host.getBoundingClientRect();
  const timing: KeyframeAnimationOptions = opening ? { duration: OPEN_MS, easing: OPEN_EASING } : { duration: CLOSE_MS, easing: CLOSE_EASING };
  const at = (b: Box, radius: number): Keyframe => ({ top: `${b.top - origin.top}px`, left: `${b.left - origin.left}px`, width: `${b.width}px`, height: `${b.height}px`, borderRadius: `${radius}px` });
  glow.animate([{ opacity: opening ? 1 : 0 }, { opacity: opening ? 0 : 1 }], { ...timing, duration: opening ? OPEN_MS / 2 : CLOSE_MS, fill: "both" });
  const move = el.animate([at(from, radii[0]), at(to, radii[1])], { ...timing, fill: "both" });
  const done = (): void => el.remove();
  move.onfinish = done;
  move.oncancel = done;
  return move;
};

/** The conversation above moves with the box rather than jump by the composer's height. */
const slide = (el: HTMLElement | null, by: number, timing: KeyframeAnimationOptions): void => {
  if (el !== null && by !== 0) el.animate([{ translate: `0 ${by}px` }, { translate: "0 0" }], timing);
};

export interface FoldParts {
  readonly host: HTMLElement;
  readonly frame: HTMLElement;
  /** What arrives one after the other, in this order. */
  readonly parts: ReadonlyArray<HTMLElement>;
  readonly log: HTMLElement | null;
}

/** Grows the composer out of `button`, where its button stood; `logBottom` is where the conversation ended then (null: it was not at its end). */
export const growFrom = (button: Box, { host, frame, parts, log }: FoldParts, logBottom: number | null): void => {
  const to = boxOf(frame);
  if (to === null || !motionAllowed()) return;
  const radius = Number.parseFloat(getComputedStyle(frame).borderTopLeftRadius) || 0;
  frame.dataset["growing"] = "true";
  const move = shell(host, button, to, [button.height / 2, radius], true);
  const settle = (): void => void delete frame.dataset["growing"];
  move.addEventListener("finish", settle);
  move.addEventListener("cancel", settle);
  frame.animate([{ clipPath: cutTo(to, button, button.height / 2) }, { clipPath: cutTo(to, to, radius) }], { duration: OPEN_MS, easing: OPEN_EASING });
  parts.forEach((el, i) => el.animate([{ opacity: 0, translate: "0 6px" }, { opacity: 1, translate: "0 0" }], { duration: PART_MS, delay: FIRST_PART_MS + i * PART_STEP_MS, easing: OPEN_EASING, fill: "backwards" }));
  if (logBottom !== null && log !== null) slide(log, logBottom - log.getBoundingClientRect().bottom, { duration: OPEN_MS, easing: OPEN_EASING });
};

/** The composer's parts leave; `then` runs once they have (at once under reduced motion). Returns a stop while they are on their way. */
export const leave = ({ parts }: FoldParts, then: () => void): (() => void) | null => {
  if (!motionAllowed()) {
    then();
    return null;
  }
  const leaving = parts.map((el) => el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: LEAVE_MS, easing: CLOSE_EASING, fill: "forwards" }));
  // A timer, not `onfinish`: an animation inside a tab gone to the back never finishes.
  const timer = setTimeout(() => {
    then();
    for (const a of leaving) a.cancel();
  }, LEAVE_MS);
  return () => {
    clearTimeout(timer);
    for (const a of leaving) a.cancel();
  };
};

/** The box goes from where the composer was into `button`, which shows once it is there. */
export const shrinkInto = (host: HTMLElement, button: HTMLElement, from: Box, radius: number): void => {
  const to = boxOf(button);
  if (to === null || !motionAllowed()) return;
  shell(host, from, to, [radius, to.height / 2], false);
  button.animate([{ opacity: 0 }, { opacity: 0, offset: 0.6 }, { opacity: 1 }], { duration: CLOSE_MS, easing: "linear" });
};
