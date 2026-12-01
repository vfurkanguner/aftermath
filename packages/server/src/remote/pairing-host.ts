import { randomBytes } from "node:crypto";
import {
  DEVICE_ID_BITS,
  NotFound,
  PAIR_EMAIL_MAX,
  PAIR_ID_MAX,
  PAIR_MESSAGE_MAX_BYTES,
  PAIR_NAME_MAX,
  PAIR_NONCE_BITS,
  PAIR_PROTOCOL_VERSION,
  PAIR_STEP_TIMEOUT_MS,
  PAIRING_REFUSALS_MAX,
  type PairedAs,
  type PairingRefusal,
  type PairingRequest,
} from "@aftermath/contracts";
import { type Cause, Deferred, Effect, Queue, type Scope } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { SqlClient } from "effect/sql";
import type { AuthServiceShape } from "../auth/auth-service.js";
import { verifyGoogleIdToken, type VerifiedGoogle } from "./google-verify.js";
import type { HostIdentity } from "./identity.js";
import { commit, idTokenNonce, sas } from "./sas.js";

/*
 * The host's side of pairing (remote-access spec, "Pairing protocol"), on `/pair`: one plain
 * WebSocket of JSON messages, served only while the owner holds the window open.
 *
 * 1. C → H `{ v: 1, deviceName, appVersion, account: { name, email, clientAccountId }, devicePub,
 *    commit, googleClientId? }` (`commit` = SHA-256(clientNonce));
 * 2. H → C `{ hostId, hostPub, hostNonce, hostName }`;
 * 3. C → H `{ googleIdToken }`, only when the client's account has Google: a fresh token whose
 *    `nonce` is `base64url(SHA-256("aftermath-pair-v1" ‖ devicePub ‖ hostNonce))`;
 * 4. C → H `{ clientNonce }`, checked against the commitment; both sides now show the code;
 * 5. the owner's Approve or Deny (or C's `{ reject: "mismatch" }`, "Codes don't match");
 * 6. H → C `{ paired: true, deviceId, pairedAs }` or `{ refused: <reason> }`.
 *
 * The window: `windowMs` (2 min), one request at a time (a second requester is told `busy`), closed
 * by one approval, three refusals (a Deny, a mismatch, a wrong commitment), Close, Off or a sign-out.
 * Nothing persists unless approved. Owner class only when a verified, nonce-bound Google `sub`
 * equals the host owner's. Nonces and the ID token are never logged or stored.
 */

const B64URL = "base64url";
const NONCE_BYTES = PAIR_NONCE_BITS / 8;
const DEVICE_ID_BYTES = DEVICE_ID_BITS / 8;
const ACCOUNT_ID_BYTES = 16;
const ED25519_KEY_BYTES = 32;
const SHA256_BYTES = 32;
const CLOSE_NORMAL = 1000;
const B64URL_TEXT = /^[A-Za-z0-9_-]+$/;
const HTTP_UNAUTHORIZED = 401;
const AUDIT_PAIR = "pair";
const AUDIT_REFUSED = "pair-refused";
const decoder = new TextDecoder();

/** Exactly `bytes` bytes of canonical base64url. */
const isB64url = (value: unknown, bytes: number): value is string => {
  if (typeof value !== "string" || !B64URL_TEXT.test(value)) return false;
  const decoded = Buffer.from(value, B64URL);
  return decoded.length === bytes && decoded.toString(B64URL) === value;
};
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

interface Hello {
  readonly deviceName: string;
  readonly account: { readonly name: string; readonly email: string | null };
  readonly devicePub: string;
  readonly commit: string;
  readonly googleClientId: string | undefined;
}

