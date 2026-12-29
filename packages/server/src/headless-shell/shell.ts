import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import {
  BROWSER_COPY,
  BROWSER_TAB_CAP_DEFAULT,
  type BrowserCommandMessage,
  browserResult,
  type BrowserResultMessage,
  clampBrowserTabCap,
  DRAW_SETTLE_MS,
  DRAW_TIMEOUT_MS,
  drawingPixels,
  drawLoadedPage,
  frameFolder,
  isWebUrl,
  listBrowserTabs,
  type PageDrawing,
  type PageSize,
  paperPixels,
  PRINT_NUMBERS,
  type PrintPaper,
  runBrowserOp,
  type SERVER_TO_SHELL,
  type SHELL_TO_SERVER,
  tabNote,
  urlAllowed,
} from "@aftermath/contracts";
import { listeningPorts } from "./addresses.js";
import { type CdpEvent, type Chromium, launchChromium, type LaunchChromium } from "./chromium.js";
import { attachPage, type HeadlessPage } from "./page.js";
import { type FilterProxy, makeFilterProxy, type ProxyGrant, type ProxyPolicy } from "./proxy.js";

/*
 * What the desktop main is to the server's `browser-command`, `print-page` and `draw-page`, on a host
 * without a screen: one headless Chromium, started on first use and ended when nothing used it for a
 * while (a small machine's memory), after a crash started again by the next op.
 *
 * Each chat has a browser context of its own (cookies, storage), which lives as long as that Chromium.
 * A tab outlives its page: past `maxPages` pages in all, the one unused the longest is unloaded, and
 * loads again when it is used (without its history), as the desktop's discarded tabs do.
 */

const IDLE_MS = 10 * 60_000;
/** Pages open at once, of all chats. */
const MAX_PAGES = 6;
/** Pages printed or drawn at once; the others wait. */
const MAX_DRAWN = 2;
/** Chats whose tabs are remembered; the ones unused the longest are forgotten. */
const MAX_CHATS = 100;
/** After a start that failed: the next try waits, and answers what went wrong. */
const RETRY_MS = 15_000;
const CDP_MS = 15_000;
const VIEWPORT: PageSize = { width: 1280, height: 800 };
const WORLD = "aftermath";
/** This browser has no screen: the owner's Mac opens the page again, in a tab of its own (the web's `there-page.ts`). */
const OWN_COPY =
  "This browser runs on this machine, without a screen. Unless show was false, the owner's Mac, when it is connected, opens the same page in its own Browser tab, loaded afresh: what you click or type here does not show there.";

export interface HeadlessShellOptions {
  readonly browserPath: string;
  /** This server's port: what is printed and drawn is served there, and no agent's page reaches it. */
  readonly serverPort: number;
  /** Its other ports, beside those it listens on. */
  readonly ownPorts?: () => ReadonlySet<number>;
  readonly connectLocal: (port: number, opts?: { near?: string }) => Promise<Duplex>;
  readonly answer: (message: SHELL_TO_SERVER) => void;
  readonly log?: (line: string) => void;
  /** Tests. */
  readonly launch?: LaunchChromium;
  readonly resolve?: (host: string) => Promise<ReadonlyArray<string>>;
  readonly idleMs?: number;
  readonly maxPages?: number;
  readonly retryMs?: number;
}

export interface HeadlessShell {
  /** Takes the messages it answers; false: not one of them. */
  readonly post: (message: SERVER_TO_SHELL) => boolean;
  readonly close: () => Promise<void>;
  readonly stats: () => { readonly running: boolean; readonly pages: number };
}

/** One agent op in flight on a tab: its allowlist, a navigation that allowlist stopped, tabs the page opened. */
interface AgentOp {
  readonly allowlist: ReadonlyArray<string>;
  refused: string | null;
  readonly opened: string[];
}

interface Tab {
  readonly id: string;
  page: HeadlessPage | null;
  /** Its page being made: two ops at once share it. */
  making: Promise<HeadlessPage> | null;
  saved: { readonly url: string; readonly title: string };
  readonly ops: Set<AgentOp>;
  lastUsed: number;
  closed: boolean;
}

