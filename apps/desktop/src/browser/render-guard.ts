import type { Session } from "electron";

/*
 * HTML renders' network guard (spec 2026-12-07 §2): a render runs in a subframe of the app's own
 * window, on an opaque origin, with a CSP that allows https. CSP cannot say "but not the private
 * network", so the main cancels any request a subframe makes to loopback, a private or link-local
 * address or a `.local`/`.localhost` name, except the render's own files on the app's server.
 * Requests of the app's own page (the main frame) are never touched.
 */

const FRAME_PREFIX = "/frame/";

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Whether `hostname` (as `URL.hostname` gives it) names this Mac or the private network. */
export const isPrivateHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "" || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  const v4 = IPV4.exec(host);
  if (v4 !== null) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT (Tailscale)
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return true;
    const mapped = /^::ffff:(.+)$/.exec(host);
    if (mapped?.[1] !== undefined) return mapped[1].includes(".") ? isPrivateHost(mapped[1]) : true;
  }
  return false;
};

/** The cap of a `/frame/<cap>/…` URL on the app's server, else `null`. */
const frameCap = (url: URL, serverPort: number): string | null => {
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port !== String(serverPort)) return null;
  if (!url.pathname.startsWith(FRAME_PREFIX)) return null;
  const cap = url.pathname.slice(FRAME_PREFIX.length).split("/")[0];
  return cap === undefined || cap === "" ? null : cap;
};

export interface GuardedRequest {
  readonly url: string;
  readonly resourceType: string;
  /** Whether the request comes from a subframe (`false`: the app's own page). */
  readonly fromSubframe: boolean;
  /**
   * The request names no frame at all (a worker's, or a frame already gone): it cannot be told
   * apart from a render's, so it may reach the private network only at the app's own origins.
   */
  readonly frameless?: boolean;
  /** The requesting frame's URL, when known. */
  readonly frameUrl: string | undefined;
}

/**
 * Whether a request may go out (`serverPort`: the app's server; `appOrigins`: the origins the app's
 * own page loads from, the dev renderer's included).
 */
export const renderRequestAllowed = (request: GuardedRequest, serverPort: number, appOrigins: ReadonlyArray<string> = []): boolean => {
  if (request.frameless === true) {
    try {
      const url = new URL(request.url);
      if (url.origin === `http://127.0.0.1:${serverPort}` || url.origin === `ws://127.0.0.1:${serverPort}`) return true;
      if (appOrigins.includes(url.origin)) return true;
      return !isPrivateHost(url.hostname);
    } catch {
      return false;
    }
  }
  if (!request.fromSubframe) return true;
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (url.protocol === "data:" || url.protocol === "blob:" || url.protocol === "about:") return true;
  const cap = frameCap(url, serverPort);
  if (cap !== null) {
    // A render's document itself, or one of its own files.
    if (request.resourceType === "subFrame") return true;
    try {
      return request.frameUrl !== undefined && frameCap(new URL(request.frameUrl), serverPort) === cap;
    } catch {
      return false;
    }
  }
  return !isPrivateHost(url.hostname);
};

/** Installs the guard on the app window's session (its only `onBeforeRequest` listener). */
export const installRenderGuard = (ses: Session, serverPort: () => number | undefined, appOrigins: ReadonlyArray<string> = []): void => {
  ses.webRequest.onBeforeRequest((details, callback) => {
    const port = serverPort();
    const frame = details.frame ?? null;
    let fromSubframe = false;
    let frameUrl: string | undefined;
    let frameless = frame === null;
    try {
      fromSubframe = frame !== null && frame.parent !== null;
      frameUrl = frame?.url;
    } catch {
      // A frame already gone: judged like a frame-less request.
      frameless = true;
    }
    // A subframe document request names its new frame's parent as unknown in some builds.
    if (details.resourceType === "subFrame") {
      fromSubframe = true;
      frameless = false;
    }
    // A file:// app page's own resources never leave the disk.
    if (details.url.startsWith("file:")) frameless = false;
    const allowed =
      port === undefined
        ? !fromSubframe && !frameless
        : renderRequestAllowed({ url: details.url, resourceType: details.resourceType, fromSubframe, frameUrl, frameless }, port, appOrigins);
    callback({ cancel: !allowed });
  });
};