const parseHello = (raw: unknown): Hello | undefined => {
  const m = record(raw);
  const account = record(m?.account);
  if (m === undefined || account === undefined || m.v !== PAIR_PROTOCOL_VERSION) return undefined;
  if (!text(m.deviceName, PAIR_NAME_MAX) || !text(m.appVersion, PAIR_NAME_MAX)) return undefined;
  if (!text(account.name, PAIR_NAME_MAX) || !text(account.clientAccountId, PAIR_ID_MAX)) return undefined;
  const email = account.email === undefined || account.email === null ? null : text(account.email, PAIR_EMAIL_MAX) ? account.email : undefined;
  if (email === undefined) return undefined;
  if (!isB64url(m.devicePub, ED25519_KEY_BYTES) || !isB64url(m.commit, SHA256_BYTES)) return undefined;
  const googleClientId = m.googleClientId === undefined ? undefined : text(m.googleClientId, PAIR_EMAIL_MAX) ? m.googleClientId : null;
  if (googleClientId === null) return undefined;
  return { deviceName: m.deviceName.trim(), account: { name: account.name.trim(), email }, devicePub: m.devicePub, commit: m.commit, googleClientId };
};

/** How a request ended: approved (the reply carries the device) or refused. */
type End = { readonly kind: "approved"; readonly deviceId: string; readonly pairedAs: PairedAs } | { readonly kind: "refused"; readonly reason: PairingRefusal };

interface Session {
  /** Set once the code is shown (step 4): what the owner's prompt shows. */
  request: PairingRequest | null;
  /** What an approval stores. */
  approval: { devicePub: string; deviceName: string; name: string; email: string | null; googleSub: string | null } | null;
  readonly ended: Deferred.Deferred<End>;
}

interface Window {
  readonly closesAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
  refusals: number;
  session: Session | null;
}

export interface PairingHostDeps {
  /** The identity remote access serves with (set while On). */
  readonly identity: () => HostIdentity | undefined;
  readonly hostName: () => string;
  readonly windowMs: number;
  readonly auth: AuthServiceShape;
  readonly sql: SqlClient.SqlClient;
  /** Republishes `RemoteHostState` (the window and the pending request). */
  readonly publish: Effect.Effect<void>;
}

export interface PairingHost {
  /** Opens (or reopens, fresh) the window; the caller checked that remote access is on. */
  readonly open: Effect.Effect<void>;
  /** Closes the window; a pending request is refused `closed`. */
  readonly close: Effect.Effect<void>;
  readonly isOpen: () => boolean;
  /** For `RemoteHostState.pairing`. */
  readonly state: () => { readonly closesAt: number; readonly pending: PairingRequest | null } | null;
  readonly decide: (requestId: string, decision: "approve" | "deny", grants: readonly string[], sameAs: string | undefined) => Effect.Effect<void, NotFound>;
  /** The `/pair` route on the LAN app (behind its guard: reached only while the window is open). */
  readonly route: Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope | HttpServerRequest.HttpServerRequest>;
}

const nowIso = () => new Date().toISOString();
const randomId = (bytes: number) => randomBytes(bytes).toString(B64URL);

