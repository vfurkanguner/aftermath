import { backupDone, backupKeys, restoreFailed } from "./cloud/backups.js";
import { createHost, heartbeat, hostRoute, listHosts } from "./cloud/hosts.js";
import { addHours, billing, BILLING_DONE_PATH, buy, cancel, change, newCard, setAuto } from "./cloud/payments.js";
import { billingDonePage, stripeWebhook } from "./cloud/stripe.js";
import { coverRoute, forgetCovers, hostCoverRoute, hostHooksRoute } from "./cloud/cover.js";
import type { CloudProvider } from "./cloud/provider.js";
import { policyRoute } from "./cloud/policy.js";
import { providerFromEnv } from "./cloud/setup.js";
import { createBoard, listBoards } from "./cloud/boards.js";
import { createTeam, joinRoute, listTeams, memberRoute, myInviteRoute, teamInviteRoute } from "./cloud/teams.js";
import { inviteLinkRoute, joinPage, logoRoute, useLinkRoute } from "./cloud/team-extras.js";
import { putLimit, usage } from "./cloud/usage.js";
import { bootHost } from "./cloud/warm.js";
import type { Ctx } from "./context.js";
import { deleteMac, listMacs, putMac, MAC_STALE_S } from "./directory.js";
import { DONE_PATH, donePage } from "./done.js";
import { emailConfirm, emailForm, emailPage, emailStart, emailVerify } from "./email.js";
import type { Env } from "./env.js";
import { clientIp, json, notFound, page } from "./http.js";
import { CALL_KEPT_S, hooksRoute, webhookCall } from "./hooks.js";
import { signingKeys } from "./jose.js";
import { PUSH_DEVICE_STALE_S, registerDevice, sendPush, unregisterDevice, verifyDevice } from "./push.js";
import { authorize, discovery, hostToken, jwks, revoke, token, userinfo } from "./oidc.js";
import { appleCallback, googleCallback, nativeApple, start, startWeb } from "./providers.js";
import { relayRoute } from "./relay.js";
import { SHARE_EMAIL_WINDOW_S } from "./share-access.js";
import { sharePages } from "./share-pages.js";
import { sharesRoute } from "./shares.js";
import { slackCallback, slackDone, slackEvents } from "./slack.js";

/*
 * The auth Worker's routes (spec 2026-12-11, "The Worker"). Pure Web `Request`/`Response`, with the
 * clock and outbound fetch injectable, so it runs in a Worker and in unit tests alike. Nothing is
 * logged: no tokens, codes, emails or IPs ever reach `console`.
 */

export interface Deps {
  now?: () => number;
  fetch?: typeof fetch;
  /** The cloud host provider; default: the one the env sets up (none yet). */
  cloud?: CloudProvider | null;
  /**
   * Work that goes on after the answer (the Worker's `ctx.waitUntil`): provider calls take longer
   * than a client waits. Absent: the work still runs, unawaited.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Tests: deferred work as thunks, run (or dropped, as a cancelled run) by the caller. */
  deferWork?: (work: () => Promise<unknown>) => void;
}

const MAC_PATH = /^\/directory\/macs\/([^/]+)$/;

