import { cleanTarget, DESIGN_TARGET_KINDS, DesignTarget, type GrantedScreen } from "@aftermath/contracts";
import { Schema } from "effect";
import type { Box, CanvasView } from "./canvas-view";

/*
 * What is under a point of a design's screen. The screen's page is a sandboxed frame of another
 * origin, so it is asked: the server adds a small script to it (`design-picker.ts`) that answers
 * with the element's words, kind, path and box. The page is an agent's: an answer is checked and
 * cut, and none (a page that broke its scripts) still leaves the point.
 */

export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Picked {
  readonly target: DesignTarget;
  /** In the screen's CSS pixels, within the screen. */
  readonly box: Box;
}

const ANSWER_MS = 300;
const Answer = Schema.Struct({
  aftermath: Schema.Literal("picked"),
  n: Schema.Number,
  target: Schema.NullOr(
    Schema.Struct({
      label: Schema.String,
      kind: Schema.Literals(DESIGN_TARGET_KINDS),
      selector: Schema.String,
      box: Schema.Struct({ x: Schema.Finite, y: Schema.Finite, width: Schema.Finite, height: Schema.Finite }),
    }),
  ),
});
const decode = Schema.decodeUnknownOption(Answer);

/** The box cut to a screen of this size. */
export const within = (box: Box, screen: { readonly width: number; readonly height: number }): Box => {
  const x = Math.max(0, box.x);
  const y = Math.max(0, box.y);
  return { x, y, width: Math.max(0, Math.min(screen.width, box.x + box.width) - x), height: Math.max(0, Math.min(screen.height, box.y + box.height) - y) };
};

/** An answer to question `n`, checked; undefined: not one. */
export const pickedOf = (data: unknown, n: number, screen: { readonly width: number; readonly height: number }): Picked | null | undefined => {
  const answer = decode(data);
  if (answer._tag === "None" || answer.value.n !== n) return undefined;
  const { target } = answer.value;
  if (target === null) return null;
  const { box, ...rest } = target;
  return { target: cleanTarget(rest), box: within(box, screen) };
};

/** The screen at a point of the viewport and the place in it, in its CSS pixels; the last drawn is on top. */
export const screenAt = (screens: readonly GrantedScreen[], view: CanvasView, at: Point): { readonly screen: GrantedScreen; readonly point: Point } | null => {
  const x = (at.x - view.x) / view.scale;
  const y = (at.y - view.y) / view.scale;
  const screen = screens.findLast((s) => x >= s.x && x <= s.x + s.width && y >= s.y && y <= s.y + s.height);
  return screen === undefined ? null : { screen, point: { x: x - screen.x, y: y - screen.y } };
};

let asked = 0;
export const pickAt = (frame: HTMLIFrameElement | null | undefined, screen: GrantedScreen, point: Point): Promise<Picked | null> => {
  const page = frame?.contentWindow;
  if (page == null) return Promise.resolve(null);
  const n = ++asked;
  return new Promise((resolve) => {
    const done = (picked: Picked | null): void => {
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(picked);
    };
    const onMessage = (e: MessageEvent): void => {
      if (e.source !== page) return;
      const picked = pickedOf(e.data, n, screen);
      if (picked !== undefined) done(picked);
    };
    const timer = window.setTimeout(() => done(null), ANSWER_MS);
    window.addEventListener("message", onMessage);
    // The page's origin is opaque: "*" is the only target that reaches it, and it holds nothing secret.
    page.postMessage({ aftermath: "pick", n, x: point.x, y: point.y }, "*");
  });
};
