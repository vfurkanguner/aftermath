import type { SERVER_TO_SHELL, SHELL_TO_SERVER } from "./app.js";
import {
  type AxNode,
  type ConsoleEntry,
  formatAxTree,
  formatConsole,
  formatSelectOutcome,
  KEY_TABLE,
  SELECT_OPTION_FN,
  type SelectOutcome,
} from "./ax-outline.js";
import { BROWSER_KEYS, BROWSER_TEXT_MAX, type BrowserKey, isWebUrl, urlAllowed } from "./browser.js";

/*
 * What the agent's browser ops do on one page, and every text they answer: the same for the desktop's
 * browser pane (`apps/desktop/src/browser/panes.ts`, an Electron view) and a host without a screen
 * (`packages/server/src/headless-shell/`, a headless Chromium). Each gives its page as an `AgentPage`.
 */

export type BrowserCommandMessage = Extract<SERVER_TO_SHELL, { type: "browser-command" }>;
export type BrowserResultMessage = Extract<SHELL_TO_SERVER, { type: "browser-result" }>;

/** How long an op waits for what it started (a navigation, a re-render) before it reports. */
export const BROWSER_SETTLE_MS = 400;
/** The longest one page load may hold an op. */
export const BROWSER_LOAD_TIMEOUT_MS = 20_000;
/** The longest one CDP command may take (under the server's own 30 s per tool call). */
export const BROWSER_CDP_TIMEOUT_MS = 15_000;
const KEY_MAX = 200;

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

export interface AgentPage {
  /** The page's address now; "" before the first. */
  readonly url: () => string;
  readonly title: () => string | Promise<string>;
  /** One CDP command on the page, bounded in time. */
  readonly cdp: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  /** Loads `url` and waits until it stops loading; why it did not load, or null. */
  readonly open: (url: string) => Promise<string | null>;
  readonly canGo: (action: "back" | "forward") => boolean | Promise<boolean>;
  /** Moves in the history (or reloads) and waits until the page stops loading; why it did not load, or null. */
  readonly go: (action: "back" | "forward" | "reload") => Promise<string | null>;
  /** Whether what it shows is the browser's own "did not load" page. */
  readonly dead: () => boolean;
  /** Runs an input, then waits for what it started: a load to stop, or a short beat. */
  readonly settle: (act: () => Promise<void>) => Promise<void>;
  /** What is on screen as a PNG (base64), its sides at most `BROWSER_SCREENSHOT_MAX`. */
  readonly capture: () => Promise<{ readonly png: string; readonly width: number; readonly height: number } | null>;
  readonly consoleSince: (after: number) => ReadonlyArray<ConsoleEntry>;
}

interface Done {
  readonly ok: boolean;
  readonly text: string;
  readonly image?: string;
}

/** The answer to `command`, its text cut to what a tool result may hold. */
export const browserResult = (
  command: BrowserCommandMessage,
  ok: boolean,
  text: string,
  extra: { readonly image?: string; readonly url?: string } = {},
): BrowserResultMessage => ({
  type: "browser-result",
  id: command.id,
  ok,
  text: text.length > BROWSER_TEXT_MAX ? `${text.slice(0, BROWSER_TEXT_MAX)}…` : text,
  ...extra,
});

export const hasPageUrl = (url: string): boolean => url !== "" && url !== "about:blank";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** One tab, as the agent's listing tells it. */
export interface ListedTab {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly selected: boolean;
  readonly unloaded: boolean;
}

/**
 * One line per tab for the agent: id, selection, title (untrusted), URL. A tab whose page is off
 * the allowlist shows neither: the agent never reads such a page, its address or its title.
 */
export const listBrowserTabs = (tabs: ReadonlyArray<ListedTab>, cap: number, allowlist: ReadonlyArray<string>): string => {
  if (tabs.length === 0) return BROWSER_COPY.noTabs;
  const lines = tabs.map((tab) => {
    const marks = [tab.selected ? "selected" : null, tab.unloaded ? "unloaded: it loads again when used" : null].filter((m) => m !== null);
    const page = !hasPageUrl(tab.url)
      ? "about:blank"
      : urlAllowed(tab.url, allowlist)
        ? `${tab.url} — title ${JSON.stringify(tab.title)}`
        : "a page outside the owner's browser allowlist";
    return `- ${tab.id}${marks.length > 0 ? ` (${marks.join("; ")})` : ""}: ${page}`;
  });
  return `${tabs.length} of at most ${cap} browser tabs:\n${lines.join("\n")}`;
};

