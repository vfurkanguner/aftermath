import { Option, Schema } from "effect";
import {
  ArtifactSharing,
  ACCOUNT_CLOUD_BOARDS_PATH,
  ACCOUNT_CLOUD_HOSTS_PATH,
  ACCOUNT_CLOUD_LIMITS_PATH,
  ACCOUNT_CLOUD_BILLING_PATH,
  ACCOUNT_CLOUD_USAGE_PATH,
  type CloudSize,
  ACCOUNT_DESKTOP_CLIENT,
  ACCOUNT_DIRECTORY_PATH,
  ACCOUNT_DISCOVERY_PATH,
  ACCOUNT_HOST_TOKEN_PATH,
  ACCOUNT_RELAY_TICKET_PATH,
  ACCOUNT_PUSH_SEND_PATH,
  ACCOUNT_SHARES_PATH,
  CLOUD_HOST_STATES,
  type CloudHostState,
  type CloudLimitReached,
  type SharedBoard,
} from "@aftermath/contracts";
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
  /**
   * AFT-546: the accounts (besides this Mac's own) its relay room admits: its paired devices' and
   * guests' verified accounts. Absent: only the owner's devices.
   */
  readonly relayAccess?: readonly string[];
}

/** A directory row as the Worker lists it (`GET /directory/macs`). */
export interface DirectoryRow {
  readonly hostId: string;
  readonly name: string;
  readonly noisePub: string;
  readonly routes: readonly string[];
}

/** Cloud 3: a cloud host as its control plane lists it (`GET /cloud/hosts`). */
export interface CloudHostRow {
  readonly hostId: string;
  readonly name: string;
  readonly state: CloudHostState;
  readonly detail: string | null;
  readonly limitsReached: readonly CloudLimitReached[];
  /** Asleep, and its package has no hours left or ended. */
  readonly held?: "hours" | "package";
  /** Cloud 4d: the team that owns it (null: a personal host, or an older control plane). */
  readonly teamId?: string | null;
}

/** One board of the Worker's `GET /cloud/boards` answer (its team is the organization), or none. */
export const sharedBoardOf = (x: unknown, remote: string): SharedBoard[] => {
  const r = x as Record<string, unknown> | null;
  if (r === null || typeof r !== "object") return [];
  if (typeof r.boardId !== "string" || typeof r.teamId !== "string" || typeof r.teamName !== "string" || typeof r.name !== "string") return [];
  const members = Array.isArray(r.members) ? r.members.filter((m): m is string => typeof m === "string" && m !== "") : [];
  const people = typeof r.people === "number" && Number.isInteger(r.people) && r.people >= 0 ? r.people : members.length;
  return [{ boardId: r.boardId, orgId: r.teamId, orgName: r.teamName, boardName: r.name, remote, people, members }];
};

const PERIODS = ["daily", "weekly", "monthly"] as const;

/**
 * The Worker routes `teamsRequest` may call: teams, their members and invites, the account's invites,
 * sharing a board, and (P8c) a team's logo and invite link, and using an invite link.
 */
const TEAMS_PATH =
  /^\/cloud\/(boards|teams(\/[A-Za-z0-9_-]+(\/(logo|invite-link)|\/(members|invites)(\/[A-Za-z0-9_-]+(\/resend)?)?)?)?|invites\/[A-Za-z0-9_-]+\/(accept|decline)|invites\/link\/l-[A-Za-z0-9_-]{8,64}\.[A-Za-z0-9_-]{16,64}(\/accept)?)$/;

const teamOf = (owner: unknown): string | null => {
  const o = owner as Record<string, unknown> | null;
  return o !== null && typeof o === "object" && o.kind === "team" && typeof o.id === "string" ? o.id : null;
};

