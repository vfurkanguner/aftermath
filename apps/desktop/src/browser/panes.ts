import { randomUUID } from "node:crypto";
import {
  BROWSER_KEYS,
  BROWSER_SCREENSHOT_MAX,
  BROWSER_TAB_CAP_DEFAULT,
  BROWSER_TEXT_MAX,
  type BrowserKey,
  clampBrowserTabCap,
  type SERVER_TO_SHELL,
  type SHELL_TO_SERVER,
  urlAllowed,
} from "@aftermath/contracts";
import { type BrowserWindow, type NavigationEntry, nativeImage, shell, WebContentsView, type WebContents } from "electron";
import type { BrowserAction, BrowserEvent, BrowserRect, BrowserState, BrowserTabHint } from "../ipc.js";
import {
  type AxNode,
  formatAxTree,
  formatConsole,
  formatSelectOutcome,
  KEY_TABLE,
  makeConsoleRing,
  SELECT_OPTION_FN,
  type SelectOutcome,
} from "./ax-outline.js";
import { PagePicker } from "./picker.js";
import { Pill } from "./pill.js";
import { browserSession, onBrowserDownload } from "./session.js";

/*
 * The browser views (spec 2026-12-07 §3.2; several tabs per chat, 2026-12-10): one
 * `WebContentsView` per Browser side tab, keyed by chat key + side-tab id, on the window only while
 * its tab shows it, at the rect the renderer reports. A view has no preload and its project's own
 * session (cookies shared by a project's tabs); it never opens a window: a page's `window.open`, a
 * `target=_blank` link, a middle- or ⌘-click opens another tab of the chat instead (same rules).
 *
 * A tab exists before its view: the renderer registers its tabs (`sync`), a restored or discarded
 * tab keeps its last page (and history) and loads again when it is shown or used. Hidden tabs are
 * throttled; a tab unused for `discardAfterMs` is unloaded. The agent's ops run on the chat's
 * selected tab, through the view's own `webContents.debugger` (CDP), attached on the first op that
 * needs it.
 */

type Command = Extract<SERVER_TO_SHELL, { type: "browser-command" }>;
type Result = Extract<SHELL_TO_SERVER, { type: "browser-result" }>;

const WEB = new Set(["http:", "https:"]);
const LOAD_TIMEOUT_MS = 20_000;
/** How long an op waits for what it started (a navigation, a re-render) before it reports. */
const SETTLE_MS = 400;
/** A view the agent opened before any tab showed it: its page lays out at this size. */
const OFFSCREEN = { x: 0, y: 0, width: 1280, height: 800 };
const KEY_MAX = 200;
/** The longest one CDP command may take (under the server's own 30 s per tool call). */
const CDP_TIMEOUT_MS = 15_000;
/** A tab unused this long (not shown, no op) is unloaded; it loads again when shown or used. */
export const DISCARD_AFTER_MS = 30 * 60_000;
const SWEEP_MS = 60_000;
/** The most a favicon may weigh, and how long its fetch may take. */
const FAVICON_MAX_BYTES = 64 * 1024;
const FAVICON_TIMEOUT_MS = 5_000;
const FAVICON_TYPES = new Set([
  "image/png",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/svg+xml",
  "image/gif",
  "image/jpeg",
  "image/webp",
]);
const TITLE_MAX = 300;
/** A page counts as the agent's this long after its last op there: its ops come one after another. */
const AGENT_LINGER_MS = 5_000;
/** Ids the main makes for the tabs it opens (the renderer's own have the same shape). */
const TAB_ID_PREFIX = "st-";

export const BROWSER_COPY = {
  noWindow: "Aftermath's window is closed, so its browser is not available. Ask the owner to open it.",
  noPage: "This chat's browser has no page yet. Use browser_open first.",
  badUrl: "Only http:// and https:// URLs open in the browser.",
  notAllowed: (url: string) => `${url} is outside the owner's browser allowlist (Settings › Browser › Advanced); the browser stayed where it was.`,
  offList: (url: string) =>
    `The page is now ${url}, outside the owner's browser allowlist (Settings › Browser › Advanced). The browser tools do nothing there; use browser_open with an allowed address.`,
  staleRef: (ref: string) => `[ref=${ref}] is not on the page any more. Take a new browser_snapshot.`,
  password: "That is a password field: the browser tools never type into one. Ask the owner to type it.",
  failed: (why: string) => `The browser could not do that: ${why}`,
  atCap: (cap: number) =>
    `This chat already has ${cap} browser tabs, the most it may hold (Settings › Browser). Close one with browser_close_tab, or open the page in the selected tab.`,
  noTab: (id: string) => `This chat has no browser tab ${id}. Use browser_tabs to list them.`,
  taken: "The owner took this page over and is using it. Leave this browser tab alone until their next message; go on with what does not need it, or say what you still need.",
  noTabs: "This chat has no browser tabs.",
} as const;

