import type { BrowserKey } from "@aftermath/contracts";

/*
 * Pure helpers of the agent's browser ops (spec 2026-12-07 §3.2): the accessibility outline
 * `browser_snapshot` returns, and the key table of `browser_press`.
 */

/** The fields of a CDP `Accessibility.AXNode` the outline reads. */
export interface AxNode {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: { readonly value?: unknown };
  readonly name?: { readonly value?: unknown };
  readonly value?: { readonly value?: unknown };
  readonly childIds?: ReadonlyArray<string>;
  readonly parentId?: string;
  readonly backendDOMNodeId?: number;
  readonly properties?: ReadonlyArray<{ readonly name: string; readonly value?: { readonly value?: unknown } }>;
}

export const OUTLINE_MAX_LINES = 1_500;
const NAME_MAX = 200;
/** Roles that only group: never a line of their own (their children move up). */
const SILENT_ROLES = new Set(["generic", "none", "presentation", "InlineTextBox", "LineBreak", "ignored", "RootWebArea", "WebArea"]);
/** Text runs: a line with the text and no ref. */
const TEXT_ROLES = new Set(["StaticText", "text"]);
/** Element states worth a word in the outline. */
const STATES = ["checked", "disabled", "expanded", "selected", "pressed", "required", "focused"] as const;

const clip = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > NAME_MAX ? `${flat.slice(0, NAME_MAX)}…` : flat;
};
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "");
const quote = (s: string): string => JSON.stringify(s);

/**
 * The outline: one indented line per meaningful node, `- role "name" [ref=N]` (the ref is the
 * element's backend DOM node id, which `browser_click` and `browser_type` take). Cut past
 * `maxLines` lines or `maxChars` characters, with a line saying so.
 */
export const formatAxTree = (nodes: ReadonlyArray<AxNode>, maxChars: number, maxLines = OUTLINE_MAX_LINES): string => {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const roots = nodes.filter((n) => n.parentId === undefined || !byId.has(n.parentId));
  const lines: string[] = [];
  let chars = 0;
  let cut = false;
  const seen = new Set<string>();
  const push = (line: string): boolean => {
    if (lines.length >= maxLines || chars + line.length + 1 > maxChars) {
      cut = true;
      return false;
    }
    lines.push(line);
    chars += line.length + 1;
    return true;
  };
  const visit = (node: AxNode, depth: number): boolean => {
    if (seen.has(node.nodeId)) return true;
    seen.add(node.nodeId);
    const role = str(node.role?.value);
    const name = clip(str(node.name?.value));
    let childDepth = depth;
    if (node.ignored !== true && !SILENT_ROLES.has(role) && role !== "") {
      const indent = "  ".repeat(depth);
      let line: string;
      if (TEXT_ROLES.has(role)) {
        if (name === "") line = "";
        else line = `${indent}- text ${quote(name)}`;
      } else {
        const value = clip(str(node.value?.value));
        const states = STATES.filter((s) => {
          const p = node.properties?.find((x) => x.name === s);
          return p !== undefined && p.value?.value === true;
        });
        line = `${indent}- ${role}${name === "" ? "" : ` ${quote(name)}`}${value === "" ? "" : ` value=${quote(value)}`}${states.length === 0 ? "" : ` (${states.join(", ")})`}${node.backendDOMNodeId === undefined ? "" : ` [ref=${node.backendDOMNodeId}]`}`;
      }
      if (line !== "") {
        if (!push(line)) return false;
        childDepth = depth + 1;
      }
    }
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child !== undefined && !visit(child, childDepth)) return false;
    }
    return true;
  };
  for (const root of roots) if (!visit(root, 0)) break;
  if (cut) lines.push("… (the outline was cut here: the page is long; scroll or use browser_screenshot)");
  return lines.length === 0 ? "(the page has no readable content yet)" : lines.join("\n");
};

/** CDP key events for each `browser_press` key. */
export const KEY_TABLE: Readonly<Record<BrowserKey, { readonly key: string; readonly code: string; readonly vk: number; readonly text?: string }>> = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
};

/** One console entry the ring keeps. */
export interface ConsoleEntry {
  readonly seq: number;
  readonly level: string;
  readonly message: string;
  readonly source: string;
  readonly line: number;
}

export const CONSOLE_RING_MAX = 200;
const MESSAGE_MAX = 2_000;

/** A bounded console ring (oldest dropped first), numbered from 1. */
export const makeConsoleRing = (max = CONSOLE_RING_MAX) => {
  let entries: ConsoleEntry[] = [];
  let seq = 0;
  return {
    push: (level: string, message: string, source: string, line: number): void => {
      seq += 1;
      entries.push({ seq, level, message: message.length > MESSAGE_MAX ? `${message.slice(0, MESSAGE_MAX)}…` : message, source, line });
      if (entries.length > max) entries = entries.slice(entries.length - max);
    },
    clear: (): void => {
      entries = [];
    },
    since: (after: number): ReadonlyArray<ConsoleEntry> => entries.filter((e) => e.seq > after),
  };
};

/** The console lines for the agent. */
export const formatConsole = (entries: ReadonlyArray<ConsoleEntry>): string =>
  entries.length === 0
    ? "(no console messages)"
    : entries.map((e) => `#${e.seq} [${e.level}] ${e.message}${e.source === "" ? "" : ` (${e.source}${e.line > 0 ? `:${e.line}` : ""})`}`).join("\n");
