/*
 * Where the macOS close/minimize/zoom buttons sit (UI v3, ChatSlack.dc.html): in the window's
 * 32 px top bar on the chrome (`--top-bar-height`, styles.css), the first dot
 * `--traffic-lights-left` from the window's left edge and centred in the bar. The sidebar toggle
 * stands 14 px right of the lights in the same bar.
 *
 * Electron's `trafficLightPosition` places the close button's frame: `x` is its left edge, `y`
 * its top margin (the buttons are centred in a title bar `2 y` taller than a button frame).
 * AppKit's window button frame is wider and taller than the dot it draws, the dot centred in it.
 */

/** The window's top bar (styles.css `--top-bar-height`). */
export const TOP_BAR_PX = 32;
/** The first dot's distance from the window's left edge (styles.css `--traffic-lights-left`). */
export const LIGHTS_LEFT_PX = 16;
/** One light as drawn: a 12 px dot. */
export const LIGHT_DOT_PX = 12;
/** AppKit's frame of one window button (the dot centred in it). */
export const BUTTON_FRAME = { width: 14, height: 16 } as const;

export type Point = { x: number; y: number };

/** The `trafficLightPosition` that puts the first dot `left` px in from the window, centred in a `bar` px top bar. */
export const trafficLightPosition = (left = LIGHTS_LEFT_PX, bar = TOP_BAR_PX): Point => ({
  x: left + LIGHT_DOT_PX / 2 - BUTTON_FRAME.width / 2,
  y: bar / 2 - BUTTON_FRAME.height / 2,
});
