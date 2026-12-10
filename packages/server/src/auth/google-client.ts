import type { AppleClient, EmailSender, GoogleClient, SHELL_TO_SERVER } from "@aftermath/contracts";
import { Effect, Stream } from "effect";

/*
 * The owner's sign-in provider settings, as the desktop main hands them over: in the config
 * message at boot (read from the Keychain) and as shell messages when the owner saves or clears
 * one in Settings → Sign-in: the Google OAuth client (`google-client`), Sign in with Apple's client
 * (`apple-client`, amendment 2026-12-10) and the magic links' Cloudflare sender (`email-sender`).
 * Held in memory only: never written to the database, a file or a log line.
 */

export interface Holder<T> {
  readonly get: () => T | null;
  readonly set: (next: T | null) => void;
}

const makeHolder = <T>(initial: T | null): Holder<T> => {
  let current = initial;
  return {
    get: () => current,
    set: (next) => {
      current = next;
    },
  };
};

export type GoogleClientHolder = Holder<GoogleClient>;
export type AppleClientHolder = Holder<AppleClient>;
export type EmailSenderHolder = Holder<EmailSender>;

export const makeGoogleClientHolder = (initial: GoogleClient | null): GoogleClientHolder => makeHolder(initial);
export const makeAppleClientHolder = (initial: AppleClient | null): AppleClientHolder => makeHolder(initial);
export const makeEmailSenderHolder = (initial: EmailSender | null): EmailSenderHolder => makeHolder(initial);

/** Applies the main's Google client messages to `holder` until interrupted; ignores every other message. */
export const followGoogleClient = (holder: GoogleClientHolder, messages: Stream.Stream<SHELL_TO_SERVER>): Effect.Effect<void> =>
  followSignInSecrets({ google: holder }, messages);

/** Applies every provider message to its holder until interrupted; ignores every other message. */
export const followSignInSecrets = (
  holders: { readonly google?: GoogleClientHolder; readonly apple?: AppleClientHolder; readonly email?: EmailSenderHolder },
  messages: Stream.Stream<SHELL_TO_SERVER>,
): Effect.Effect<void> =>
  Stream.runForEach(messages, (message) =>
    Effect.sync(() => {
      switch (message.type) {
        case "google-client":
          holders.google?.set({ clientId: message.clientId, clientSecret: message.clientSecret });
          return;
        case "google-client-cleared":
          holders.google?.set(null);
          return;
        case "apple-client":
          holders.apple?.set({ ...message.client });
          return;
        case "apple-client-cleared":
          holders.apple?.set(null);
          return;
        case "email-sender":
          holders.email?.set({ ...message.sender });
          return;
        case "email-sender-cleared":
          holders.email?.set(null);
          return;
        default:
          return;
      }
    }),
  );