export const makePairingHost = (deps: PairingHostDeps): PairingHost => {
  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, deps.sql);
  let window: Window | null = null;

  const audit = (event: string, accountId: string | null, deviceId: string | null, detail: Record<string, unknown>) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO remote_audit (at, event, account_id, device_id, detail) VALUES (${nowIso()}, ${event}, ${accountId}, ${deviceId}, ${JSON.stringify(detail)})`;
      }),
    ).pipe(Effect.ignore);

  /** Ends the window's request (if any) with `end`. */
  const endSession = (session: Session, end: End) => Deferred.succeed(session.ended, end).pipe(Effect.asVoid);

  const closeWindow = (reason: "timeout" | "closed") =>
    Effect.suspend(() => {
      const current = window;
      if (current === null) return Effect.void;
      window = null;
      clearTimeout(current.timer);
      const session = current.session;
      return (session === null ? Effect.void : endSession(session, { kind: "refused", reason })).pipe(Effect.andThen(deps.publish));
    });

  /** A refusal of the window's request; the third closes the window. */
  const refused = (session: Session, reason: PairingRefusal) =>
    Effect.gen(function* () {
      yield* endSession(session, { kind: "refused", reason });
      const current = window;
      if (current === null || current.session !== session) return;
      current.session = null;
      if (reason === "denied" || reason === "mismatch") current.refusals += 1;
      yield* audit(AUDIT_REFUSED, null, null, { reason, device: session.request?.deviceName ?? null });
      if (current.refusals >= PAIRING_REFUSALS_MAX) yield* closeWindow("closed");
      else yield* deps.publish;
    });

  const open = Effect.gen(function* () {
    yield* closeWindow("closed");
    const timer = setTimeout(() => Effect.runFork(closeWindow("timeout")), deps.windowMs);
    timer.unref();
    window = { closesAt: Date.now() + deps.windowMs, timer, refusals: 0, session: null };
    yield* deps.publish;
  });

  /** The account an approval lands on, and what is written. */
  const approve = (session: Session, grants: readonly string[], sameAs: string | undefined) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const request = session.request!;
        const a = session.approval!;
        const now = nowIso();
        let accountId: string | undefined;
        if (request.kind === "owner") {
          const rows = yield* sql<{ id: string }>`SELECT id FROM remote_accounts WHERE kind = 'owner' AND google_sub = ${a.googleSub} LIMIT 1`;
          accountId = rows[0]?.id;
          // The host owner's own Approve re-admits the owner account if it had been revoked.
          if (accountId !== undefined) yield* sql`UPDATE remote_accounts SET revoked_at = NULL, name = ${a.name}, email = ${a.email} WHERE id = ${accountId}`;
        } else if (sameAs !== undefined) {
          const rows = yield* sql<{ id: string }>`SELECT id FROM remote_accounts WHERE id = ${sameAs} AND kind = 'person' AND revoked_at IS NULL`;
          if (rows[0] === undefined) return yield* new NotFound({ what: "account", id: sameAs });
          accountId = rows[0].id;
        } else if (request.matchedAccountId !== null) {
          const rows = yield* sql<{ id: string }>`SELECT id FROM remote_accounts WHERE id = ${request.matchedAccountId} AND revoked_at IS NULL`;
          accountId = rows[0]?.id;
        }
        if (accountId === undefined) {
          accountId = randomId(ACCOUNT_ID_BYTES);
          // A `sub` another (revoked) account still holds is not repeated: the column is unique.
          const taken = a.googleSub === null ? [] : yield* sql<{ id: string }>`SELECT id FROM remote_accounts WHERE google_sub = ${a.googleSub}`;
          const sub = taken.length === 0 ? a.googleSub : null;
          yield* sql`INSERT INTO remote_accounts (id, kind, name, email, google_sub, verified, created_at)
            VALUES (${accountId}, ${request.kind}, ${a.name}, ${a.email}, ${sub}, ${request.verification === "google" ? 1 : 0}, ${now})`;
        }
        if (request.kind === "person") {
          for (const projectId of grants) {
            yield* sql`INSERT OR IGNORE INTO remote_grants (account_id, project_id, granted_at)
              SELECT ${accountId}, id, ${now} FROM projects WHERE id = ${projectId}`;
          }
        }
        const deviceId = randomId(DEVICE_ID_BYTES);
        yield* sql`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at)
          VALUES (${deviceId}, ${accountId}, ${a.deviceName}, ${a.devicePub}, ${now})`;
        yield* sql`INSERT INTO remote_audit (at, event, account_id, device_id, detail)
          VALUES (${now}, ${AUDIT_PAIR}, ${accountId}, ${deviceId}, ${JSON.stringify({ kind: request.kind, verification: request.verification, grants: request.kind === "person" ? grants.length : null })})`;
        return { deviceId, accountId };
      }).pipe(
        (effect) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect)),
        Effect.catchTag("SqlError", (e) => Effect.die(e)),
      ),
    );

  const decide: PairingHost["decide"] = (requestId, decision, grants, sameAs) =>
    Effect.gen(function* () {
      const session = window?.session ?? null;
      if (session === null || session.request?.requestId !== requestId) return yield* new NotFound({ what: "pairing request", id: requestId });
      if (decision === "deny") return yield* refused(session, "denied");
      const { deviceId } = yield* approve(session, grants, sameAs);
      yield* endSession(session, { kind: "approved", deviceId, pairedAs: session.request.kind });
      // One approval closes the window (its request is no longer pending).
      if (window !== null && window.session === session) window.session = null;
      yield* closeWindow("closed");
    });

  /** One `/pair` connection. */
  const route: PairingHost["route"] = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const current = window;
    const isUpgrade = (request.headers["upgrade"] ?? "").toLowerCase() === "websocket";
    if (current === null || !isUpgrade) return HttpServerResponse.empty({ status: HTTP_UNAUTHORIZED, headers: { connection: "close" } });
    // The one slot is claimed before anything yields, so two requesters can never both hold it.
    const session: Session | null = current.session === null ? { request: null, approval: null, ended: Deferred.makeUnsafe<End>() } : null;
    if (session !== null) current.session = session;
    const socket = yield* Effect.orDie(request.upgrade);
    const writer = yield* socket.writer;
    const send = (message: unknown) => writer.write(JSON.stringify(message)).pipe(Effect.ignore);
    const finish = (message: unknown) => send(message).pipe(Effect.andThen(writer.write(new Socket.CloseEvent(CLOSE_NORMAL)).pipe(Effect.ignore)));
    if (session === null) {
      yield* finish({ refused: "busy" });
      return HttpServerResponse.empty();
    }

    const inbox = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.gen(function* () {
      const { pull } = yield* socket.reader;
      for (;;) {
        for (const frame of yield* pull) {
          const raw = typeof frame === "string" ? frame : decoder.decode(frame);
          // An oversized message ends the connection (an ID token is ~1–2 KB).
          if (Buffer.byteLength(raw) > PAIR_MESSAGE_MAX_BYTES) return;
          Queue.offerUnsafe(inbox, raw);
        }
      }
    }).pipe(
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => Queue.endUnsafe(inbox))),
      Effect.forkScoped,
    );

    type Got = { readonly kind: "msg"; readonly value: Record<string, unknown> | undefined } | { readonly kind: "end"; readonly end: End } | { readonly kind: "gone" } | { readonly kind: "timeout" };
    const message = Queue.take(inbox).pipe(
      Effect.map((raw): Got => {
        try {
          return { kind: "msg", value: record(JSON.parse(raw)) };
        } catch {
          return { kind: "msg", value: undefined };
        }
      }),
      Effect.catch(() => Effect.succeed<Got>({ kind: "gone" })),
    );
    const ended = Deferred.await(session.ended).pipe(Effect.map((end): Got => ({ kind: "end", end })));
    const next = (timeoutMs?: number): Effect.Effect<Got> => {
      const raced = Effect.raceFirst(message, ended);
      return timeoutMs === undefined ? raced : Effect.raceFirst(raced, Effect.sleep(timeoutMs).pipe(Effect.as<Got>({ kind: "timeout" })));
    };

    /** The protocol up to the owner's decision; its result is what the client is told. */
    const run: Effect.Effect<End> = Effect.gen(function* () {
      const identity = deps.identity();
      if (identity === undefined) return yield* refused(session, "closed").pipe(Effect.as<End>({ kind: "refused", reason: "closed" }));
      const refuse = (reason: PairingRefusal) => refused(session, reason).pipe(Effect.as<End>({ kind: "refused", reason }));
      // A wrong message, a silent peer or a dropped socket ends the request without counting
      // (a scanner must not be able to close the owner's window).
      const dropped = refuse("closed");

      const first = yield* next(PAIR_STEP_TIMEOUT_MS);
      if (first.kind === "end") return first.end;
      const hello = first.kind === "msg" ? parseHello(first.value) : undefined;
      if (hello === undefined) return yield* dropped;
      const hostNonce = randomId(NONCE_BYTES);
      yield* send({ hostId: identity.hostId, hostPub: identity.publicKeyRaw, hostNonce, hostName: deps.hostName() });

      // Step 3 (optional, as long as the window lasts: a browser round), then step 4.
      let reply = yield* next();
      let idToken: string | undefined;
      if (reply.kind === "msg" && typeof reply.value?.googleIdToken === "string") {
        idToken = reply.value.googleIdToken;
        reply = yield* next(PAIR_STEP_TIMEOUT_MS);
      }
      if (reply.kind === "end") return reply.end;
      if (reply.kind !== "msg") return yield* dropped;
      const clientNonce = reply.value?.clientNonce;
      if (!isB64url(clientNonce, NONCE_BYTES)) return yield* dropped;
      // The commitment binds the client to its nonce before it saw ours.
      if (commit(clientNonce) !== hello.commit) return yield* refuse("mismatch");

      let verified: VerifiedGoogle | undefined;
      if (idToken !== undefined) {
        const google = yield* deps.auth.googleVerification;
        const audience = [google.clientId, hello.googleClientId].filter((id): id is string => id !== undefined);
        verified = yield* verifyGoogleIdToken(idToken, {
          discoveryUrl: google.discoveryUrl,
          clientId: audience,
          expectedNonce: idTokenNonce(hello.devicePub, hostNonce),
        }).pipe(Effect.option, Effect.map((o) => (o._tag === "Some" ? o.value : undefined)));
      }
      const owner = yield* deps.auth.owner;
      const ownerSub = owner._tag === "Some" ? owner.value.googleSub : null;
      const kind: PairedAs = verified !== undefined && ownerSub !== null && verified.sub === ownerSub ? "owner" : "person";
      const matched =
        verified === undefined
          ? []
          : yield* withSql(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                return yield* sql<{ id: string }>`SELECT id FROM remote_accounts WHERE google_sub = ${verified.sub} AND kind = ${kind} AND revoked_at IS NULL LIMIT 1`;
              }),
            ).pipe(Effect.orDie);
      const name = verified?.name ?? hello.account.name;
      const email = verified === undefined ? hello.account.email : verified.email;
      session.approval = { devicePub: hello.devicePub, deviceName: hello.deviceName, name, email, googleSub: verified?.sub ?? null };
      session.request = {
        requestId: randomId(ACCOUNT_ID_BYTES),
        account: { name, email },
        verification: verified === undefined ? "none" : "google",
        kind,
        matchedAccountId: matched[0]?.id ?? null,
        deviceName: hello.deviceName,
        code: sas(identity.publicKeyRaw, hello.devicePub, hostNonce, clientNonce),
      };
      yield* deps.publish;

      // The owner decides; the client may say the codes differ, or go. Any other message is ignored.
      for (;;) {
        const decision = yield* next();
        if (decision.kind === "end") return decision.end;
        if (decision.kind !== "msg") return yield* dropped;
        if (decision.value?.reject === "mismatch") return yield* refuse("mismatch");
      }
    });

    const end = yield* run.pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          // Whatever happened, the slot is free again (an approval already closed the window).
          if (window !== null && window.session === session) {
            window.session = null;
            return deps.publish;
          }
          return Effect.void;
        }),
      ),
    );
    yield* finish(end.kind === "approved" ? { paired: true, deviceId: end.deviceId, pairedAs: end.pairedAs } : { refused: end.reason });
    return HttpServerResponse.empty();
  });

  return {
    open,
    close: closeWindow("closed"),
    isOpen: () => window !== null,
    state: () => (window === null ? null : { closesAt: window.closesAt, pending: window.session?.request ?? null }),
    decide,
    route,
  };
};
