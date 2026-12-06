import {
  BROWSER_KEYS,
  BROWSER_SCREENSHOT_MAX,
  BROWSER_TEXT_MAX,
  type BrowserKey,
  type SERVER_TO_SHELL,
  type SHELL_TO_SERVER,
  urlAllowed,
} from "@aftermath/contracts";
import { type BrowserWindow, nativeImage, WebContentsView, type WebContents } from "electron";
import type { BrowserAction, BrowserEvent, BrowserRect, BrowserState } from "../ipc.js";
import { type AxNode, formatAxTree, formatConsole, KEY_TABLE, makeConsoleRing } from "./ax-outline.js";
import { browserSession } from "./session.js";

/*
 * The browser views (spec 2026-12-07 §3.2): one `WebContentsView` per chat key, on the window only
 * while the chat's Browser tab shows it, at the rect the renderer reports. A view has no preload and
 * its own per-project session; it never opens a window. The agent's ops run here, through the
 * view's own `webContents.debugger` (CDP), attached on the first op that needs it.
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
} as const;

const isWeb = (url: string): boolean => {
  try {
    return WEB.has(new URL(url).protocol);
  } catch {
    return false;
  }
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** One agent op in flight on a pane: its allowlist, and a navigation that allowlist stopped. */
interface AgentOp {
  readonly allowlist: ReadonlyArray<string>;
  refused: string | null;
}

interface Pane {
  /** Moves from a draft's key to its thread's (`rekey`). */
  chatKey: string;
  readonly projectId: string;
  readonly view: WebContentsView;
  attached: boolean;
  /** Shown by its tab right now (the agent's ops then report nothing to the renderer). */
  shown: boolean;
  error: string | null;
  readonly console: ReturnType<typeof makeConsoleRing>;
  /**
   * The agent ops running now (each until it has settled): a page-started navigation must stay on
   * every one's allowlist. Per op, so one op ending never lifts the guard of another still running.
   */
  readonly ops: Set<AgentOp>;
}

/** The first op whose allowlist refuses `url`, or none. */
const refusingOp = (pane: Pane, url: string): AgentOp | undefined => {
  for (const op of pane.ops) if (!urlAllowed(url, op.allowlist)) return op;
  return undefined;
};

export class BrowserPanes {
  private readonly panes = new Map<string, Pane>();

  constructor(
    private readonly win: BrowserWindow,
    private readonly send: (event: BrowserEvent) => void,
  ) {
    win.on("closed", () => this.destroyAll());
  }

