import { generateKeyPairSync, randomBytes, sign as signBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import Provider from "oidc-provider";
import { DONE_PATH, donePageFor } from "../../infra/auth-worker/src/done";
import { contentFree, liveContentFree } from "../../infra/auth-worker/src/push-payload";
import { type FakeTeams, startFakeTeams } from "./fake-teams";

/*
 * The fake auth Worker (spec 2026-12-11; it stood in for Google before): an `oidc-provider` issuer
 * on loopback that every sign-in test points the app at (`AFTERMATH_AUTH_URL` = `authUrl`), the way
 * the real Worker (`infra/auth-worker`) answers the app: OIDC discovery, JWKS, authorize, token,
 * revocation, plus the account directory (`/directory/macs`). No real account is ever used.
 *
 * - The Worker's two public clients: `aftermath-desktop` (no secret, PKCE, its loopback redirect
 *   `http://localhost/api/auth/oauth2/callback/aftermath` on any port, RFC 8252; refresh tokens,
 *   rotated on use) and `aftermath-ios` (the phone's, `aftermath://auth/callback`).
 * - Three accounts with fixed `sub`, `name`, `email` and `email_verified`.
 * - The login step waits on its own page until the test calls `setNextLogin`; the page asks the
 *   issuer every `WAIT_POLL_MS` and reloads once a login is set, so a ceremony a test left open
 *   finishes then (or never, when the test closes the page). Each login is used once. Consent is
 *   granted without a page.
 * - `/done`: the real Worker's branded page where a desktop sign-in ends (`infra/auth-worker/src/done.ts`),
 *   with its own headers; every `/done` URL the browser reached is kept (`doneUrls`).
 * - Every ID token the token endpoint issues is kept (`lastIdTokens`), for the secret scans; every
 *   refresh token too (`refreshTokens`), and the directory's rows (`macs`).
 */

export type FakeAccountName = "owner" | "ayse" | "stranger";
export type FakeAccount = { sub: string; name: string; email: string; email_verified: boolean };

export const FAKE_ACCOUNTS: Record<FakeAccountName, FakeAccount> = {
  owner: { sub: "e2e-sub-owner-0001", name: "Deniz Owner", email: "owner@e2e.aftermath.test", email_verified: true },
  ayse: { sub: "e2e-sub-ayse-0002", name: "Ayşe", email: "ayse@e2e.aftermath.test", email_verified: true },
  stranger: { sub: "e2e-sub-stranger-0003", name: "Sam Stranger", email: "stranger@e2e.aftermath.test", email_verified: true },
};

/** The Worker's client ids (contracts `ACCOUNT_DESKTOP_CLIENT`, `ACCOUNT_IOS_CLIENT`). */
export const DESKTOP_CLIENT_ID = "aftermath-desktop";
export const IOS_CLIENT_ID = "aftermath-ios";

/** A row of the fake directory: this account's Mac, as the app last wrote it. */
export type FakeMac = { hostId: string; sub: string; name: string; noisePub: string; routes: unknown };

const REDIRECT_URI = "http://localhost/api/auth/oauth2/callback/aftermath";
const IOS_REDIRECT_URI = "aftermath://auth/callback";
const DIRECTORY_PREFIX = "/directory/macs";
const DISCOVERY_PATH = "/.well-known/openid-configuration";
const INTERACTION_PREFIX = "/interaction/";
/** How often the waiting login page asks whether a login is set. */
const WAIT_POLL_MS = 250;
/** `<interaction>/ready`: "1" once a login is set. */
const READY_SUFFIX = "/ready";
const SCOPES = "openid email profile directory offline_access";
const HTTP_OK = 200;
const HTTP_SERVER_ERROR = 500;
const LOOPBACK = "127.0.0.1";
/** Interactions, grants and issuer sessions outlive any one test. */
const ARTIFACT_TTL_S = 600;

/**
 * A cloud host as the fake control plane lists it (`GET /cloud/hosts`, Cloud 3). The test sets
 * its state; the app's Wake, Create and Remove change it as the Worker would.
 */
export type FakeCloudHost = {
  hostId: string;
  name: string;
  state: "waking" | "running" | "asleep" | "wake_failed" | "failed" | "removing";
  stateDetail: string | null;
  limitsReached: { accountId: string | null; period: "daily" | "weekly" | "monthly"; limitUsd: number; spentUsd: number; resetsAt: number }[];
  /** Asleep with no hours left, or without a package. */
  held?: "hours" | "package";
  /** Cloud 4d: who owns it (a team's host names its team); absent: the account's own. */
  owner?: { kind: "account" | "team"; id: string };
};

/** A cloud package as the Worker shows it (`GET /cloud/billing`, `infra/auth-worker/src/cloud/payments.ts`). */
export type FakeCloudPackage = {
  id: string;
  size: "standard" | "large";
  purchase: string;
  hostId: string | null;
  active: boolean;
  pastDue: boolean;
  renewsAt: number;
  cancels: boolean;
  nextSize: "standard" | "large" | null;
  hoursLeft: number;
  free: boolean;
  adds: { hours: number; cents: number }[];
  autoAdd: boolean | null;
  cardLast4: string | null;
  cardRefused: boolean;
  paying: { kind: "hours" | "auto" | "change"; hours: number; cents: number; url: string | null } | null;
  /** A team's package. */
  teamId?: string;
};
const OFFERS = {
  standard: { monthCents: 2000, hours: 150, agents: 4, addHours: 50, addCents: 500, maxCents: 5500 },
  large: { monthCents: 3500, hours: 150, agents: 8, addHours: 50, addCents: 1000, maxCents: 10_500 },
};
const addsOf = (size: "standard" | "large") => [1, 2, 4].map((n) => ({ hours: n * OFFERS[size].addHours, cents: n * OFFERS[size].addCents }));

/** A team's shared board as the Worker lists it (`GET /cloud/boards`, `infra/auth-worker/src/cloud/boards.ts`). */
export type FakeSharedBoard = { boardId: string; teamId: string; teamName: string; name: string; people?: number; members?: string[] };

const CLOUD_PREFIX = "/cloud/";
/** The n-th host's id, in the letters a real one has (`infra/auth-worker/src/cloud/hosts.ts`). */
const cloudIdOf = (n: number): string => `ce2ecloudhost${[...String(n)].map((d) => "abcdefghij"[Number(d)]).join("")}`;

/** Push through the Worker (AFT-552): one `/push/send` the Worker relayed to (fake) APNs. */
export type FakePushSend = { sub: string; hostId: string; token: string; /** A Live Activity's token, where it went instead. */ live?: string; priority: number; collapseId?: string; payload: string };
const PUSH_SEND_PATH = "/push/send";

export type FakeIssuer = {
  /** `http://127.0.0.1:<port>`: what the app gets as `AFTERMATH_AUTH_URL`. */
  authUrl: string;
  /** `http://127.0.0.1:<port>/.well-known/openid-configuration`. */
  discoveryUrl: string;
  /** The account the next login step signs in as (used once). */
  setNextLogin(account: FakeAccountName): void;
  /** Every ID token issued so far, oldest first. */
  lastIdTokens(): string[];
  /** Every refresh token issued so far, oldest first (for the secret scans and revocation checks). */
  refreshTokens(): string[];
  /** Refresh tokens the app revoked (`/revoke`). */
  revoked(): string[];
  /** The directory's rows now. */
  macs(): FakeMac[];
  /** Every `/done` URL (with its query) a browser opened, in order. */
  doneUrls(): string[];
  /** Every request this issuer got (path only), for the "no network when off" check. */
  requests(): string[];
  /** The query of every authorize request (`/auth`, `/authorize`), in order: the app's hints (`provider`, `login_hint`). */
  authorizeQueries(): URLSearchParams[];
  /** Cloud 3: sets (or adds) one of `account`'s cloud hosts as the control plane reports it. */
  setCloudHost(account: FakeAccountName, host: FakeCloudHost): void;
  /** The cloud hosts now (the app's Create and Remove included). */
  cloudHosts(): FakeCloudHost[];
  /**
   * The control token of a cloud host the test boots for real (`helpers/cloud-box.ts`). Its
   * heartbeats are answered like the Worker's: the host runs, its owner is its roster, and the owner's
   * directory lists it at `endpoint` with the key it reports.
   */
  controlToken(hostId: string, endpoint: string): string;
  /** Every `POST /cloud/hosts/<id>/wake` so far, host ids in order. */
  cloudWakes(): string[];
  /** The bots Macs left for the cloud: what lies there, and who has them. */
  leftBots(): { bundle: string | null; off: boolean; taken: boolean }[];
  /** Sells the cloud packages (off until called: cloud hosts are free); each host then runs `agentsAtOnce` (4). */
  sellCloud(agentsAtOnce?: number): void;
  /** Pays the last package the app asked a payment page for, as Stripe says it: its host starts. */
  payCloud(): FakeCloudHost;
  /** Adds a package, or changes the one with this host. */
  setCloudPackage(hostId: string, change: Partial<FakeCloudPackage>): void;
  /** What the app sent to `/cloud/billing/<path>`, in order. */
  cloudBillingCalls(): { path: string; body: Record<string, unknown> }[];
  /** The next charge is refused by the bank, or has to be finished in the browser. */
  nextCloudCharge(outcome: "declined" | "action"): void;
  cloudSizes(): string[];
  /**
   * Settings › Organization and Share board: the real Worker's teams and boards routes
   * (`/cloud/teams…`, `/cloud/invites…`, `/cloud/boards`), present when started with
   * `{ teams: true }` (`fake-teams.ts`); `setSharedBoard` is not used then.
   */
  teams: FakeTeams | undefined;
  /** Shared boards (UI v2, Goal 5): an organization board `account` is a member of, for the normalized `remote`. */
  setSharedBoard(account: FakeAccountName, remote: string, board: FakeSharedBoard): void;
  /** Every `remote` the app looked up with `GET /cloud/boards?remote=…`, in order. */
  boardLookups(): string[];
  /**
   * Push through the Worker (AFT-552): `account`'s phone registered `token` and confirmed it (as
   * `POST /push/devices` then `/push/devices/verify` with the silent push's code do), paired to `hostIds`. `/push/send` then relays to it like the real Worker: same account,
   * or a paired host of the sender's own; the real Worker's `contentFree` check on the payload.
   */
  registerPushDevice(account: FakeAccountName, token: string, hostIds?: readonly string[]): void;
  /** The tokens registered now, per account. */
  pushDevices(): { sub: string; token: string }[];
  /** What APNs answers the next relayed push (once each, in order); default 200. A 410 drops the token. */
  queueApnsAnswer(answer: { status: number; reason?: string }): void;
  /** Every push the Worker relayed to APNs, in order (refused sends are not here). */
  pushSends(): FakePushSend[];
  /** Every `/push/send` refused by the Worker itself, with its status, in order. */
  pushRefusals(): number[];
  close(): Promise<void>;
};

const waitingPage = (): string =>
  `<!doctype html><meta charset="utf-8"><title>Fake Aftermath account</title>` +
  `<p data-testid="fake-worker-waiting">Continue with Apple · Continue with Google</p>` +
  `<script>setInterval(async () => { const r = await fetch(location.pathname + "${READY_SUFFIX}").catch(() => null);` +
  ` if (r !== null && (await r.text()) === "1") location.reload(); }, ${WAIT_POLL_MS});</script>`;

export async function startFakeIssuer(opts: { readonly teams?: boolean } = {}): Promise<FakeIssuer> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const { port } = server.address() as AddressInfo;
  const issuer = `http://${LOOPBACK}:${port}`;
  let nextLogin: FakeAccountName | null = null;
  const idTokens: string[] = [];
  const refreshTokens: string[] = [];
  const revoked: string[] = [];
  const macs = new Map<string, FakeMac>();
  const cloud = new Map<string, FakeCloudHost & { sub: string }>();
  /** Control tokens of really booted hosts, and what they reported. */
  const booted = new Map<string, { hostId: string; endpoint: string; noisePub?: string }>();
  const wakes: string[] = [];
  let sold = false;
  let agentsAtOnce = 4;
  const packages: FakeCloudPackage[] = [];
  const limits: { period: string; limitUsd: number }[] = [];
  const billingCalls: { path: string; body: Record<string, unknown> }[] = [];
  let nextCharge: "paid" | "declined" | "action" = "paid";
  /** January 14, 2027 at noon UTC: that day in most places. */
  const RENEWS_AT = Date.UTC(2027, 0, 14, 12) / 1000;
  const packageOn = (hostId: string | null, size: "standard" | "large", purchase: string): FakeCloudPackage => ({
    id: `sub_${purchase}`,
    size,
    purchase,
    hostId,
    active: true,
    pastDue: false,
    renewsAt: RENEWS_AT,
    cancels: false,
    nextSize: null,
    hoursLeft: 150,
    free: false,
    adds: addsOf(size),
    autoAdd: true,
    cardLast4: "4242",
    cardRefused: false,
    paying: null,
  });
  const sizes: string[] = [];
  const boards: (FakeSharedBoard & { sub: string; remote: string })[] = [];
  const lookups: string[] = [];
  let made = 0;
  const seen: string[] = [];
  const authorizeQueries: URLSearchParams[] = [];
  const doneUrls: string[] = [];
  const pushDevices: { sub: string; token: string; hostIds: readonly string[] }[] = [];
  const apnsAnswers: { status: number; reason?: string }[] = [];
  const pushSends: FakePushSend[] = [];
  const pushRefusals: number[] = [];
  const bySub = new Map(Object.values(FAKE_ACCOUNTS).map((a) => [a.sub, a]));
  const teams = opts.teams === true ? await startFakeTeams(issuer, Object.values(FAKE_ACCOUNTS)) : undefined;

  // A signing key of our own (in the provider's JWKS), so `/host-token` can mint host admission
  // tokens the hosts verify against this issuer, as the Worker's own `hostToken` does.
  const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const SIGNING_KID = "fake-worker-1";
  const signingJwk = { ...signing.privateKey.export({ format: "jwk" }), kid: SIGNING_KID, alg: "RS256", use: "sig" };
  const provider = new Provider(issuer, {
    jwks: { keys: [signingJwk] },
    clients: [
      {
        client_id: DESKTOP_CLIENT_ID,
        application_type: "native",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      {
        client_id: IOS_CLIENT_ID,
        application_type: "native",
        redirect_uris: [IOS_REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    ],
    scopes: ["openid", "offline_access", "email", "profile", "directory"],
    // Like the Worker: every code exchange of a client allowed to refresh gets a refresh token.
    issueRefreshToken: async (_ctx, client) => client.grantTypeAllowed("refresh_token"),
    pkce: { required: () => true },
    // `name` is Apple's scope for the name (its ID token carries it here as `name`).
    // The app asks for `openid email directory` (`ACCOUNT_SCOPES`, no `profile`), so `name` rides
    // with the email claims too: the specs tell the fake accounts apart by name ("Deniz Owner",
    // "Ayşe"). Without it every ID token lacked `name` and the app showed the email's local part.
    claims: { openid: ["sub"], email: ["email", "email_verified", "name"], profile: ["name"] },
    // The ID token carries the profile claims too (as Google's does).
    conformIdTokenClaims: false,
    features: { devInteractions: { enabled: false }, revocation: { enabled: true } },
    ttl: { Interaction: ARTIFACT_TTL_S, Grant: ARTIFACT_TTL_S, Session: ARTIFACT_TTL_S },
    interactions: { url: (_ctx, interaction) => `${INTERACTION_PREFIX}${interaction.uid}` },
    findAccount: (_ctx, sub) => {
      const account = bySub.get(sub);
      if (account === undefined) return undefined;
      return { accountId: sub, claims: () => ({ ...account }) };
    },
    // Consent is implied: the grant is made on the spot.
    loadExistingGrant: async (ctx) => {
      const accountId = ctx.oidc.session?.accountId;
      const clientId = ctx.oidc.client?.clientId;
      if (accountId === undefined || clientId === undefined) return undefined;
      const grant = new ctx.oidc.provider.Grant({ accountId, clientId });
      grant.addOIDCScope(SCOPES);
      const asked = (ctx.oidc.params as { scope?: unknown } | undefined)?.scope;
      if (typeof asked === "string") grant.addOIDCScope(asked);
      await grant.save();
      return grant;
    },
  });
  provider.on("grant.success", (ctx: { body?: { id_token?: unknown; refresh_token?: unknown } }) => {
    const token = ctx.body?.id_token;
    if (typeof token === "string") idTokens.push(token);
    const refresh = ctx.body?.refresh_token;
    if (typeof refresh === "string") refreshTokens.push(refresh);
  });
  const callback = provider.callback();

  const interaction = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const details = await provider.interactionDetails(req, res);
    if (details.prompt.name === "login" && nextLogin !== null) {
      const accountId = FAKE_ACCOUNTS[nextLogin].sub;
      nextLogin = null;
      await provider.interactionFinished(req, res, { login: { accountId } }, { mergeWithLastSubmission: false });
      return;
    }
    if (details.prompt.name === "consent" && details.session?.accountId !== undefined) {
      const grant = new provider.Grant({ accountId: details.session.accountId, clientId: String(details.params.client_id) });
      grant.addOIDCScope(SCOPES);
      if (typeof details.params.scope === "string") grant.addOIDCScope(details.params.scope);
      const grantId = await grant.save();
      await provider.interactionFinished(req, res, { consent: { grantId } }, { mergeWithLastSubmission: true });
      return;
    }
    res.writeHead(HTTP_OK, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(waitingPage());
  };

  /** A body, read whole. */
  const bodyOf = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });

  /** A request oidc-provider answers after its body was read here (its documented `body` fallback). */
  const handOn = (req: IncomingMessage, res: ServerResponse, body: string): void => {
    (req as IncomingMessage & { body?: string }).body = body;
    callback(req, res);
  };

  const json = (res: ServerResponse, status: number, value: unknown): void => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(value));
  };

  /** The Worker's directory: a bearer access token of this issuer, the account's own rows only. */
  const directory = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const token = bearer === undefined ? undefined : await provider.AccessToken.find(bearer);
    const sub = token?.accountId;
    if (sub === undefined) return json(res, 401, { error: "invalid_token" });
    const hostId = decodeURIComponent(path.slice(DIRECTORY_PREFIX.length + 1));
    if (req.method === "GET" && path === DIRECTORY_PREFIX) return json(res, 200, { macs: [...macs.values(), ...cloudRows()].filter((m) => m.sub === sub) });
    if (req.method === "PUT" && hostId !== "") {
      const owned = macs.get(hostId);
      if (owned !== undefined && owned.sub !== sub) return json(res, 403, { error: "forbidden" });
      const body = JSON.parse(await bodyOf(req)) as { name: string; noisePub: string; routes: unknown };
      macs.set(hostId, { hostId, sub, name: body.name, noisePub: body.noisePub, routes: body.routes });
      return json(res, 200, { mac: macs.get(hostId) });
    }
    if (req.method === "DELETE" && hostId !== "") {
      if (macs.get(hostId)?.sub !== sub) return json(res, 404, { error: "not_found" });
      macs.delete(hostId);
      res.writeHead(204).end();
      return;
    }
    json(res, 404, { error: "not_found" });
  };

  /** `POST /cloud/host/heartbeat`, as a really booted host sends it. */
  const heartbeat = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const from = booted.get(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "");
    const host = from === undefined ? undefined : cloud.get(from.hostId);
    if (from === undefined || host === undefined) return json(res, 401, { error: "invalid_token" });
    const body = JSON.parse((await bodyOf(req)) || "{}") as { noisePub?: string };
    from.noisePub = body.noisePub ?? from.noisePub;
    host.state = "running";
    json(res, 200, {
      hostId: host.hostId,
      idleMinutes: 30,
      owner: { kind: "account", id: host.sub },
      members: [{ accountId: host.sub, role: "owner", permissions: ["project.read", "project.write", "board.manage", "machines.manage", "members.manage", "billing"], projects: null }],
      limitsReached: [],
      policy: null,
      subscriptionSignIn: true,
      agentsAtOnce,
      covers: covers(from.hostId),
    });
  };

  /** Bots left for the cloud, as `infra/auth-worker/src/cloud/cover.ts` keeps them (`off` only when the Mac says so). */
  const left = new Map<string, { macId: string; pub: string; hostId: string; bundle: string | null; version: number; off: boolean; seenAt: number; taken: boolean }>();
  const coverResults: { id: number; macId: string; key: string; body: string }[] = [];
  const covers = (hostId: string) =>
    [...left.values()]
      .filter((c) => c.hostId === hostId && c.bundle !== null)
      .map((c) => {
        if (c.off) c.taken = true;
        return { macId: c.macId, pub: c.pub, version: c.version, off: c.off, seenAt: c.seenAt };
      });
  const macCover = async (req: IncomingMessage, res: ServerResponse, sub: string, macId: string | undefined): Promise<void> => {
    if (macId !== undefined) {
      left.delete(macId);
      return json(res, 200, { ok: true });
    }
    const body = JSON.parse(await bodyOf(req)) as { macId: string; pub: string; off: boolean; done: number[]; bundle?: string };
    const host = [...booted.values()].find((b) => b.noisePub !== undefined && cloud.get(b.hostId)?.sub === sub);
    if (host === undefined) return json(res, 404, { error: "no_host" });
    const was = left.get(body.macId);
    for (const id of body.done) coverResults.splice(coverResults.findIndex((r) => r.id === id) >>> 0, 1);
    const now = { macId: body.macId, pub: body.pub, hostId: host.hostId, off: body.off, seenAt: Math.floor(Date.now() / 1000), taken: was?.taken ?? false, bundle: body.bundle ?? was?.bundle ?? null, version: (was?.version ?? 0) + (body.bundle === undefined ? 0 : 1) };
    left.set(body.macId, now);
    const results = coverResults.filter((r) => r.macId === body.macId);
    json(res, 200, { hostId: host.hostId, hostPub: host.noisePub, has: now.bundle !== null, taken: now.taken, results: results.slice(0, 4).map(({ id, body: b }) => ({ id, body: b })), more: results.length > 4 });
  };
  const hostCover = async (req: IncomingMessage, res: ServerResponse, macId: string): Promise<void> => {
    const from = booted.get(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "");
    const c = left.get(macId);
    if (from === undefined || c?.hostId !== from.hostId) return json(res, 404, { error: "not_found" });
    if (req.method === "GET") return json(res, 200, { version: c.version, bundle: c.bundle });
    const body = JSON.parse(await bodyOf(req)) as { key?: string; body?: string; release?: boolean };
    if (body.key !== undefined && !coverResults.some((r) => r.macId === macId && r.key === body.key)) coverResults.push({ id: (coverIds += 1), macId, key: body.key, body: body.body! });
    if (body.release === true && !c.off) c.taken = false;
    json(res, 200, { ok: true });
  };
  let coverIds = 0;
  const cloudRows = (): FakeMac[] =>
    [...booted.values()].flatMap((b) => {
      const host = cloud.get(b.hostId);
      return host === undefined || b.noisePub === undefined ? [] : [{ hostId: b.hostId, sub: host.sub, name: host.name, noisePub: b.noisePub, routes: [b.endpoint] }];
    });

  /** The Worker's `POST /push/send` (`infra/auth-worker/src/push.ts`), APNs faked behind it. */
  const pushSend = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const refuse = (status: number, error: string) => {
      pushRefusals.push(status);
      json(res, status, { error });
    };
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const token = bearer === undefined ? undefined : await provider.AccessToken.find(bearer);
    const sub = token?.accountId;
    if (sub === undefined) return refuse(401, "invalid_token");
    const body = JSON.parse((await bodyOf(req)) || "{}") as { hostId?: unknown; token?: unknown; live?: unknown; priority?: unknown; collapseId?: unknown; payload?: unknown };
    if (typeof body.hostId !== "string" || typeof body.token !== "string" || typeof body.payload !== "string") return refuse(400, "invalid_request");
    if (!(body.live === undefined ? contentFree : liveContentFree)(body.payload)) return refuse(400, "invalid_request");
    const devToken = body.token.toLowerCase();
    const hostId = body.hostId;
    const allowed = pushDevices.some((d) => d.token === devToken && (d.sub === sub || (d.hostIds.includes(hostId) && macs.get(hostId)?.sub === sub)));
    if (!allowed) return refuse(403, "forbidden");
    pushSends.push({
      sub,
      hostId,
      token: devToken,
      ...(typeof body.live === "string" ? { live: body.live } : {}),
      priority: typeof body.priority === "number" ? body.priority : 10,
      ...(typeof body.collapseId === "string" ? { collapseId: body.collapseId } : {}),
      payload: body.payload,
    });
    const answer = apnsAnswers.shift() ?? { status: 200 };
    const gone = answer.status === 410 && body.live === undefined;
    if (gone) for (let i = pushDevices.length - 1; i >= 0; i--) if (pushDevices[i]!.token === devToken) pushDevices.splice(i, 1);
    json(res, 200, { status: answer.status, ...(answer.reason === undefined ? {} : { reason: answer.reason }) });
  };

  /**
   * Cloud 3's control plane, as the app calls it: the account's hosts, Create (one click), Wake,
   * Remove, this month's usage and its limits. Answers like the Worker's routes (`hosts.ts`).
   */
  const controlPlane = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const token = bearer === undefined ? undefined : await provider.AccessToken.find(bearer);
    const sub = token?.accountId;
    if (sub === undefined) return json(res, 401, { error: "invalid_token" });
    const view = ({ sub: _owner, ...host }: FakeCloudHost & { sub: string }) => host;
    const mine = () => [...cloud.values()].filter((h) => h.sub === sub);
    if (req.method === "GET" && path === "/cloud/hosts") return json(res, 200, { hosts: mine().map(view), cloud: { setUp: true, regions: ["fsn1"] } });
    if (req.method === "POST" && path === "/cloud/hosts") {
      const body = JSON.parse((await bodyOf(req)) || "{}") as { name?: string; size?: string };
      if (sold) return json(res, 402, { error: "package_needed", error_description: "Pick a package first." });
      made += 1;
      sizes.push(body.size ?? "");
      const host = { hostId: cloudIdOf(made), name: body.name ?? "Cloud host", state: "waking" as const, stateDetail: null, limitsReached: [], sub };
      cloud.set(host.hostId, host);
      return json(res, 202, { host: view(host) });
    }
    if (path === "/cloud/cover" || path.startsWith("/cloud/cover/")) return macCover(req, res, sub, path.split("/")[3]);
    if (req.method === "GET" && path === "/cloud/usage") {
      return json(res, 200, {
        from: "2026-12-01",
        to: "2026-12-12",
        total: { hours: 1.5, asleepHours: 20, storageGbHours: 800, usd: 2.5 },
        hosts: mine().map((h) => ({ hostId: h.hostId, name: h.name, hours: 1.5, asleepHours: 20, storageGbHours: 800, usd: 2.5 })),
        members: [],
        models: [],
        limits: limits.map((l) => ({ accountId: null, ...l, spentUsd: 2.5, resetsAt: Date.UTC(2027, 0, 1, 12) / 1000, reached: false })),
      });
    }
    if (req.method === "GET" && path === "/cloud/billing") {
      const teamId = new URL(req.url ?? "", issuer).searchParams.get("teamId");
      return json(res, 200, {
        teamName: teamId === null ? null : "Lab",
        on: sold,
        canPay: teamId === null,
        hostsMax: 3,
        hosts: mine().length,
        offers: OFFERS,
        autoAdd: true,
        packages: packages.filter((p) => (p.teamId ?? null) === teamId),
      });
    }
    if (path.startsWith("/cloud/billing/")) {
      const what = path.slice("/cloud/billing/".length);
      const body = JSON.parse((await bodyOf(req)) || "{}") as Record<string, unknown>;
      billingCalls.push({ path: what, body });
      if (what === "buy") return json(res, 200, { url: `https://checkout.stripe.test/pay/${billingCalls.length}`, purchase: `buy-${billingCalls.length}` });
      const p = packages.find((x) => x.id === body.packageId);
      if (p === undefined) return json(res, 404, { error: "not_found" });
      if (what === "card") return json(res, 200, { url: "https://checkout.stripe.test/card" });
      if (what === "auto") p.autoAdd = body.on === true;
      if (what === "cancel") p.cancels = body.cancel === true;
      const size = body.size as "standard" | "large";
      const smaller = what === "change" && OFFERS[size].monthCents <= OFFERS[p.size].monthCents;
      if (smaller) p.nextSize = size === p.size ? null : size;
      if (what === "hours" || (what === "change" && !smaller)) {
        const outcome = nextCharge;
        nextCharge = "paid";
        if (outcome === "declined") {
          p.cardRefused = true;
          return json(res, 200, { outcome, url: null, package: p });
        }
        const add = p.adds.find((a) => a.hours === body.hours);
        const cents = what === "hours" ? (add?.cents ?? 0) : OFFERS[size].monthCents - OFFERS[p.size].monthCents;
        if (outcome === "action") {
          p.paying = { kind: what, hours: add?.hours ?? 0, cents, url: "https://checkout.stripe.test/bank" };
          return json(res, 200, { outcome, url: p.paying.url, package: p });
        }
        if (what === "hours") p.hoursLeft += add?.hours ?? 0;
        else Object.assign(p, { size, adds: addsOf(size) });
        const host = p.hostId === null ? undefined : cloud.get(p.hostId);
        if (host !== undefined) delete host.held;
        return json(res, 200, { outcome, url: null, package: p });
      }
      return json(res, 200, { package: p });
    }
    if (req.method === "PUT" && path === "/cloud/limits") {
      const { period, usd } = JSON.parse((await bodyOf(req)) || "{}") as { period: string; usd: number | null };
      const at = limits.findIndex((l) => l.period === period);
      if (at >= 0) limits.splice(at, 1);
      if (usd !== null) limits.push({ period, limitUsd: usd });
      return json(res, 200, { limits });
    }
    if (req.method === "GET" && path === "/cloud/boards") {
      const remote = new URL(req.url ?? "", issuer).searchParams.get("remote") ?? "";
      lookups.push(remote);
      const found = boards.filter((b) => b.sub === sub && b.remote === remote).map(({ sub: _member, remote: _remote, ...board }) => board);
      return json(res, 200, { boards: found });
    }
    const match = /^\/cloud\/hosts\/([^/]+)(\/wake|\/sleep)?$/.exec(path);
    const host = match === null ? undefined : cloud.get(decodeURIComponent(match[1]!));
    if (host === undefined || host.sub !== sub) return json(res, 404, { error: "not_found" });
    if (req.method === "POST" && match![2] === "/sleep") {
      host.state = "asleep";
      return json(res, 202, { host });
    }
    if (req.method === "POST" && match![2] === "/wake") {
      wakes.push(host.hostId);
      if (host.held !== undefined) return json(res, 402, { error: host.held === "hours" ? "hours_empty" : "package_needed" });
      if (host.state === "asleep" || host.state === "wake_failed") Object.assign(host, { state: "waking", stateDetail: null });
      return json(res, 200, { host: view(host) });
    }
    if (req.method === "DELETE" && match![2] === undefined) {
      cloud.delete(host.hostId);
      return json(res, 202, { host: { ...view(host), state: "removing" } });
    }
    json(res, 404, { error: "not_found" });
  };

  /** The app's teams calls: its access token (this issuer's) names the account the Worker acts as. */
  const teamsRoute = async (backend: FakeTeams, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const token = bearer === undefined ? undefined : await provider.AccessToken.find(bearer);
    const body = await bodyOf(req);
    if (token?.accountId === undefined) return json(res, 401, { error: "invalid_token" });
    const answer = await backend.forward(req, body, token.accountId);
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  };

  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    seen.push((req.url ?? "").split("?")[0] ?? "");
    const [reqPath = "", query = ""] = (req.url ?? "").split("?");
    if (reqPath === "/auth" || reqPath === "/authorize") authorizeQueries.push(new URLSearchParams(query));
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (path === DONE_PATH && req.method === "GET") {
      doneUrls.push(new URL(req.url ?? "", issuer).toString());
      const answer = donePageFor(new URL(req.url ?? "", issuer));
      void answer.text().then((body) => {
        res.writeHead(answer.status, Object.fromEntries(answer.headers));
        res.end(body);
      });
      return;
    }
    if (teams !== undefined && (path.startsWith("/cloud/teams") || path.startsWith("/cloud/invites/") || path === "/cloud/boards" || path === "/shares" || path.startsWith("/shares/") || path === "/hooks" || path.startsWith("/hooks/"))) {
      if (path === "/cloud/boards" && req.method === "GET") lookups.push(new URL(req.url ?? "", issuer).searchParams.get("remote") ?? "");
      teamsRoute(teams, req, res).catch(() => {
        if (!res.headersSent) res.writeHead(HTTP_SERVER_ERROR);
        res.end();
      });
      return;
    }
    if (req.method === "POST" && path === "/cloud/host/heartbeat") {
      heartbeat(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(HTTP_SERVER_ERROR);
        res.end();
      });
      return;
    }
    if (path.startsWith("/cloud/host/cover/")) {
      hostCover(req, res, path.split("/")[4]!).catch(() => {
        if (!res.headersSent) res.writeHead(HTTP_SERVER_ERROR);
        res.end();
      });
      return;
    }
    if (path.startsWith(CLOUD_PREFIX)) {
      controlPlane(req, res, path).catch(() => {
        if (!res.headersSent) res.writeHead(HTTP_SERVER_ERROR);
        res.end();
      });
      return;
    }
    if (req.method === "POST" && path === PUSH_SEND_PATH) {
      pushSend(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(HTTP_SERVER_ERROR);
        res.end();
      });
      return;
    }
    if (path === DIRECTORY_PREFIX || path.startsWith(`${DIRECTORY_PREFIX}/`)) {
      directory(req, res, path).catch(() => {
        if (!res.headersSent) res.writeHead(HTTP_SERVER_ERROR);
        res.end();
      });
      return;
    }
    // The Worker's `POST /host-token` (Cloud 2): a token for one host and one Noise static (`nonce`),
    // `typ` aftermath-host+jwt, `aud` aftermath-host:<hostId>, signed with this issuer's key.
    if (req.method === "POST" && path === "/host-token") {
      void (async () => {
        const body = JSON.parse((await bodyOf(req)) || "{}") as { hostId?: unknown; nonce?: unknown };
        const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
        const token = bearer === undefined ? undefined : await provider.AccessToken.find(bearer);
        const account = token?.accountId === undefined ? undefined : bySub.get(token.accountId);
        if (account === undefined) return json(res, 401, { error: "invalid_token" });
        if (typeof body.hostId !== "string" || typeof body.nonce !== "string") return json(res, 400, { error: "invalid_request" });
        const now = Math.floor(Date.now() / 1000);
        const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
        const head = `${b64({ alg: "RS256", typ: "aftermath-host+jwt", kid: SIGNING_KID })}.${b64({
          iss: issuer,
          aud: `aftermath-host:${body.hostId}`,
          sub: account.sub,
          email: account.email,
          client_id: token!.clientId,
          nonce: body.nonce,
          iat: now,
          exp: now + 300,
        })}`;
        json(res, 200, { token: `${head}.${signBytes("sha256", Buffer.from(head), signing.privateKey).toString("base64url")}` });
      })().catch(() => {
        if (!res.headersSent) res.writeHead(HTTP_SERVER_ERROR);
        res.end();
      });
      return;
    }
    if (req.method === "POST" && (path === "/token" || path === "/token/revocation")) {
      void bodyOf(req).then((body) => {
        if (path === "/token/revocation") {
          const token = new URLSearchParams(body).get("token");
          if (token !== null) revoked.push(token);
        }
        handOn(req, res, body);
      });
      return;
    }
    if ((req.url ?? "").startsWith(INTERACTION_PREFIX) && (req.url ?? "").endsWith(READY_SUFFIX)) {
      res.writeHead(HTTP_OK, { "content-type": "text/plain", "cache-control": "no-store" });
      res.end(nextLogin === null ? "0" : "1");
      return;
    }
    if ((req.url ?? "").startsWith(INTERACTION_PREFIX)) {
      interaction(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(HTTP_SERVER_ERROR);
        res.end();
      });
      return;
    }
    callback(req, res);
  });

  return {
    authUrl: issuer,
    discoveryUrl: `${issuer}${DISCOVERY_PATH}`,
    setNextLogin: (account) => {
      nextLogin = account;
    },
    lastIdTokens: () => [...idTokens],
    refreshTokens: () => [...refreshTokens],
    revoked: () => [...revoked],
    macs: () => [...macs.values()],
    requests: () => [...seen],
    doneUrls: () => [...doneUrls],
    authorizeQueries: () => [...authorizeQueries],
    setCloudHost: (account, host) => {
      cloud.set(host.hostId, { ...host, sub: FAKE_ACCOUNTS[account].sub });
    },
    cloudHosts: () => [...cloud.values()].map(({ sub: _owner, ...host }) => host),
    controlToken: (hostId, endpoint) => {
      const token = randomBytes(24).toString("base64url");
      booted.set(token, { hostId, endpoint });
      return token;
    },
    cloudWakes: () => [...wakes],
    leftBots: () => [...left.values()].map(({ bundle, off, taken }) => ({ bundle, off, taken })),
    sellCloud: (agents = 4) => {
      agentsAtOnce = agents;
      sold = true;
    },
    payCloud: () => {
      const n = billingCalls.findLastIndex((c) => c.path === "buy");
      const body = billingCalls[n]!.body as { size: "standard" | "large"; name?: string; hostId?: string; autoAdd?: boolean };
      const purchase = `buy-${n + 1}`;
      const had = body.hostId === undefined ? undefined : cloud.get(body.hostId);
      const host = had ?? { hostId: cloudIdOf((made += 1)), name: body.name ?? "Cloud host", state: "waking" as const, stateDetail: null, limitsReached: [], sub: FAKE_ACCOUNTS.owner.sub };
      delete host.held;
      cloud.set(host.hostId, host);
      const old = packages.findIndex((p) => p.hostId === host.hostId);
      if (old >= 0) packages.splice(old, 1);
      packages.push({ ...packageOn(host.hostId, body.size, purchase), autoAdd: body.autoAdd ?? true });
      sizes.push(body.size);
      const { sub: _owner, ...view } = host;
      return view;
    },
    setCloudPackage: (hostId, change) => {
      const p = packages.find((x) => x.hostId === hostId);
      if (p !== undefined) Object.assign(p, change);
      else packages.push({ ...packageOn(hostId, change.size ?? "standard", `had-${hostId}`), ...change });
    },
    cloudBillingCalls: () => [...billingCalls],
    nextCloudCharge: (outcome) => {
      nextCharge = outcome;
    },
    cloudSizes: () => [...sizes],
    teams,
    setSharedBoard: (account, remote, board) => {
      boards.push({ ...board, sub: FAKE_ACCOUNTS[account].sub, remote });
    },
    boardLookups: () => [...lookups],
    registerPushDevice: (account, token, hostIds = []) => {
      const sub = FAKE_ACCOUNTS[account].sub;
      const t = token.toLowerCase();
      const at = pushDevices.findIndex((d) => d.token === t && d.sub === sub);
      if (at >= 0) pushDevices.splice(at, 1);
      pushDevices.push({ sub, token: t, hostIds: [...hostIds] });
    },
    pushDevices: () => pushDevices.map(({ sub, token }) => ({ sub, token })),
    queueApnsAnswer: (answer) => {
      apnsAnswers.push(answer);
    },
    pushSends: () => [...pushSends],
    pushRefusals: () => [...pushRefusals],
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