/** What the answer says of the tabs an op made: its own, when new, and those the page opened. */
export const tabNote = (made: string | null, opened: ReadonlyArray<string>, selected: string | null): string =>
  [
    made === null ? "" : `In browser tab ${made}.`,
    ...opened.map((id) => (selected === id ? `The page opened browser tab ${id}, now the selected one.` : `The page opened browser tab ${id} in the background.`)),
  ]
    .filter((p) => p !== "")
    .join(" ");

/**
 * Runs a page op of `command` and words its answer; never throws. `refused`: the address the
 * allowlist stopped meanwhile. A page off the allowlist (reached by the owner, by history, or by a
 * page's own later navigation) is never read or driven by the agent: only `open` may leave it.
 */
export const runBrowserOp = async (
  page: AgentPage,
  command: BrowserCommandMessage,
  refused: () => string | null,
  note: () => string,
): Promise<BrowserResultMessage> => {
  const offList = (): boolean => hasPageUrl(page.url()) && !urlAllowed(page.url(), command.allowlist);
  try {
    if (command.op !== "open" && command.op !== "navigate" && offList()) {
      return browserResult(command, false, BROWSER_COPY.offList(page.url()), { url: page.url() });
    }
    const done = await pageOp(page, command);
    const url = page.url();
    const stopped = refused();
    if (stopped !== null) return browserResult(command, false, BROWSER_COPY.notAllowed(stopped), { url });
    if (offList()) return browserResult(command, false, BROWSER_COPY.offList(url), { url });
    const said = note();
    return browserResult(command, done.ok, said === "" ? done.text : `${done.text}\n${said}`, {
      ...(done.image === undefined ? {} : { image: done.image }),
      ...(url === "" ? {} : { url }),
    });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return browserResult(command, false, BROWSER_COPY.failed(why.slice(0, 300)));
  }
};

const press = async (page: AgentPage, key: BrowserKey): Promise<void> => {
  const k = KEY_TABLE[key];
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
  await page.cdp("Input.dispatchKeyEvent", k.text === undefined ? { type: "rawKeyDown", ...base } : { type: "keyDown", text: k.text, unmodifiedText: k.text, ...base });
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...base });
};

/** The backend node id of a ref, when the node is still in the page. */
const nodeOf = async (page: AgentPage, ref: string): Promise<number | null> => {
  if (!/^\d{1,12}$/.test(ref)) return null;
  const id = Number(ref);
  const described = await page.cdp("DOM.describeNode", { backendNodeId: id }).catch(() => null);
  return described === null ? null : id;
};

