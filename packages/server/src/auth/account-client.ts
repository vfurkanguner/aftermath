import { ACCOUNT_DESKTOP_CLIENT, ACCOUNT_DIRECTORY_PATH, ACCOUNT_DISCOVERY_PATH } from "@aftermath/contracts";
import type { AccountTokenStore } from "./account-token.js";

/*
 * This Mac's side of the auth Worker (spec 2026-12-11, "Desktop"): the refresh grant, revocation
 * and the account directory's row for this Mac. A public client (`aftermath-desktop`): no secret.
 *
 * The Worker rotates a refresh token on every use and revokes the whole family when one is used
 * twice, so every refresh is serialized here and its new token is stored before the next one runs.
 * An access token (1 h) is kept in memory and reused until a minute before it ends. Tokens, codes
 * and emails never reach a log line: failures are logged by kind only.
 */

/** What the directory keeps of this Mac: its id, name, Noise static (base64url) and `address:port` routes. */
export interface MacRow {
  readonly hostId: string;
  readonly name: string;
  readonly noisePub: string;
  readonly routes: readonly string[];
}

/** A directory row as the Worker lists it (`GET /directory/macs`). */
export interface DirectoryRow {
  readonly hostId: string;
  readonly name: string;
  readonly noisePub: string;
  readonly routes: readonly string[];
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface AccountClient {
  /** The Worker's URL (`AFTERMATH_AUTH_URL`). */
  readonly authUrl: string;
  readonly discoveryUrl: string;
  /**
   * A live access token for the stored refresh token: `undefined` when there is none, or when the
   * Worker refused it (the token is then cleared: this Mac is no longer connected), or the Worker
   * did not answer (the token is kept, tried again later).
   */
  readonly accessToken: () => Promise<string | undefined>;
  /** Writes this Mac's row; false when it was not written (no token, refused, unreachable). */
  readonly putMac: (row: MacRow) => Promise<boolean>;
  /** Deletes this Mac's row (best effort). */
  readonly deleteMac: (hostId: string) => Promise<boolean>;
  /**
   * Cloud 2: an ID token for this Mac's client (`aftermath-desktop`) with at least a minute left, from
   * the refresh grant (one is refreshed when the cached one is about to end); undefined when this Mac
   * is not connected. What a cloud host or own server checks to admit this Mac.
   */
  readonly idToken: () => Promise<string | undefined>;
  /** Cloud 2: the account's directory (Macs, cloud hosts and servers); undefined when it could not be read. */
  readonly listMachines: () => Promise<readonly DirectoryRow[] | undefined>;
  /** Revokes the stored refresh token at the Worker (best effort) and forgets it here. */
  readonly revoke: () => Promise<void>;
  /** A new refresh token came in (a sign-in): any cached access token belongs to the old one. */
  readonly reset: () => void;
}

const FETCH_TIMEOUT_MS = 10_000;

/** A JWT's `exp` in ms (unverified: only to know when to ask for a new one); 0 when unreadable. */
const jwtExpMs = (token: string): number => {
  try {
    const exp = (JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp * 1000 : 0;
  } catch {
    return 0;
  }
};
/** An access token is renewed this long before it ends. */
const ACCESS_MARGIN_MS = 60_000;
const DEFAULT_ACCESS_TTL_S = 3600;
const MS_PER_SECOND = 1000;
const HTTP_UNAUTHORIZED = 401;

interface Discovered {
  readonly token: string;
  readonly revocation: string | undefined;
}

export const makeAccountClient = (opts: {
  readonly authUrl: string;
  readonly tokens: AccountTokenStore;
  readonly log: (line: string) => void;
  readonly fetch?: Fetch | undefined;
  readonly now?: () => number;
}): AccountClient => {
  const doFetch: Fetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? Date.now;
  const discoveryUrl = `${opts.authUrl}${ACCOUNT_DISCOVERY_PATH}`;
  let discovered: Discovered | undefined;
  let access: { token: string; until: number; for: string } | undefined;
  /** The ID token of the last refresh and when it ends (ms). */
  let id: { token: string; until: number } | undefined;
  /** The one refresh in flight (the chain every refresh waits on). */
  let chain: Promise<unknown> = Promise.resolve();

  const call = (url: string, init: RequestInit): Promise<Response | undefined> =>
    doFetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(() => undefined);

  const discover = async (): Promise<Discovered | undefined> => {
    if (discovered !== undefined) return discovered;
    const response = await call(discoveryUrl, { method: "GET", headers: { accept: "application/json" } });
    if (response === undefined || !response.ok) return undefined;
    const doc = (await response.json().catch(() => null)) as { token_endpoint?: unknown; revocation_endpoint?: unknown } | null;
    if (typeof doc?.token_endpoint !== "string") return undefined;
    discovered = { token: doc.token_endpoint, revocation: typeof doc.revocation_endpoint === "string" ? doc.revocation_endpoint : undefined };
    return discovered;
  };

  const form = (fields: Record<string, string>): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ client_id: ACCOUNT_DESKTOP_CLIENT, ...fields }).toString(),
  });

  const refreshNow = async (): Promise<string | undefined> => {
    const refreshToken = opts.tokens.get();
    if (refreshToken === null) return undefined;
    if (access !== undefined && access.for === refreshToken && access.until > now()) return access.token;
    const endpoints = await discover();
    if (endpoints === undefined) {
      opts.log("[account] the auth Worker did not answer (discovery)");
      return undefined;
    }
    const response = await call(endpoints.token, form({ grant_type: "refresh_token", refresh_token: refreshToken }));
    if (response === undefined || response.status >= 500) {
      opts.log("[account] the auth Worker did not answer (refresh)");
      return undefined;
    }
    const body = (await response.json().catch(() => null)) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; id_token?: unknown } | null;
    if (!response.ok || typeof body?.access_token !== "string" || typeof body.refresh_token !== "string") {
      // Revoked, expired or reused: this Mac is no longer connected to the account.
      opts.log(`[account] the auth Worker refused the refresh token (${response.status}); disconnected`);
      if (opts.tokens.get() === refreshToken) opts.tokens.set(null);
      access = undefined;
      return undefined;
    }
    // Stored before anything else can run: the old token is dead from now on.
    opts.tokens.set(body.refresh_token);
    const ttlS = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : DEFAULT_ACCESS_TTL_S;
    access = { token: body.access_token, until: now() + ttlS * MS_PER_SECOND - ACCESS_MARGIN_MS, for: body.refresh_token };
    id = typeof body.id_token === "string" ? { token: body.id_token, until: jwtExpMs(body.id_token) } : undefined;
    return access.token;
  };

  const accessToken = (): Promise<string | undefined> => {
    const next = chain.then(refreshNow, refreshNow);
    chain = next.catch(() => undefined);
    return next.catch(() => undefined);
  };

  const directory = (hostId: string): string => `${opts.authUrl}${ACCOUNT_DIRECTORY_PATH}/${encodeURIComponent(hostId)}`;

  /** One directory call with a live access token; a 401 drops the cached access token and tries once more. */
  const withAccess = async (send: (token: string) => Promise<Response | undefined>): Promise<Response | undefined> => {
    for (let tries = 0; tries < 2; tries++) {
      const token = await accessToken();
      if (token === undefined) return undefined;
      const response = await send(token);
      if (response?.status !== HTTP_UNAUTHORIZED) return response;
      access = undefined;
    }
    return undefined;
  };

  return {
    authUrl: opts.authUrl,
    discoveryUrl,
    accessToken,
    putMac: async (row) => {
      const response = await withAccess((token) =>
        call(directory(row.hostId), {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ name: row.name, noisePub: row.noisePub, routes: row.routes }),
        }),
      );
      if (response?.ok !== true) opts.log(`[account] this Mac's directory row was not written (${response?.status ?? "no answer"})`);
      return response?.ok === true;
    },
    idToken: async () => {
      if (id === undefined || id.until - ACCESS_MARGIN_MS <= now()) access = undefined;
      const token = await accessToken();
      if (token === undefined || id === undefined || id.until - ACCESS_MARGIN_MS <= now()) return undefined;
      return id.token;
    },
    listMachines: async () => {
      const response = await withAccess((token) => call(`${opts.authUrl}${ACCOUNT_DIRECTORY_PATH}`, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" } }));
      if (response?.ok !== true) return undefined;
      const body = (await response.json().catch(() => null)) as { macs?: unknown } | null;
      if (!Array.isArray(body?.macs)) return undefined;
      return body.macs.flatMap((x): DirectoryRow[] => {
        const r = x as Partial<Record<keyof DirectoryRow, unknown>>;
        if (typeof r.hostId !== "string" || typeof r.name !== "string" || typeof r.noisePub !== "string") return [];
        const routes = Array.isArray(r.routes) ? r.routes.filter((v): v is string => typeof v === "string") : [];
        return [{ hostId: r.hostId, name: r.name, noisePub: r.noisePub, routes }];
      });
    },
    deleteMac: async (hostId) => {
      const response = await withAccess((token) => call(directory(hostId), { method: "DELETE", headers: { authorization: `Bearer ${token}` } }));
      return response?.ok === true || response?.status === 404;
    },
    revoke: async () => {
      // After a refresh in flight: the token it stores is the one to revoke.
      await chain;
      const refreshToken = opts.tokens.get();
      access = undefined;
      opts.tokens.set(null);
      if (refreshToken === null) return;
      const endpoints = await discover();
      if (endpoints?.revocation === undefined) return;
      await call(endpoints.revocation, form({ token: refreshToken, token_type_hint: "refresh_token" }));
    },
    reset: () => {
      access = undefined;
      id = undefined;
    },
  };
};
