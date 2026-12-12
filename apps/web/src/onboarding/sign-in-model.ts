import { ACCOUNT_EMAIL_MAX, ACCOUNT_PROVIDERS, type AccountProvider, type AuthAttemptState, type SignInOptions } from "@aftermath/contracts";

/*
 * The sign-in screens (UI v2, Goal 6; account sign-in spec 2026-12-11): which screen shows and what
 * it offers. Pure: the screens component reads the sign-in state and the build's options, and asks
 * here. Sign-in stays optional: every screen can be left with "Skip for now".
 */

/**
 * `start`: the ways in (Apple, Google, an email link); `email`: the address to send a link to;
 * `check`: "Check your email" for the address a link went to.
 */
export type SignInScreen = { readonly kind: "start" } | { readonly kind: "email" } | { readonly kind: "check"; readonly email: string };

/**
 * Someone invited this person (to a team): the screens greet them with it and keep the invited
 * address, so they sign in with the account the invite went to.
 */
export interface SignInInvite {
  /** What they are invited to, e.g. a team's name. */
  readonly team: string;
  /** Who invited them (a name or address), when known. */
  readonly inviter: string | null;
  /** The address the invite went to, when known. */
  readonly email: string | null;
}

/** The buttons on the start screen, in order: Apple, then Google (the email link is its own row). */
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

/** The start screen's title and line: an invite says who asked and what for. */
export const startCopy = (invite: SignInInvite | null): { readonly title: string; readonly description: string } =>
  invite === null
    ? { title: "Sign in to Aftermath", description: "Your iPhone signs in with the same account and finds this Mac. Optional: everything else works without one." }
    : {
        title: `Join ${invite.team}`,
        description: `${invite.inviter === null ? "You're invited" : `${invite.inviter} invited you`} to ${invite.team} on Aftermath${invite.email === null ? "" : ` as ${invite.email}`}. Sign in${invite.email === null ? "" : " with that address"} to accept.`,
      };
