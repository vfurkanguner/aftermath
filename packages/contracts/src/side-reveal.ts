import type { TurnToolParam } from "./agent.js";
import { ARTIFACT_PUBLISH_TOOL, ARTIFACT_RESTORE_TOOL } from "./artifacts.js";
import { BROWSER_SERVER_NAME } from "./browser.js";
import { DEVICE_SERVER_NAME } from "./device.js";
import { TERMINAL_SERVER_NAME } from "./terminal.js";

/*
 * Card AFT-548 (2026-12-16): one "reveal in side panel" path for every agent tool that puts
 * something in the right side panel. The web app follows each such tool's successful result in an
 * owner chat: the item goes in the chat's tab of that kind, and, when the call's `show` is on, the
 * column opens on that tab (or, when the owner is in another chat, only a hint shows on that chat's
 * side-panel toggle). A future side-panel tool is one more entry in `SIDE_REVEAL_TOOLS`.
 */

/** The side-panel kinds a tool can reveal (the web's `SideKindId`, without its "new" page). */
export type SideRevealKind = "terminal" | "device" | "tasks" | "history" | "browser" | "editor" | "changes" | "notes" | "metrics" | "artifacts";

/** The argument every side-panel tool takes: false keeps the panel as it is. */
export const SIDE_REVEAL_SHOW_PARAM = "show";

export interface SideRevealTool {
  readonly kind: SideRevealKind;
  /** On for open / launch actions the owner should see; off for background reads and drives. */
  readonly defaultShow: boolean;
}

const browser = (tool: string): string => `mcp__${BROWSER_SERVER_NAME}__${tool}`;
const device = (tool: string): string => `mcp__${DEVICE_SERVER_NAME}__${tool}`;
const terminal = (tool: string): string => `mcp__${TERMINAL_SERVER_NAME}__${tool}`;

/** Every side-panel tool, by its full name, with its kind and whether it shows by default. */
export const SIDE_REVEAL_TOOLS: Readonly<Record<string, SideRevealTool>> = {
  [browser("browser_open")]: { kind: "browser", defaultShow: true },
  [browser("browser_navigate")]: { kind: "browser", defaultShow: false },
  [browser("browser_snapshot")]: { kind: "browser", defaultShow: false },
  [browser("browser_screenshot")]: { kind: "browser", defaultShow: false },
  [browser("browser_click")]: { kind: "browser", defaultShow: false },
  [browser("browser_type")]: { kind: "browser", defaultShow: false },
  [browser("browser_select")]: { kind: "browser", defaultShow: false },
  [browser("browser_press")]: { kind: "browser", defaultShow: false },
  [browser("browser_console")]: { kind: "browser", defaultShow: false },
  [browser("browser_tabs")]: { kind: "browser", defaultShow: false },
  [browser("browser_select_tab")]: { kind: "browser", defaultShow: false },
  [device("device_open")]: { kind: "device", defaultShow: true },
  [device("device_boot")]: { kind: "device", defaultShow: false },
  [device("device_install_app")]: { kind: "device", defaultShow: true },
  [device("device_launch_app")]: { kind: "device", defaultShow: true },
  [device("device_open_url")]: { kind: "device", defaultShow: true },
  [device("device_screenshot")]: { kind: "device", defaultShow: false },
  [device("device_tap")]: { kind: "device", defaultShow: false },
  [device("device_swipe")]: { kind: "device", defaultShow: false },
  [device("device_type")]: { kind: "device", defaultShow: false },
  [device("device_press")]: { kind: "device", defaultShow: false },
  [device("device_ui_tree")]: { kind: "device", defaultShow: false },
  [terminal("terminal_open")]: { kind: "terminal", defaultShow: true },
  [ARTIFACT_PUBLISH_TOOL]: { kind: "artifacts", defaultShow: true },
  [ARTIFACT_RESTORE_TOOL]: { kind: "artifacts", defaultShow: true },
};

/** The side-panel tool a full tool name is, or null. */
export const sideRevealToolOf = (name: string): SideRevealTool | null => SIDE_REVEAL_TOOLS[name] ?? null;

/** The `show` param's description, for the tools' own lists (`defaultShow` as the tool's default). */
export const sideRevealShowDescription = (defaultShow: boolean): string =>
  defaultShow
    ? "Default true: Aftermath shows it to the owner (opens the side panel on this tab). false: work in the background without taking the owner's focus."
    : "Default false: the side panel stays as it is. true: Aftermath shows it to the owner (opens the side panel on this tab).";

/** Whether a call shows its result: its `show` argument (true / false, as a boolean or text), else the tool's default. */
export const sideRevealShow = (tool: SideRevealTool, input: unknown): boolean => {
  const raw = input !== null && typeof input === "object" ? (input as Record<string, unknown>)[SIDE_REVEAL_SHOW_PARAM] : undefined;
  if (raw === true || raw === "true") return true;
  if (raw === false || raw === "false") return false;
  return tool.defaultShow;
};

/** A server's tools, each side-panel one given its `show` param (the server itself ignores it). */
export const withSideRevealParam = <T extends { readonly name: string; readonly params: ReadonlyArray<TurnToolParam> }>(
  server: string,
  tools: ReadonlyArray<T>,
): T[] =>
  tools.map((t) => {
    const reveal = sideRevealToolOf(`mcp__${server}__${t.name}`);
    if (reveal === null || t.params.some((p) => p.name === SIDE_REVEAL_SHOW_PARAM)) return t;
    const show: TurnToolParam = {
      name: SIDE_REVEAL_SHOW_PARAM,
      description: sideRevealShowDescription(reveal.defaultShow),
      required: false,
      values: ["true", "false"],
    };
    return { ...t, params: [...t.params, show] };
  });

export type SideRevealDecision = "reveal" | "hint" | "none";

/**
 * What a side-panel tool's result does to the panel: nothing when its call does not show; a hint
 * on the chat's toggle when the owner is in another chat (never taking their focus); else the
 * reveal (the column opens on the tool's tab and item).
 */
export const sideRevealDecision = (opts: { readonly show: boolean; readonly chatKey: string; readonly activeChatKey: string | null }): SideRevealDecision =>
  !opts.show ? "none" : opts.activeChatKey === opts.chatKey ? "reveal" : "hint";
