/*
 * The two public clients (spec: "Public clients only, PKCE S256 required, no client secret") and
 * their exact redirect rules. Any other client or redirect is refused, and nothing is redirected
 * to a URI that failed these rules.
 */

export const DESKTOP_CLIENT = "aftermath-desktop";
export const IOS_CLIENT = "aftermath-ios";
export const IOS_REDIRECT = "aftermath://auth/callback";
/** The browser of someone opening a shared artifact (`share-pages.ts`). It gets a code, never a token: `isClient` leaves it out. */
export const SHARE_CLIENT = "aftermath-share";
export const shareRedirect = (shareUrl: string): string => `${shareUrl}/callback`;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
const REDIRECT_MAX = 512;

/**
 * RFC 8252 loopback: `http://127.0.0.1:<port>/…` or `http://localhost:<port>/…`, any port, any
 * path. The URI must already be in its normal form (no parser tricks: what is checked is what is
 * redirected to), with an explicit port, no credentials and no fragment.
 */
export const isLoopbackRedirect = (raw: string): boolean => {
  if (raw.length > REDIRECT_MAX) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.href === raw &&
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.port !== "" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    !raw.includes("#") &&
    url.pathname.startsWith("/")
  );
};

export const CLIENTS: Readonly<Record<string, { redirectAllowed: (redirectUri: string) => boolean }>> = {
  [DESKTOP_CLIENT]: { redirectAllowed: isLoopbackRedirect },
  [IOS_CLIENT]: { redirectAllowed: (redirectUri) => redirectUri === IOS_REDIRECT },
};

export const isClient = (clientId: string | null | undefined): clientId is string => typeof clientId === "string" && Object.hasOwn(CLIENTS, clientId);

/** `shareUrl`: this deployment's `SHARE_URL`, whose callback is the share client's one redirect. */
export const redirectAllowed = (clientId: string, redirectUri: string | null | undefined, shareUrl?: string): redirectUri is string =>
  typeof redirectUri === "string" &&
  (clientId === SHARE_CLIENT
    ? shareUrl !== undefined && shareUrl.trim() !== "" && redirectUri === shareRedirect(shareUrl.trim())
    : isClient(clientId) && CLIENTS[clientId]!.redirectAllowed(redirectUri));