/** One host of the control plane's answer, or undefined when it is not one. */
export const cloudHostOf = (x: unknown): CloudHostRow | undefined => {
  const r = x as Record<string, unknown> | null;
  if (r === null || typeof r !== "object" || typeof r.hostId !== "string") return undefined;
  if (!(CLOUD_HOST_STATES as readonly unknown[]).includes(r.state)) return undefined;
  const limits = Array.isArray(r.limitsReached) ? r.limitsReached : [];
  return {
    hostId: r.hostId,
    name: typeof r.name === "string" ? r.name : r.hostId,
    teamId: teamOf(r.owner),
    state: r.state as CloudHostState,
    detail: typeof r.stateDetail === "string" ? r.stateDetail : null,
    ...(r.held === "hours" || r.held === "package" ? { held: r.held } : {}),
    limitsReached: limits.flatMap((l): CloudLimitReached[] => {
      const v = l as Record<string, unknown> | null;
      if (v === null || typeof v !== "object" || !(PERIODS as readonly unknown[]).includes(v.period)) return [];
      if (typeof v.limitUsd !== "number" || typeof v.spentUsd !== "number" || typeof v.resetsAt !== "number") return [];
      return [{ accountId: typeof v.accountId === "string" ? v.accountId : null, period: v.period as CloudLimitReached["period"], limitUsd: v.limitUsd, spentUsd: v.spentUsd, resetsAt: v.resetsAt }];
    }),
  };
};

/** What came of a push the auth Worker was handed: Apple's status, or the Worker's own refusal. */
export interface PushAnswer {
  readonly status: number;
  readonly reason?: string | undefined;
  readonly relayRefused?: boolean | undefined;
}

/** Reads `/push/send`'s answer. */
export const pushAnswer = async (response: Response): Promise<PushAnswer> => {
  // The Worker's own refusal (not this account's device, rate limited, no APNs key): Apple never saw it.
  if (!response.ok) return { status: response.status, relayRefused: true };
  const body = (await response.json().catch(() => null)) as { status?: unknown; reason?: unknown } | null;
  if (typeof body?.status !== "number") return { status: 0 };
  return { status: body.status, ...(typeof body.reason === "string" ? { reason: body.reason } : {}) };
};