interface Context {
  readonly id: string;
  readonly grant: ProxyGrant;
}

interface Chat {
  readonly key: string;
  /** Its checkout, as its last command said it. */
  folder: string | undefined;
  readonly tabs: Tab[];
  selected: string | null;
  context: Promise<Context> | null;
  lastUsed: number;
}

interface Running {
  readonly chromium: Chromium;
  readonly proxy: FilterProxy;
  readonly sessions: Map<string, { readonly targetId: string; onEvent: (event: CdpEvent) => void; page: HeadlessPage | null }>;
  /** Sessions by target, for the pages made here to claim; the rest are windows a page opened. */
  readonly attached: Map<string, string>;
  readonly claimed: Set<string>;
  creating: number;
}

const refusingOp = (tab: Tab, url: string): boolean => [...tab.ops].some((op) => !urlAllowed(url, op.allowlist));

export const makeHeadlessShell = (opts: HeadlessShellOptions): HeadlessShell => {
  const log = opts.log ?? ((line: string) => console.error(`[server] browser: ${line}`));
  const launch = opts.launch ?? launchChromium;
  const idleMs = opts.idleMs ?? IDLE_MS;
  const maxPages = opts.maxPages ?? MAX_PAGES;
  const chats = new Map<string, Chat>();
  let cap = BROWSER_TAB_CAP_DEFAULT;
  let running: Running | null = null;
  let starting: Promise<Running> | null = null;
  let failed: { readonly at: number; readonly error: Error } | null = null;
  let closed = false;
  let busy = 0;
  let lastUsed = Date.now();

  const ownPorts = (): ReadonlySet<number> => new Set([opts.serverPort, ...(opts.ownPorts ?? listeningPorts)()]);

  // ------------------------------------------------------------ the browser

  const closeTarget = (r: Running, targetId: string): void => void r.chromium.send("Target.closeTarget", { targetId }, undefined, CDP_MS).catch(() => undefined);

  /** Pages nobody here made are windows a page opened: never kept. */
  const closeStrays = (r: Running): void => {
    if (r.creating > 0) return;
    for (const [targetId, sessionId] of r.attached) {
      if (r.claimed.has(targetId)) continue;
      r.claimed.add(targetId);
      // Its opener's process stands still while it is held: let go first, with every request it makes stopped.
      const tell = (method: string, params: Record<string, unknown>): void => void r.chromium.send(method, params, sessionId, CDP_MS).catch(() => undefined);
      tell("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      tell("Runtime.runIfWaitingForDebugger", {});
      closeTarget(r, targetId);
    }
  };

  const onBrowserEvent = (r: Running, event: CdpEvent): void => {
    if (event.sessionId !== undefined) {
      r.sessions.get(event.sessionId)?.onEvent(event);
      return;
    }
    if (event.method === "Target.attachedToTarget") {
      const { sessionId, targetInfo } = event.params as { sessionId: string; targetInfo: { targetId: string } };
      r.sessions.set(sessionId, { targetId: targetInfo.targetId, onEvent: () => undefined, page: null });
      r.attached.set(targetInfo.targetId, sessionId);
      closeStrays(r);
    } else if (event.method === "Target.detachedFromTarget") {
      const sessionId = event.params["sessionId"] as string;
      const session = r.sessions.get(sessionId);
      r.sessions.delete(sessionId);
      if (session === undefined) return;
      r.attached.delete(session.targetId);
      r.claimed.delete(session.targetId);
      session.page?.markGone("The page was closed.");
    }
  };

  const start = async (): Promise<Running> => {
    const proxy = await makeFilterProxy({ ownPorts, connectLocal: opts.connectLocal, ...(opts.resolve === undefined ? {} : { resolve: opts.resolve }) });
    let chromium: Chromium;
    try {
      chromium = await launch(opts.browserPath, proxy.port);
    } catch (error) {
      await proxy.close();
      throw error;
    }
    const r: Running = { chromium, proxy, sessions: new Map(), attached: new Map(), claimed: new Set(), creating: 0 };
    chromium.onEvent((event) => onBrowserEvent(r, event));
    chromium.onExit(() => {
      if (running === r) {
        running = null;
        log("Chromium stopped");
      }
      for (const chat of chats.values()) chat.context = null;
      for (const s of [...r.sessions.values()]) s.page?.markGone("the browser stopped");
      void proxy.close();
    });
    try {
      // Held until this side has looked at it: a window a page opens loads nothing before it is closed.
      await chromium.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }] }, undefined, CDP_MS);
    } catch (error) {
      chromium.kill();
      throw error;
    }
    if (closed) {
      chromium.kill();
      throw new Error("the server is stopping");
    }
    running = r;
    log("Chromium started");
    return r;
  };

  const ensureRunning = (): Promise<Running> => {
    if (closed) return Promise.reject(new Error("the server is stopping"));
    if (running !== null) return Promise.resolve(running);
    if (failed !== null && Date.now() - failed.at < (opts.retryMs ?? RETRY_MS)) return Promise.reject(failed.error);
    starting ??= start()
      .then(
        (r) => {
          failed = null;
          return r;
        },
        (cause: unknown) => {
          const error = cause instanceof Error ? cause : new Error(String(cause));
          failed = { at: Date.now(), error };
          log(error.message);
          throw error;
        },
      )
      .finally(() => {
        starting = null;
      });
    return starting;
  };

  const makeContext = async (r: Running, policy: ProxyPolicy): Promise<Context> => {
    const { browserContextId } = (await r.chromium.send("Target.createBrowserContext", {}, undefined, CDP_MS)) as { browserContextId: string };
    await r.chromium.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId }, undefined, CDP_MS);
    return { id: browserContextId, grant: r.proxy.grant(policy) };
  };

  const dropContext = (r: Running, context: Context): void => {
    context.grant.revoke();
    void r.chromium.send("Target.disposeBrowserContext", { browserContextId: context.id }, undefined, CDP_MS).catch(() => undefined);
  };

  const makePage = async (r: Running, context: Context, size: PageSize, hooks: { readonly refuse: (url: string) => boolean; readonly opened: (url: string) => void; readonly gone: () => void }): Promise<HeadlessPage> => {
    r.creating += 1;
    let targetId: string;
    try {
      ({ targetId } = (await r.chromium.send("Target.createTarget", { url: "about:blank", browserContextId: context.id, width: size.width, height: size.height }, undefined, CDP_MS)) as { targetId: string });
      r.claimed.add(targetId);
    } finally {
      r.creating -= 1;
      closeStrays(r);
    }
    try {
      const sessionId = r.attached.get(targetId);
      const session = sessionId === undefined ? undefined : r.sessions.get(sessionId);
      if (sessionId === undefined || session === undefined) throw new Error("the page did not open");
      const page = await attachPage(r.chromium, targetId, sessionId, size, context.grant, hooks, (onEvent) => {
        session.onEvent = onEvent;
      });
      session.page = page;
      return page;
    } catch (error) {
      closeTarget(r, targetId);
      throw error;
    }
  };

  // ------------------------------------------------------------ tabs

  const chatOf = (key: string): Chat => {
    let chat = chats.get(key);
    if (chat === undefined) {
      if (chats.size >= MAX_CHATS) {
        const idle = [...chats.values()].filter((c) => c.tabs.every((t) => t.ops.size === 0)).sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (idle !== undefined) for (const tab of [...idle.tabs]) closeTab(idle, tab);
        if (idle !== undefined) chats.delete(idle.key);
      }
      chat = { key, folder: undefined, tabs: [], selected: null, context: null, lastUsed: Date.now() };
      chats.set(key, chat);
    }
    chat.lastUsed = Date.now();
    return chat;
  };

  const selectedTab = (chat: Chat): Tab | undefined => chat.tabs.find((t) => t.id === chat.selected) ?? chat.tabs.at(-1);

  const addTab = (chat: Chat, url = ""): Tab => {
    const tab: Tab = { id: `st-${randomUUID()}`, page: null, making: null, saved: { url, title: "" }, ops: new Set(), lastUsed: Date.now(), closed: false };
    chat.tabs.push(tab);
    chat.selected ??= tab.id;
    return tab;
  };

  const allTabs = (): Tab[] => [...chats.values()].flatMap((c) => c.tabs);
  const pages = (): number => allTabs().filter((t) => t.page !== null || t.making !== null).length;

  /** Ends the tab's page; what it showed is kept for when it is used again. */
  const unload = (tab: Tab): void => {
    const page = tab.page;
    if (page === null) return;
    tab.page = null;
    if (isWebUrl(page.url())) tab.saved = { url: page.url(), title: page.knownTitle() };
    if (running !== null && page.alive()) closeTarget(running, page.targetId);
  };

  const closeTab = (chat: Chat, tab: Tab): void => {
    const index = chat.tabs.indexOf(tab);
    if (index < 0) return;
    tab.closed = true;
    chat.tabs.splice(index, 1);
    unload(tab);
    if (chat.selected === tab.id) chat.selected = chat.tabs[Math.max(0, index - 1)]?.id ?? null;
    if (chat.tabs.length > 0) return;
    // Its last tab: its cookies go too.
    const { context } = chat;
    const r = running;
    chat.context = null;
    chats.delete(chat.key);
    if (context !== null && r !== null) void context.then((c) => dropContext(r, c)).catch(() => undefined);
  };

  /** Room for one more page: the one unused the longest is unloaded, never one an op runs on. */
  const makeRoom = (): boolean => {
    while (pages() >= maxPages) {
      const idle = allTabs()
        .filter((t) => t.page !== null && t.ops.size === 0)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (idle === undefined) return false;
      unload(idle);
    }
    return true;
  };

  const ensurePage = (chat: Chat, tab: Tab): Promise<HeadlessPage> => {
    if (tab.page !== null) return Promise.resolve(tab.page);
    if (tab.making !== null) return tab.making;
    if (!makeRoom()) return Promise.reject(new Error("every page this host may open is in use now; try again in a moment"));
    const make = async (): Promise<HeadlessPage> => {
      const r = await ensureRunning();
      // Closed meanwhile, maybe with its chat: a context made now would belong to nothing.
      if (tab.closed) throw new Error("the tab was closed");
      chat.context ??= makeContext(r, { kind: "web", near: chat.folder });
      const made = chat.context;
      made.catch(() => {
        if (chat.context === made) chat.context = null;
      });
      const context = await made;
      const page = await makePage(r, context, VIEWPORT, {
        refuse: (url) => {
          if (!refusingOp(tab, url)) return false;
          for (const op of tab.ops) if (!urlAllowed(url, op.allowlist)) op.refused = url;
          return true;
        },
        opened: (url) => openFromPage(chat, tab, url),
        gone: () => {
          if (tab.page !== null && !tab.page.alive()) unload(tab);
        },
      });
      if (tab.closed) {
        closeTarget(r, page.targetId);
        throw new Error("the tab was closed");
      }
      tab.page = page;
      return page;
    };
    tab.making = make().finally(() => {
      tab.making = null;
    });
    return tab.making;
  };

  /**
   * A page asked for a new window: a new tab of its chat loads `url`, selected; at a cap the opener
   * loads it. Only while the agent acts on that page: one left alone cannot take the others' room.
   */
  const openFromPage = (chat: Chat, opener: Tab, url: string): void => {
    if (opener.closed || opener.ops.size === 0 || !isWebUrl(url) || refusingOp(opener, url)) return;
    if (chat.tabs.length >= cap || !makeRoom()) {
      opener.page?.start(url);
      return;
    }
    const tab = addTab(chat, url);
    chat.tabs.splice(chat.tabs.indexOf(tab), 1);
    chat.tabs.splice(chat.tabs.indexOf(opener) + 1, 0, tab);
    // The opener's running ops guard the new tab too until its first load ends: a server redirect
    // there off an op's allowlist is refused, as it would be in the opener.
    const inherited = [...opener.ops];
    for (const op of inherited) {
      tab.ops.add(op);
      op.opened.push(tab.id);
    }
    chat.selected = tab.id;
    void ensurePage(chat, tab)
      .then((page) => page.open(url))
      .catch(() => undefined)
      .finally(() => {
        for (const op of inherited) tab.ops.delete(op);
      });
  };

  const listing = async (chat: Chat | undefined, allowlist: ReadonlyArray<string>): Promise<string> => {
    const selected = chat === undefined ? undefined : selectedTab(chat);
    const tabs = await Promise.all(
      (chat?.tabs ?? []).map(async (tab) => {
        const url = tab.page?.url() || tab.saved.url;
        const title = tab.page === null ? tab.saved.title : await tab.page.title();
        return { id: tab.id, url, title, selected: tab === selected, unloaded: tab.page === null && tab.saved.url !== "" };
      }),
    );
    return listBrowserTabs(tabs, cap, allowlist);
  };

  // ------------------------------------------------------------ the agent's ops

  const run = async (command: BrowserCommandMessage): Promise<BrowserResultMessage> => {
    const answer = (ok: boolean, text: string): BrowserResultMessage => browserResult(command, ok, text);
    const { chatKey, args } = command;
    cap = clampBrowserTabCap(command.tabCap);

    if (command.op === "tabs") return answer(true, await listing(chats.get(chatKey), command.allowlist));
    if (command.op === "select_tab" || command.op === "close_tab") {
      const id = args["id"] ?? "";
      const chat = chats.get(chatKey);
      const tab = chat?.tabs.find((t) => t.id === id);
      // No listing here: a refusal's text is not marked untrusted, and the list holds page titles.
      if (chat === undefined || tab === undefined) return answer(false, BROWSER_COPY.noTab(id));
      if (command.op === "select_tab") {
        chat.selected = id;
        tab.lastUsed = Date.now();
        return answer(true, `Selected browser tab ${id}.\n${await listing(chat, command.allowlist)}`);
      }
      closeTab(chat, tab);
      return answer(true, `Closed browser tab ${id}.\n${await listing(chats.get(chatKey), command.allowlist)}`);
    }

    const chat = chatOf(chatKey);
    chat.folder = command.folder ?? chat.folder;
    const newTab = command.op === "open" && args["newTab"] === "true";
    let tab = newTab ? undefined : selectedTab(chat);
    const fresh = tab === undefined;
    if (tab === undefined) {
      if (newTab && chat.tabs.length >= cap) return answer(false, BROWSER_COPY.atCap(cap));
      tab = addTab(chat);
      chat.selected = tab.id;
    }
    const acting = tab;
    // `open` replaces whatever page an unloaded tab would bring back.
    const back = command.op === "open" || acting.page !== null ? "" : acting.saved.url;
    const record: AgentOp = { allowlist: command.allowlist, refused: null, opened: [] };
    acting.ops.add(record);
    acting.lastUsed = Date.now();
    try {
      const page = await ensurePage(chat, acting);
      // An unloaded tab loads its page again before anything reads it (under this op's allowlist).
      if (back !== "") await (page.url() === "" ? page.open(back) : page.stopped());
      const made = newTab || fresh ? acting.id : null;
      const done = await runBrowserOp(
        page,
        command,
        () => record.refused,
        () => tabNote(made, record.opened, chat.selected),
      );
      return command.op === "open" && done.ok ? { ...done, text: `${done.text}\n${OWN_COPY}` } : done;
    } catch (error) {
      return answer(false, BROWSER_COPY.failed((error instanceof Error ? error.message : String(error)).slice(0, 300)));
    } finally {
      acting.ops.delete(record);
      acting.lastUsed = Date.now();
    }
  };

  // ------------------------------------------------------------ PDFs and pictures

  let drawing = 0;
  const turns: (() => void)[] = [];

  /**
   * Loads the page at a frame path in a context of its own, which reaches that page's folder on this
   * server and nothing else, and ends it once `work` is done; null when either failed.
   */
  const withFrame = async <A>(path: string, size: PageSize, work: (page: HeadlessPage) => Promise<A>): Promise<A | null> => {
    const folder = frameFolder(opts.serverPort, path);
    if (folder === null) return null;
    if (drawing >= MAX_DRAWN) await new Promise<void>((go) => turns.push(go));
    else drawing += 1;
    let context: Context | undefined;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const r = await ensureRunning().catch(() => null);
    try {
      if (r === null) return null;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), DRAW_TIMEOUT_MS);
      });
      const made = async (): Promise<A> => {
        const own = await makeContext(r, { kind: "frame", folder });
        if (over) dropContext(r, own);
        context = own;
        const page = await makePage(r, own, size, { refuse: (url) => !url.startsWith(folder), opened: () => undefined, gone: () => undefined });
        const url = `http://127.0.0.1:${opts.serverPort}${path}`;
        const error = await page.open(url);
        if (error !== null || !page.url().startsWith(folder)) throw new Error("not loaded");
        await new Promise((go) => setTimeout(go, DRAW_SETTLE_MS));
        return work(page);
      };
      return await Promise.race([made(), late]);
    } catch (error) {
      log(`a page was not made a PDF or picture: ${error instanceof Error && error.message === "timeout" ? "timeout" : "failed"}`);
      return null;
    } finally {
      over = true;
      clearTimeout(timer);
      if (context !== undefined && r !== null) dropContext(r, context);
      const next = turns.shift();
      if (next === undefined) drawing -= 1;
      else next();
    }
  };

  const print = (path: string, paper: PrintPaper): Promise<string | null> =>
    withFrame(path, paperPixels(paper), async (page) => {
      const pdf = (await page.cdp("Page.printToPDF", {
        paperWidth: paper.width,
        paperHeight: paper.height,
        landscape: paper.landscape,
        marginTop: paper.margin,
        marginBottom: paper.margin,
        marginLeft: paper.margin,
        marginRight: paper.margin,
        printBackground: true,
        preferCSSPageSize: paper.own,
        generateDocumentOutline: true,
        generateTaggedPDF: true,
        ...(paper.numbers ? { displayHeaderFooter: true, headerTemplate: "<span></span>", footerTemplate: PRINT_NUMBERS } : {}),
      })) as { readonly data: string };
      return pdf.data;
    });

  const draw = (path: string, d: PageDrawing): Promise<string | null> =>
    withFrame(path, drawingPixels(d), async (page) => {
      const { executionContextId } = (await page.cdp("Page.createIsolatedWorld", { frameId: page.targetId, worldName: WORLD })) as { executionContextId: number };
      const runCode = async <A>(expression: string): Promise<A> => {
        const done = (await page.cdp("Runtime.evaluate", { expression, contextId: executionContextId, awaitPromise: true, returnByValue: true })) as {
          result?: { value?: unknown };
          exceptionDetails?: unknown;
        };
        if (done.exceptionDetails !== undefined) throw new Error("the page threw");
        return done.result?.value as A;
      };
      return drawLoadedPage({ cdp: page.cdp, run: runCode }, d);
    });

  // ------------------------------------------------------------ its life

  /** Holds the browser open while `work` runs. */
  const using = async (work: () => Promise<SHELL_TO_SERVER>): Promise<void> => {
    busy += 1;
    try {
      const message = await work();
      if (!closed) opts.answer(message);
    } finally {
      busy -= 1;
      lastUsed = Date.now();
    }
  };

  const stop = (): void => {
    const r = running;
    if (r === null) return;
    running = null;
    for (const tab of allTabs()) unload(tab);
    for (const chat of chats.values()) chat.context = null;
    r.chromium.kill();
  };

  const sweeper = setInterval(
    () => {
      if (busy > 0 || running === null || Date.now() - lastUsed < idleMs) return;
      log("Chromium closed (unused)");
      stop();
    },
    Math.min(30_000, Math.max(50, idleMs / 4)),
  );
  sweeper.unref();

  return {
    post: (message) => {
      if (message.type === "browser-command") {
        void using(() => run(message).catch(() => browserResult(message, false, BROWSER_COPY.failed("an error on this host"))));
        return true;
      }
      if (message.type === "print-page") {
        void using(async () => ({ type: "print-result", id: message.id, pdf: await print(message.url, message.paper) }));
        return true;
      }
      if (message.type === "draw-page") {
        void using(async () => ({ type: "draw-result", id: message.id, drawn: await draw(message.url, message) }));
        return true;
      }
      return false;
    },
    close: async () => {
      closed = true;
      clearInterval(sweeper);
      stop();
      await starting?.catch(() => undefined);
    },
    stats: () => ({ running: running !== null, pages: pages() }),
  };
};