const route = async (ctx: Ctx): Promise<Response> => {
  const { pathname } = ctx.url;
  const method = ctx.request.method;
  const get = method === "GET" || method === "HEAD";

  // The shares' own host shows shares and nothing else; the sign-in's never shows one.
  if (ctx.env.SHARE_URL !== undefined && ctx.url.origin === ctx.env.SHARE_URL.trim()) return sharePages(ctx);
  // The webhooks' host takes calls and nothing else.
  if (ctx.env.HOOK_URL !== undefined && ctx.url.origin === ctx.env.HOOK_URL.trim()) return webhookCall(ctx);

  if (pathname === "/.well-known/openid-configuration" && get) return discovery(ctx);
  if (pathname === "/jwks" && get) return jwks(ctx);
  if (pathname === "/authorize" && get) return authorize(ctx, startWeb, emailForm);
  if ((pathname === "/start/google" || pathname === "/start/apple") && get) return start(ctx, pathname === "/start/google" ? "google" : "apple");
  if (pathname === "/callback/google" && get) return googleCallback(ctx);
  if (pathname === "/callback/apple" && method === "POST") return appleCallback(ctx);
  if (pathname === "/email" && get) return emailPage(ctx);
  if (pathname === "/email/start" && method === "POST") return emailStart(ctx);
  if (pathname === "/email/verify" && get) return emailConfirm(ctx);
  if (pathname === "/email/verify" && method === "POST") return emailVerify(ctx);
  if (pathname === DONE_PATH && get) return donePage(ctx);
  if (pathname.startsWith("/join/")) return joinPage(ctx) ?? notFound();
  if (pathname === "/userinfo" && (get || method === "POST")) return userinfo(ctx);

  if ((pathname === "/token" || pathname === "/revoke" || pathname === "/host-token") && method === "POST") {
    const limiter = ctx.env.TOKEN_LIMITER;
    if (limiter !== undefined && !(await limiter.limit({ key: `token:${clientIp(ctx.request)}` })).success) {
      return json(429, { error: "temporarily_unavailable", error_description: "too many requests" }, { "retry-after": "60" });
    }
    return pathname === "/token" ? token(ctx, nativeApple) : pathname === "/host-token" ? hostToken(ctx) : revoke(ctx);
  }

  if (pathname === "/stripe/webhook" && method === "POST") return stripeWebhook(ctx);
  if (pathname.startsWith("/cloud/")) {
    if (pathname === BILLING_DONE_PATH && get) return billingDonePage(ctx);
    if (pathname === "/cloud/billing" && get) return billing(ctx);
    if (pathname === "/cloud/billing/auto" && method === "PUT") return setAuto(ctx);
    if (pathname === "/cloud/billing/buy" && method === "POST") return buy(ctx);
    if (pathname === "/cloud/billing/hours" && method === "POST") return addHours(ctx);
    if (pathname === "/cloud/billing/change" && method === "POST") return change(ctx);
    if (pathname === "/cloud/billing/cancel" && method === "POST") return cancel(ctx);
    if (pathname === "/cloud/billing/card" && method === "POST") return newCard(ctx);
    if (pathname === "/cloud/hosts" && get) return listHosts(ctx);
    if (pathname === "/cloud/hosts" && method === "POST") return createHost(ctx);
    if (pathname === "/cloud/host/backup" && method === "POST") return backupKeys(ctx);
    if (pathname === "/cloud/host/backup/done" && method === "POST") return backupDone(ctx);
    if (pathname === "/cloud/host/backup/failed" && method === "POST") return restoreFailed(ctx);
    if (pathname === "/cloud/host/boot" && method === "POST") return bootHost(ctx);
    if (pathname === "/cloud/host/heartbeat" && method === "POST") return heartbeat(ctx);
    if (pathname === "/cloud/cover" || pathname.startsWith("/cloud/cover/")) return coverRoute(ctx);
    if (pathname.startsWith("/cloud/host/cover/")) return hostCoverRoute(ctx);
    if (pathname.startsWith("/cloud/host/hooks/")) return hostHooksRoute(ctx);
    if (pathname === "/cloud/usage" && get) return usage(ctx);
    if (pathname === "/cloud/limits" && method === "PUT") return putLimit(ctx);
    if (pathname === "/cloud/teams" && get) return listTeams(ctx);
    if (pathname === "/cloud/teams" && method === "POST") return createTeam(ctx);
    if (pathname === "/cloud/boards" && get) return listBoards(ctx);
    if (pathname === "/cloud/boards" && method === "POST") return createBoard(ctx);
    return (await hostRoute(ctx)) ?? (await policyRoute(ctx)) ?? (await memberRoute(ctx)) ?? (await joinRoute(ctx)) ?? (await teamInviteRoute(ctx)) ?? (await myInviteRoute(ctx)) ?? (await logoRoute(ctx)) ?? (await inviteLinkRoute(ctx)) ?? (await useLinkRoute(ctx)) ?? notFound();
  }

  if (pathname === "/shares" || pathname.startsWith("/shares/")) return sharesRoute(ctx);
  if (pathname.startsWith("/w/")) return webhookCall(ctx);
  if (pathname === "/hooks" || pathname.startsWith("/hooks/")) return hooksRoute(ctx);
  if (pathname === "/slack/events" && method === "POST") return slackEvents(ctx);
  if (pathname === "/slack/callback" && (get || method === "POST")) return slackCallback(ctx);
  if (pathname === "/slack/done" && get) return slackDone();
  if (pathname.startsWith("/relay/")) return (await relayRoute(ctx)) ?? notFound();
  if (pathname === "/push/devices" && method === "POST") return registerDevice(ctx);
  if (pathname === "/push/devices" && method === "DELETE") return unregisterDevice(ctx);
  if (pathname === "/push/devices/verify" && method === "POST") return verifyDevice(ctx);
  if (pathname === "/push/send" && method === "POST") return sendPush(ctx);

  if (pathname === "/directory/macs" && get) return listMacs(ctx);
  const mac = MAC_PATH.exec(pathname);
  if (mac !== null) {
    let hostId: string;
    try {
      hostId = decodeURIComponent(mac[1]!);
    } catch {
      return notFound();
    }
    if (method === "PUT") return putMac(ctx, hostId);
    if (method === "DELETE") return deleteMac(ctx, hostId);
  }
  return notFound();
};