/** What `/push/send` takes: the sending host, the phone's APNs token, the APNs headers it may set and the body. */
export interface PushSend {
  readonly hostId: string;
  readonly token: string;
  /** A Live Activity's token: the push goes there; `token` says whose phone it is. */
  readonly live?: string | undefined;
  readonly priority: 5 | 10;
  readonly collapseId?: string | undefined;
  /** The APNs JSON body (a placeholder alert and the envelope sealed to the phone). */
  readonly payload: string;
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
  /** Deletes one of the account's own rows; true when it is gone (it may not have been there). */
  readonly deleteMac: (hostId: string) => Promise<boolean>;
  /**
   * Cloud 2: a host admission token (`/host-token`) for `hostId` and `nonce` (the SHA-256 of this
   * Mac's Noise static for that host); undefined when this Mac is not connected or the Worker refused.
   */
  readonly hostToken: (hostId: string, nonce: string) => Promise<string | undefined>;
  /** AFT-546: a relay ticket for `hostId`'s room (`/relay/ticket`) and the relay origin; undefined when refused or unreachable. */
  readonly relayTicket: (hostId: string, role: "host" | "client") => Promise<{ readonly ticket: string; readonly url: string } | undefined>;
  /** Cloud 2: the account's directory (Macs, cloud hosts and servers); undefined when it could not be read. */
  readonly listMachines: () => Promise<readonly DirectoryRow[] | undefined>;
  /**
   * Cloud 3: the account's cloud hosts and their lifecycle; undefined when it could not be read.
   * Reads the control plane only: it never reaches (or wakes) a host.
   */
  readonly listCloudHosts: () => Promise<readonly CloudHostRow[] | undefined>;
  /**
   * Shared boards (UI v2, Goal 5): the boards the account's organizations share for `remote` (a
   * `remoteKey`); undefined when they could not be read (not signed in, refused, unreachable).
   */
  readonly sharedBoards: (remote: string) => Promise<readonly SharedBoard[] | undefined>;
  /** Cloud 3: asks the control plane to wake a host (a person opened it); its new state, or undefined. */
  readonly wakeCloudHost: (hostId: string) => Promise<CloudHostRow | "no-hours" | "no-package" | undefined>;
  /**
   * Cloud 3: creates a cloud host on the control plane, or says why not (`status` 0: no answer or
   * not signed in; `message`: the control plane's words).
   */
  readonly createCloudHost: (name: string, size?: CloudSize) => Promise<{ readonly ok: true; readonly host: CloudHostRow } | { readonly ok: false; readonly status: number; readonly message: string }>;
  /** Asks the control plane to put a running cloud host to sleep (it does so after its answer). */
  readonly sleepCloudHost: (hostId: string) => Promise<{ readonly ok: true } | { readonly ok: false; readonly status: number; readonly message: string }>;
  /** Cloud 3: removes a cloud host (and its disk) on the control plane. */
  readonly removeCloudHost: (hostId: string) => Promise<{ readonly ok: true } | { readonly ok: false; readonly status: number; readonly message: string }>;
  /** Cloud 3: this account's usage this month (the Worker's answer, decoded by the caller). */
  readonly cloudUsage: () => Promise<unknown>;
  /** The cloud packages and what is sold (the Worker's answer, decoded by the caller). */
  readonly cloudBilling: (teamId?: string) => Promise<unknown>;
  /** Buys or changes a package (`/cloud/billing/<path>`): the Worker's answer, or why not. */
  readonly cloudBillingRequest: (
    method: "POST" | "PUT",
    path: "buy" | "hours" | "change" | "cancel" | "card" | "auto",
    body: Record<string, unknown>,
  ) => Promise<{ readonly ok: true; readonly body: Record<string, unknown> } | { readonly ok: false; readonly status: number; readonly message: string }>;
  /**
   * Cloud 4d: the team's policy as the Worker signed it (`GET /cloud/teams/<id>/policy`): the token
   * (checked by the caller), null when the team set none, undefined when it could not be read.
   */
  readonly teamPolicyToken: (teamId: string) => Promise<string | null | undefined>;
  /**
   * Settings › Organization: one call to the Worker's teams routes (`/cloud/teams…`,
   * `/cloud/invites…` only) as the signed-in account. Undefined when not signed in or unreachable;
   * otherwise the status and the JSON body (null when none).
   */
  readonly teamsRequest: (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) => Promise<{ readonly status: number; readonly body: unknown } | undefined>;
  /** Cloud 3: sets or removes one of this account's spend limits. */
  readonly setCloudLimit: (period: "daily" | "weekly" | "monthly", usd: number | null) => Promise<{ readonly ok: true } | { readonly ok: false; readonly status: number; readonly message: string }>;
  /**
   * Push through the Worker (AFT-552): one APNs request for a phone's token, signed by the Worker.
   * Apple's status and reason, or the Worker's own refusal (403 not this account's device, 429, 503);
   * undefined when not signed in or the Worker did not answer. Never logs the token or payload.
   */
  readonly pushSend: (push: PushSend) => Promise<PushAnswer | undefined>;
  /**
   * Artifacts shared by link: makes a share (`POST`, no id), replaces its files, or ends it. The
   * Worker's status (0: no answer; 401: not signed in), and the share after one is stored. `GET` and
   * `PATCH` read and change who a link opens for (`sharing`).
   */
  readonly shareRequest: (
    method: "POST" | "PUT" | "DELETE" | "GET" | "PATCH",
    id: string | null,
    body?: Uint8Array,
  ) => Promise<{ readonly status: number; readonly share?: { readonly id: string; readonly url: string }; readonly sharing?: ArtifactSharing }>;
  /** What starts work from outside (`/hooks…`): the Worker's status (0: no answer; 401: not signed in) and its answer. */
  readonly hookRequest: (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown) => Promise<{ readonly status: number; readonly body: Readonly<Record<string, unknown>> }>;
  /** The bots this Mac leaves for the cloud (`/cloud/cover…`), answered as `hookRequest`. */
  readonly coverRequest: (method: "PUT" | "DELETE", path: string, body?: unknown) => Promise<{ readonly status: number; readonly body: Readonly<Record<string, unknown>> }>;
  /** Revokes the stored refresh token at the Worker (best effort) and forgets it here. */
  readonly revoke: () => Promise<void>;
  /** A new refresh token came in (a sign-in): any cached access token belongs to the old one. */
  readonly reset: () => void;
}

const FETCH_TIMEOUT_MS = 10_000;
const readSharing = Schema.decodeUnknownOption(ArtifactSharing);
/** A share carries up to 32 MB. */
const UPLOAD_TIMEOUT_MS = 3 * 60_000;

