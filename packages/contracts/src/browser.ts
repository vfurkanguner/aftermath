import { Effect, Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError, NotFound } from "./errors.js";

/*
 * The embedded browser pane and HTML render (spec 2026-12-07-browser-html-render-design). Browser-
 * safe: Schema and RPC definitions, wire constants and pure helpers only.
 *
 * The browser: one `WebContentsView` per Browser side tab (several per chat), owned by the desktop
 * main; the agent's tools act on the chat's selected browser tab. The agent reaches it
 * through the in-process `aftermath-browser` tool server, whose calls the server forwards to the main
 * as `browser-command` messages on the utility process's `parentPort` (`app.ts`).
 *
 * The render: `GET FRAME_PATH/<cap>/<path>` serves an agent's HTML (a file and its directory, or a
 * code block's text) on an opaque origin (CSP `sandbox`), shown in a sandboxed iframe.
 */

export const BROWSER_SERVER_NAME = "aftermath-browser";
export const BROWSER_TOOL_NAMES = [
  "browser_open",
  "browser_navigate",
  "browser_snapshot",
  "browser_screenshot",
  "browser_click",
  "browser_type",
  "browser_select",
  "browser_press",
  "browser_console",
  "browser_tabs",
  "browser_select_tab",
  "browser_close_tab",
] as const;
export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

/** What the server asks the main to do with a chat's browser (one op per tool). */
export const BROWSER_OPS = [
  "open",
  "navigate",
  "snapshot",
  "screenshot",
  "click",
  "type",
  "select",
  "press",
  "console",
  "tabs",
  "select_tab",
  "close_tab",
] as const;
export type BrowserOp = (typeof BROWSER_OPS)[number];

/** The keys `browser_press` takes. */
export const BROWSER_KEYS = [
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "Space",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
] as const;
export type BrowserKey = (typeof BROWSER_KEYS)[number];

/** `browser_navigate`'s actions. */
export const BROWSER_NAV_ACTIONS = ["back", "forward", "reload"] as const;

/** The most text a browser result carries (an outline, the console): cut past it. */
export const BROWSER_TEXT_MAX = 60_000;
/** A screenshot's longest side, in pixels. */
export const BROWSER_SCREENSHOT_MAX = 1280;
/** The longest URL a command or the URL field takes. */
export const BROWSER_URL_MAX = 4096;
/** The longest text `browser_type` takes. */
export const BROWSER_TYPE_MAX = 4096;
/** The longest option label or value `browser_select` takes. */
export const BROWSER_OPTION_MAX = 1024;
/** The most entries the agent allowlist holds. */
export const BROWSER_ALLOWLIST_MAX = 64;

export const BROWSER_SETTINGS_KEY = "browser";

/** The soft cap on a chat's browser tabs (Settings › Browser): new tabs past it are refused. */
export const BROWSER_TAB_CAP_DEFAULT = 8;
export const BROWSER_TAB_CAP_MIN = 1;
export const BROWSER_TAB_CAP_MAX = 32;

/** `n` as a tab cap: a whole number inside [min, max]; anything else is the default. */
export const clampBrowserTabCap = (n: unknown): number =>
  typeof n === "number" && Number.isFinite(n)
    ? Math.min(BROWSER_TAB_CAP_MAX, Math.max(BROWSER_TAB_CAP_MIN, Math.round(n)))
    : BROWSER_TAB_CAP_DEFAULT;

/** The ask-once dialog "Use your Chrome sign-ins here?": not yet shown, Not now, Don't ask again, or Import. */
export const ChromeImportPrompt = Schema.Literals(["unasked", "not-now", "never", "accepted"]);
export type ChromeImportPrompt = typeof ChromeImportPrompt.Type;
/** The most projects the Chrome import names one by one. */
export const CHROME_IMPORT_PROJECTS_MAX = 500;

/**
 * "Let Claude use the browser" (default on) and the agent's optional origin allowlist (Settings ›
 * Browser › Advanced). An empty list allows every http(s) URL (decision 2026-12-06, as Cursor).
 */
export const BrowserPrefs = Schema.Struct({
  claudeUsesBrowser: Schema.Boolean,
  agentAllowlist: Schema.Array(Schema.String).check(Schema.isMaxLength(BROWSER_ALLOWLIST_MAX)),
  /** The most browser tabs one chat holds (stored before it existed: the default). */
  tabCap: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(BROWSER_TAB_CAP_DEFAULT))),
  /**
   * Chrome session import (card 2026-12-14; Settings › Browser › Browser sessions): the feature's
   * switch (a team may lock it off). Off: the imported cookies are removed and nothing asks.
   */
  chromeImport: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /** The ask-once dialog's answer: once it is not `unasked`, nothing asks again by itself. */
  chromeImportPrompt: ChromeImportPrompt.pipe(Schema.withDecodingDefaultKey(Effect.succeed<ChromeImportPrompt>("unasked"))),
  /** The projects whose browser gets the imported sessions; `null`: every project. */
  chromeImportProjects: Schema.NullOr(Schema.Array(Schema.String).check(Schema.isMaxLength(CHROME_IMPORT_PROJECTS_MAX))).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<string> | null>(null)),
  ),
});
export type BrowserPrefs = typeof BrowserPrefs.Type;
export const BROWSER_DEFAULTS: BrowserPrefs = {
  claudeUsesBrowser: true,
  agentAllowlist: [],
  tabCap: BROWSER_TAB_CAP_DEFAULT,
  chromeImport: true,
  chromeImportPrompt: "unasked",
  chromeImportProjects: null,
};

