import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  DEVICE_PATH,
  FILES_PATH,
  REMOTE_HOST_ID_PATTERN,
  REMOTE_PROXY_PREFIX,
  REMOTE_WINDOW_RPC_PATH,
  REMOTE_WINDOW_TOKEN_BYTES,
  REMOTE_WINDOW_TOKEN_PATH,
  RPC_PATH,
  TEST_REPORT_PATH,
  TOKEN_QUERY_PARAM,
} from "@aftermath/contracts";
import { Context } from "effect";

/*
 * A host's window holds a token of its own (remote access, fix round 1, I4). Script in that window
 * (a compromised renderer, an XSS from host-supplied content) can then reach only that host's proxy
 * and the window's own link state and layout, never this Mac's `/rpc` (terminals, Settings,
 * pairing, accounts) or another paired host. Main mints one per window with the full token and
 * releases it when the window closes. Tokens live in memory: a restart ends them all (the window
 * reloads its config from main).
 *
 * The gate runs in the loopback token guard for every `/remote/…` request, before any link work
 * (fix round 1, I2): the `Host` must be loopback (no DNS rebinding), a present `Origin` must be the
 * app's own (`file://` is sent as `null` or `file://`; the dev renderer's origin), and the token must
 * be the full one or the window token of that very host for a window route.
 */

const B64URL = "base64url";
/** Loopback host names a request to this server may name (DNS rebinding sends another name). */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The `Origin` values a `file://` app page sends. */
const FILE_ORIGINS = new Set(["null", "file://"]);
/** The routes a window token may use, under its own host. */
const WINDOW_ROUTES = new Set<string>([RPC_PATH, FILES_PATH, DEVICE_PATH, TEST_REPORT_PATH, REMOTE_WINDOW_RPC_PATH]);

const rawPathname = (url: string): string => {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
};

/** `/remote/<hostId>/<route>` → its parts; undefined for anything else. */
export const parseProxyPath = (url: string): { readonly hostId: string; readonly route: string } | undefined => {
  const path = rawPathname(url);
  if (!path.startsWith(`${REMOTE_PROXY_PREFIX}/`)) return undefined;
  const rest = path.slice(REMOTE_PROXY_PREFIX.length + 1);
  const slash = rest.indexOf("/");
  if (slash <= 0) return undefined;
  const hostId = rest.slice(0, slash);
  if (!REMOTE_HOST_ID_PATTERN.test(hostId)) return undefined;
  return { hostId, route: rest.slice(slash) };
};

/** The host a window's local RPCs are for: the path's, provided to the window RPC server's handlers. */
export class WindowHost extends Context.Service<WindowHost, { readonly hostId: string }>()("aftermath/WindowHost") {}

export interface WindowTokensShape {
  readonly mint: (hostId: string) => string;
  readonly release: (token: string) => void;
  /** The host a window token is for; undefined for anything else. */
  readonly hostOf: (token: string) => string | undefined;
  /**
   * Runs `end` when `token` is released (its window closed: Task 8), so whatever the window had
   * relayed (a ranged video, a socket) ends with it. Returns the unregister.
   */
  readonly onRelease: (token: string, end: () => void) => () => void;
}
export class WindowTokens extends Context.Service<WindowTokens, WindowTokensShape>()("aftermath/WindowTokens") {}

export const makeWindowTokens = (): WindowTokensShape => {
  const tokens = new Map<string, string>();
  const ends = new Map<string, Set<() => void>>();
  return {
    mint: (hostId) => {
      const token = randomBytes(REMOTE_WINDOW_TOKEN_BYTES).toString(B64URL);
      tokens.set(token, hostId);
      return token;
    },
    release: (token) => {
      tokens.delete(token);
      const list = ends.get(token);
      ends.delete(token);
      for (const end of list ?? []) end();
    },
    hostOf: (token) => tokens.get(token),
    onRelease: (token, end) => {
      if (!tokens.has(token)) return () => undefined;
      const list = ends.get(token) ?? new Set<() => void>();
      list.add(end);
      ends.set(token, list);
      return () => {
        list.delete(end);
      };
    },
  };
};

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** `/remote/…`: decided by the gate, never by the plain token check. */
export const isRemotePath = (path: string): boolean => path === REMOTE_PROXY_PREFIX || path.startsWith(`${REMOTE_PROXY_PREFIX}/`);

const hostnameOf = (host: string | undefined): string | undefined => {
  if (host === undefined) return undefined;
  if (host.startsWith("[")) return host.slice(0, host.indexOf("]") + 1);
  const colon = host.lastIndexOf(":");
  return colon === -1 ? host : host.slice(0, colon);
};

const originOf = (raw: string | undefined): string | undefined => {
  if (raw === undefined || raw === "") return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
};

/**
 * Whether a `/remote/…` request may go on: loopback `Host`, the app's own `Origin` (or none), and a
 * token that covers the route (the full token: every route; a window token: its host's window routes;
 * the window-token route takes the full token only).
 */
export const makeRemoteGate = (o: { readonly fullToken: string; readonly tokens: WindowTokensShape; readonly rendererUrl: string | undefined }) => {
  const appOrigin = originOf(o.rendererUrl);
  return (request: { readonly url: string; readonly headers: Readonly<Record<string, string | undefined>> }): boolean => {
    const host = hostnameOf(request.headers["host"]);
    if (host === undefined || !LOOPBACK_HOSTS.has(host)) return false;
    const origin = request.headers["origin"];
    if (origin !== undefined && !FILE_ORIGINS.has(origin) && (appOrigin === undefined || origin !== appOrigin)) return false;
    const parsed = parseProxyPath(request.url);
    if (parsed === undefined) return false;
    const given = new URL(request.url, "http://localhost").searchParams.get(TOKEN_QUERY_PARAM);
    if (given === null) return false;
    if (same(given, o.fullToken)) return true;
    if (parsed.route === REMOTE_WINDOW_TOKEN_PATH) return false;
    return o.tokens.hostOf(given) === parsed.hostId && WINDOW_ROUTES.has(parsed.route);
  };
};
