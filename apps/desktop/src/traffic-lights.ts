/*
 * Where the macOS close/minimize/zoom buttons sit (README "The window layout"): inside the
 * sidebar card's top-left corner, the same inset from the card's top and left edges, so none of
 * them pokes out of its 22 px rounded corner. The card is `--shell-card-gap` in from the window
 * edges; its top row (`--sidebar-top-row`, styles.css) is the inset, a light and the inset again,
 * so the lights are centred in it, and the sidebar toggle sits at the row's right end.
 *
 * Electron's `trafficLightPosition` places the close button's frame: `x` is its left edge, `y`
 * its top margin (the buttons are centred in a title bar `2 y` taller than a button frame).
 * AppKit's window button frame is wider and taller than the dot it draws, the dot centred in it.
 */

/** The window frame's gap: the sidebar card's distance from the window's top and left (styles.css `--shell-card-gap`). */
export const CARD_GAP_PX = 8;
/** The lights' inset from the sidebar card's top and left edges, to the dots (styles.css `--traffic-lights-inset`). */
export const LIGHTS_INSET_PX = 18;
/** One light as drawn: a 12 px dot. */
export const LIGHT_DOT_PX = 12;
/** AppKit's frame of one window button (the dot centred in it). */
export const BUTTON_FRAME = { width: 14, height: 16 } as const;

export type Point = { x: number; y: number };

/** The `trafficLightPosition` that puts the first dot `inset` px inside a card `gap` px in from the window. */
export const trafficLightPosition = (gap = CARD_GAP_PX, inset = LIGHTS_INSET_PX): Point => {
  const dotCentre = gap + inset + LIGHT_DOT_PX / 2;
  return {
    x: dotCentre - BUTTON_FRAME.width / 2,
    y: dotCentre - BUTTON_FRAME.height / 2,
  };
};

/** The sidebar card's top row: the dots centred in it, the same inset above and below them. */
export const SIDEBAR_TOP_ROW_PX = 2 * LIGHTS_INSET_PX + LIGHT_DOT_PX;
