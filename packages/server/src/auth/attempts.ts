import { randomBytes } from "node:crypto";
import { AUTH_ATTEMPT_TTL_MS, type AuthAttemptState, type AuthMethod, type AuthPurpose } from "@aftermath/contracts";

/*
 * Sign-in attempts (remote-access spec, "Flow"): single-use, in memory only, `AUTH_ATTEMPT_TTL_MS`
 * to live (a test can shorten it). An attempt id is a secret: it never reaches a log line, an
 * error or the database. Only the newest attempt can be pending; opening one ends the one before.
 *
 * Life of an attempt: `open` (pending) → `begin` (the browser opened `/auth/begin`, once; the
 * OAuth `state` of the flow it started is recorded) → the Better Auth hooks ask `liveFor` with the
 * callback's attempt cookie AND its `state` (a callback of any other flow, a stolen cookie with
 * someone else's flow, never matches) → `bind` (a session is bound) or `refuse` / `cancel` /
 * expiry (it binds nothing, ever).
 *
 * Only the newest attempt is kept: opening one drops every earlier one, so the map never grows.
 */

/** 256 random bits, base64url: never guessed, safe in a URL and a cookie. */
const ATTEMPT_ID_BYTES = 32;

type Status = "pending" | "bound" | "dead";

export interface Attempt {
  readonly id: string;
  readonly method: AuthMethod;
  readonly purpose: AuthPurpose;
  readonly expiresAt: number;
  status: Status;
  begun: boolean;
  /** The OAuth `state` of the flow `/auth/begin` started; the callback must carry exactly it. */
  state: string | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface AttemptMap {
  /** A new pending attempt; the previous pending one (if any) dies quietly. */
  readonly open: (method: AuthMethod, purpose: AuthPurpose) => Attempt;
  /** Ends the newest attempt if it is pending; the view goes back to `idle`. */
  readonly cancel: () => void;
  /** The first `/auth/begin` visit: the attempt, while pending and unexpired and not begun before. */
  readonly begin: (id: string) => Attempt | undefined;
  /** The attempt, while it can still bind (pending, begun, unexpired). */
  readonly live: (id: string) => Attempt | undefined;
  /** `live`, and only for a callback carrying the attempt's own recorded `state`. */
  readonly liveFor: (id: string | undefined, state: string | undefined) => Attempt | undefined;
  /** Records the flow `/auth/begin` started for this attempt. */
  readonly setState: (id: string, state: string) => void;
  /** Any attempt by id (settled ones too), for the `/auth/done` page. */
  readonly peek: (id: string) => Attempt | undefined;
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

  const usable = (attempt: Attempt | undefined): attempt is Attempt =>
    attempt !== undefined && attempt.status === "pending" && now() < attempt.expiresAt;

  return {
    open: (method, purpose) => {
      if (newest !== undefined && newest.status === "pending") settle(newest, "dead", null);
      // Earlier attempts are settled now: none can bind again, so none is kept.
      attempts.clear();
      const attempt: Attempt = {
        id: randomBytes(ATTEMPT_ID_BYTES).toString("base64url"),
        method,
        purpose,
        expiresAt: now() + ttlMs,
        status: "pending",
        begun: false,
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
      return attempt;
    },
    live: (id) => {
      const attempt = attempts.get(id);
      return usable(attempt) && attempt.begun ? attempt : undefined;
    },
    liveFor: (id, state) => {
      if (id === undefined || state === undefined) return undefined;
      const attempt = attempts.get(id);
      if (!usable(attempt) || !attempt.begun || attempt.state === undefined) return undefined;
      return attempt.state === state ? attempt : undefined;
    },
    setState: (id, state) => {
      const attempt = attempts.get(id);
      if (attempt !== undefined) attempt.state = state;
    },
    peek: (id) => attempts.get(id),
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
