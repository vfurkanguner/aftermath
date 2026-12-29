import { type AgentPage, BROWSER_CDP_TIMEOUT_MS, BROWSER_LOAD_TIMEOUT_MS, BROWSER_SETTLE_MS, isWebUrl, makeConsoleRing, type PageSize } from "@aftermath/contracts";
import type { CdpEvent, Chromium } from "./chromium.js";
import type { ProxyFailure, ProxyGrant } from "./proxy.js";

/*
 * One page of the host's Chromium, followed over its CDP session: its address, whether it loads, its
 * console; and what is stopped before it goes out (a main-frame navigation off the agent's allowlist,
 * redirects included). What it may reach at all is the proxy's to say (`proxy.ts`).
 */

const TITLE_MAX = 300;
const DIALOG_MAX = 300;

/** Copy of what the host's proxy refused, where the desktop has Chromium's own error. */
const BLOCKED_TEXT = "that address is closed to the browser on this host (Aftermath's own port, or a link-local or metadata address)";
const DOWNLOAD_TEXT = "it is a file to download, and the browser on this host downloads nothing";

/** Chromium's error for a connection the proxy could not make, so the page fails as it would without a proxy. */
const CDP_ERROR: Readonly<Record<ProxyFailure, string>> = {
  blocked: "BlockedByClient",
  refused: "ConnectionRefused",
  unresolved: "NameNotResolved",
  unreachable: "AddressUnreachable",
  timeout: "TimedOut",
};

export interface PageHooks {
  /** A main-frame navigation is about to go to `url`: whether to stop it. */
  readonly refuse: (url: string) => boolean;
  /** The page opened a window for `url` (the window itself is closed). */
  readonly opened: (url: string) => void;
  /** The page's process or target is gone. */
  readonly gone: () => void;
}

export interface HeadlessPage extends AgentPage {
  readonly targetId: string;
  /** The page's title as last known, without asking the page. */
  readonly knownTitle: () => string;
  readonly alive: () => boolean;
  /** Feeds the session's events in. */
  readonly onEvent: (event: CdpEvent) => void;
  readonly markGone: (why: string) => void;
  /** Waits until the page stops loading, at most the load timeout. */
  readonly stopped: () => Promise<void>;
  /** Starts a load without waiting (a window the page opened, at the tab cap). */
  readonly start: (url: string) => void;
}

type Params = Readonly<Record<string, unknown>>;
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" ? v : 0);

interface Frame {
  readonly id: string;
  readonly parentId?: string;
  readonly url: string;
  readonly urlFragment?: string;
  readonly unreachableUrl?: string;
}

interface RemoteObject {
  readonly type?: string;
  readonly value?: unknown;
  readonly unserializableValue?: string;
  readonly description?: string;
}

const shown = (o: RemoteObject): string =>
  typeof o.value === "string" ? o.value : (o.unserializableValue ?? o.description ?? (o.value === undefined ? (o.type ?? "") : JSON.stringify(o.value)));