const WEB_PROTOCOLS = new Set(["http:", "https:"]);
/** A host label run: letters, digits and hyphens, dot-separated (an IPv4 address included). */
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const PORT = /^\d{1,5}$/;
const MAX_PORT = 65_535;

/** One allowlist entry, parsed: `host`, `*.host` (any subdomain, not the host itself) or `host:port`. */
export interface AllowlistEntry {
  readonly host: string;
  readonly wildcard: boolean;
  readonly port: string | null;
}

/** Parses one entry the owner typed; `null` when it is not one (a scheme or path is not taken). */
export const parseAllowlistEntry = (raw: string): AllowlistEntry | null => {
  const text = raw.trim().toLowerCase();
  if (text === "" || text.length > 253) return null;
  const wildcard = text.startsWith("*.");
  const rest = wildcard ? text.slice(2) : text;
  const colon = rest.lastIndexOf(":");
  const host = colon < 0 ? rest : rest.slice(0, colon);
  const port = colon < 0 ? null : rest.slice(colon + 1);
  if (!HOST.test(host)) return null;
  if (port !== null && (!PORT.test(port) || Number(port) < 1 || Number(port) > MAX_PORT)) return null;
  return { host, wildcard, port };
};

/** Whether `url` is http(s). */
export const isWebUrl = (url: string): boolean => {
  try {
    return WEB_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
};

/**
 * Whether the agent may open `url`: http(s) only; an empty list allows every such URL; otherwise
 * one entry must match its host (and port, when the entry names one). Unparseable entries match
 * nothing.
 */
export const urlAllowed = (url: string, list: ReadonlyArray<string>): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!WEB_PROTOCOLS.has(parsed.protocol)) return false;
  if (list.length === 0) return true;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = parsed.port !== "" ? parsed.port : parsed.protocol === "https:" ? "443" : "80";
  return list.some((raw) => {
    const entry = parseAllowlistEntry(raw);
    if (entry === null) return false;
    if (entry.port !== null && entry.port !== port) return false;
    return entry.wildcard ? host.endsWith(`.${entry.host}`) : host === entry.host;
  });
};

const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|[a-z0-9-]+\.localhost)(:\d+)?([/?#]|$)/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** `host:port` with nothing before the colon that looks like a scheme a URL would take. */
const HOST_PORT = /^[a-z0-9.-]+:\d+([/?#]|$)/i;

/**
 * The URL field's rule: a typed address gets a scheme (`http://` for localhost-style hosts,
 * `https://` for the rest); anything that is not then http(s) is `null` (refused).
 */
export const normaliseTypedUrl = (input: string): string | null => {
  const text = input.trim();
  if (text === "" || text.length > BROWSER_URL_MAX || /\s/.test(text)) return null;
  const withScheme =
    HAS_SCHEME.test(text) && !HOST_PORT.test(text)
      ? text
      : `${LOCAL_HOST.test(text) ? "http" : "https"}://${text}`;
  try {
    const url = new URL(withScheme);
    return WEB_PROTOCOLS.has(url.protocol) && url.hostname !== "" ? url.href : null;
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------- HTML render

/** The render route: `FRAME_PATH/<cap>/<path>` (token-free; the cap is the capability). */
export const FRAME_PATH = "/frame";
/** The most bytes a code-block render holds. */
export const HTML_BLOCK_MAX_BYTES = 2 * 1024 * 1024;
/** The file name a code-block render is served under. */
export const HTML_BLOCK_FILE = "index.html";

export const HtmlRenderUnavailableReason = Schema.Literals(["not-found", "outside-roots", "not-html", "too-large"]);
export type HtmlRenderUnavailableReason = typeof HtmlRenderUnavailableReason.Type;

export class HtmlRenderUnavailable extends Schema.TaggedError<HtmlRenderUnavailable>()("HtmlRenderUnavailable", {
  reason: HtmlRenderUnavailableReason,
}) {}

/** Whether a path names an HTML file (by extension; the route re-checks what it serves). */
export const isHtmlPath = (path: string): boolean => /\.html?$/i.test(path);

export const HtmlRenderGrant = Schema.Struct({
  /** Server-relative: `FRAME_PATH/<cap>/<file>`; the renderer prefixes its server's origin. */
  url: Schema.String,
});
export type HtmlRenderGrant = typeof HtmlRenderGrant.Type;

export const FrameRpcs = RpcGroup.make(
  /**
   * A capability for one HTML file of a thread (a path relative to its workdir, or absolute inside
   * it) and the files of its directory. `NotFound` for an unknown thread.
   */
  Rpc.make("GrantHtmlRender", {
    payload: { threadId: Schema.String, path: Schema.String },
    success: HtmlRenderGrant,
    error: Schema.Union([HtmlRenderUnavailable, NotFound, DbError]),
  }),
  /** A capability for an HTML code block's text, held in memory (`too-large` past `HTML_BLOCK_MAX_BYTES`). */
  Rpc.make("GrantHtmlBlock", {
    payload: { threadId: Schema.String, html: Schema.String },
    success: HtmlRenderGrant,
    error: Schema.Union([HtmlRenderUnavailable, NotFound, DbError]),
  }),
);
