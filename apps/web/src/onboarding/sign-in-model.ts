import { ACCOUNT_EMAIL_MAX, ACCOUNT_PROVIDERS, type AccountProvider, type AuthAttemptState, type SignInOptions } from "@aftermath/contracts";

/*
 * The sign-in screens (UI v2 Goal 6: docs/design/ui-v2/SignIn.dc.html; account sign-in spec
 * 2026-12-11): which screen shows and what it says. Pure: the screens component reads the sign-in
 * state and the build's options, and asks here. Sign-in stays optional: "Skip for now" always works.
 */

/**
 * `start`: the ways in (Apple, Google, an email link with its address field), or the invite's
 * version of it; `check`: "Check your email" for the address a link went to.
 */
export type SignInScreen = { readonly kind: "start" } | { readonly kind: "check"; readonly email: string };

/**
 * Someone invited this person (to an organization): the start screen shows the invite and keeps
 * the invited address, so they sign in with the account the invite went to.
 */
export interface SignInInvite {
  /** What they are invited to: the organization's name. */
  readonly team: string;
  /** Who invited them (a name or address), when known. */
  readonly inviter: string | null;
  /** The address the invite went to, when known. */
  readonly email: string | null;
  /** The organization's email domain (any address there joins it too), when it has one. */
  readonly domain: string | null;
  /** One line about the organization, e.g. "2 shared boards · 5 members · 7 agents". */
  readonly detail: string | null;
  /** A few members' names, for the avatar stack (at most three are drawn). */
  readonly members: readonly string[];
}

/** The buttons above the "or", in order: Apple, then Google (the email link is its own row). */
export const webProviders = (options: Pick<SignInOptions, "providers">): ReadonlyArray<Exclude<AccountProvider, "email">> =>
  (options.providers ?? ACCOUNT_PROVIDERS).filter((p): p is Exclude<AccountProvider, "email"> => p !== "email");

/** Whether the Worker sends email links (shown until its discovery says otherwise). */
export const emailOffered = (options: Pick<SignInOptions, "providers">): boolean => (options.providers ?? ACCOUNT_PROVIDERS).includes("email");

/** The same shape the Worker accepts (so the app never sends what it would refuse). */
const EMAIL_SHAPE = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

/** A trimmed address that looks like one, or `null`. */
export const emailToSend = (raw: string): string | null => {
  const email = raw.trim();
  return email.length > 0 && email.length <= ACCOUNT_EMAIL_MAX && EMAIL_SHAPE.test(email) ? email : null;
};

/** What the check-your-email screen says under its title, from the newest attempt. */
export type CheckState = "waiting" | "expired" | "refused";

export const checkState = (attempt: AuthAttemptState["status"]): CheckState =>
  attempt === "expired" ? "expired" : attempt === "refused" ? "refused" : "waiting";

/** A link can be sent again this long after the last one. */
export const RESEND_COOLDOWN_S = 60;
/** The Worker's limit (`LINKS_PER_ADDRESS` per `LINK_TTL_S`): links to one address per window. */
export const LINKS_PER_WINDOW = 3;
export const LINK_WINDOW_S = 10 * 60;

/**
 * Seconds before another link to an address may be asked for, from when its earlier links were
 * sent (ms): the cooldown after the last one, and never a link the Worker would refuse as too many.
 */
export const nextLinkIn = (sentAt: readonly number[], now: number): number => {
  const last = sentAt.at(-1);
  if (last === undefined) return 0;
  const recent = sentAt.filter((t) => now - t < LINK_WINDOW_S * 1000);
  const cooldown = RESEND_COOLDOWN_S - (now - last) / 1000;
  const window = recent.length < LINKS_PER_WINDOW ? 0 : LINK_WINDOW_S - (now - recent[recent.length - LINKS_PER_WINDOW]!) / 1000;
  return Math.max(0, cooldown, window);
};

/** "Resend in 0:42" while the cooldown runs, then "Resend link". */
export const resendLabel = (secondsLeft: number): string => (secondsLeft <= 0 ? "Resend link" : `Resend in ${clock(secondsLeft)}`);

/** "0:42", "7:05": a wait as minutes and seconds (rounded up). */
export const clock = (seconds: number): string => {
  const s = Math.ceil(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** The start screen's title and line; an invite asks the person to sign in to join. */
export const startCopy = (invite: SignInInvite | null): { readonly title: string; readonly description: string } => {
  if (invite === null) return { title: "Welcome to Aftermath", description: "Run coding agents on your Macs and in the cloud, and track their work on one board" };
  const any = invite.domain === null ? "" : `any @${invite.domain} address`;
  const description =
    invite.email !== null
      ? `Use the address the invite went to, ${invite.email}${any === "" ? "" : `, or ${any}`}`
      : any !== ""
        ? `Use ${any}`
        : "Sign in to accept the invite";
  return { title: "Sign in to join", description };
};

/** The invite card's line: who invited them to what. */
export const inviteLine = (invite: SignInInvite): string =>
  invite.inviter === null ? `You're invited to ${invite.team}` : `${invite.inviter} invited you to ${invite.team}`;

/** Under "Skip for now": what works without an account, and what signing in adds. */
export const SKIP_NOTE = "Chats, the board and your Macs work without an account. Sign in later for your phone, the cloud and shared boards";