const LEVELS: Readonly<Record<string, string>> = { warning: "warning", error: "error", assert: "error", debug: "debug", verbose: "debug" };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const attachPage = async (
  browser: Chromium,
  targetId: string,
  sessionId: string,
  size: PageSize,
  grant: ProxyGrant,
  hooks: PageHooks,
  register: (onEvent: (event: CdpEvent) => void) => void,
): Promise<HeadlessPage> => {
  let url = "";
  let title = "";
  let gone: string | null = null;
  /** Finished loads and moves of the main frame since it committed its document, and moves in all. */
  let stops = 1;
  let moves = 0;
  /** The page now shown is the browser's own "did not load" one. */
  let dead = false;
  const loading = new Set<string>();
  const ring = makeConsoleRing();
  const waiting = new Set<() => void>();
  const wake = (): void => {
    for (const w of [...waiting]) w();
  };

  /** Waits until `done`, the page's end, or `ms`. */
  const until = (done: () => boolean, ms: number): Promise<void> =>
    new Promise((resolve) => {
      const check = (): void => {
        if (gone === null && !done()) return;
        clearTimeout(timer);
        waiting.delete(check);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.delete(check);
        resolve();
      }, ms);
      waiting.add(check);
      check();
    });

  const send = (method: string, params: Record<string, unknown> = {}, ms = BROWSER_CDP_TIMEOUT_MS): Promise<unknown> =>
    gone === null ? browser.send(method, params, sessionId, ms) : Promise.reject(new Error(gone));
  const tell = (method: string, params: Record<string, unknown>): void => void send(method, params).catch(() => undefined);

  const onRequest = (p: Params): void => {
    const requestId = text(p["requestId"]);
    const request = p["request"] as { url?: string; urlFragment?: string } | undefined;
    const to = `${request?.url ?? ""}${request?.urlFragment ?? ""}`;
    const main = p["frameId"] === targetId;
    const answered = p["responseStatusCode"] !== undefined || p["responseErrorReason"] !== undefined;
    const fail = (errorReason: string): void => tell("Fetch.failRequest", { requestId, errorReason });
    if (!answered) {
      if (main && (!isWebUrl(to) || hooks.refuse(to))) {
        // Aborted, not blocked: the page stays where it was, as on the desktop.
        fail("Aborted");
        loading.delete(targetId);
        wake();
        return;
      }
      if (main) loading.add(targetId);
    } else {
      const why = grant.failure(to);
      const status = p["responseStatusCode"];
      if (why !== undefined && (status === undefined || status === 403 || status === 502)) return fail(CDP_ERROR[why]);
      // Nothing commits, so nothing would say that it stopped.
      if (main && (status === 204 || status === 205)) loading.delete(targetId);
    }
    tell("Fetch.continueRequest", { requestId });
  };

  const onEvent = ({ method, params: p }: CdpEvent): void => {
    switch (method) {
      case "Fetch.requestPaused":
        onRequest(p);
        break;
      case "Fetch.authRequired": {
        const proxy = (p["authChallenge"] as { source?: string } | undefined)?.source === "Proxy";
        tell("Fetch.continueWithAuth", {
          requestId: p["requestId"],
          authChallengeResponse: proxy ? { response: "ProvideCredentials", username: grant.username, password: grant.password } : { response: "CancelAuth" },
        });
        break;
      }
      case "Page.frameStartedLoading":
        loading.add(text(p["frameId"]));
        break;
      case "Page.frameStoppedLoading":
        loading.delete(text(p["frameId"]));
        if (p["frameId"] === targetId) stops += 1;
        break;
      case "Page.frameDetached":
        loading.delete(text(p["frameId"]));
        break;
      case "Page.frameNavigated": {
        const frame = p["frame"] as Frame;
        if (frame.id !== targetId) break;
        dead = frame.unreachableUrl !== undefined;
        const at = frame.unreachableUrl ?? `${frame.url}${frame.urlFragment ?? ""}`;
        url = at === "about:blank" ? "" : at;
        title = "";
        stops = 0;
        moves += 1;
        loading.clear();
        loading.add(targetId);
        ring.clear();
        break;
      }
      case "Page.navigatedWithinDocument":
        if (p["frameId"] !== targetId) break;
        url = text(p["url"]);
        moves += 1;
        break;
      case "Page.windowOpen":
        hooks.opened(text(p["url"]));
        break;
      case "Page.javascriptDialogOpening":
        // Nobody is there to answer it, and the page stands still until it is: dismissed, and told in the console.
        tell("Page.handleJavaScriptDialog", { accept: p["type"] === "beforeunload" });
        if (p["type"] !== "beforeunload") ring.push("info", `(dismissed) ${text(p["type"])}: ${text(p["message"]).slice(0, DIALOG_MAX)}`, "", 0);
        break;
      case "Runtime.consoleAPICalled": {
        const at = (p["stackTrace"] as { callFrames?: { url?: string; lineNumber?: number }[] } | undefined)?.callFrames?.[0];
        const args = Array.isArray(p["args"]) ? (p["args"] as RemoteObject[]) : [];
        ring.push(LEVELS[text(p["type"])] ?? "info", args.map(shown).join(" "), at?.url ?? "", at === undefined ? 0 : num(at.lineNumber) + 1);
        break;
      }
      case "Runtime.exceptionThrown": {
        const d = p["exceptionDetails"] as { text?: string; url?: string; lineNumber?: number; exception?: RemoteObject } | undefined;
        // The first line: the rest is the stack, whose top is the source told beside it.
        ring.push("error", `${d?.text ?? "Uncaught"} ${d?.exception === undefined ? "" : shown(d.exception).split("\n")[0]}`.trim(), d?.url ?? "", num(d?.lineNumber) + 1);
        break;
      }
      case "Log.entryAdded": {
        const e = p["entry"] as { level?: string; text?: string; url?: string; lineNumber?: number } | undefined;
        ring.push(LEVELS[e?.level ?? ""] ?? "info", e?.text ?? "", e?.url ?? "", e?.lineNumber === undefined ? 0 : e.lineNumber + 1);
        break;
      }
      case "Inspector.targetCrashed":
        markGone("The page stopped (crashed).");
        break;
    }
    wake();
  };

  const markGone = (why: string): void => {
    if (gone !== null) return;
    gone = why;
    browser.endSession(sessionId, why);
    wake();
    hooks.gone();
  };

  const ready = (): boolean => stops > 0 && loading.size === 0;

  register(onEvent);
  await send("Page.enable");
  await send("Fetch.enable", {
    handleAuthRequests: true,
    patterns: [
      { urlPattern: "*", resourceType: "Document", requestStage: "Request" },
      { urlPattern: "*", resourceType: "Document", requestStage: "Response" },
    ],
  });
  await Promise.all([
    send("Runtime.enable"),
    send("Log.enable"),
    send("Inspector.enable"),
    send("DOM.enable"),
    send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false }),
  ]);
  await send("Runtime.runIfWaitingForDebugger");
  await send("DOM.getDocument", { depth: 0 }).catch(() => undefined);

  const readTitle = async (): Promise<string> => {
    // Asked of the browser, so a page that hangs still has one.
    const info = (await browser.send("Target.getTargetInfo", { targetId }, undefined, BROWSER_CDP_TIMEOUT_MS).catch(() => null)) as { targetInfo?: { title?: string } } | null;
    if (info?.targetInfo?.title !== undefined) title = info.targetInfo.title.slice(0, TITLE_MAX);
    return title;
  };

  const history = async (): Promise<{ readonly at: number; readonly entries: ReadonlyArray<{ readonly id: number; readonly url: string }> }> => {
    const h = (await send("Page.getNavigationHistory")) as { currentIndex: number; entries: { id: number; url: string }[] };
    return { at: h.currentIndex, entries: h.entries };
  };
  /** The entry before or after this one; never the blank page a tab starts with. */
  const entry = async (action: "back" | "forward"): Promise<number | null> => {
    const h = await history();
    const to = h.entries[h.at + (action === "back" ? -1 : 1)];
    return to === undefined || !isWebUrl(to.url) ? null : to.id;
  };

  return {
    targetId,
    onEvent,
    markGone,
    alive: () => gone === null,
    knownTitle: () => title,
    url: () => url,
    title: readTitle,
    cdp: (method, params) => send(method, params),
    stopped: () => until(ready, BROWSER_LOAD_TIMEOUT_MS),
    start: (to) => {
      loading.add(targetId);
      tell("Page.navigate", { url: to });
    },
    open: async (to) => {
      const deadline = Date.now() + BROWSER_LOAD_TIMEOUT_MS;
      const before = moves;
      let answer: { errorText?: string; isDownload?: boolean; loaderId?: string };
      try {
        answer = (await send("Page.navigate", { url: to }, BROWSER_LOAD_TIMEOUT_MS)) as typeof answer;
      } catch (error) {
        if (gone !== null) throw error;
        return null; // Still waiting for its server: reported where it is, as the desktop does.
      }
      const why = answer.errorText ?? "";
      if (why === "net::ERR_ABORTED") {
        loading.delete(targetId);
        return answer.isDownload === true ? DOWNLOAD_TEXT : null;
      }
      await until(() => moves > before && ready(), why === "" ? Math.max(0, deadline - Date.now()) : BROWSER_SETTLE_MS);
      if (why === "") return null;
      return why === "net::ERR_BLOCKED_BY_CLIENT" ? BLOCKED_TEXT : why.replace(/^net::/, "");
    },
    canGo: async (action) => (await entry(action)) !== null,
    go: async (action) => {
      const before = moves;
      if (action === "reload") await send("Page.reload");
      else {
        const entryId = await entry(action);
        if (entryId === null) return null;
        await send("Page.navigateToHistoryEntry", { entryId });
      }
      // It moved and stopped; or, stopped by the allowlist, it never moves.
      await sleep(BROWSER_SETTLE_MS / 4);
      await until(() => (moves > before || !loading.has(targetId)) && ready(), BROWSER_LOAD_TIMEOUT_MS);
      return moves > before && dead ? "it did not answer, or its address was not found." : null;
    },
    dead: () => dead,
    settle: async (act) => {
      await act();
      await sleep(BROWSER_SETTLE_MS);
      await until(ready, BROWSER_LOAD_TIMEOUT_MS);
    },
    capture: async () => {
      // The viewport is set to a size within the limit, one pixel to a CSS pixel.
      const shot = (await send("Page.captureScreenshot", { format: "png" })) as { data?: string };
      return typeof shot.data === "string" ? { png: shot.data, width: size.width, height: size.height } : null;
    },
    consoleSince: (after) => ring.since(after),
  };
};
