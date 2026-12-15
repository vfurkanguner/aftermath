import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import {
  BUTTON_FRAME,
  CARD_GAP_PX,
  LIGHT_DOT_PX,
  LIGHTS_INSET_PX,
  SIDEBAR_TOP_ROW_PX,
  trafficLightPosition,
} from "./traffic-lights.js";

/*
 * The traffic lights sit inside the sidebar card (owner 2026-12-15): the first dot the same inset
 * from the card's top and left edges, clear of its 22 px corner, centred in the card's top row.
 */

const CARD_RADIUS_PX = 22;
const here = path.dirname(fileURLToPath(import.meta.url));

test("the close button's dot sits the same inset inside the card's top and left edges", () => {
  const p = trafficLightPosition();
  // The dot's top-left, in card coordinates.
  const dotLeft = p.x + (BUTTON_FRAME.width - LIGHT_DOT_PX) / 2 - CARD_GAP_PX;
  const dotTop = p.y + (BUTTON_FRAME.height - LIGHT_DOT_PX) / 2 - CARD_GAP_PX;
  expect({ dotLeft, dotTop }).toEqual({ dotLeft: LIGHTS_INSET_PX, dotTop: LIGHTS_INSET_PX });
  expect(p).toEqual({ x: 25, y: 24 });
});

test("the dot is clear of the card's rounded corner and centred in the top row", () => {
  const p = trafficLightPosition();
  const centre = { x: p.x + BUTTON_FRAME.width / 2 - CARD_GAP_PX, y: p.y + BUTTON_FRAME.height / 2 - CARD_GAP_PX };
  // Inside the corner's arc: the dot's far edge is within the radius from the arc's centre.
  const fromArc = Math.hypot(CARD_RADIUS_PX - centre.x, CARD_RADIUS_PX - centre.y) + LIGHT_DOT_PX / 2;
  expect(fromArc).toBeLessThan(CARD_RADIUS_PX);
  expect(centre.y).toBe(SIDEBAR_TOP_ROW_PX / 2);
});

test("the window opens with the lights at that position, and the CSS row matches", () => {
  const window = readFileSync(path.join(here, "window.ts"), "utf8");
  expect(window).toMatch(/trafficLightPosition:\s*trafficLightPosition\(\)/);
  const css = readFileSync(path.join(here, "../../web/src/styles.css"), "utf8");
  expect(css).toContain(`--traffic-lights-inset: ${LIGHTS_INSET_PX}px;`);
  expect(css).toContain(`--sidebar-top-row: ${SIDEBAR_TOP_ROW_PX}px;`);
});
