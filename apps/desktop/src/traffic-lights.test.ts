import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { BUTTON_FRAME, LIGHT_DOT_PX, LIGHTS_LEFT_PX, TOP_BAR_PX, trafficLightPosition } from "./traffic-lights.js";

/*
 * UI v3: the traffic lights stand in the window's 32 px top bar on the chrome, the first dot
 * 16 px from the window's left edge, centred in the bar (ChatSlack.dc.html).
 */

const here = path.dirname(fileURLToPath(import.meta.url));

test("the close button's dot sits 16 px in from the left, centred in the top bar", () => {
  const p = trafficLightPosition();
  const dotLeft = p.x + (BUTTON_FRAME.width - LIGHT_DOT_PX) / 2;
  const dotCentreY = p.y + BUTTON_FRAME.height / 2;
  expect({ dotLeft, dotCentreY }).toEqual({ dotLeft: LIGHTS_LEFT_PX, dotCentreY: TOP_BAR_PX / 2 });
  expect(p).toEqual({ x: 15, y: 8 });
});

test("the window opens with the lights at that position, and the CSS bar matches", () => {
  const window = readFileSync(path.join(here, "window.ts"), "utf8");
  expect(window).toMatch(/trafficLightPosition:\s*trafficLightPosition\(\)/);
  const css = readFileSync(path.join(here, "../../web/src/styles.css"), "utf8");
  expect(css).toContain(`--top-bar-height: ${TOP_BAR_PX}px;`);
  expect(css).toContain(`--traffic-lights-left: ${LIGHTS_LEFT_PX}px;`);
});