const isWeb = (url: string): boolean => {
  try {
    return WEB.has(new URL(url).protocol);
  } catch {
    return false;
  }
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const hasPageUrl = (url: string): boolean => url !== "" && url !== "about:blank";

/** One agent op in flight on a tab: its allowlist, a navigation that allowlist stopped, tabs the page opened. */
interface AgentOp {
  readonly allowlist: ReadonlyArray<string>;
  refused: string | null;
  readonly opened: string[];
}

/** What a tab without a view shows, and loads when it gets one. */
interface SavedPage {
  readonly url: string;
  readonly title: string;
  readonly history: { readonly entries: NavigationEntry[]; readonly index: number } | null;
}

const NO_PAGE: SavedPage = { url: "", title: "", history: null };

interface Tab {
  readonly id: string;
  /** Moves from a draft's key to its thread's (`rekey`). */
  chatKey: string;
  /** Known from the first show, navigate or agent op (a registered tab may not have one yet). */
  projectId: string | null;
  /** `null`: never loaded, or discarded (unloaded). */
  view: WebContentsView | null;
  saved: SavedPage;
  attached: boolean;
  /** Shown by its tab right now (the agent's ops then report nothing to the renderer). */
  shown: boolean;
  /** Last applied bounds while shown, used to skip redundant `setBounds` and IPC state pushes on resize. */
  lastBounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined;
  error: string | null;
  favicon: string | null;
  faviconUrl: string | null;
  lastUsed: number;
  readonly console: ReturnType<typeof makeConsoleRing>;
  /**
   * The agent ops running now (each until it has settled): a page-started navigation must stay on
   * every one's allowlist. Per op, so one op ending never lifts the guard of another still running.
   */
  readonly ops: Set<AgentOp>;
  /** The saved page's load an unloaded tab started when its view was made (settles once it stops). */
  pageLoad: Promise<void> | null;
  /** Selecting on its page; made with its view, on the first use. */
  picker: PagePicker | null;
  agent: "using" | "taken" | null;
  /** The line asked for over its page. */
  pill: { readonly text: string; readonly button: string } | null;
  agentTimer: ReturnType<typeof setTimeout> | null;
}

interface Chat {
  /** In the tab strip's order. */
  readonly tabs: Tab[];
  /** The tab the agent's ops act on: the one the owner last showed, or the agent selected. */
  selected: string | null;
}

/** Read again after a wait: the owner may have pressed Take over meanwhile. */
const taken = (tab: Tab): boolean => tab.agent === "taken";

/** The first op whose allowlist refuses `url`, or none. */
const refusingOp = (tab: Tab, url: string): AgentOp | undefined => {
  for (const op of tab.ops) if (!urlAllowed(url, op.allowlist)) return op;
  return undefined;
};

const live = (tab: Tab): WebContents | null => {
  const wc = tab.view?.webContents;
  return wc === undefined || wc.isDestroyed() ? null : wc;
};

export interface BrowserPanesOptions {
  /** Unused this long, a hidden tab is unloaded (tests shorten it). */
  readonly discardAfterMs?: number;
  readonly sweepMs?: number;
}

/** ⌘ keys that a page leaves to the browser around it, and those the app's own page runs. */
const PAGE_ACTIONS: Readonly<Record<string, BrowserAction>> = { r: "reload", "[": "back", "]": "forward" };
const PAGE_SHORTCUTS: Readonly<Record<string, "new-tab" | "close-tab" | "address">> = { t: "new-tab", w: "close-tab", l: "address" };

export class BrowserPanes {
  private readonly chats = new Map<string, Chat>();
  private cap = BROWSER_TAB_CAP_DEFAULT;
  private readonly discardAfterMs: number;
  private readonly sweeper: ReturnType<typeof setInterval>;
  /** This window's downloads, by id, that the owner may reveal in Finder (the main's own paths only). */
  private readonly downloads = new Map<string, string>();

  /** Over the shown page while the agent uses it. */
  private readonly pillView: Pill;
  private pillOn: Tab | null = null;

  constructor(
    private readonly win: BrowserWindow,
    private readonly send: (event: BrowserEvent) => void,
    options: BrowserPanesOptions = {},
  ) {
    this.pillView = new Pill(win);
    this.discardAfterMs = options.discardAfterMs ?? DISCARD_AFTER_MS;
    const sweepMs = options.sweepMs ?? Math.min(SWEEP_MS, Math.max(250, Math.floor(this.discardAfterMs / 4)));
    this.sweeper = setInterval(() => this.sweep(), sweepMs);
    // A page's download (saved by the session into ~/Downloads) is shown on its own tab.
    const offDownloads = onBrowserDownload((download, contents) => {
      const tab = contents === undefined ? undefined : this.tabOf(contents);
      if (tab === undefined) return;
      if (download.state === "completed") this.downloads.set(download.id, download.path);
      this.send({ type: "download", chatKey: tab.chatKey, tabId: tab.id, download });
    });
    win.on("closed", () => {
      offDownloads();
      this.destroyAll();
    });
  }

  // ------------------------------------------------------------ tabs

  private find(chatKey: string, tabId: string): Tab | undefined {
    return this.chats.get(chatKey)?.tabs.find((t) => t.id === tabId);
  }

  private tabOf(contents: WebContents): Tab | undefined {
    for (const chat of this.chats.values()) for (const tab of chat.tabs) if (live(tab) === contents) return tab;
    return undefined;
  }

  /** Shows a finished download of this window in Finder (selected, never opened); `false`: unknown id. */
  revealDownload(id: string): boolean {
    const path = this.downloads.get(id);
    if (path === undefined) return false;
    shell.showItemInFolder(path);
    return true;
  }

  private chatOf(chatKey: string): Chat {
    let chat = this.chats.get(chatKey);
    if (chat === undefined) {
      chat = { tabs: [], selected: null };
      this.chats.set(chatKey, chat);
    }
    return chat;
  }

  /** The chat's selected tab: its `selected`, else its last tab. */
  private selectedTab(chat: Chat): Tab | undefined {
    return chat.tabs.find((t) => t.id === chat.selected) ?? chat.tabs.at(-1);
  }

  private addTab(chatKey: string, id: string, projectId: string | null, saved: SavedPage = NO_PAGE): Tab {
    const chat = this.chatOf(chatKey);
    const tab: Tab = {
      id,
      chatKey,
      projectId,
      view: null,
      saved,
      attached: false,
      shown: false,
      error: null,
      favicon: null,
      faviconUrl: null,
      lastUsed: Date.now(),
      console: makeConsoleRing(),
      ops: new Set(),
      pageLoad: null,
      picker: null,
      agent: null,
      agentTimer: null,
      pill: null,
    };
    chat.tabs.push(tab);
    chat.selected ??= id;
    return tab;
  }

  /** The tab's view, made (in its project's session) and its saved page loaded when it has none. */
  private ensureView(tab: Tab, projectId: string | null): WebContentsView | null {
    if (live(tab) !== null) return tab.view;
    const project = tab.projectId ?? projectId;
    if (project === null || this.win.isDestroyed()) return null;
    tab.projectId = project;
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession(project),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        safeDialogs: true,
        spellcheck: false,
        // The one web content in the app with DevTools in a packaged build (decision 2026-12-06).
        devTools: true,
        // Hidden tabs are throttled; a shown tab, or one an op runs on, is not (`throttle`).
        backgroundThrottling: true,
      },
    });
    view.setBounds(OFFSCREEN);
    tab.view = view;
    tab.attached = false;
    this.wire(tab, view);
    const saved = tab.saved;
    const wc = view.webContents;
    const entries = saved.history?.entries.filter((e) => isWeb(e.url)) ?? [];
    if (saved.history !== null && entries.length === saved.history.entries.length && entries.length > 0) {
      const index = Math.min(Math.max(0, saved.history.index), entries.length - 1);
      tab.pageLoad = wc.navigationHistory.restore({ entries, index }).catch(() => undefined);
    } else if (isWeb(saved.url)) {
      tab.pageLoad = wc.loadURL(saved.url).catch(() => undefined);
    } else tab.pageLoad = null;
    this.throttle(tab);
    return view;
  }

  private throttle(tab: Tab): void {
    const wc = live(tab);
    if (wc !== null) wc.setBackgroundThrottling(!(tab.shown || tab.ops.size > 0));
  }

  private wire(tab: Tab, view: WebContentsView): void {
    const wc = view.webContents;
    /** Whether `view` is still the tab's (a discarded view's late events are dropped). */
    const current = (): boolean => tab.view === view;
    const guard = (event: { preventDefault(): void }, url: string): void => {
      if (url === "about:blank") return;
      if (!isWeb(url)) {
        event.preventDefault();
        return;
      }
      if (refusingOp(tab, url) !== undefined) {
        event.preventDefault();
        for (const op of tab.ops) if (!urlAllowed(url, op.allowlist)) op.refused = url;
      }
    };
    wc.on("will-navigate", (event) => guard(event, event.url));
    wc.on("will-redirect", (event) => guard(event, event.url));
    wc.on("will-frame-navigate", (event) => {
      // Subframes may be anything web; never another scheme.
      if (!event.isMainFrame && event.url !== "about:blank" && event.url !== "about:srcdoc" && !isWeb(event.url)) event.preventDefault();
    });
    // A page's window.open, a target=_blank link, a middle- or ⌘-click: another tab of the chat
    // (web URLs on every running op's allowlist only); at the cap, this same tab. Never a window.
    wc.setWindowOpenHandler(({ url, disposition }) => {
      if (current() && isWeb(url) && refusingOp(tab, url) === undefined) this.openFromPage(tab, wc, url, disposition !== "background-tab");
      return { action: "deny" };
    });
    // ⌘T / ⌘W in a page are the tab strip's, as they are everywhere else in the column; ⌘L is the
    // address, and ⌘R, ⌘[ and ⌘] are the browser's own.
    wc.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape" && current() && tab.picker?.selecting === true) {
        event.preventDefault();
        this.pick(tab.chatKey, tab.id, false, null);
        return;
      }
      if (input.type !== "keyDown" || input.alt || input.shift) return;
      const mod = process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
      const key = input.key.toLowerCase();
      if (!mod || !current()) return;
      const action = PAGE_ACTIONS[key];
      if (action !== undefined) {
        event.preventDefault();
        this.action(tab.chatKey, tab.id, action);
        return;
      }
      const id = PAGE_SHORTCUTS[key];
      if (id === undefined) return;
      event.preventDefault();
      // The keyboard goes back to the app's page (the new tab's address field, or the strip).
      if (!this.win.isDestroyed()) this.win.webContents.focus();
      this.send({ type: "shortcut", chatKey: tab.chatKey, tabId: tab.id, id });
    });
    const tell = (): void => {
      if (current()) this.tell(tab);
    };
    wc.on("did-start-loading", tell);
    wc.on("did-stop-loading", tell);
    wc.on("did-navigate", () => {
      if (!current()) return;
      // The view has a page of its own now: what it was restored from no longer stands in.
      tab.saved = NO_PAGE;
      tab.error = null;
      tab.favicon = null;
      tab.faviconUrl = null;
      tab.console.clear();
      tell();
    });
    wc.on("did-stop-loading", () => {
      if (current()) tab.picker?.loaded();
    });
    wc.on("did-navigate-in-page", tell);
    wc.on("page-title-updated", tell);
    wc.on("page-favicon-updated", (_event, favicons) => {
      const url = favicons.find(isWeb);
      if (current() && url !== undefined) void this.fetchFavicon(tab, view, url);
    });
    wc.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      // -3 is ERR_ABORTED: a navigation replaced by another, or stopped by the guard.
      if (!isMainFrame || code === -3 || !current()) return;
      tab.error = description || `Error ${code}`;
      tell();
    });
    wc.on("render-process-gone", (_event, details) => {
      if (!current()) return;
      tab.error = `The page stopped (${details.reason}).`;
      tell();
    });
    wc.on("console-message", (event) => {
      const e = event as unknown as { level?: unknown; message?: unknown; sourceId?: unknown; lineNumber?: unknown };
      tab.console.push(
        typeof e.level === "string" ? e.level : "info",
        typeof e.message === "string" ? e.message : "",
        typeof e.sourceId === "string" ? e.sourceId : "",
        typeof e.lineNumber === "number" ? e.lineNumber : 0,
      );
    });
  }

  /**
   * A page asked for a new window: a new tab of its chat loads `url` (in its project's session),
   * selected and shown when `foreground` and the opener is on screen; at the cap the opener loads it.
   */
  private openFromPage(opener: Tab, wc: WebContents, url: string, foreground: boolean): void {
    const chat = this.chats.get(opener.chatKey);
    if (chat === undefined || chat.tabs.length >= this.cap || opener.projectId === null) {
      void wc.loadURL(url).catch(() => undefined);
      return;
    }
    const tab = this.addTab(opener.chatKey, `${TAB_ID_PREFIX}${randomUUID()}`, opener.projectId, { url, title: "", history: null });
    // Next to its opener, as browsers do.
    chat.tabs.splice(chat.tabs.indexOf(tab), 1);
    chat.tabs.splice(chat.tabs.indexOf(opener) + 1, 0, tab);
    // The opener's running ops guard the new tab too until its first load ends: a server redirect
    // there off an op's allowlist is refused, as it would be in the opener.
    const inherited = [...opener.ops];
    for (const op of inherited) tab.ops.add(op);
    const view = this.ensureView(tab, opener.projectId);
    for (const op of opener.ops) op.opened.push(tab.id);
    if (inherited.length > 0) {
      const release = (): void => {
        for (const op of inherited) tab.ops.delete(op);
        this.throttle(tab);
      };
      if (view === null) release();
      else void this.within(tab.pageLoad ?? Promise.resolve()).then(release);
    }
    if (foreground) chat.selected = tab.id;
    this.send({ type: "tab-opened", chatKey: tab.chatKey, tabId: tab.id, activate: foreground && opener.shown });
    if (foreground) this.send({ type: "selected", chatKey: tab.chatKey, tabId: tab.id });
    this.tell(tab);
  }

  /** The page's icon, fetched in its own session and kept as a small `data:` URL (the app's CSP takes no remote image). */
  private async fetchFavicon(tab: Tab, view: WebContentsView, url: string): Promise<void> {
    if (tab.faviconUrl === url) return;
    tab.faviconUrl = url;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FAVICON_TIMEOUT_MS);
    try {
      const response = await view.webContents.session.fetch(url, { signal: controller.signal });
      const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      const length = Number(response.headers.get("content-length") ?? "0");
      if (!response.ok || !FAVICON_TYPES.has(type) || length > FAVICON_MAX_BYTES || response.body === null) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      // Read with a running count: a body without a length is cut off at the cap, never buffered whole.
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > FAVICON_MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          return;
        }
        chunks.push(value);
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.length === 0 || tab.view !== view || tab.faviconUrl !== url) return;
      tab.favicon = `data:${type};base64,${bytes.toString("base64")}`;
      this.tell(tab);
    } catch {
      // No icon: the tab strip shows the web glyph.
    } finally {
      clearTimeout(timer);
    }
  }

  private stateOf(tab: Tab): BrowserState {
    const wc = live(tab);
    const base = { chatKey: tab.chatKey, tabId: tab.id, error: tab.error, favicon: tab.favicon, picking: tab.picker?.selecting === true, agent: tab.agent };
    if (wc === null) {
      const h = tab.saved.history;
      return {
        ...base,
        url: tab.saved.url,
        title: tab.saved.title,
        loading: false,
        canGoBack: h !== null && h.index > 0,
        canGoForward: h !== null && h.index < h.entries.length - 1,
        discarded: tab.saved.url !== "",
      };
    }
    return {
      ...base,
      // A view still loading its first (restored) page has no URL yet: its saved one stands in.
      url: wc.getURL() || tab.saved.url,
      title: (wc.getTitle() || tab.saved.title).slice(0, TITLE_MAX),
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      discarded: false,
    };
  }

  private tell(tab: Tab): void {
    if (this.win.isDestroyed()) return;
    this.send({ type: "state", state: this.stateOf(tab) });
  }

  /** Unloads tabs unused for `discardAfterMs` (never a shown one, nor one an op runs on). */
  private sweep(): void {
    const now = Date.now();
    for (const chat of this.chats.values()) {
      for (const tab of chat.tabs) {
        if (!tab.shown && tab.ops.size === 0 && live(tab) !== null && now - tab.lastUsed >= this.discardAfterMs) this.discard(tab);
      }
    }
  }

  private discard(tab: Tab): void {
    const wc = live(tab);
    if (wc === null) return;
    const url = wc.getURL();
    const history = wc.navigationHistory;
    const entries = history.getAllEntries();
    tab.saved = {
      url: isWeb(url) ? url : tab.saved.url,
      title: wc.getTitle().slice(0, TITLE_MAX),
      history: entries.length > 0 ? { entries, index: history.getActiveIndex() } : null,
    };
    this.destroyView(tab);
    this.tell(tab);
  }

  private destroyView(tab: Tab): void {
    this.detach(tab);
    const wc = live(tab);
    tab.view = null;
    tab.picker = null;
    if (tab.agentTimer !== null) clearTimeout(tab.agentTimer);
    if (wc !== null) wc.close();
  }

  // ------------------------------------------------------------ the owner's tabs

  /**
   * The renderer's Browser side tabs of a chat, in order: unknown ones are registered (without a
   * view; a restored one with its last page), the order follows the strip, `active` becomes the
   * selected tab. A tab the renderer does not list is kept (the main may have just opened it).
   */
  sync(chatKey: string, hints: ReadonlyArray<BrowserTabHint>, active: string | null, cap: number): void {
    this.cap = clampBrowserTabCap(cap);
    if (hints.length === 0 && !this.chats.has(chatKey)) return;
    const chat = this.chatOf(chatKey);
    for (const hint of hints) {
      if (chat.tabs.some((t) => t.id === hint.id)) continue;
      const url = hint.url !== undefined && isWeb(hint.url) ? hint.url : "";
      const tab = this.addTab(chatKey, hint.id, null, url === "" ? NO_PAGE : { url, title: (hint.title ?? "").slice(0, TITLE_MAX), history: null });
      this.tell(tab);
    }
    const order = new Map(hints.map((h, i) => [h.id, i] as const));
    chat.tabs.sort((a, b) => (order.get(a.id) ?? hints.length) - (order.get(b.id) ?? hints.length));
    if (active !== null && chat.tabs.some((t) => t.id === active)) chat.selected = active;
    if (chat.tabs.length === 0) this.chats.delete(chatKey);
  }

  state(chatKey: string, tabId: string): BrowserState | null {
    const tab = this.find(chatKey, tabId);
    return tab === undefined ? null : this.stateOf(tab);
  }

  show(chatKey: string, tabId: string, projectId: string, rect: BrowserRect): void {
    if (this.win.isDestroyed()) return;
    const tab = this.find(chatKey, tabId) ?? this.addTab(chatKey, tabId, projectId);
    const view = this.ensureView(tab, projectId);
    if (view === null) return;
    const bounds = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    };
    // Hot path (resize / sash drag at 60 Hz): the tab is already attached and visible, so only
    // update bounds when changed and skip detaching scans and redundant `tell(tab)` IPC payloads.
    if (tab.shown && tab.attached) {
      tab.lastUsed = Date.now();
      const prev = tab.lastBounds;
      if (
        prev === undefined ||
        prev.x !== bounds.x ||
        prev.y !== bounds.y ||
        prev.width !== bounds.width ||
        prev.height !== bounds.height
      ) {
        view.setBounds(bounds);
        tab.lastBounds = bounds;
        this.layPill(tab);
      }
      return;
    }
    // One browser tab on the window at a time.
    for (const chat of this.chats.values()) for (const other of chat.tabs) if (other !== tab && other.attached) this.detach(other);
    if (!tab.attached) {
      this.win.contentView.addChildView(view);
      tab.attached = true;
    }
    const wasShown = tab.shown;
    tab.shown = true;
    tab.lastUsed = Date.now();
    this.chatOf(chatKey).selected = tabId;
    view.setBounds(bounds);
    tab.lastBounds = bounds;
    view.setVisible(true);
    this.layPill(tab);
    if (!wasShown) this.throttle(tab);
    this.tell(tab);
  }

  private detach(tab: Tab): void {
    if (tab.shown) tab.lastUsed = Date.now();
    tab.shown = false;
    if (this.pillOn === tab) this.unpill();
    tab.lastBounds = undefined;
    this.throttle(tab);
    if (!tab.attached) return;
    tab.attached = false;
    const view = tab.view;
    if (view !== null && !this.win.isDestroyed()) this.win.contentView.removeChildView(view);
  }

  hide(chatKey: string, tabId: string): void {
    const tab = this.find(chatKey, tabId);
    if (tab !== undefined) this.detach(tab);
  }

  /** The owner's URL field: web URLs only (the allowlist is the agent's, never the owner's). */
  navigate(chatKey: string, tabId: string, projectId: string, url: string): boolean {
    if (!isWeb(url)) return false;
    const tab = this.find(chatKey, tabId) ?? this.addTab(chatKey, tabId, projectId);
    // The typed address replaces a saved page: never load that first.
    tab.saved = NO_PAGE;
    const view = this.ensureView(tab, projectId);
    if (view === null) return false;
    tab.error = null;
    tab.lastUsed = Date.now();
    void view.webContents.loadURL(url).catch(() => undefined);
    return true;
  }

  /** Selecting on the tab's page (`says`: the line at its bottom instead of its own), or no more. */
  pick(chatKey: string, tabId: string, on: boolean, says: string | null): void {
    const tab = this.find(chatKey, tabId);
    const picker = tab === undefined ? null : this.pickerOf(tab);
    if (tab === undefined || picker === null) return;
    picker.select(on && tab.agent !== "using", says);
    this.tell(tab);
  }

  keepPicks(chatKey: string, tabId: string, ids: ReadonlyArray<string>, mark: string | null): void {
    this.find(chatKey, tabId)?.picker?.keep(ids, mark);
  }

  region(chatKey: string, tabId: string, rect: BrowserRect): Promise<string | null> {
    return this.find(chatKey, tabId)?.picker?.region(rect) ?? Promise.resolve(null);
  }

  private pickerOf(tab: Tab): PagePicker | null {
    const wc = live(tab);
    if (wc === null) return null;
    tab.picker ??= new PagePicker(wc, (event) => {
      if (live(tab) !== wc) return;
      const { chatKey, id: tabId } = tab;
      // What to do with it is typed next, in the app.
      if (event.type === "picked" && tab.shown && !this.win.isDestroyed()) this.win.webContents.focus();
      this.send(event.type === "picked" ? { type: "picked", chatKey, tabId, pick: event.pick } : { type: "pick-gone", chatKey, tabId, id: event.id, gone: event.gone });
    });
    return tab.picker;
  }

  /** The line over the page (`null`: none), and the button that takes the page from the agent. */
  pill(chatKey: string, tabId: string, text: string | null, button: string): void {
    const tab = this.find(chatKey, tabId);
    if (tab === undefined) return;
    tab.pill = text === null ? null : { text, button };
    if (tab.pill === null && this.pillOn === tab) this.unpill();
    this.layPill(tab);
  }

  /** It may be asked for before the page has its place, and shows as soon as it has. */
  private layPill(tab: Tab): void {
    if (tab.pill === null || !tab.shown || tab.lastBounds === undefined) return;
    this.pillOn = tab;
    this.pillView.show(tab.lastBounds, tab.pill.text, tab.pill.button, () => this.action(tab.chatKey, tab.id, "take-over"));
  }

  private unpill(): void {
    this.pillOn = null;
    this.pillView.hide();
  }

  /** The agent's op on this page starts or has ended. */
  private agentUses(tab: Tab, now: boolean): void {
    if (tab.agentTimer !== null) clearTimeout(tab.agentTimer);
    tab.agentTimer = null;
    if (now) {
      // What the owner selects with lies over the page: the agent's clicks would land on it.
      if (tab.picker?.selecting === true) tab.picker.select(false, null);
      if (tab.agent === "using") return;
      tab.agent = "using";
      this.tell(tab);
    } else if (tab.agent === "using" && tab.ops.size === 0) {
      tab.agentTimer = setTimeout(() => {
        tab.agentTimer = null;
        if (tab.agent !== "using") return;
        tab.agent = null;
        this.tell(tab);
      }, AGENT_LINGER_MS);
    }
  }

  action(chatKey: string, tabId: string, action: BrowserAction): void {
    const tab = this.find(chatKey, tabId);
    if (tab === undefined) return;
    if (action === "take-over" || action === "give-back") {
      const next = action === "take-over" ? "taken" : null;
      if (tab.agent === next) return;
      tab.agent = next;
      this.tell(tab);
      return;
    }
    tab.lastUsed = Date.now();
    const wc = live(tab);
    if (wc === null) {
      // An unloaded tab: reload brings its page (and history) back; the rest waits for it.
      if (action === "reload") this.ensureView(tab, null);
      return;
    }
    switch (action) {
      case "back":
        if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        break;
      case "forward":
        if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        break;
      case "reload":
        wc.reload();
        break;
      case "stop":
        wc.stop();
        break;
      case "devtools":
        if (wc.isDevToolsOpened()) wc.devToolsWebContents?.focus();
        else wc.openDevTools({ mode: "detach" });
        break;
    }
  }

  /** Closes a tab (its view, page, history and DevTools); the selection moves to a neighbour. */
  close(chatKey: string, tabId: string): boolean {
    const chat = this.chats.get(chatKey);
    const index = chat?.tabs.findIndex((t) => t.id === tabId) ?? -1;
    if (chat === undefined || index < 0) return false;
    const [tab] = chat.tabs.splice(index, 1);
    this.destroyView(tab!);
    if (chat.selected === tabId) chat.selected = (chat.tabs[Math.max(0, index - 1)] ?? null)?.id ?? null;
    if (chat.tabs.length === 0) this.chats.delete(chatKey);
    return true;
  }

  /**
   * A draft became a thread: its browser tabs move to the thread's key (the renderer moved the side
   * tabs the same way), after the tabs the thread already has.
   */
  rekey(from: string, to: string): void {
    const moved = this.chats.get(from);
    if (moved === undefined || from === to) return;
    this.chats.delete(from);
    const target = this.chats.get(to);
    if (target === undefined) this.chats.set(to, moved);
    else {
      target.tabs.push(...moved.tabs);
      target.selected ??= moved.selected;
    }
    for (const tab of moved.tabs) {
      tab.chatKey = to;
      this.tell(tab);
    }
  }

  /** How many views are alive now (tests: none is left after a chat or the window closes). */
  liveViews(chatKey?: string): number {
    let n = 0;
    for (const [key, chat] of this.chats) if (chatKey === undefined || key === chatKey) for (const tab of chat.tabs) if (live(tab) !== null) n += 1;
    return n;
  }

  destroyAll(): void {
    clearInterval(this.sweeper);
    this.unpill();
    for (const chat of this.chats.values()) for (const tab of chat.tabs) this.destroyView(tab);
    this.chats.clear();
  }

  // ------------------------------------------------------------ the agent's ops

  /**
   * One line per tab for the agent: id, selection, title (untrusted), URL. A tab whose page is off
   * the allowlist shows neither: the agent never reads such a page, its address or its title.
   */
  private listing(chat: Chat | undefined, allowlist: ReadonlyArray<string>): string {
    if (chat === undefined || chat.tabs.length === 0) return BROWSER_COPY.noTabs;
    const selected = this.selectedTab(chat);
    const lines = chat.tabs.map((tab) => {
      const s = this.stateOf(tab);
      const marks = [tab === selected ? "selected" : null, s.discarded ? "unloaded: it loads again when used" : null].filter((m) => m !== null);
      const page = !hasPageUrl(s.url)
        ? "about:blank"
        : urlAllowed(s.url, allowlist)
          ? `${s.url} — title ${JSON.stringify(s.title)}`
          : "a page outside the owner's browser allowlist";
      return `- ${tab.id}${marks.length > 0 ? ` (${marks.join("; ")})` : ""}: ${page}`;
    });
    return `${chat.tabs.length} of at most ${this.cap} browser tabs:\n${lines.join("\n")}`;
  }

  /** Runs one `browser-command`; never throws. */
  async run(command: Command): Promise<Result> {
    const answer = (ok: boolean, text: string, extra: { image?: string; url?: string } = {}): Result => ({
      type: "browser-result",
      id: command.id,
      ok,
      text: text.length > BROWSER_TEXT_MAX ? `${text.slice(0, BROWSER_TEXT_MAX)}…` : text,
      ...extra,
    });
    if (this.win.isDestroyed()) return answer(false, BROWSER_COPY.noWindow);
    this.cap = clampBrowserTabCap(command.tabCap);
    const chatKey = command.chatKey;
    const args = command.args;

    // The chat's tabs themselves.
    if (command.op === "tabs") return answer(true, this.listing(this.chats.get(chatKey), command.allowlist));
    if (command.op === "select_tab" || command.op === "close_tab") {
      const id = args["id"] ?? "";
      const tab = this.find(chatKey, id);
      // No listing here: a refusal's text is not marked untrusted, and the list holds page titles.
      if (tab === undefined) return answer(false, BROWSER_COPY.noTab(id));
      if (command.op === "select_tab") {
        this.chatOf(chatKey).selected = id;
        tab.lastUsed = Date.now();
        this.send({ type: "selected", chatKey, tabId: id });
        return answer(true, `Selected browser tab ${id}.\n${this.listing(this.chats.get(chatKey), command.allowlist)}`);
      }
      this.close(chatKey, id);
      this.send({ type: "tab-closed", chatKey, tabId: id });
      return answer(true, `Closed browser tab ${id}.\n${this.listing(this.chats.get(chatKey), command.allowlist)}`);
    }

    const chat = this.chatOf(chatKey);
    const newTab = command.op === "open" && args["newTab"] === "true";
    let tab = newTab ? undefined : this.selectedTab(chat);
    const fresh = tab === undefined;
    if (tab === undefined) {
      if (newTab && chat.tabs.length >= this.cap) return answer(false, BROWSER_COPY.atCap(this.cap));
      tab = this.addTab(chatKey, `${TAB_ID_PREFIX}${randomUUID()}`, command.projectId);
      chat.selected = tab.id;
    }
    if (tab.agent === "taken") return answer(false, BROWSER_COPY.taken);
    // `open` replaces whatever page an unloaded tab would bring back.
    if (command.op === "open") tab.saved = NO_PAGE;
    const reloading = live(tab) === null && tab.saved.url !== "";
    const view = this.ensureView(tab, command.projectId);
    if (view === null) return answer(false, BROWSER_COPY.noWindow);
    // The chat gets (or keeps) a side tab for it, in the background.
    if (fresh || !tab.shown) this.send({ type: "tab-opened", chatKey, tabId: tab.id, activate: false });
    if (newTab) this.send({ type: "selected", chatKey, tabId: tab.id });
    const wc = view.webContents;
    const record: AgentOp = { allowlist: command.allowlist, refused: null, opened: [] };
    tab.ops.add(record);
    tab.lastUsed = Date.now();
    this.throttle(tab);
    this.agentUses(tab, true);
    // A page off the allowlist (reached by the owner, by history, or by a page's own later
    // navigation) is never read or driven by the agent: only `open` may leave it.
    const offList = (): boolean => {
      const url = wc.getURL();
      return url !== "" && url !== "about:blank" && !urlAllowed(url, command.allowlist);
    };
    const tabNote = (): string => {
      const parts = [newTab || fresh ? `In browser tab ${tab.id}.` : ""];
      for (const id of record.opened) {
        parts.push(chat.selected === id ? `The page opened browser tab ${id}, now the selected one.` : `The page opened browser tab ${id} in the background.`);
      }
      return parts.filter((p) => p !== "").join(" ");
    };
    try {
      // An unloaded tab loads its page again before anything reads it: the restore is awaited
      // itself (it may not have started loading yet, so `isLoading` alone would not wait).
      if (reloading) {
        await this.within(tab.pageLoad ?? Promise.resolve());
        await this.stopped(wc);
      }
      if (command.op !== "open" && command.op !== "navigate" && offList()) {
        return answer(false, BROWSER_COPY.offList(wc.getURL()), { url: wc.getURL() });
      }
      const work = (): Promise<{ ok: boolean; text: string; image?: string }> => this.op(tab, wc, command);
      const done = await (tab.picker !== null && command.op === "screenshot" ? tab.picker.without(work) : work());
      if (taken(tab)) return answer(false, BROWSER_COPY.taken);
      const url = wc.getURL();
      if (record.refused !== null) return answer(false, BROWSER_COPY.notAllowed(record.refused), { url });
      if (offList()) return answer(false, BROWSER_COPY.offList(url), { url });
      const note = tabNote();
      const text = note === "" ? done.text : `${done.text}\n${note}`;
      return answer(done.ok, text, { ...(done.image === undefined ? {} : { image: done.image }), ...(url === "" ? {} : { url }) });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return answer(false, BROWSER_COPY.failed(why.slice(0, 300)));
    } finally {
      tab.ops.delete(record);
      tab.lastUsed = Date.now();
      this.throttle(tab);
      this.agentUses(tab, false);
    }
  }

  private async op(tab: Tab, wc: WebContents, command: Command): Promise<{ ok: boolean; text: string; image?: string }> {
    const args = command.args;
    const hasPage = (): boolean => wc.getURL() !== "" && wc.getURL() !== "about:blank";
    const where = (): string => `Now at ${wc.getURL() || "about:blank"} — page title (untrusted): ${JSON.stringify(wc.getTitle())}.`;
    switch (command.op) {
      case "open": {
        const url = args["url"] ?? "";
        if (!isWeb(url)) return { ok: false, text: BROWSER_COPY.badUrl };
        if (!urlAllowed(url, command.allowlist)) return { ok: false, text: BROWSER_COPY.notAllowed(url) };
        tab.error = null;
        await this.load(wc, () => wc.loadURL(url));
        if (tab.error !== null) return { ok: false, text: `${url} did not load: ${tab.error}` };
        return { ok: true, text: `Opened ${url}. ${where()}` };
      }
      case "navigate": {
        if (!hasPage()) return { ok: false, text: BROWSER_COPY.noPage };
        const action = args["action"];
        const history = wc.navigationHistory;
        if (action === "back" && !history.canGoBack()) return { ok: false, text: "There is no page to go back to." };
        if (action === "forward" && !history.canGoForward()) return { ok: false, text: "There is no page to go forward to." };
        await this.load(wc, () => {
          if (action === "back") history.goBack();
          else if (action === "forward") history.goForward();
          else wc.reload();
        });
        return { ok: true, text: where() };
      }
      case "snapshot": {
        if (!hasPage()) return { ok: false, text: BROWSER_COPY.noPage };
        await this.cdp(wc, "Accessibility.enable");
        const tree = (await this.cdp(wc, "Accessibility.getFullAXTree")) as { nodes?: AxNode[] };
        const outline = formatAxTree(tree.nodes ?? [], BROWSER_TEXT_MAX - 500);
        return { ok: true, text: `${wc.getURL()} — title ${JSON.stringify(wc.getTitle())}\n${outline}` };
      }
      case "screenshot": {
        if (!hasPage()) return { ok: false, text: BROWSER_COPY.noPage };
        let image = await wc.capturePage(undefined, { stayHidden: true, stayAwake: true });
        if (image.isEmpty()) {
          const shot = (await this.cdp(wc, "Page.captureScreenshot", { format: "png" })) as { data?: string };
          if (typeof shot.data !== "string") return { ok: false, text: "The page could not be captured." };
          image = nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
        }
        const size = image.getSize();
        const scale = Math.min(1, BROWSER_SCREENSHOT_MAX / Math.max(size.width, size.height, 1));
        const fitted = scale < 1 ? image.resize({ width: Math.round(size.width * scale), height: Math.round(size.height * scale) }) : image;
        const out = fitted.getSize();
        return { ok: true, text: `Screenshot of ${wc.getURL()}, ${out.width} × ${out.height} px.`, image: fitted.toPNG().toString("base64") };
      }
      case "click": {
        const ref = args["ref"] ?? "";
        const node = await this.node(wc, ref);
        if (node === null) return { ok: false, text: BROWSER_COPY.staleRef(ref) };
        await this.cdp(wc, "DOM.scrollIntoViewIfNeeded", { backendNodeId: node }).catch(() => undefined);
        const box = (await this.cdp(wc, "DOM.getBoxModel", { backendNodeId: node }).catch(() => null)) as { model?: { content?: number[] } } | null;
        const quad = box?.model?.content;
        if (quad === undefined || quad.length < 8) return { ok: false, text: `[ref=${ref}] has no box on the page (hidden or not laid out).` };
        const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
        const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
        await this.settle(wc, async () => {
          await this.cdp(wc, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          await this.cdp(wc, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
          await this.cdp(wc, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
        });
        return { ok: true, text: `Clicked [ref=${ref}]. ${where()}` };
      }
      case "type": {
        const ref = args["ref"] ?? "";
        const node = await this.node(wc, ref);
        if (node === null) return { ok: false, text: BROWSER_COPY.staleRef(ref) };
        const resolved = (await this.cdp(wc, "DOM.resolveNode", { backendNodeId: node })) as { object?: { objectId?: string } };
        const objectId = resolved.object?.objectId;
        if (objectId === undefined) return { ok: false, text: BROWSER_COPY.staleRef(ref) };
        const kind = (await this.cdp(wc, "Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: "function(){return this instanceof HTMLInputElement && String(this.type).toLowerCase()==='password'}",
          returnByValue: true,
        })) as { result?: { value?: unknown } };
        await this.cdp(wc, "Runtime.releaseObject", { objectId }).catch(() => undefined);
        if (kind.result?.value === true) return { ok: false, text: BROWSER_COPY.password };
        await this.cdp(wc, "DOM.focus", { backendNodeId: node });
        await this.cdp(wc, "Input.insertText", { text: args["text"] ?? "" });
        if (args["submit"] === "true") await this.settle(wc, () => this.press(wc, "Enter"));
        else await sleep(SETTLE_MS / 2);
        return { ok: true, text: `Typed into [ref=${ref}]${args["submit"] === "true" ? " and pressed Enter" : ""}. ${where()}` };
      }
      case "select": {
        // A native <select>'s popup is not part of the page (a click or a key cannot reach its
        // options): the choice is made in the page, as a user's would be, events included.
        const ref = args["ref"] ?? "";
        const want = args["option"] ?? "";
        const node = await this.node(wc, ref);
        if (node === null) return { ok: false, text: BROWSER_COPY.staleRef(ref) };
        const resolved = (await this.cdp(wc, "DOM.resolveNode", { backendNodeId: node })) as { object?: { objectId?: string } };
        const objectId = resolved.object?.objectId;
        if (objectId === undefined) return { ok: false, text: BROWSER_COPY.staleRef(ref) };
        await this.cdp(wc, "DOM.scrollIntoViewIfNeeded", { backendNodeId: node }).catch(() => undefined);
        let outcome: SelectOutcome | undefined;
        try {
          await this.settle(wc, async () => {
            const called = (await this.cdp(wc, "Runtime.callFunctionOn", {
              objectId,
              functionDeclaration: SELECT_OPTION_FN,
              arguments: [{ value: want }],
              returnByValue: true,
              userGesture: true,
            })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
            if (called.exceptionDetails !== undefined) throw new Error(called.exceptionDetails.text ?? "the page threw");
            outcome = called.result?.value as SelectOutcome | undefined;
          });
        } finally {
          await this.cdp(wc, "Runtime.releaseObject", { objectId }).catch(() => undefined);
        }
        if (outcome === undefined || typeof outcome !== "object") return { ok: false, text: BROWSER_COPY.staleRef(ref) };
        const done = formatSelectOutcome(ref, want, outcome);
        return done.ok ? { ok: true, text: `${done.text} ${where()}` } : done;
      }
      case "press": {
        const key = args["key"] ?? "";
        if (!(BROWSER_KEYS as ReadonlyArray<string>).includes(key) || key.length > KEY_MAX) return { ok: false, text: `Unknown key ${key}.` };
        if (!hasPage()) return { ok: false, text: BROWSER_COPY.noPage };
        await this.settle(wc, () => this.press(wc, key as BrowserKey));
        return { ok: true, text: `Pressed ${key}. ${where()}` };
      }
      case "tabs":
      case "select_tab":
      case "close_tab":
        // Answered in `run` (they act on the chat's tabs, not on a page).
        return { ok: false, text: "Unknown browser op." };
      case "console": {
        const since = Number(args["since"] ?? "0");
        return { ok: true, text: formatConsole(tab.console.since(Number.isFinite(since) ? since : 0)) };
      }
    }
  }

  private async press(wc: WebContents, key: BrowserKey): Promise<void> {
    const k = KEY_TABLE[key];
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await this.cdp(wc, "Input.dispatchKeyEvent", k.text === undefined ? { type: "rawKeyDown", ...base } : { type: "keyDown", text: k.text, unmodifiedText: k.text, ...base });
    await this.cdp(wc, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  /** The backend node id of a ref, when the node is still in the page. */
  private async node(wc: WebContents, ref: string): Promise<number | null> {
    if (!/^\d{1,12}$/.test(ref)) return null;
    const id = Number(ref);
    const described = await this.cdp(wc, "DOM.describeNode", { backendNodeId: id }).catch(() => null);
    return described === null ? null : id;
  }

  /** Sends one CDP command on the view's own debugger, attaching it first when needed. */
  private async cdp(wc: WebContents, method: string, params?: Record<string, unknown>): Promise<unknown> {
    const dbg = wc.debugger;
    if (!dbg.isAttached()) {
      dbg.attach("1.3");
      await dbg.sendCommand("DOM.enable").catch(() => undefined);
      await dbg.sendCommand("DOM.getDocument", { depth: 0 }).catch(() => undefined);
    }
    // A page that never answers (hung, or not painting) fails the op instead of holding it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${method} did not answer`)), CDP_TIMEOUT_MS);
    });
    try {
      return await Promise.race([dbg.sendCommand(method, params), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Waits for `work`, at most the load timeout. */
  private async within(work: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LOAD_TIMEOUT_MS);
    });
    try {
      await Promise.race([work.then(() => undefined, () => undefined), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Waits until the page stops loading (or times out); at once when it is not loading. */
  private async stopped(wc: WebContents): Promise<void> {
    if (!wc.isLoading()) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, LOAD_TIMEOUT_MS);
      function done(): void {
        clearTimeout(timer);
        wc.off("did-stop-loading", done);
        resolve();
      }
      wc.on("did-stop-loading", done);
    });
  }

  /** Starts a load and waits until it stops (or fails, or times out). */
  private async load(wc: WebContents, start: () => unknown): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(finish, LOAD_TIMEOUT_MS);
      function finish(): void {
        clearTimeout(timer);
        wc.off("did-stop-loading", finish);
        resolve();
      }
      wc.on("did-stop-loading", finish);
      try {
        const started = start();
        if (started instanceof Promise) started.catch(() => undefined);
      } catch {
        finish();
      }
    });
  }

  /** Runs an input op, then waits for what it started: a load to stop, or a short beat. */
  private async settle(wc: WebContents, act: () => Promise<void>): Promise<void> {
    await act();
    await sleep(SETTLE_MS);
    if (!wc.isLoading()) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, LOAD_TIMEOUT_MS);
      function done(): void {
        clearTimeout(timer);
        wc.off("did-stop-loading", done);
        resolve();
      }
      wc.on("did-stop-loading", done);
    });
  }
}
