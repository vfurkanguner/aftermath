import { Schema } from "effect";

/*
 * The owner's own notes on a design's canvas: paper beside the screens. They are not part of the
 * design: no version holds them, no agent's tool names them, and no export, Play or hand-off has
 * them. People the project is shared with see them, and so does whoever opens the design's link.
 */

/** The paper of each colour. */
export const DESIGN_STICKY_COLORS = { yellow: "#f3dc8c", pink: "#f2bccb", green: "#bfdfb9", blue: "#b7d3f2", purple: "#d3c5ef" } as const;
export const DESIGN_STICKY_INK = "#2b2620";
export type DesignStickyColor = keyof typeof DESIGN_STICKY_COLORS;
export const DESIGN_STICKY_COLOR_NAMES = Object.keys(DESIGN_STICKY_COLORS) as [DesignStickyColor, ...DesignStickyColor[]];
export const DESIGN_STICKIES_MAX = 100;
export const DESIGN_STICKY_TEXT_MAX = 2000;
/** Of a side, and of the words, in canvas pixels. */
export const DESIGN_STICKY_SIDE = { min: 40, max: 4000 } as const;
export const DESIGN_STICKY_FONT = { min: 8, max: 80 } as const;
const PLACE = 500_000;
const whole = (min: number, max: number) => Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: min, maximum: max }));

export const DesignSticky = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/)),
  /** The page of the canvas it is on. */
  page: Schema.String.check(Schema.isMaxLength(64)),
  x: whole(-PLACE, PLACE),
  y: whole(-PLACE, PLACE),
  width: whole(DESIGN_STICKY_SIDE.min, DESIGN_STICKY_SIDE.max),
  height: whole(DESIGN_STICKY_SIDE.min, DESIGN_STICKY_SIDE.max),
  /** The size of its words. */
  font: whole(DESIGN_STICKY_FONT.min, DESIGN_STICKY_FONT.max),
  color: Schema.Literals(DESIGN_STICKY_COLOR_NAMES),
  text: Schema.String.check(Schema.isMaxLength(DESIGN_STICKY_TEXT_MAX)),
});
export type DesignSticky = typeof DesignSticky.Type;
