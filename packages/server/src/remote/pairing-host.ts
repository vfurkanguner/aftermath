import { randomBytes } from "node:crypto";
import {
  DEVICE_ID_BITS,
  NotFound,
  PairingNotConfirmed,
  PAIR_EMAIL_MAX,
  PAIR_ID_MAX,
  PAIR_MESSAGE_MAX_BYTES,
  PAIR_NAME_MAX,
  PAIR_NONCE_BITS,
  PAIR_PROTOCOL_VERSION,
  PAIR_REVEAL_TIMEOUT_MS,
  PAIR_STEP_TIMEOUT_MS,
  PAIRING_REFUSALS_MAX,
  type PairedAs,
  type PairingRefusal,
  type PairingAccount,
  type PairingRequest,
} from "@aftermath/contracts";
import { Cause, Deferred, Effect, Fiber, Queue, type Scope } from "effect";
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
 *    commit }` (`commit` = SHA-256(clientNonce));
 * 2. H → C `{ hostId, hostPub, hostNonce, hostName }`;
 * 3. C → H `{ googleIdToken }`, only when the client's account has Google: a fresh token whose
 *    `nonce` is `base64url(SHA-256("aftermath-pair-v1" ‖ devicePub ‖ hostNonce))`;
 * 4. C → H `{ clientNonce }`, checked against the commitment; both sides now show the code;
 * 5. C → H `{ confirm: "match" }` when C's user says "Codes match" (or `{ reject: "mismatch" }`,
 *    "Codes don't match"); the owner's Approve is accepted only after C's confirmation, a Deny any time;
 * 6. H → C `{ paired: true, deviceId, pairedAs }` or `{ refused: <reason> }`.
 *
 * The window: `windowMs` (2 min), one request at a time (a second requester is told `busy`), closed
 * by one approval, three refusals (a Deny, a "Codes don't match"), Close, Off or a sign-out.
 * Nothing persists unless approved; every refusal appends a `deny` audit row with its reason. Owner
 * class only when a verified, nonce-bound Google `sub` equals the host owner's. Another person is
 * matched to its account by verified `sub`; otherwise the owner links it to a known person ("Same
 * person as …") or makes a new account. Nonces and the ID token are never logged or stored.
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
/** Spec: "Every pair, deny, … is appended to `remote_audit`": each refusal is a `deny`, its reason in the detail. */
const AUDIT_DENY = "deny";
/** C's "Codes match" and "Codes don't match" on the wire. */
const CONFIRM_MATCH = "match";
const REJECT_MISMATCH = "mismatch";
/** The detail reason of a window's summary row of peer-side failures. */
const PEER_FAILURES = "peer-failures";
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
  return { deviceName: m.deviceName.trim(), account: { name: account.name.trim(), email }, devicePub: m.devicePub, commit: m.commit };
};

/** How a request ended: approved (the reply carries the device) or refused. */
type End = { readonly kind: "approved"; readonly deviceId: string; readonly pairedAs: PairedAs } | { readonly kind: "refused"; readonly reason: PairingRefusal };

interface Session {
  /** Set once the code is shown (step 4): what the owner's prompt shows. */
  request: PairingRequest | null;
  /** C's user said "Codes match": only then may the owner's Approve store anything. */
  confirmed: boolean;
  /** A refusal of it is under way (audited once, counted once). */
  refusing: boolean;
  /** What an approval stores. */
  approval: { devicePub: string; deviceName: string; name: string; email: string | null; googleSub: string | null } | null;
  readonly ended: Deferred.Deferred<End>;
}

/** Peer-side failures of one window, written as one summary row when it closes (review M2). */
interface PeerFailures {
  /** A second requester while one held the slot. */
  busy: number;
  /** A peer that went (junk, silence, a drop) before its code was shown. */
  dropped: number;
  /** A reveal that did not match its commitment (review M3: never the user's "Codes don't match"). */
  commitment: number;
}

interface Window {
  readonly closesAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
  refusals: number;
  session: Session | null;
  readonly peerFailures: PeerFailures;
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
  /**
   * Announces grants an approval added to an existing person account (already written in its
   * transaction), so that account's live streams hear of them (`AccessChanged`).
   */
  readonly announceGranted: (accountId: string, projectIds: readonly string[]) => Effect.Effect<void>;
  readonly log: (line: string) => void;
}

export interface PairingHost {
  /** Opens (or reopens, fresh) the window; the caller checked that remote access is on. */
  readonly open: Effect.Effect<void>;
  /** Closes the window; a pending request is refused `closed`. */
  readonly close: Effect.Effect<void>;
  readonly isOpen: () => boolean;
  /** For `RemoteHostState.pairing`. */
  readonly state: () => { readonly closesAt: number; readonly connecting: boolean; readonly pending: PairingRequest | null } | null;
  readonly decide: (
    requestId: string,
    decision: "approve" | "deny",
    grants: readonly string[],
    sameAs: string | undefined,
  ) => Effect.Effect<void, NotFound | PairingNotConfirmed>;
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
      // Review M1: a refusal already under way wrote its row; the window's close does not add one.
      const ending =
        session === null
          ? Effect.void
          : session.refusing
            ? endSession(session, { kind: "refused", reason })
            : Effect.sync(() => {
                session.refusing = true;
              }).pipe(
                Effect.andThen(
                  // A request that never showed its code is a peer-side failure, not an owner-visible one.
                  session.request === null
                    ? Effect.sync(() => {
                        current.peerFailures.dropped += 1;
                      })
                    : audit(AUDIT_DENY, null, null, { reason, device: session.request.deviceName }),
                ),
                Effect.andThen(endSession(session, { kind: "refused", reason })),
              );
      const f = current.peerFailures;
      const summary =
        f.busy + f.dropped + f.commitment === 0 ? Effect.void : audit(AUDIT_DENY, null, null, { reason: PEER_FAILURES, busy: f.busy, dropped: f.dropped, commitment: f.commitment });
      return ending.pipe(Effect.andThen(summary), Effect.andThen(deps.publish));
    });

  /**
   * A refusal of the window's request. A Deny and the client's "Codes don't match" count; the third
   * closes the window. A peer's own failures (junk, silence, a wrong commitment) never count, so an
   * unpaired peer cannot close the owner's window with cheap connections (review M3b).
   */
  const refused = (
    session: Session,
    reason: PairingRefusal,
    counts: boolean = reason === "denied" || reason === "mismatch",
    peerSide: "commitment" | "dropped" | undefined = undefined,
  ) =>
    Effect.gen(function* () {
      const current = window;
      const live = current !== null && current.session === session && !session.refusing;
      if (live) session.refusing = true;
      // The audit row is written before the peer is told, so a refusal it saw is always on record.
      // Peer-side failures (a drop before the code, a wrong commitment) only count toward the
      // window's one summary row (review M2, M3), so a peer cannot flood the owner's audit.
      if (live && current !== null) {
        if (peerSide === "commitment") current.peerFailures.commitment += 1;
        else if (peerSide === "dropped" || session.request === null) current.peerFailures.dropped += 1;
        else yield* audit(AUDIT_DENY, null, null, { reason, device: session.request.deviceName });
      }
      yield* endSession(session, { kind: "refused", reason });
      if (current === null || !live) return;
      current.session = null;
      if (counts) current.refusals += 1;
      if (current.refusals >= PAIRING_REFUSALS_MAX) yield* closeWindow("closed");
      else yield* deps.publish;
    });

  const open = Effect.gen(function* () {
    yield* closeWindow("closed");
    const timer = setTimeout(() => Effect.runFork(closeWindow("timeout")), deps.windowMs);
    timer.unref();
    window = { closesAt: Date.now() + deps.windowMs, timer, refusals: 0, session: null, peerFailures: { busy: 0, dropped: 0, commitment: 0 } };
    yield* deps.publish;
  });

  /**
   * The account an approval lands on, and what is written, in one transaction.
   *
   * Review I2, the rule (Task 10 relies on it): **an approval never clears `revoked_at`.** A revoked
   * account stays revoked, and so do its devices (`findLiveDevice` needs both the device and its
   * account live, so a revoke that stamps only the account keeps them dead). Pairing again after a
   * revoke makes a **new** account row; the verified `sub` moves to it (the revoked row keeps its
   * name and history, its `google_sub` cleared, since the column is unique). An explicit un-revoke,
   * if ever wanted, belongs to the host's accounts screen, never to pairing.
   *
   * Review M4: the request's outcome is settled inside the transaction, before it commits. If the
   * window closed (timeout) or the client went first, nothing is written (rolled back, `NotFound`);
   * if the rows are written, the client is told it is paired.
   */
  const approve = (session: Session, grants: readonly string[], sameAs: string | undefined) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const request = session.request!;
        const a = session.approval!;
        const now = nowIso();
        let accountId: string | undefined;
        if (request.kind === "person" && request.matchedAccountId === null && sameAs !== undefined) {
          // "Same person as {name}": a live person account the prompt offered (never a revoked one).
          const rows = yield* sql<{ id: string }>`SELECT id FROM remote_accounts WHERE id = ${sameAs} AND kind = 'person' AND revoked_at IS NULL`;
          if (rows[0] === undefined) return yield* new NotFound({ what: "account", id: sameAs });
          accountId = rows[0].id;
        } else if (a.googleSub !== null) {
          // The live account of this class holding the verified `sub`, if any (never a revoked one).
          const rows = yield* sql<{ id: string }>`SELECT id FROM remote_accounts
            WHERE google_sub = ${a.googleSub} AND kind = ${request.kind} AND revoked_at IS NULL LIMIT 1`;
          accountId = rows[0]?.id;
        }
        const existing = accountId !== undefined;
        if (accountId === undefined) {
          accountId = randomId(ACCOUNT_ID_BYTES);
          let sub = a.googleSub;
          if (sub !== null) {
            // The `sub` moves off a revoked account to the new one (the revoked one stays revoked).
            yield* sql`UPDATE remote_accounts SET google_sub = NULL WHERE google_sub = ${sub} AND revoked_at IS NOT NULL`;
            // A live account of the other class holding it keeps it (unique column): this one goes without.
            const taken = yield* sql<{ id: string }>`SELECT id FROM remote_accounts WHERE google_sub = ${sub}`;
            if (taken.length > 0) sub = null;
          }
          yield* sql`INSERT INTO remote_accounts (id, kind, name, email, google_sub, verified, created_at)
            VALUES (${accountId}, ${request.kind}, ${a.name}, ${a.email}, ${sub}, ${request.verification === "google" ? 1 : 0}, ${now})`;
        }
        // Review I1: the ticked projects are added in this transaction, for a new or an existing
        // account alike: atomic with the device, add-only (never a read-then-replace that could undo
        // a concurrent SetGrants). What was really added is announced after the commit.
        const added: string[] = [];
        if (request.kind === "person") {
          for (const projectId of new Set(grants)) {
            const inserted = yield* sql<{ projectId: string }>`INSERT OR IGNORE INTO remote_grants (account_id, project_id, granted_at)
              SELECT ${accountId}, id, ${now} FROM projects WHERE id = ${projectId} RETURNING project_id AS projectId`;
            added.push(...inserted.map((r) => r.projectId));
          }
        }
        const deviceId = randomId(DEVICE_ID_BYTES);
        yield* sql`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at)
          VALUES (${deviceId}, ${accountId}, ${a.deviceName}, ${a.devicePub}, ${now})`;
        yield* sql`INSERT INTO remote_audit (at, event, account_id, device_id, detail)
          VALUES (${now}, ${AUDIT_PAIR}, ${accountId}, ${deviceId}, ${JSON.stringify({ kind: request.kind, verification: request.verification, account: existing ? "existing" : "new", grants: request.kind === "person" ? grants.length : null })})`;
        const won = yield* Deferred.succeed(session.ended, { kind: "approved", deviceId, pairedAs: request.kind });
        if (!won) return yield* new NotFound({ what: "pairing request", id: request.requestId });
        return { deviceId, accountId, existing, added };
      }).pipe(
        (effect) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect)),
        Effect.catchTag("SqlError", (e) => Effect.die(e)),
      ),
    ).pipe(
      // An existing account may hold live streams: they hear of the added grants (`AccessChanged`).
      // The rows are already committed, so a failed announcement only delays that to a reconnect.
      Effect.tap(({ accountId, existing, added }) =>
        existing && added.length > 0
          ? deps.announceGranted(accountId, added).pipe(
              Effect.catchCause((cause) => Effect.sync(() => deps.log(`announcing a pairing's added grants failed: ${Cause.pretty(cause)}`))),
            )
          : Effect.void,
      ),
    );

  const decide: PairingHost["decide"] = (requestId, decision, grants, sameAs) =>
    Effect.gen(function* () {
      const session = window?.session ?? null;
      if (session === null || session.request?.requestId !== requestId) return yield* new NotFound({ what: "pairing request", id: requestId });
      if (decision === "deny") return yield* refused(session, "denied");
      // Both sides confirm: the owner's Approve counts only once C's user said "Codes match".
      if (!session.confirmed) return yield* new PairingNotConfirmed();
      yield* approve(session, grants, sameAs);
      // One approval closes the window (its request is no longer pending).
      if (window !== null && window.session === session) window.session = null;
      yield* closeWindow("closed");
    });

  /** The live person accounts a request may be linked to, each with its grants now. */
  const personAccounts = (only: string | null) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const accounts = yield* sql<{ id: string; name: string; email: string | null; verified: number }>`SELECT id, name, email, verified FROM remote_accounts
          WHERE kind = 'person' AND revoked_at IS NULL ORDER BY created_at, rowid`;
        const grants = yield* sql<{ accountId: string; projectId: string }>`SELECT g.account_id AS accountId, g.project_id AS projectId
          FROM remote_grants g JOIN projects p ON p.id = g.project_id ORDER BY g.project_id`;
        return accounts
          .filter((r) => only === null || r.id === only)
          .map(
            (r): PairingAccount => ({ accountId: r.id, name: r.name, email: r.email, verified: r.verified === 1, grants: grants.filter((g) => g.accountId === r.id).map((g) => g.projectId) }),
          );
      }),
    ).pipe(Effect.orDie);

  /** One `/pair` connection. */
  const route: PairingHost["route"] = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const current = window;
    const isUpgrade = (request.headers["upgrade"] ?? "").toLowerCase() === "websocket";
    if (current === null || !isUpgrade) return HttpServerResponse.empty({ status: HTTP_UNAUTHORIZED, headers: { connection: "close" } });
    // The one slot is claimed before anything yields, so two requesters can never both hold it.
    const session: Session | null = current.session === null ? { request: null, confirmed: false, refusing: false, approval: null, ended: Deferred.makeUnsafe<End>() } : null;
    if (session !== null) current.session = session;
    const socket = yield* Effect.orDie(request.upgrade);
    // The owner sees that a device holds the slot ("A device is trying to pair…").
    if (session !== null) yield* deps.publish;
    const writer = yield* socket.writer;
    const send = (message: unknown) => writer.write(JSON.stringify(message)).pipe(Effect.ignore);
    const finish = (message: unknown) => send(message).pipe(Effect.andThen(writer.write(new Socket.CloseEvent(CLOSE_NORMAL)).pipe(Effect.ignore)));
    if (session === null) {
      // The handshake completes only once the socket is read: drain it, so `busy` reaches the peer.
      const drained = yield* Effect.gen(function* () {
        const { pull } = yield* socket.reader;
        for (;;) yield* pull;
      }).pipe(Effect.ignore, Effect.forkScoped);
      current.peerFailures.busy += 1;
      yield* finish({ refused: "busy" });
      // Until the peer has the answer and closed (bounded: a silent peer is let go after a step).
      yield* Fiber.join(drained).pipe(Effect.timeout(PAIR_STEP_TIMEOUT_MS), Effect.ignore);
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

      // Step 3 (optional: a browser round), then step 4, both by `PAIR_REVEAL_TIMEOUT_MS` after hello
      // (review M3a: a silent peer cannot hold the one slot for the whole window).
      const revealBy = Date.now() + PAIR_REVEAL_TIMEOUT_MS;
      const left = () => Math.max(0, revealBy - Date.now());
      let reply = yield* next(left());
      let idToken: string | undefined;
      if (reply.kind === "msg" && typeof reply.value?.googleIdToken === "string") {
        idToken = reply.value.googleIdToken;
        reply = yield* next(Math.min(PAIR_STEP_TIMEOUT_MS, left()));
      }
      if (reply.kind === "end") return reply.end;
      if (reply.kind !== "msg") return yield* dropped;
      const clientNonce = reply.value?.clientNonce;
      if (!isB64url(clientNonce, NONCE_BYTES)) return yield* dropped;
      // The commitment binds the client to its nonce before it saw ours.
      // A wrong commitment is the peer's own failure: refused, never counted (review M3b).
      if (commit(clientNonce) !== hello.commit) return yield* refused(session, "mismatch", false, "commitment").pipe(Effect.as<End>({ kind: "refused", reason: "mismatch" }));

      // Review I1: the token's `aud` must be this host's own Google client id, nothing else. A host
      // with no Google client verifies nobody ("not verified"), so it never classes an owner.
      let verified: VerifiedGoogle | undefined;
      const google = yield* deps.auth.googleVerification;
      if (idToken !== undefined && google.clientId !== undefined) {
        verified = yield* verifyGoogleIdToken(idToken, {
          discoveryUrl: google.discoveryUrl,
          clientId: google.clientId,
          expectedNonce: idTokenNonce(hello.devicePub, hostNonce),
        }).pipe(Effect.option, Effect.map((o) => (o._tag === "Some" ? o.value : undefined)));
      }
      const owner = yield* deps.auth.owner;
      const ownerSub = owner._tag === "Some" ? owner.value.googleSub : null;
      const kind: PairedAs = verified !== undefined && ownerSub !== null && verified.sub === ownerSub ? "owner" : "person";
      const holders =
        verified === undefined
          ? []
          : yield* withSql(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                return yield* sql<{ id: string; kind: string; revoked: number }>`SELECT id, kind, revoked_at IS NOT NULL AS revoked
                  FROM remote_accounts WHERE google_sub = ${verified.sub}`;
              }),
            ).pipe(Effect.orDie);
      const matched = holders.filter((h) => h.kind === kind && h.revoked === 0);
      const matchedId = matched[0]?.id ?? null;
      // A person: the account it matched, else the known people it may be linked to ("Same person as").
      const accounts = kind === "person" ? yield* personAccounts(matchedId) : [];
      const name = verified?.name ?? hello.account.name;
      const email = verified === undefined ? hello.account.email : verified.email;
      session.approval = { devicePub: hello.devicePub, deviceName: hello.deviceName, name, email, googleSub: verified?.sub ?? null };
      session.request = {
        requestId: randomId(ACCOUNT_ID_BYTES),
        account: { name, email },
        verification: verified === undefined ? "none" : "google",
        kind,
        matchedAccountId: matchedId,
        // Review M5: the owner is told this verified account was revoked here before.
        previouslyRevoked: holders.some((h) => h.revoked === 1),
        deviceName: hello.deviceName,
        code: sas(identity.publicKeyRaw, hello.devicePub, hostNonce, clientNonce),
        clientConfirmed: false,
        accounts,
      };
      yield* deps.publish;

      // The owner decides; the client confirms the code, says the codes differ, or goes. Any other
      // message is ignored.
      for (;;) {
        const decision = yield* next();
        if (decision.kind === "end") return decision.end;
        if (decision.kind !== "msg") return yield* dropped;
        if (decision.value?.reject === REJECT_MISMATCH) return yield* refuse("mismatch");
        if (decision.value?.confirm === CONFIRM_MATCH && !session.confirmed && session.request !== null) {
          session.confirmed = true;
          session.request = { ...session.request, clientConfirmed: true };
          yield* deps.publish;
        }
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
    state: () =>
      window === null
        ? null
        : { closesAt: window.closesAt, connecting: window.session !== null && window.session.request === null, pending: window.session?.request ?? null },
    decide,
    route,
  };
};
