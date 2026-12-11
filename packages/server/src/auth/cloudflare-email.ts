import { createHash } from "node:crypto";
import {
  CLOUDFLARE_API_BASE,
  EMAIL_RATE_PER_ADDRESS,
  EMAIL_RATE_PER_MAC,
  EMAIL_RATE_WINDOW_MS,
  type EmailSender,
} from "@aftermath/contracts";

/*
 * Magic links' delivery (amendment 2026-12-10): Cloudflare Email Sending's REST API, from the Mac,
 * with the owner's Email-Sending-only token. Nothing here logs the token, a link or an address; a
 * failure carries Cloudflare's numeric code and message only.
 */

export interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export type SendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "rejected" | "unreachable"; readonly detail: string | null };

const SEND_TIMEOUT_MS = 15_000;
const DETAIL_MAX = 200;
const SENDER_NAME = "Aftermath";

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** `apiBase`: Cloudflare's, or the fake endpoint's in an E2E run (`AFTERMATH_TEST_EMAIL_API`). */
export const sendEmail = async (
  sender: EmailSender,
  message: EmailMessage,
  options: { readonly apiBase?: string | undefined; readonly fetch?: Fetch | undefined } = {},
): Promise<SendResult> => {
  const base = options.apiBase ?? CLOUDFLARE_API_BASE;
  const doFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  let response: Response;
  try {
    response = await doFetch(`${base}/accounts/${encodeURIComponent(sender.accountId)}/email/sending/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${sender.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        to: message.to,
        from: { address: sender.from, name: SENDER_NAME },
        subject: message.subject,
        text: message.text,
        html: message.html,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "unreachable", detail: null };
  }
  const body = (await response.json().catch(() => null)) as {
    success?: unknown;
    errors?: { code?: unknown; message?: unknown }[];
    result?: { permanent_bounces?: unknown[] } | null;
  } | null;
  if (response.ok && body?.success === true) {
    const bounced = Array.isArray(body.result?.permanent_bounces) && body.result.permanent_bounces.length > 0;
    return bounced ? { ok: false, reason: "rejected", detail: "permanent bounce" } : { ok: true };
  }
  const first = body?.errors?.[0];
  const detail =
    first === undefined
      ? `HTTP ${response.status}`
      : `${typeof first.code === "number" ? `${first.code}: ` : ""}${typeof first.message === "string" ? first.message : ""}`.slice(0, DETAIL_MAX);
  // Never echo the token back, even if an error message quoted it.
  return { ok: false, reason: response.status >= 500 || response.status === 429 ? "unreachable" : "rejected", detail: detail.split(sender.apiToken).join("•••") };
};

/** The magic-link mail: plain and HTML, naming the expiry; the link appears nowhere else. */
export const magicLinkMessage = (to: string, url: string, minutes: number): EmailMessage => ({
  to,
  subject: "Your Aftermath sign-in link",
  text: `Open this link on the Mac where you started signing in to Aftermath:\n\n${url}\n\nIt works once and expires in ${minutes} minutes. If you didn't ask for it, ignore this email.`,
  html: `<p>Open this link on the Mac where you started signing in to Aftermath:</p><p><a href="${escapeHtml(url)}">Sign in to Aftermath</a></p><p>It works once and expires in ${minutes} minutes. If you didn't ask for it, ignore this email.</p>`,
});

export const verifyEmailMessage = (to: string, url: string, minutes: number): EmailMessage => ({
  to,
  subject: "Verify your email for Aftermath",
  text: `Open this link on your Mac to verify this address for Aftermath sign-in:\n\n${url}\n\nIt works once and expires in ${minutes} minutes.`,
  html: `<p>Open this link on your Mac to verify this address for Aftermath sign-in:</p><p><a href="${escapeHtml(url)}">Verify email</a></p><p>It works once and expires in ${minutes} minutes.</p>`,
});

export const testMessage = (to: string): EmailMessage => ({
  to,
  subject: "Aftermath test email",
  text: "Aftermath can send sign-in links through your Cloudflare Email Sending setup.",
  html: "<p>Aftermath can send sign-in links through your Cloudflare Email Sending setup.</p>",
});

const escapeHtml = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * Failed sends (refunded) per Mac in the window: looser than the sent-mail limits, so an owner
 * fixing their setup can retry, but a refused token cannot make unbounded calls to Cloudflare.
 */
export const EMAIL_FAILED_PER_MAC = 20;

/**
 * Sends per address and per Mac in a sliding window. An address is keyed by the SHA-256 of its
 * lower-cased form; the plain address is never kept. The windows live in memory only: a server
 * restart (an app relaunch) starts them afresh.
 */
export const makeEmailLimiter = (
  limits: { perAddress: number; perMac: number; windowMs: number; failedPerMac?: number } = {
    perAddress: EMAIL_RATE_PER_ADDRESS,
    perMac: EMAIL_RATE_PER_MAC,
    windowMs: EMAIL_RATE_WINDOW_MS,
  },
) => {
  const failedPerMac = limits.failedPerMac ?? EMAIL_FAILED_PER_MAC;
  const byAddress = new Map<string, number[]>();
  let all: number[] = [];
  let failed: number[] = [];
  const keyOf = (address: string): string => createHash("sha256").update(address.trim().toLowerCase()).digest("base64url");
  return {
    /** Takes one send for `address` now, or says when the next is allowed (ms from `now`). */
    take: (address: string, now: number = Date.now()): { ok: true } | { ok: false; retryInMs: number } => {
      const since = now - limits.windowMs;
      const key = keyOf(address);
      const mine = (byAddress.get(key) ?? []).filter((t) => t > since);
      all = all.filter((t) => t > since);
      failed = failed.filter((t) => t > since);
      if (mine.length >= limits.perAddress || all.length >= limits.perMac || failed.length >= failedPerMac) {
        const oldest = mine.length >= limits.perAddress ? mine[0]! : all.length >= limits.perMac ? all[0]! : failed[0]!;
        byAddress.set(key, mine);
        return { ok: false, retryInMs: oldest + limits.windowMs - now };
      }
      mine.push(now);
      all.push(now);
      byAddress.set(key, mine);
      return { ok: true };
    },
    /**
     * Gives back the send `take` reserved for `address` at `at`: the mail did not go out (a bad
     * token, an unverified sender), so an owner fixing their setup is not locked out by it. It
     * counts as a failed attempt instead, against the looser `failedPerMac`.
     */
    refund: (address: string, at: number): void => {
      const key = keyOf(address);
      const mine = byAddress.get(key);
      const i = mine?.lastIndexOf(at) ?? -1;
      if (mine !== undefined && i >= 0) mine.splice(i, 1);
      const j = all.lastIndexOf(at);
      if (j >= 0) all.splice(j, 1);
      failed.push(at);
    },
  };
};
export type EmailLimiter = ReturnType<typeof makeEmailLimiter>;
