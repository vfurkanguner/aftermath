import { artifactOfToolCall } from "./artifacts.js";

/*
 * The agents' tools for the side panel itself and for its notes. The panel lives in the window, so
 * a tool's result starts with a marker the window follows (as a terminal's or an artifact's does):
 * `[panel:<command>]`, `[note:<id>:<scope>:<op>]` or `[artifact-changed:<id>]`. By its result, not its
 * name, because an ACP agent (Muse) does not say which tool it called.
 */

export const PANEL_SERVER_NAME = "aftermath-panel";
export const PANEL_TABS = ["terminal", "device", "tasks", "history", "browser", "editor", "changes", "notes", "metrics", "artifacts"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

export type PanelCommand =
  | {
      readonly do: "open";
      readonly tab: PanelTab;
      /** What the tab shows: a file (Editor), a note's id or an artifact's id. `line`: a file's line, a PDF's page. */
      readonly item?: string;
      readonly line?: number;
      /** With a PDF, whose page is `line`: words to light up there. */
      readonly find?: string;
      readonly version?: number;
      /** The note is a Global one. */
      readonly global?: true;
    }
  | { readonly do: "close" }
  | { readonly do: "close-tab"; readonly tab: PanelTab }
  /** An open file of the Editor: saved, or closed (one with unsaved changes asks the owner). */
  | { readonly do: "save-file" | "close-file"; readonly item: string };

export const panelMarker = (command: PanelCommand): string => `[panel:${encodeURIComponent(JSON.stringify(command))}]`;

export const NOTES_SERVER_NAME = "aftermath-notes";
export const NOTE_OPS = ["create", "update", "pin", "archive"] as const;
export type NoteOp = (typeof NOTE_OPS)[number];
export interface NoteRef {
  readonly id: string;
  readonly global: boolean;
  readonly op: NoteOp;
}
export const noteMarker = (ref: NoteRef): string => `[note:${ref.id}:${ref.global ? "global" : "project"}:${ref.op}]`;

export const artifactChangedMarker = (id: string): string => `[artifact-changed:${id}]`;

export type PanelEffect =
  | { readonly type: "panel"; readonly command: PanelCommand }
  | ({ readonly type: "note" } & NoteRef)
  | { readonly type: "artifact"; readonly id: string };

const OWN_SERVERS = [PANEL_SERVER_NAME, NOTES_SERVER_NAME, "aftermath-artifacts"];

const isTab = (v: unknown): v is PanelTab => (PANEL_TABS as ReadonlyArray<unknown>).includes(v);

const commandOf = (encoded: string): PanelCommand | null => {
  try {
    const raw = JSON.parse(decodeURIComponent(encoded)) as Record<string, unknown>;
    if (raw["do"] === "close") return { do: "close" };
    if (raw["do"] === "save-file" || raw["do"] === "close-file") return typeof raw["item"] === "string" ? { do: raw["do"], item: raw["item"] } : null;
    if (!isTab(raw["tab"])) return null;
    if (raw["do"] === "close-tab") return { do: "close-tab", tab: raw["tab"] };
    if (raw["do"] !== "open") return null;
    const whole = (key: string): number | undefined => (Number.isInteger(raw[key]) && (raw[key] as number) > 0 ? (raw[key] as number) : undefined);
    const line = whole("line");
    const version = whole("version");
    const find = typeof raw["find"] === "string" && raw["find"] !== "" ? raw["find"].slice(0, 200) : undefined;
    return {
      do: "open",
      tab: raw["tab"],
      ...(typeof raw["item"] === "string" ? { item: raw["item"] } : {}),
      ...(line === undefined ? {} : { line }),
      ...(version === undefined ? {} : { version }),
      ...(find === undefined ? {} : { find }),
      ...(raw["global"] === true ? { global: true as const } : {}),
    };
  } catch {
    return null;
  }
};

/**
 * What a finished tool call asks of the side panel, or null. Read only from Aftermath's own servers'
 * results, or from an agent that names no tool; a marker inside a text never counts.
 */
export const panelEffectOf = (name: string, output: string | null, isError: boolean): PanelEffect | null => {
  if (output === null || isError) return null;
  if (name.startsWith("mcp__") && !OWN_SERVERS.some((s) => name.startsWith(`mcp__${s}__`))) return null;
  const published = artifactOfToolCall(name, output, isError);
  if (published !== null) return { type: "artifact", id: published.id };
  // `"`: an agent that passes a result on as its MCP JSON.
  const m = /^\s*(?:[[{]"[^[]{0,60}(?:\[\{[^[]{0,60})?")?\[(panel|note|artifact-changed):([^\]\s]{1,8000})\]/.exec(output);
  if (m === null) return null;
  const value = m[2]!;
  if (m[1] === "panel") {
    const command = commandOf(value);
    return command === null ? null : { type: "panel", command };
  }
  if (m[1] === "artifact-changed") return /^[A-Za-z0-9-]{1,64}$/.test(value) ? { type: "artifact", id: value } : null;
  const note = /^([A-Za-z0-9-]{1,64}):(global|project):(create|update|pin|archive)$/.exec(value);
  return note === null ? null : { type: "note", id: note[1]!, global: note[2] === "global", op: note[3] as NoteOp };
};
