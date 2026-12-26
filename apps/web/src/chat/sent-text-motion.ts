import { motionAllowed } from "@/motion/reduced";
import { MOTION_EASING, MOTION_SLOW_MS } from "@/motion/tokens";
import { TEXT_METRICS } from "./tag-highlight";

/** How far the text goes up as it leaves. */
const RISE_PX = 8;
/** A long paste is not worth laying out a second time. */
const MAX_CHARS = 2_000;

/**
 * The words just sent lift off the input and fade, while the input itself is already empty and
 * takes typing. The copy lies over the page, not in the composer: a first message opens its thread
 * before the words are gone. Called before the text is cleared. The copy is drawn from an attribute
 * (`.am-sent-text`): nothing else on the page reads as holding the message.
 */
export const liftSentText = (input: HTMLTextAreaElement | null): void => {
  if (input === null || input.value.trim() === "" || input.value.length > MAX_CHARS || !motionAllowed()) return;
  const at = input.getBoundingClientRect();
  // Folded away (a send by voice): there is nowhere for the words to leave from.
  if (at.width === 0 || at.height === 0) return;
  const from = getComputedStyle(input);
  const copy = document.createElement("div");
  copy.className = "am-sent-text";
  copy.setAttribute("aria-hidden", "true");
  copy.dataset["text"] = input.value;
  for (const key of TEXT_METRICS) copy.style[key] = from[key];
  copy.style.color = from.color;
  copy.style.top = `${at.top}px`;
  copy.style.left = `${at.left}px`;
  copy.style.width = `${at.width}px`;
  copy.style.height = `${at.height}px`;
  document.body.append(copy);
  copy.scrollTop = input.scrollTop;
  const leaving = copy.animate([{ opacity: 1, translate: "0 0" }, { opacity: 0, translate: `0 ${-RISE_PX}px` }], { duration: MOTION_SLOW_MS, easing: MOTION_EASING, fill: "forwards" });
  const done = (): void => copy.remove();
  leaving.onfinish = done;
  leaving.oncancel = done;
};
