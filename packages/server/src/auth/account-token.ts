import type { SERVER_TO_SHELL } from "@aftermath/contracts";

/*
 * The Worker refresh token of the account signed in on this Mac (spec 2026-12-11, "Desktop"): the
 * desktop main keeps it in the Keychain and hands it over in the config message at boot; every
 * change (a sign-in, a rotation, a sign-out) goes back to the main as `account-token`. Held in
 * memory only here: never written to the database, a file or a log line. Without the main (the
 * standalone server) it lasts until this server stops.
 */

export interface AccountTokenStore {
  readonly get: () => string | null;
  /** Replaces the token (null: none) and tells the main, when the value changed. */
  readonly set: (next: string | null) => void;
}

export const makeAccountTokenStore = (initial: string | null, post: ((m: SERVER_TO_SHELL) => void) | null): AccountTokenStore => {
  let current = initial === "" ? null : initial;
  return {
    get: () => current,
    set: (next) => {
      const value = next === "" ? null : next;
      if (value === current) return;
      current = value;
      post?.({ type: "account-token", refreshToken: value });
    },
  };
};
