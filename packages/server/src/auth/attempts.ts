import { randomBytes } from "node:crypto";
import { type AccountProvider, AUTH_ATTEMPT_TTL_MS, type AuthAttemptState, type AuthMethod, type AuthPurpose } from "@aftermath/contracts";

/**
 * What an attempt is for: a renderer's `AuthStart` purpose, or `pair` (server-only, never from
 * `AuthStart`): the fresh, nonce-bound Google ID token a pairing client sends its host.
 */
export type AttemptPurpose = AuthPurpose | "pair";

/*
 * Sign-in attempts (remote-access spec, "Flow"): single-use, in memory only, `AUTH_ATTEMPT_TTL_MS`
 * to live (a test can shorten it). An attempt id is a secret: it never reaches a log line, an
 * error or the database. Only the newest attempt can be pending; opening one ends the one before.
 *
 * Life of an attempt: `open` (pending) → `begin` (the browser opened `/auth/begin`, once; it gets
 * its ceremony key, the attempt cookie's value, and the flow it started is recorded: an OAuth
 * `state`, or a passkey's WebAuthn challenge) → the Better Auth hooks ask `liveFor` with the
 * request's attempt cookie AND its flow (a callback of any other flow, a stolen cookie with
 * someone else's flow, never matches) → `bind` (a session is bound) or `refuse` / `cancel` /
 * expiry (it binds nothing, ever).
 *
 * Only the newest attempt is kept: opening one drops every earlier one, so the map never grows.
 */

/** 256 random bits, base64url: never guessed, safe in a URL and a cookie. */
const ATTEMPT_ID_BYTES = 32;
/**
 * Task 3: the attempt cookie carries a key minted at `/auth/begin`, never the attempt id. The id
 * travels in the begin URL (the renderer, the main, the browser's history); the key exists only in
 * this map and in the browser's HttpOnly cookie, so a process that read the URL holds nothing a
 * route accepts once the browser has begun the ceremony.
 */
const CEREMONY_KEY_BYTES = 32;

type Status = "pending" | "bound" | "dead";

export interface Attempt {
  readonly id: string;
  readonly method: AuthMethod;
  readonly purpose: AttemptPurpose;
  /** Account sign-in: the way in picked on the app's screen, and an email link's address (Worker hints). */
  readonly hint: AttemptHint;
  readonly expiresAt: number;
  status: Status;
  begun: boolean;
  /** The ceremony key `/auth/begin` minted (the attempt cookie's value); undefined before begin. */
  key: string | undefined;
  /**
   * The flow this attempt began: for Google the OAuth `state` of the authorization URL, for a passkey
   * the WebAuthn challenge of the options it was last handed. The callback or the verify request
   * must carry exactly it.
   */
  state: string | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface AttemptHint {
  readonly provider?: AccountProvider;
  readonly email?: string;
}

export interface AttemptMap {
  /** A new pending attempt; the previous pending one (if any) dies quietly. */
  readonly open: (method: AuthMethod, purpose: AttemptPurpose, hint?: AttemptHint) => Attempt;
  /** Ends the newest attempt if it is pending; the view goes back to `idle`. */
  readonly cancel: () => void;
  /**
   * The first `/auth/begin` visit: the attempt, while pending and unexpired and not begun before;
   * it now has its ceremony `key` (the cookie value).
   */
  readonly begin: (id: string) => Attempt | undefined;
  /** The attempt whose ceremony key this is, while it can still bind (pending, begun, unexpired). */
  readonly live: (key: string | undefined) => Attempt | undefined;
  /** `live`, and only for a request carrying the attempt's own recorded flow `state`. */
  readonly liveFor: (key: string | undefined, state: string | undefined) => Attempt | undefined;
  /** Records the flow this attempt runs (again for a passkey retry: the newest challenge counts). */
  readonly setState: (id: string, state: string) => void;
  /** Any attempt by its ceremony key (settled ones too), for the `/auth/done` page. */
  readonly peek: (key: string) => Attempt | undefined;
  readonly bind: (id: string) => void;
  readonly refuse: (id: string) => void;
  /** The ceremony ended some other way (an error at the issuer): it binds nothing. */
  readonly fail: (id: string) => void;
}

export const makeAttemptMap = (
  ttlMs: number = AUTH_ATTEMPT_TTL_MS,
  publish: (state: AuthAttemptState) => void,
  now: () => number = Date.now,
): AttemptMap => {
  const attempts = new Map<string, Attempt>();
  let newest: Attempt | undefined;

  const settle = (attempt: Attempt, status: Exclude<Status, "pending">, view: AuthAttemptState["status"] | null): void => {
    if (attempt.timer !== undefined) clearTimeout(attempt.timer);
    attempt.timer = undefined;
    const wasPending = attempt.status === "pending";
    attempt.status = status;
    if (wasPending && view !== null && attempt === newest) publish({ status: view });
  };

  // The map holds at most one attempt (`open` clears it), so a scan is a lookup.
  const byKey = (key: string | undefined): Attempt | undefined => {
    if (key === undefined || key === "") return undefined;
    for (const attempt of attempts.values()) if (attempt.key === key) return attempt;
    return undefined;
  };

  const usable = (attempt: Attempt | undefined): attempt is Attempt =>
    attempt !== undefined && attempt.status === "pending" && now() < attempt.expiresAt;

  return {
    open: (method, purpose, hint = {}) => {
      if (newest !== undefined && newest.status === "pending") settle(newest, "dead", null);
      // Earlier attempts are settled now: none can bind again, so none is kept.
      attempts.clear();
      const attempt: Attempt = {
        id: randomBytes(ATTEMPT_ID_BYTES).toString("base64url"),
        method,
        purpose,
        hint,
        expiresAt: now() + ttlMs,
        status: "pending",
        begun: false,
        key: undefined,
        state: undefined,
        timer: undefined,
      };
      attempt.timer = setTimeout(() => settle(attempt, "dead", "expired"), ttlMs);
      attempt.timer.unref();
      attempts.set(attempt.id, attempt);
      newest = attempt;
      publish({ status: "pending" });
      return attempt;
    },
    cancel: () => {
      if (newest !== undefined && newest.status === "pending") settle(newest, "dead", "idle");
      else publish({ status: "idle" });
    },
    begin: (id) => {
      const attempt = attempts.get(id);
      if (!usable(attempt) || attempt.begun) return undefined;
      attempt.begun = true;
      attempt.key = randomBytes(CEREMONY_KEY_BYTES).toString("base64url");
      return attempt;
    },
    live: (key) => {
      const attempt = byKey(key);
      return usable(attempt) && attempt.begun ? attempt : undefined;
    },
    liveFor: (key, state) => {
      if (state === undefined) return undefined;
      const attempt = byKey(key);
      if (!usable(attempt) || !attempt.begun || attempt.state === undefined) return undefined;
      return attempt.state === state ? attempt : undefined;
    },
    setState: (id, state) => {
      const attempt = attempts.get(id);
      if (attempt !== undefined) attempt.state = state;
    },
    peek: (key) => byKey(key),
    bind: (id) => {
      const attempt = attempts.get(id);
      if (attempt !== undefined) settle(attempt, "bound", "idle");
    },
    refuse: (id) => {
      const attempt = attempts.get(id);
      if (attempt !== undefined) settle(attempt, "dead", "refused");
    },
    fail: (id) => {
      const attempt = attempts.get(id);
      if (attempt !== undefined) settle(attempt, "dead", "expired");
    },
  };
};
