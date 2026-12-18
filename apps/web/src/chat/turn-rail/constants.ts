/*
 * The turn rail's numbers (phase 10, spec §11.7). `turn-rail.css` mirrors the pixel values (its
 * container query and tick sizes); change both together.
 */

/** A thread with fewer turns shows no rail. */
export const TURN_RAIL_MIN_TURNS = 2;
/** A panel narrower than this shows no rail: the 760 px column plus two 44 px gutters. */
export const TURN_RAIL_MIN_PANEL_PX = 848;
/** Distance between two ticks' centres. */
export const TURN_RAIL_PITCH_PX = 10;
/** A tick's hit area height (the hit-target rule's 24 px); neighbours overlap by the difference to the pitch. */
export const TURN_RAIL_HIT_PX = 24;
/** Where a tick's dash is centred within its hit box: the middle of the band that tick actually wins. */
export const TURN_RAIL_DASH_CENTER_PX = 5;
/** Ticks mounted beyond each edge of the rail's scroll box (P10-R23: only those near view are in the DOM). */
export const TURN_RAIL_OVERSCAN = 8;
/** A tick's length. */
export const TURN_RAIL_TICK_PX = 14;
/** The active tick's length. */
export const TURN_RAIL_TICK_ACTIVE_PX = 32;
/** Hover (or focus) this long on a tick before its preview opens. */
export const TURN_RAIL_HOVER_OPEN_MS = 150;
/** The preview closes this long after the pointer leaves the tick and the preview. */
export const TURN_RAIL_HOVER_CLOSE_MS = 100;
/** Lines of preview text shown before the ellipsis. */
export const TURN_RAIL_PREVIEW_LINES = 3;
/** Preview text is cut to this many characters before it is clamped. */
export const TURN_RAIL_PREVIEW_MAX_CHARS = 280;
/** Words of the prompt in a tick's accessible name. */
export const TURN_RAIL_LABEL_WORDS = 8;