const pageOp = async (page: AgentPage, command: BrowserCommandMessage): Promise<Done> => {
  const args = command.args;
  const hasPage = (): boolean => hasPageUrl(page.url());
  const where = async (): Promise<string> => {
    if (page.dead()) return `${page.url()} did not load.`;
    const title = await page.title();
    return `Now at ${page.url() || "about:blank"} — page title (untrusted): ${JSON.stringify(title)}.`;
  };
  switch (command.op) {
    case "open": {
      const url = args["url"] ?? "";
      if (!isWebUrl(url)) return { ok: false, text: BROWSER_COPY.badUrl };
      if (!urlAllowed(url, command.allowlist)) return { ok: false, text: BROWSER_COPY.notAllowed(url) };
      const error = await page.open(url);
      if (error !== null) return { ok: false, text: `${url} did not load: ${error}` };
      return { ok: true, text: `Opened ${url}. ${await where()}` };
    }
    case "navigate": {
      if (!hasPage()) return { ok: false, text: BROWSER_COPY.noPage };
      const action = args["action"] === "back" || args["action"] === "forward" ? args["action"] : "reload";
      if (action !== "reload" && !(await page.canGo(action))) return { ok: false, text: `There is no page to go ${action} to.` };
      const error = await page.go(action);
      if (error !== null) return { ok: false, text: `${page.url()} did not load: ${error}` };
      return { ok: true, text: await where() };
    }
    case "snapshot": {
      if (!hasPage()) return { ok: false, text: BROWSER_COPY.noPage };
      await page.cdp("Accessibility.enable");
      const tree = (await page.cdp("Accessibility.getFullAXTree")) as { nodes?: AxNode[] };
      const outline = formatAxTree(tree.nodes ?? [], BROWSER_TEXT_MAX - 500);
      const title = await page.title();
      return { ok: true, text: `${page.url()} — title ${JSON.stringify(title)}\n${outline}` };
    }
    case "screenshot": {
      if (!hasPage()) return { ok: false, text: BROWSER_COPY.noPage };
      const shot = await page.capture();
      if (shot === null) return { ok: false, text: "The page could not be captured." };
      return { ok: true, text: `Screenshot of ${page.url()}, ${shot.width} × ${shot.height} px.`, image: shot.png };
    }
    case "click": {
      const ref = args["ref"] ?? "";
      const node = await nodeOf(page, ref);
      if (node === null) return { ok: false, text: BROWSER_COPY.staleRef(ref) };
      await page.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId: node }).catch(() => undefined);
      const box = (await page.cdp("DOM.getBoxModel", { backendNodeId: node }).catch(() => null)) as { model?: { content?: number[] } } | null;
      const quad = box?.model?.content;
      if (quad === undefined || quad.length < 8) return { ok: false, text: `[ref=${ref}] has no box on the page (hidden or not laid out).` };
      const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
      const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
      await page.settle(async () => {
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      });
      return { ok: true, text: `Clicked [ref=${ref}]. ${await where()}` };
    }
    case "type": {
      const ref = args["ref"] ?? "";
      const node = await nodeOf(page, ref);
      if (node === null) return { ok: false, text: BROWSER_COPY.staleRef(ref) };
      const resolved = (await page.cdp("DOM.resolveNode", { backendNodeId: node })) as { object?: { objectId?: string } };
      const objectId = resolved.object?.objectId;
      if (objectId === undefined) return { ok: false, text: BROWSER_COPY.staleRef(ref) };
      const kind = (await page.cdp("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function(){return this instanceof HTMLInputElement && String(this.type).toLowerCase()==='password'}",
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      await page.cdp("Runtime.releaseObject", { objectId }).catch(() => undefined);
      if (kind.result?.value === true) return { ok: false, text: BROWSER_COPY.password };
      await page.cdp("DOM.focus", { backendNodeId: node });
      await page.cdp("Input.insertText", { text: args["text"] ?? "" });
      if (args["submit"] === "true") await page.settle(() => press(page, "Enter"));
      else await sleep(BROWSER_SETTLE_MS / 2);
      return { ok: true, text: `Typed into [ref=${ref}]${args["submit"] === "true" ? " and pressed Enter" : ""}. ${await where()}` };
    }
    case "select": {
      // A native <select>'s popup is not part of the page (a click or a key cannot reach its
      // options): the choice is made in the page, as a user's would be, events included.
      const ref = args["ref"] ?? "";
      const want = args["option"] ?? "";
      const node = await nodeOf(page, ref);
      if (node === null) return { ok: false, text: BROWSER_COPY.staleRef(ref) };
      const resolved = (await page.cdp("DOM.resolveNode", { backendNodeId: node })) as { object?: { objectId?: string } };
      const objectId = resolved.object?.objectId;
      if (objectId === undefined) return { ok: false, text: BROWSER_COPY.staleRef(ref) };
      await page.cdp("DOM.scrollIntoViewIfNeeded", { backendNodeId: node }).catch(() => undefined);
      let outcome: SelectOutcome | undefined;
      try {
        await page.settle(async () => {
          const called = (await page.cdp("Runtime.callFunctionOn", {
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
        await page.cdp("Runtime.releaseObject", { objectId }).catch(() => undefined);
      }
      if (outcome === undefined || typeof outcome !== "object") return { ok: false, text: BROWSER_COPY.staleRef(ref) };
      const done = formatSelectOutcome(ref, want, outcome);
      return done.ok ? { ok: true, text: `${done.text} ${await where()}` } : done;
    }
    case "press": {
      const key = args["key"] ?? "";
      if (!(BROWSER_KEYS as ReadonlyArray<string>).includes(key) || key.length > KEY_MAX) return { ok: false, text: `Unknown key ${key}.` };
      if (!hasPage()) return { ok: false, text: BROWSER_COPY.noPage };
      await page.settle(() => press(page, key as BrowserKey));
      return { ok: true, text: `Pressed ${key}. ${await where()}` };
    }
    case "console": {
      const since = Number(args["since"] ?? "0");
      return { ok: true, text: formatConsole(page.consoleSince(Number.isFinite(since) ? since : 0)) };
    }
    case "tabs":
    case "select_tab":
    case "close_tab":
      // Answered by the browser that holds the tabs (they act on the chat's tabs, not on a page).
      return { ok: false, text: "Unknown browser op." };
  }
};
