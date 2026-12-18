import { INVITE_LINK_TOKEN_RE } from "@aftermath/contracts";
import type { AppLinkEvent } from "./ipc.js";

/*
 * `aftermath://` links: macOS `open-url`, and on Windows and Linux the URL in a launch's argv (the
 * first launch's own, or a second instance's, handed over through the single-instance lock).
 * Anyone can make a page open one, so a link is never an instruction:
 *
 * - `aftermath://signed-in` (the auth Worker's /done page opens it after a sign-in) only brings the
 *   window to the front. It carries nothing.
 * - `aftermath://join/<token>` (UI v3 P8e, the Worker's /join page's "Open in Aftermath") brings the
 *   window to the front and hands the page the token alone, after its shape is checked. The page
 *   shows what joining gives (`PreviewTeamInviteLink`) and joins only when the person says so.
 * - Any other `aftermath://` link (or a join link whose token is not one) is dropped; the page is
 *   told only that one came, to say so. Anything else (another scheme, junk) is ignored outright.
 *
 * A query, a fragment, a user, a password or a port makes any link unsupported. Nothing here logs a
 * URL or a token.
 */

export const FOCUS_LINK = "aftermath://signed-in";
/** The scheme the app answers (Info.plist CFBundleURLTypes, `URL_SCHEMES` in electron-builder.config.mjs). */
export const APP_SCHEME = "aftermath";
/** No real link is longer: the longest token is `l-` + 64 + `.` + 64 characters. */
const LINK_MAX = 256;

/** What a link asks. */
export type AppLinkAction =
  | { readonly kind: "focus" }
  | { readonly kind: "join"; readonly token: string }
  /** An `aftermath://join/…` link whose token is not one. */
  | { readonly kind: "invalid-join" }
  /** Some other `aftermath://` link: nothing is done, the page says so. */
  | { readonly kind: "unsupported" }
  /** Not an `aftermath://` link at all. */
  | { readonly kind: "ignore" };

export const appLinkAction = (raw: string): AppLinkAction => {
  if (typeof raw !== "string" || !/^aftermath:/i.test(raw)) return { kind: "ignore" };
  if (raw.length > LINK_MAX) return { kind: "unsupported" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { kind: "unsupported" };
  }
  if (url.protocol !== "aftermath:") return { kind: "ignore" };
  const bare = url.username === "" && url.password === "" && url.port === "" && url.search === "" && url.hash === "" && !raw.includes("?") && !raw.includes("#");
  if (!bare) return { kind: "unsupported" };
  const host = url.hostname.toLowerCase();
  if (host === "signed-in" && (url.pathname === "" || url.pathname === "/")) return { kind: "focus" };
  if (host === "join") {
    // One path segment, an optional trailing slash: `aftermath://join/<token>`.
    const m = /^\/([^/]+)\/?$/.exec(url.pathname);
    const token = m?.[1];
    return token !== undefined && INVITE_LINK_TOKEN_RE.test(token) ? { kind: "join", token } : { kind: "invalid-join" };
  }
  return { kind: "unsupported" };
};

/** The page's event for an action (none for `focus` and `ignore`). */
export const appLinkEvent = (action: AppLinkAction): AppLinkEvent | null => {
  switch (action.kind) {
    case "join":
      return { kind: "join", token: action.token };
    case "invalid-join":
      return { kind: "invalid-join" };
    case "unsupported":
      return { kind: "unsupported" };
    default:
      return null;
  }
};

/** The `aftermath:` link in a launch's argv (Windows, Linux), or null. */
export const linkInArgv = (argv: readonly string[]): string | null => argv.find((a) => typeof a === "string" && /^aftermath:/i.test(a)) ?? null;

/**
 * The page's mailbox for links: the newest one waits until the page takes it (a cold launch's link
 * arrives before the window, or before the page listens). A newer link replaces an older one.
 */
export class AppLinkInbox {
  private pending: AppLinkEvent | null = null;
  put(event: AppLinkEvent): void {
    this.pending = event;
  }
  take(): AppLinkEvent | null {
    const event = this.pending;
    this.pending = null;
    return event;
  }
}

/** Electron's `app`, as far as links go. */
export interface LinkSource {
  on(event: "open-url", listener: (event: { preventDefault(): void }, url: string) => void): unknown;
}

export interface AppLinkHandlers {
  /** Bring the window to the front (or open it). */
  readonly focus: () => void;
  /** Hand the page an event (after `focus`). */
  readonly deliver: (event: AppLinkEvent) => void;
}

/** Acts on one link: focus for every `aftermath://` link, then the page's event if it has one. */
export const handleAppLink = (raw: string, handlers: AppLinkHandlers): void => {
  const action = appLinkAction(raw);
  if (action.kind === "ignore") return;
  // Never the URL or the token: only what kind of link it was.
  console.error(`[desktop] app link: ${action.kind}`);
  handlers.focus();
  const event = appLinkEvent(action);
  if (event !== null) handlers.deliver(event);
};

/** Listens for macOS `open-url` links (installed before `ready`, so a cold launch's link is caught). */
export const installAppLinks = (source: LinkSource, handlers: AppLinkHandlers): void => {
  source.on("open-url", (event, url) => {
    event.preventDefault();
    handleAppLink(url, handlers);
  });
};