/** The bots' bundle is up to 1 MB, what they did up to 6 MB. */
const COVER_TIMEOUT_MS = 30_000;

/** An access token is renewed this long before it ends. */
const ACCESS_MARGIN_MS = 60_000;
const DEFAULT_ACCESS_TTL_S = 3600;
const MS_PER_SECOND = 1000;
const HTTP_UNAUTHORIZED = 401;
const HTTP_PAYMENT_REQUIRED = 402;

const HTTP_BAD_REQUEST = 400;

/**
 * Only the token endpoint's OAuth refusal (RFC 6749 §5.2) ends the connection: anything else (a
 * 429, a 408, a proxy's or captive portal's page) leaves the refresh token stored for a retry.
 */
export const refusedToken = (status: number, error: unknown): boolean =>
  (status === HTTP_BAD_REQUEST || status === HTTP_UNAUTHORIZED) && (error === "invalid_grant" || error === "invalid_client");

interface Discovered {
  readonly token: string;
  readonly revocation: string | undefined;
}

type ShareRequest = AccountClient["shareRequest"];
type ShareMethod = Parameters<ShareRequest>[0];
const sendShare = (doFetch: Fetch, authUrl: string, token: string, method: ShareMethod, id: string | null, body?: Uint8Array): Promise<Response | undefined> =>
  doFetch(`${authUrl}${ACCOUNT_SHARES_PATH}${id === null ? "" : `/${encodeURIComponent(id)}`}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/octet-stream" }) },
    ...(body === undefined ? {} : { body: body as RequestInit["body"] }),
    signal: AbortSignal.timeout(method === "GET" ? FETCH_TIMEOUT_MS : UPLOAD_TIMEOUT_MS),
  }).catch(() => undefined);
const readShare = async (method: ShareMethod, response: Response): ReturnType<ShareRequest> => {
  if (method === "GET" || method === "PATCH") {
    const sharing = response.ok ? readSharing(await response.json().catch(() => null)) : Option.none();
    return Option.isSome(sharing) ? { status: response.status, sharing: sharing.value } : { status: response.ok ? 0 : response.status };
  }
  const answer = (await response.json().catch(() => null)) as { id?: unknown; url?: unknown } | null;
  const made = response.ok && typeof answer?.id === "string" && typeof answer.url === "string" && /^https?:\/\//.test(answer.url);
  return made ? { status: response.status, share: { id: answer.id as string, url: answer.url as string } } : { status: response.status };
};

/** A cloud host shares in its owner's name, with its own token (`shareRequest` of a host no account is signed in on). */
export const hostShareRequest =
  (authUrl: string, token: string, doFetch: Fetch = (input, init) => fetch(input, init)): ShareRequest =>
  async (method, id, body) => {
    const response = await sendShare(doFetch, authUrl, token, method, id, body);
    return response === undefined ? { status: 0 } : readShare(method, response);
  };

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
    const body = (await response.json().catch(() => null)) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; error?: unknown } | null;
    if (!response.ok || typeof body?.access_token !== "string" || typeof body.refresh_token !== "string") {
      if (!refusedToken(response.status, body?.error)) {
        // A rate limit, a proxy or captive portal, a garbled answer: the token may still be good.
        opts.log(`[account] the auth Worker did not answer the refresh properly (${response.status}); trying again later`);
        return undefined;
      }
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

  /** One request with its status and its JSON answer (0: no answer; 401: not signed in). */
  const plainRequest = async (method: string, path: string, body: unknown, timeoutMs: number) => {
    const response = await withAccess((token) =>
      doFetch(`${opts.authUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => undefined),
    );
    if (response === undefined) return { status: opts.tokens.get() === null ? HTTP_UNAUTHORIZED : 0, body: {} };
    const answer = (await response.json().catch(() => null)) as Readonly<Record<string, unknown>> | null;
    return { status: response.ok && answer === null ? 0 : response.status, body: answer ?? {} };
  };

  /** One request about a cloud host: that it was accepted, or why not. */
  const cloudHostCall = async (method: "POST" | "DELETE", hostId: string, verb = "") => {
    const response = await withAccess((token) =>
      call(`${opts.authUrl}${ACCOUNT_CLOUD_HOSTS_PATH}/${encodeURIComponent(hostId)}${verb}`, { method, headers: { authorization: `Bearer ${token}`, accept: "application/json" } }),
    );
    if (response?.ok === true) return { ok: true as const };
    const body = (await response?.json().catch(() => null)) as { host?: { stateDetail?: unknown }; error_description?: unknown } | null;
    const message = typeof body?.error_description === "string" ? body.error_description : typeof body?.host?.stateDetail === "string" ? body.host.stateDetail : "";
    return { ok: false as const, status: response?.status ?? 0, message };
  };

  return {
    shareRequest: async (method, id, body) => {
      const response = await withAccess((token) => sendShare(doFetch, opts.authUrl, token, method, id, body));
      // The refresh token was refused meanwhile: no longer signed in. Else the Worker did not answer.
      if (response === undefined) return { status: opts.tokens.get() === null ? HTTP_UNAUTHORIZED : 0 };
      return readShare(method, response);
    },
    hookRequest: (method, path, body) => plainRequest(method, `/hooks${path}`, body, FETCH_TIMEOUT_MS),
    coverRequest: (method, path, body) => plainRequest(method, `/cloud/cover${path}`, body, COVER_TIMEOUT_MS),
    authUrl: opts.authUrl,
    discoveryUrl,
    accessToken,
    putMac: async (row) => {
      const response = await withAccess((token) =>
        call(directory(row.hostId), {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ name: row.name, noisePub: row.noisePub, routes: row.routes, ...(row.relayAccess === undefined ? {} : { relayAccess: row.relayAccess }) }),
        }),
      );
      if (response?.ok !== true) opts.log(`[account] this Mac's directory row was not written (${response?.status ?? "no answer"})`);
      return response?.ok === true;
    },
    hostToken: async (hostId, nonce) => {
      const response = await withAccess((token) =>
        call(`${opts.authUrl}${ACCOUNT_HOST_TOKEN_PATH}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ hostId, nonce }),
        }),
      );
      if (response?.ok !== true) return undefined;
      const body = (await response.json().catch(() => null)) as { token?: unknown } | null;
      return typeof body?.token === "string" ? body.token : undefined;
    },
    relayTicket: async (hostId, role) => {
      const response = await withAccess((token) =>
        call(`${opts.authUrl}${ACCOUNT_RELAY_TICKET_PATH}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ hostId, role }),
        }),
      );
      if (response?.ok !== true) return undefined;
      const body = (await response.json().catch(() => null)) as { ticket?: unknown; url?: unknown } | null;
      if (typeof body?.ticket !== "string" || typeof body.url !== "string" || !/^https?:\/\//.test(body.url)) return undefined;
      return { ticket: body.ticket, url: body.url };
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
    listCloudHosts: async () => {
      const response = await withAccess((token) => call(`${opts.authUrl}${ACCOUNT_CLOUD_HOSTS_PATH}`, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" } }));
      if (response?.ok !== true) return undefined;
      const body = (await response.json().catch(() => null)) as { hosts?: unknown } | null;
      if (!Array.isArray(body?.hosts)) return undefined;
      return body.hosts.flatMap((h) => cloudHostOf(h) ?? []);
    },
    sharedBoards: async (remote) => {
      const url = `${opts.authUrl}${ACCOUNT_CLOUD_BOARDS_PATH}?remote=${encodeURIComponent(remote)}`;
      const response = await withAccess((token) => call(url, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" } }));
      if (response?.ok !== true) return undefined;
      const body = (await response.json().catch(() => null)) as { boards?: unknown } | null;
      if (!Array.isArray(body?.boards)) return undefined;
      return body.boards.flatMap((b) => sharedBoardOf(b, remote));
    },
    wakeCloudHost: async (hostId) => {
      const response = await withAccess((token) =>
        call(`${opts.authUrl}${ACCOUNT_CLOUD_HOSTS_PATH}/${encodeURIComponent(hostId)}/wake`, { method: "POST", headers: { authorization: `Bearer ${token}`, accept: "application/json" } }),
      );
      if (response?.ok !== true) {
        opts.log(`[account] a cloud host was not woken (${response?.status ?? "no answer"})`);
        if (response?.status !== HTTP_PAYMENT_REQUIRED) return undefined;
        const why = (await response.json().catch(() => null)) as { error?: unknown } | null;
        return why?.error === "package_needed" ? "no-package" : "no-hours";
      }
      const body = (await response.json().catch(() => null)) as { host?: unknown } | null;
      return cloudHostOf(body?.host);
    },
    createCloudHost: async (name, size) => {
      const response = await withAccess((token) =>
        call(`${opts.authUrl}${ACCOUNT_CLOUD_HOSTS_PATH}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ name, ...(size === undefined ? {} : { size }) }),
        }),
      );
      const body = (await response?.json().catch(() => null)) as { host?: unknown; error_description?: unknown } | null;
      const host = response?.ok === true ? cloudHostOf(body?.host) : undefined;
      if (host !== undefined) return { ok: true as const, host };
      return { ok: false as const, status: response?.status ?? 0, message: typeof body?.error_description === "string" ? body.error_description : "" };
    },
    sleepCloudHost: (hostId) => cloudHostCall("POST", hostId, "/sleep"),
    removeCloudHost: (hostId) => cloudHostCall("DELETE", hostId),
    teamsRequest: async (method, path, body) => {
      if (!TEAMS_PATH.test(path)) return undefined;
      // 2026-12-23: "Aftermath's server could not be reached" (Create an organization) said nothing
      // of why: the request's own failure, a token never got, or two 401s are now logged.
      let failure = "no access token";
      const response = await withAccess((token) =>
        doFetch(`${opts.authUrl}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        }).then(
          (r) => {
            failure = r.status === HTTP_UNAUTHORIZED ? "refused the access token twice (401)" : failure;
            return r;
          },
          (e: unknown) => {
            failure = `the request failed: ${e instanceof Error ? e.message : String(e)}`;
            return undefined;
          },
        ),
      );
      if (response === undefined) {
        opts.log(`[account] ${method} ${path}: no answer from the auth Worker (${failure})`);
        return undefined;
      }
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    teamPolicyToken: async (teamId) => {
      const response = await withAccess((token) =>
        call(`${opts.authUrl}/cloud/teams/${encodeURIComponent(teamId)}/policy`, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" } }),
      );
      if (response?.ok !== true) return undefined;
      const body = (await response.json().catch(() => null)) as { token?: unknown } | null;
      return typeof body?.token === "string" ? body.token : body?.token === null ? null : undefined;
    },
    cloudUsage: async () => {
      const response = await withAccess((token) => call(`${opts.authUrl}${ACCOUNT_CLOUD_USAGE_PATH}`, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" } }));
      return response?.ok === true ? await response.json().catch(() => undefined) : undefined;
    },
    cloudBilling: async (teamId) => {
      const response = await withAccess((token) => call(`${opts.authUrl}${ACCOUNT_CLOUD_BILLING_PATH}${teamId === undefined ? "" : `?teamId=${encodeURIComponent(teamId)}`}`, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" } }));
      return response?.ok === true ? await response.json().catch(() => undefined) : undefined;
    },
    cloudBillingRequest: async (method, path, body) => {
      const response = await withAccess((token) =>
        call(`${opts.authUrl}${ACCOUNT_CLOUD_BILLING_PATH}/${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(body),
        }),
      );
      const answer = (await response?.json().catch(() => null)) as Record<string, unknown> | null;
      if (response?.ok === true && answer !== null) return { ok: true as const, body: answer };
      return { ok: false as const, status: response?.status ?? 0, message: typeof answer?.error_description === "string" ? answer.error_description : "" };
    },
    setCloudLimit: async (period, usd) => {
      const response = await withAccess((token) =>
        call(`${opts.authUrl}${ACCOUNT_CLOUD_LIMITS_PATH}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ period, usd }),
        }),
      );
      if (response?.ok === true) return { ok: true as const };
      const body = (await response?.json().catch(() => null)) as { error_description?: unknown } | null;
      return { ok: false as const, status: response?.status ?? 0, message: typeof body?.error_description === "string" ? body.error_description : "" };
    },
    pushSend: async (push) => {
      const response = await withAccess((token) =>
        call(`${opts.authUrl}${ACCOUNT_PUSH_SEND_PATH}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(push),
        }),
      );
      if (response === undefined) return undefined;
      return pushAnswer(response);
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
    },
  };
};
