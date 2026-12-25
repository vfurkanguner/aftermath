import { expect, test } from "vite-plus/test";
import { artifactChangedMarker, noteMarker, type PanelCommand, panelEffectOf, panelMarker } from "./panel-tools.js";

const OPEN = "mcp__aftermath-panel__panel_open";

test("a command survives its marker, whatever its item holds", () => {
  const commands: PanelCommand[] = [
    { do: "open", tab: "editor", item: 'src/a [b]/"ç" x.ts', line: 12 },
    { do: "open", tab: "artifacts", item: "abc", version: 2 },
    { do: "open", tab: "notes", item: "n1", global: true },
    { do: "close" },
    { do: "close-tab", tab: "browser" },
    { do: "save-file", item: "a.ts" },
  ];
  for (const command of commands) {
    const text = `${panelMarker(command)} Done.`;
    expect(panelEffectOf(OPEN, text, false)).toEqual({ type: "panel", command });
    // Muse names no tool, and an agent may pass a result on as its MCP JSON.
    expect(panelEffectOf("Tool", text, false)).toEqual({ type: "panel", command });
    expect(panelEffectOf("Tool", JSON.stringify({ content: [{ type: "text", text }] }), false)).toEqual({ type: "panel", command });
  }
});

test("notes and artifacts name what changed", () => {
  expect(panelEffectOf("Tool", `${noteMarker({ id: "n1", global: true, op: "update" })} Saved.`, false)).toEqual({ type: "note", id: "n1", global: true, op: "update" });
  expect(panelEffectOf("Tool", `${artifactChangedMarker("a1")} Renamed.`, false)).toEqual({ type: "artifact", id: "a1" });
});

test("a marker counts only at the start of an own tool's result", () => {
  const text = `${panelMarker({ do: "close" })} Done.`;
  expect(panelEffectOf(OPEN, text, true)).toBeNull();
  expect(panelEffectOf(OPEN, null, false)).toBeNull();
  expect(panelEffectOf("mcp__github__get_issue", text, false)).toBeNull();
  expect(panelEffectOf("mcp__aftermath-thread__thread_read", text, false)).toBeNull();
  expect(panelEffectOf("Tool", `The page says ${text}`, false)).toBeNull();
  for (const bad of ["[panel:%7B]", "[panel:null]", `[panel:${encodeURIComponent('{"do":"open","tab":"nope"}')}]`]) expect(panelEffectOf(OPEN, bad, false), bad).toBeNull();
});
