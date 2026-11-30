import type { GoogleClient, SHELL_TO_SERVER } from "@aftermath/contracts";
import { Effect, Stream } from "effect";

/*
 * The owner's Google OAuth client, as the desktop main hands it over: in the config message at
 * boot (read from the Keychain) and as `google-client` / `google-client-cleared` shell messages
 * when the owner saves or clears it in Settings → Sign-in. Held in memory only: never written to
 * the database, a file or a log line.
 */

export interface GoogleClientHolder {
  readonly get: () => GoogleClient | null;
  readonly set: (next: GoogleClient | null) => void;
}

export const makeGoogleClientHolder = (initial: GoogleClient | null): GoogleClientHolder => {
  let current = initial;
  return {
    get: () => current,
    set: (next) => {
      current = next;
    },
  };
};

/** Applies the main's Google client messages to `holder` until interrupted; ignores every other message. */
export const followGoogleClient = (
  holder: GoogleClientHolder,
  messages: Stream.Stream<SHELL_TO_SERVER>,
): Effect.Effect<void> =>
  Stream.runForEach(messages, (message) =>
    Effect.sync(() => {
      if (message.type === "google-client") {
        holder.set({ clientId: message.clientId, clientSecret: message.clientSecret });
      } else if (message.type === "google-client-cleared") {
        holder.set(null);
      }
    }),
  );