  /** The chat's pane, created on first use (in its project's session). */
  private ensure(chatKey: string, projectId: string): Pane {
    const existing = this.panes.get(chatKey);
    if (existing !== undefined) return existing;
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession(projectId),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        safeDialogs: true,
        spellcheck: false,
        // The one web content in the app with DevTools in a packaged build (decision 2026-12-06).
        devTools: true,
        backgroundThrottling: false,
      },
    });
    view.setBounds(OFFSCREEN);
    const pane: Pane = {
      chatKey,
      projectId,
      view,
      attached: false,
      shown: false,
      error: null,
      console: makeConsoleRing(),
      ops: new Set(),
    };
    this.wire(pane);
    this.panes.set(chatKey, pane);
    return pane;
  }

  private wire(pane: Pane): void {
    const wc = pane.view.webContents;
    const guard = (event: { preventDefault(): void }, url: string): void => {
      if (url === "about:blank") return;
      if (!isWeb(url)) {
        event.preventDefault();
        return;
      }
      if (refusingOp(pane, url) !== undefined) {
        event.preventDefault();
        for (const op of pane.ops) if (!urlAllowed(url, op.allowlist)) op.refused = url;
      }
    };
    wc.on("will-navigate", (event) => guard(event, event.url));
    wc.on("will-redirect", (event) => guard(event, event.url));
    wc.on("will-frame-navigate", (event) => {
      // Subframes may be anything web; never another scheme.
      if (!event.isMainFrame && event.url !== "about:blank" && event.url !== "about:srcdoc" && !isWeb(event.url)) event.preventDefault();
    });
    // A page's window.open loads in this same view (web URLs only); no window ever opens.
    wc.setWindowOpenHandler(({ url }) => {
      if (isWeb(url) && refusingOp(pane, url) === undefined) {
        void wc.loadURL(url).catch(() => undefined);
      }
      return { action: "deny" };
    });
    const tell = (): void => this.tell(pane);
    wc.on("did-start-loading", tell);
    wc.on("did-stop-loading", tell);
    wc.on("did-navigate", () => {
      pane.error = null;
      pane.console.clear();
      tell();
    });
    wc.on("did-navigate-in-page", tell);
    wc.on("page-title-updated", tell);
    wc.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      // -3 is ERR_ABORTED: a navigation replaced by another, or stopped by the guard.
      if (!isMainFrame || code === -3) return;
      pane.error = description || `Error ${code}`;
      tell();
    });
    wc.on("render-process-gone", (_event, details) => {
      pane.error = `The page stopped (${details.reason}).`;
      tell();
    });
    wc.on("console-message", (event) => {
      const e = event as unknown as { level?: unknown; message?: unknown; sourceId?: unknown; lineNumber?: unknown };
      pane.console.push(
        typeof e.level === "string" ? e.level : "info",
        typeof e.message === "string" ? e.message : "",
        typeof e.sourceId === "string" ? e.sourceId : "",
        typeof e.lineNumber === "number" ? e.lineNumber : 0,
      );
    });
  }

  private stateOf(pane: Pane): BrowserState {
    const wc = pane.view.webContents;
    return {
      chatKey: pane.chatKey,
      url: wc.getURL(),
      title: wc.getTitle(),
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      error: pane.error,
    };
  }

  private tell(pane: Pane): void {
    if (pane.view.webContents.isDestroyed()) return;
    this.send({ type: "state", state: this.stateOf(pane) });
  }

  // ------------------------------------------------------------ the owner's tab

  state(chatKey: string): BrowserState | null {
    const pane = this.panes.get(chatKey);
    return pane === undefined ? null : this.stateOf(pane);
  }

  show(chatKey: string, projectId: string, rect: BrowserRect): void {
    if (this.win.isDestroyed()) return;
    const pane = this.ensure(chatKey, projectId);
    // One chat's browser on the window at a time.
    for (const other of this.panes.values()) if (other !== pane && other.attached) this.detach(other);
    if (!pane.attached) {
      this.win.contentView.addChildView(pane.view);
      pane.attached = true;
    }
    pane.shown = true;
    pane.view.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    });
    pane.view.setVisible(true);
    this.tell(pane);
  }

  private detach(pane: Pane): void {
    pane.shown = false;
    if (!pane.attached) return;
    pane.attached = false;
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(pane.view);
  }

  hide(chatKey: string): void {
    const pane = this.panes.get(chatKey);
    if (pane !== undefined) this.detach(pane);
  }

  /** The owner's URL field: web URLs only (the allowlist is the agent's, never the owner's). */
  navigate(chatKey: string, projectId: string, url: string): boolean {
    if (!isWeb(url)) return false;
    const pane = this.ensure(chatKey, projectId);
    pane.error = null;
    void pane.view.webContents.loadURL(url).catch(() => undefined);
    return true;
  }

  action(chatKey: string, action: BrowserAction): void {
    const pane = this.panes.get(chatKey);
    if (pane === undefined) return;
    const wc = pane.view.webContents;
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

  close(chatKey: string): void {
    const pane = this.panes.get(chatKey);
    if (pane === undefined) return;
    this.detach(pane);
    this.panes.delete(chatKey);
    if (!pane.view.webContents.isDestroyed()) pane.view.webContents.close();
  }

  /**
   * A draft became a thread: its browser moves to the thread's key (the renderer moved the tab the
   * same way). When the thread already has one, the draft's is closed instead.
   */
  rekey(from: string, to: string): void {
    const pane = this.panes.get(from);
    if (pane === undefined || from === to) return;
    if (this.panes.has(to)) {
      this.close(from);
      return;
    }
    this.panes.delete(from);
    pane.chatKey = to;
    this.panes.set(to, pane);
    this.tell(pane);
  }

  destroyAll(): void {
    for (const key of [...this.panes.keys()]) this.close(key);
  }

  // ------------------------------------------------------------ the agent's ops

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
    const fresh = !this.panes.has(command.chatKey);
    const pane = this.ensure(command.chatKey, command.projectId);
    if (fresh || !pane.shown) this.send({ type: "agent-opened", chatKey: command.chatKey });
    const wc = pane.view.webContents;
    const record: AgentOp = { allowlist: command.allowlist, refused: null };
    pane.ops.add(record);
    // A page off the allowlist (reached by the owner, by history, or by a page's own later
    // navigation) is never read or driven by the agent: only `open` may leave it.
    const offList = (): boolean => {
      const url = wc.getURL();
      return url !== "" && url !== "about:blank" && !urlAllowed(url, command.allowlist);
    };
    try {
      if (command.op !== "open" && command.op !== "navigate" && offList()) {
        return answer(false, BROWSER_COPY.offList(wc.getURL()), { url: wc.getURL() });
      }
      const done = await this.op(pane, wc, command);
      const url = wc.getURL();
      if (record.refused !== null) return answer(false, BROWSER_COPY.notAllowed(record.refused), { url });
      if (offList()) return answer(false, BROWSER_COPY.offList(url), { url });
      return answer(done.ok, done.text, { ...(done.image === undefined ? {} : { image: done.image }), ...(url === "" ? {} : { url }) });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return answer(false, BROWSER_COPY.failed(why.slice(0, 300)));
    } finally {
      pane.ops.delete(record);
    }
  }

  private async op(pane: Pane, wc: WebContents, command: Command): Promise<{ ok: boolean; text: string; image?: string }> {
    const args = command.args;
    const hasPage = (): boolean => wc.getURL() !== "" && wc.getURL() !== "about:blank";
    const where = (): string => `Now at ${wc.getURL() || "about:blank"} — page title (untrusted): ${JSON.stringify(wc.getTitle())}.`;
    switch (command.op) {
      case "open": {
        const url = args["url"] ?? "";
        if (!isWeb(url)) return { ok: false, text: BROWSER_COPY.badUrl };
        if (!urlAllowed(url, command.allowlist)) return { ok: false, text: BROWSER_COPY.notAllowed(url) };
        pane.error = null;
        await this.load(wc, () => wc.loadURL(url));
        if (pane.error !== null) return { ok: false, text: `${url} did not load: ${pane.error}` };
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
      case "press": {
        const key = args["key"] ?? "";
        if (!(BROWSER_KEYS as ReadonlyArray<string>).includes(key) || key.length > KEY_MAX) return { ok: false, text: `Unknown key ${key}.` };
        if (!hasPage()) return { ok: false, text: BROWSER_COPY.noPage };
        await this.settle(wc, () => this.press(wc, key as BrowserKey));
        return { ok: true, text: `Pressed ${key}. ${where()}` };
      }
      case "console": {
        const since = Number(args["since"] ?? "0");
        return { ok: true, text: formatConsole(pane.console.since(Number.isFinite(since) ? since : 0)) };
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