export const handle = async (request: Request, env: Env, deps: Deps = {}): Promise<Response> => {
  const url = new URL(request.url);
  let keys;
  try {
    keys = await signingKeys(env.SIGNING_KEY, env.SIGNING_KEY_PREVIOUS);
  } catch {
    return page(503, { title: "Not set up", icon: "alert", lead: "This sign-in server is missing its signing key.", next: "Try again in a few minutes from Aftermath. Until then, Aftermath works without an account." });
  }
  const ctx: Ctx = {
    request,
    url,
    env,
    keys,
    issuer: url.origin,
    nowS: Math.floor((deps.now ?? Date.now)() / 1000),
    fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
    cloud: null,
    defer: (work) => {
      if (deps.deferWork !== undefined) return deps.deferWork(work);
      const settled = Promise.resolve()
        .then(work)
        .catch(() => undefined);
      if (deps.waitUntil !== undefined) deps.waitUntil(settled);
    },
  };
  ctx.cloud = deps.cloud !== undefined ? deps.cloud : providerFromEnv(env, ctx.fetch);
  try {
    return await route(ctx);
  } catch {
    return json(500, { error: "server_error" });
  }
};

/** The daily cleanup (cron): ended links and refresh tokens, Macs 30 days unrefreshed, phones' push tokens 90 days unregistered, yesterday's count of share emails. */
export const cleanup = async (env: Env, nowMs: number = Date.now()): Promise<void> => {
  const nowS = Math.floor(nowMs / 1000);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM email_links WHERE expires_at <= ?").bind(nowS),
    env.DB.prepare("DELETE FROM refresh_tokens WHERE expires_at <= ?").bind(nowS),
    env.DB.prepare("DELETE FROM macs WHERE updated_at <= ?").bind(nowS - MAC_STALE_S),
    env.DB.prepare("DELETE FROM push_devices WHERE updated_at <= ?").bind(nowS - PUSH_DEVICE_STALE_S),
    env.DB.prepare("DELETE FROM hook_calls WHERE at <= ?").bind(nowS - CALL_KEPT_S),
    env.DB.prepare("DELETE FROM share_emails WHERE sent_at <= ?").bind(nowS - SHARE_EMAIL_WINDOW_S),
  ]);
  await forgetCovers(env, nowS);
};
