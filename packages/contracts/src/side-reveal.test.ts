import { expect, test } from "vite-plus/test";
import { BROWSER_TOOL_NAMES } from "./browser.js";
import { DEVICE_TOOL_NAMES } from "./device.js";
import { SIDE_REVEAL_SHOW_PARAM, sideRevealDecision, sideRevealShow, sideRevealToolOf, withSideRevealParam } from "./side-reveal.js";

const tool = (server: string, name: string) => sideRevealToolOf(`mcp__${server}__${name}`);

test("open and launch actions show by default; background reads do not", () => {
  expect(tool("aftermath-browser", "browser_open")).toEqual({ kind: "browser", defaultShow: true });
  expect(tool("aftermath-browser", "browser_snapshot")?.defaultShow).toBe(false);
  expect(tool("aftermath-browser", "browser_screenshot")?.defaultShow).toBe(false);
  expect(tool("aftermath-browser", "browser_console")?.defaultShow).toBe(false);
  for (const name of ["device_open", "device_install_app", "device_launch_app"]) expect(tool("aftermath-device", name)?.defaultShow).toBe(true);
  expect(tool("aftermath-device", "device_boot")?.defaultShow).toBe(false);
  expect(tool("aftermath-device", "device_screenshot")?.defaultShow).toBe(false);
  expect(tool("aftermath-terminal", "terminal_open")).toEqual({ kind: "terminal", defaultShow: true });
  expect(tool("aftermath-board", "board_list_cards")).toBeNull();
});

test("every browser and device tool but closing a tab is a side-panel tool", () => {
  for (const name of BROWSER_TOOL_NAMES) if (name !== "browser_close_tab") expect(tool("aftermath-browser", name), name).not.toBeNull();
  for (const name of DEVICE_TOOL_NAMES) if (name !== "device_list") expect(tool("aftermath-device", name), name).not.toBeNull();
});

test("show: the call's argument (boolean or text), else the tool's default", () => {
  const open = tool("aftermath-browser", "browser_open")!;
  const read = tool("aftermath-browser", "browser_snapshot")!;
  expect(sideRevealShow(open, { url: "x" })).toBe(true);
  expect(sideRevealShow(open, { show: false })).toBe(false);
  expect(sideRevealShow(open, { show: "false" })).toBe(false);
  expect(sideRevealShow(read, {})).toBe(false);
  expect(sideRevealShow(read, { show: "true" })).toBe(true);
  expect(sideRevealShow(open, null)).toBe(true);
  expect(sideRevealShow(open, { show: "maybe" })).toBe(true);
});

test("the reveal decision: none without show, a hint in another thread, else the reveal", () => {
  expect(sideRevealDecision({ show: false, chatKey: "a", activeChatKey: "a" })).toBe("none");
  expect(sideRevealDecision({ show: true, chatKey: "a", activeChatKey: "a" })).toBe("reveal");
  expect(sideRevealDecision({ show: true, chatKey: "a", activeChatKey: "b" })).toBe("hint");
  expect(sideRevealDecision({ show: true, chatKey: "a", activeChatKey: null })).toBe("hint");
});

test("a server's side-panel tools get the show param once; the others are left alone", () => {
  const tools = [
    { name: "browser_open", params: [{ name: "url", description: "", required: true }] },
    { name: "browser_close_tab", params: [] },
  ];
  const out = withSideRevealParam("aftermath-browser", tools);
  expect(out[0]!.params.map((p) => p.name)).toEqual(["url", SIDE_REVEAL_SHOW_PARAM]);
  expect(out[0]!.params[1]).toMatchObject({ required: false, values: ["true", "false"] });
  expect(out[1]).toBe(tools[1]);
  expect(withSideRevealParam("aftermath-browser", out)[0]!.params).toHaveLength(2);
});
