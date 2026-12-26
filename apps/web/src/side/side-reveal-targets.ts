import type { SideRevealKind } from "@aftermath/contracts";
import { artifactRevealTarget } from "./artifacts/artifact-reveal";
import { browserRevealTarget } from "./browser/browser-store";
import { deviceRevealTarget } from "./device/device-auto-open";
import type { RevealTarget } from "./side-reveal";
import { terminalRevealTarget } from "./terminal-reveal";

/**
 * The kinds whose tools need their own target (card AFT-548): every other side-panel kind's tool
 * reveals its chat's tab of that kind (`side-reveal.ts`).
 */
export const SIDE_REVEAL_TARGETS: ReadonlyMap<SideRevealKind, RevealTarget> = new Map<SideRevealKind, RevealTarget>([
  ["browser", browserRevealTarget],
  ["device", deviceRevealTarget],
  ["terminal", terminalRevealTarget],
  ["artifacts", artifactRevealTarget],
]);
