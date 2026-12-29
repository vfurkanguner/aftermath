import { BROWSER_SERVER_NAME } from "@aftermath/contracts";
import type { PartView } from "@/data/thread-view";
import { stringField, type ToolPart } from "./steps";

/*
 * The page a turn has open in the browser beside the chat, read from its browser calls: the last one
 * it opened, where that went since, and what the agent does in it now. The words are Aftermath's own
 * (`browser-agent.ts`); a page's title is the page's, so it is only ever shown as text.
 */

const addressOf = (url: string): string => (URL.canParse(url) ? new URL(url).host : "");

const PREFIX = `mcp__${BROWSER_SERVER_NAME}__`;
const OPEN = `${PREFIX}browser_open`;

export interface TurnPage {
  readonly url: string;
  readonly host: string;
  readonly title: string;
  /** How many different pages the turn opened. */
  readonly pages: number;
  /** Why it did not open, in a few words; null: it did. */
  readonly failed: string | null;
  /** The call that did not open it. */
  readonly failedCall: string | null;
  /** What the agent does in it now. */
  readonly doing: string | null;
  /** Where the turn's first opened page is among its parts. */
  readonly at: number;
}

const isCall = (part: PartView): part is ToolPart => part.kind === "tool" && part.parent === undefined && part.name.startsWith(PREFIX);

/** `Now at <url> — page title (untrusted): "<title>"`, before anything quoted: quoted words are the page's. */
const NOW = /^[^"]*?\bNow at (https?:\/\/\S+) — page title \(untrusted\): ("(?:[^"\\]|\\.)*")?/;
interface Place {
  readonly url: string;
  readonly title: string;
}
const nowAt = (output: string, words = NOW): Place | null => {
  const found = words.exec(output);
  if (found === null) return null;
  try {
    return { url: found[1]!, title: found[2] === undefined ? "" : String(JSON.parse(found[2])).trim() };
  } catch {
    return { url: found[1]!, title: "" };
  }
};

const DEAD = " did not load: ";
/** The address a result says did not load, before anything quoted. */
const deadAt = (output: string): string | undefined => /^[^"]*?(https?:\/\/\S+) did not load[.:]/.exec(output)?.[1];
const failedWords = (output: string): string => (/REFUSED|Nothing answer/i.test(output) ? "Nothing is running there" : "It did not open");

/** Calls whose result starts with where the page is; the others' text is the page's own. */
const MOVES = new Set(["browser_navigate", "browser_click", "browser_type", "browser_press"]);

/** A listing's selected tab, on a line of its own: only Aftermath's words come before the quoted title. */
const SELECTED = /^- \S+ \(selected[^)]*\): (https?:\/\/\S+) — title ("(?:[^"\\]|\\.)*")$/;
const selectedIn = (output: string): Place | null => {
  const line = output.split("\n").find((l) => SELECTED.test(l));
  return line === undefined ? null : nowAt(line, SELECTED);
};
const STILL = new Set(["browser_press", "browser_select_tab", "browser_close_tab"]);
const LISTS = new Set(["browser_select_tab", "browser_close_tab"]);

const NAME_MAX = 40;
/** What the last outline the agent read calls an element. */
const nameOf = (calls: readonly ToolPart[], ref: string | undefined): string => {
  if (ref === undefined || !/^\d+$/.test(ref)) return "";
  const outline = calls.findLast((c) => c.name === `${PREFIX}browser_snapshot` && c.output !== null && !c.isError)?.output ?? "";
  const line = outline.split("\n").find((l) => l.endsWith(` [ref=${ref}]`)) ?? "";
  const name = /^\s*- \S+ "((?:[^"\\]|\\.)*)"/.exec(line)?.[1]?.replace(/\\(.)/g, "$1").trim() ?? "";
  return name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1)}…` : name;
};

const doingOf = (call: ToolPart, calls: readonly ToolPart[]): string => {
  const input = typeof call.input === "object" && call.input !== null ? (call.input as Record<string, unknown>) : {};
  const ref = typeof input["ref"] === "number" ? String(input["ref"]) : stringField(call, "ref");
  switch (call.name.slice(PREFIX.length)) {
    case "browser_open":
      return `Opening ${addressOf(stringField(call, "url") ?? "")}`.trim();
    case "browser_navigate":
      return input["action"] === "back" ? "Going back" : input["action"] === "forward" ? "Going forward" : "Reloading";
    case "browser_click":
      return `Clicking ${nameOf(calls, ref)}`.trim();
    case "browser_type":
      return `Typing${nameOf(calls, ref) === "" ? "" : ` in ${nameOf(calls, ref)}`}`;
    case "browser_select":
      return "Choosing an option";
    case "browser_press":
      return `Pressing ${stringField(call, "key") ?? "a key"}`;
    case "browser_screenshot":
      return "Looking at the page";
    case "browser_console":
      return "Reading the console";
    case "browser_snapshot":
      return "Reading the page";
    default:
      return "Looking at the tabs";
  }
};

/** The page a turn opened last, or null when it opened none. */
export const pageOfTurn = (parts: readonly PartView[], running: boolean): TurnPage | null => {
  const calls = parts.filter(isCall);
  let page = null as Pick<TurnPage, "url" | "title" | "failed" | "failedCall"> | null;
  let at = -1;
  const opened = new Set<string>();
  for (const call of calls) {
    if (call.output === null) continue;
    if (call.name === OPEN) {
      const url = stringField(call, "url")?.trim() ?? "";
      if (!/^https?:\/\//i.test(url)) continue;
      if (call.isError) {
        // Refused or switched off: there was never a page to show.
        if (!call.output.includes(DEAD)) continue;
        page = { url, title: "", failed: failedWords(call.output), failedCall: call.toolCallId };
      } else {
        page = { ...(nowAt(call.output) ?? { url, title: "" }), failed: null, failedCall: null };
        opened.add(URL.canParse(url) ? new URL(url).href : url);
      }
      if (at === -1) at = parts.indexOf(call);
    } else if (page !== null) {
      const tool = call.name.slice(PREFIX.length);
      if (call.isError) {
        // A reload of a page whose server is gone.
        if (tool === "browser_navigate" && call.output.includes(DEAD)) page = { url: deadAt(call.output) ?? page.url, title: "", failed: failedWords(call.output), failedCall: call.toolCallId };
        continue;
      }
      const now = MOVES.has(tool) ? nowAt(call.output) : LISTS.has(tool) ? selectedIn(call.output) : null;
      const lost = MOVES.has(tool) ? deadAt(call.output) : undefined;
      if (lost !== undefined) page = { url: lost, title: "", failed: "It did not open", failedCall: null };
      // A key pressed on a dead page, or its tab selected, says where it is and no more.
      else if (now !== null && (page.failed === null || page.url !== now.url || !STILL.has(tool))) page = { ...now, failed: null, failedCall: null };
    }
  }
  if (page === null) return null;
  const now = running ? calls.findLast((c) => c.output === null) : undefined;
  return { ...page, host: addressOf(page.url), pages: opened.size, doing: now === undefined ? null : doingOf(now, calls), at };
};

/** A call the page's card speaks for while the turn runs; one that failed keeps its row, unless the card says so. */
export const inPageCard = (part: PartView, page: TurnPage): boolean => isCall(part) && (!part.isError || part.toolCallId === page.failedCall);
