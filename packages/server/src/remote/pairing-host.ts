import { randomBytes, type ECDH } from "node:crypto";
import {
  ACCOUNT_DESKTOP_CLIENT,
  DEVICE_ID_BITS,
  P256_POINT_BYTES,
  PAIR_PROTOCOL_VERSION_V2,
  PAIR_QR_TOKEN_BITS,
  PHONE_PAIR_URL_PREFIX,
  type DeviceKeyAlg,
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
import { verifyAccountIdToken, type VerifiedAccount } from "./account-verify.js";
import type { HostIdentity } from "./identity.js";
import { fingerprintOf } from "../machines/fingerprint.js";
import { commit, derivePushKey, idTokenNonce, makePushKex, qrMac, qrMacMatches, sas, sasV2 } from "./sas.js";

/*
 * The host's side of pairing (remote-access spec, "Pairing protocol"), on `/pair`: one plain
 * WebSocket of JSON messages, served only while the owner holds the window open.
 *
 * 1. C → H `{ v: 1, deviceName, appVersion, account: { name, email, clientAccountId }, devicePub,
 *    commit }` (`commit` = SHA-256(clientNonce));
 * 2. H → C `{ hostId, hostPub, hostNonce, hostName }`;
 * 3. C → H `{ accountIdToken }`, only when the client's account has its Aftermath account: a fresh
 *    Worker ID token (`aud` `aftermath-desktop`) whose `nonce` is
 *    `base64url(SHA-256("aftermath-pair-v1" ‖ devicePub ‖ hostNonce))`;
 * 4. C → H `{ clientNonce }`, checked against the commitment; both sides now show the code;
 * 5. C → H `{ confirm: "match" }` when C's user says "Codes match" (or `{ reject: "mismatch" }`,
 *    "Codes don't match"); the owner's Approve is accepted only after C's confirmation, a Deny any time;
 * 6. H → C `{ paired: true, deviceId, pairedAs }` or `{ refused: <reason> }`.
 *
 * The window: `windowMs` (2 min), one request at a time (a second requester is told `busy`), closed
 * by one approval, three refusals (a Deny, a "Codes don't match"), Close, Off or a sign-out.
 * Nothing persists unless approved; every refusal appends a `deny` audit row with its reason. Owner
 * class only when a verified, nonce-bound Worker `sub` equals the host owner's. Another person is
 * matched to its account by verified `sub`; otherwise the owner links it to a known person ("Same
 * person as …") or makes a new account. Nonces and the ID token are never logged or stored.
 *
 * Pairing v2 (iPhone spec §5.2), `hello.v = 2`, a phone: `{ v: 2, deviceName, appVersion,
 * deviceKind: "phone", devicePubAlg: "p256", devicePub, pushKexPub, commit, qrMac? }`; step 2 adds
 * `hostPushKexPub`; no account round; the code is `sasV2`. A `qrMac` keyed with the token of a window
 * opened by "Pair a phone" makes the request the owner's (`verification: "qr"`); without one (or a
 * wrong one) it is another person's, as an unverified Mac. An approval stores the key algorithm, the
 * device kind and the push key derived from both key-agreement keys (sealed). The QR token is never
 * logged or stored.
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
  /** Pairing v2 (a phone). */
  readonly phone?: { readonly alg: DeviceKeyAlg; readonly pushKexPub: string; readonly qrMac: unknown };
}

const parseHelloV2 = (m: Record<string, unknown>): Hello | undefined => {
  if (!text(m.deviceName, PAIR_NAME_MAX) || !text(m.appVersion, PAIR_NAME_MAX)) return undefined;
  if (m.deviceKind !== "phone" || m.devicePubAlg !== "p256") return undefined;
  if (!isB64url(m.devicePub, P256_POINT_BYTES) || !isB64url(m.pushKexPub, P256_POINT_BYTES) || !isB64url(m.commit, SHA256_BYTES)) return undefined;
  const deviceName = m.deviceName.trim();
  return { deviceName, account: { name: deviceName, email: null }, devicePub: m.devicePub, commit: m.commit, phone: { alg: "p256", pushKexPub: m.pushKexPub, qrMac: m.qrMac } };
};

const parseHello = (raw: unknown): Hello | undefined => {
  const m = record(raw);
  if (m !== undefined && m.v === PAIR_PROTOCOL_VERSION_V2) return parseHelloV2(m);
  const account = record(m?.account);
  if (m === undefined || account === undefined || m.v !== PAIR_PROTOCOL_VERSION) return undefined;
  if (!text(m.deviceName, PAIR_NAME_MAX) || !text(m.appVersion, PAIR_NAME_MAX)) return undefined;
  if (!text(account.name, PAIR_NAME_MAX) || !text(account.clientAccountId, PAIR_ID_MAX)) return undefined;
  const email = account.email === undefined || account.email === null ? null : text(account.email, PAIR_EMAIL_MAX) ? account.email : undefined;
  if (email === undefined) return undefined;
  if (!isB64url(m.devicePub, ED25519_KEY_BYTES) || !isB64url(m.commit, SHA256_BYTES)) return undefined;
  return { deviceName: m.deviceName.trim(), account: { name: account.name.trim(), email }, devicePub: m.devicePub, commit: m.commit };
};

/** A hello that names a protocol version (`v`) other than the ones this host speaks. */
export const isOtherVersion = (raw: Record<string, unknown> | undefined): boolean =>
  raw !== undefined && raw.v !== undefined && raw.v !== PAIR_PROTOCOL_VERSION && raw.v !== PAIR_PROTOCOL_VERSION_V2;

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
  approval: {
    devicePub: string;
    deviceName: string;
    name: string;
    email: string | null;
    googleSub: string | null;
    /** A phone: what its row and push key need. */
    phone: { readonly alg: DeviceKeyAlg; readonly kex: ECDH; readonly pushKexPub: string; readonly hostNonce: string; readonly clientNonce: string } | null;
  } | null;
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
  /** A phone whose `qrMac` did not match this window's QR token (it went on as another person). */
  qr: number;
}

interface Window {
  readonly closesAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
  refusals: number;
  session: Session | null;
  readonly peerFailures: PeerFailures;
  /** "Pair a phone": the QR code's one-time token (base64url); null for "Pair a device". */
  readonly qrToken: string | null;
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
  /** The `address:port` routes a phone's QR lists (LAN, then tailnet). */
  readonly phoneRoutes?: () => readonly string[];
  /** Seals a phone's push key for `device_push_keys` (the Keychain data key). */
  readonly sealPushKey?: (key: Uint8Array) => string;
}

export interface PairingHost {
  /**
   * Opens (or reopens, fresh) the window; the caller checked that remote access is on. `phone`: the
   * window also carries a QR token ("Pair a phone").
   */
  readonly open: (phone?: boolean) => Effect.Effect<void>;
  /** Closes the window; a pending request is refused `closed`. */
  readonly close: Effect.Effect<void>;
  readonly isOpen: () => boolean;
  /** For `RemoteHostState.pairing`. */
  readonly state: () => { readonly closesAt: number; readonly connecting: boolean; readonly pending: PairingRequest | null; readonly phoneUrl?: string } | null;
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
        f.busy + f.dropped + f.commitment + f.qr === 0
          ? Effect.void
          : audit(AUDIT_DENY, null, null, { reason: PEER_FAILURES, busy: f.busy, dropped: f.dropped, commitment: f.commitment, qr: f.qr });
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

  const open = (phone?: boolean) =>
    Effect.gen(function* () {
      yield* closeWindow("closed");
      const timer = setTimeout(() => Effect.runFork(closeWindow("timeout")), deps.windowMs);
      timer.unref();
      window = {
        closesAt: Date.now() + deps.windowMs,
        timer,
        refusals: 0,
        session: null,
        peerFailures: { busy: 0, dropped: 0, commitment: 0, qr: 0 },
        qrToken: phone === true ? randomId(PAIR_QR_TOKEN_BITS / 8) : null,
      };
      yield* deps.publish;
    });

  /** The link the QR code shows (iPhone spec §5.1): `aftermath://pair?v=2&h=&k=&n=&a=&t=`. */
  const phoneUrl = (token: string): string | undefined => {
    const identity = deps.identity();
    if (identity === undefined) return undefined;
    const params = new URLSearchParams({
      v: String(PAIR_PROTOCOL_VERSION_V2),
      h: identity.hostId,
      k: identity.publicKeyRaw,
      n: deps.hostName(),
      a: (deps.phoneRoutes?.() ?? []).join(","),
      t: token,
    });
    return `${PHONE_PAIR_URL_PREFIX}?${params.toString()}`;
  };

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
            VALUES (${accountId}, ${request.kind}, ${a.name}, ${a.email}, ${sub}, ${request.verification === "account" ? 1 : 0}, ${now})`;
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
        const phone = a.phone;
        yield* sql`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, key_alg, device_kind)
          VALUES (${deviceId}, ${accountId}, ${a.deviceName}, ${a.devicePub}, ${now}, ${phone?.alg ?? "ed25519"}, ${phone === null ? "mac" : "phone"})`;
        if (phone !== null) {
          // The push key (iPhone spec §6.2): derived now (the host's key-agreement key lives only in
          // this session), sealed with the Keychain data key; without a sealer there is no push.
          const identity = deps.identity();
          if (deps.sealPushKey !== undefined && identity !== undefined) {
            const key = derivePushKey({
              ownPrivate: phone.kex,
              peerPub: phone.pushKexPub,
              hostNonce: phone.hostNonce,
              clientNonce: phone.clientNonce,
              hostId: identity.hostId,
              deviceId,
            });
            yield* sql`INSERT INTO device_push_keys (device_id, key_sealed, created_at) VALUES (${deviceId}, ${deps.sealPushKey(key)}, ${now})`;
            key.fill(0);
          }
        }
        yield* sql`INSERT INTO remote_audit (at, event, account_id, device_id, detail)
          VALUES (${now}, ${AUDIT_PAIR}, ${accountId}, ${deviceId}, ${JSON.stringify({ kind: request.kind, verification: request.verification, account: existing ? "existing" : "new", grants: request.kind === "person" ? grants.length : null, ...(phone === null ? {} : { deviceKind: "phone" }) })})`;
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
      // A hello of a protocol version this host does not speak is told so (2026-12-11: the client
      // shows "update both Macs", never "isn't accepting pairings"); it counts as a dropped peer.
      if (hello === undefined && first.kind === "msg" && isOtherVersion(first.value)) return yield* refuse("version");
      if (hello === undefined) return yield* dropped;
      const hostNonce = randomId(NONCE_BYTES);
      // A phone: a fresh key-agreement key for its push key (step 2 carries its point).
      const kex = hello.phone === undefined ? undefined : makePushKex();
      yield* send({ hostId: identity.hostId, hostPub: identity.publicKeyRaw, hostNonce, hostName: deps.hostName(), ...(kex === undefined ? {} : { hostPushKexPub: kex.pub }) });

      // Step 3 (optional: a browser round), then step 4, both by `PAIR_REVEAL_TIMEOUT_MS` after hello
      // (review M3a: a silent peer cannot hold the one slot for the whole window).
      const revealBy = Date.now() + PAIR_REVEAL_TIMEOUT_MS;
      const left = () => Math.max(0, revealBy - Date.now());
      let reply = yield* next(left());
      let idToken: string | undefined;
      if (hello.phone === undefined && reply.kind === "msg" && typeof reply.value?.accountIdToken === "string") {
        idToken = reply.value.accountIdToken;
        reply = yield* next(Math.min(PAIR_STEP_TIMEOUT_MS, left()));
      }
      if (reply.kind === "end") return reply.end;
      if (reply.kind !== "msg") return yield* dropped;
      const clientNonce = reply.value?.clientNonce;
      if (!isB64url(clientNonce, NONCE_BYTES)) return yield* dropped;
      // The commitment binds the client to its nonce before it saw ours.
      // A wrong commitment is the peer's own failure: refused, never counted (review M3b).
      if (commit(clientNonce) !== hello.commit) return yield* refused(session, "mismatch", false, "commitment").pipe(Effect.as<End>({ kind: "refused", reason: "mismatch" }));

      // Review I1: the token's `aud` must be the desktop client (`aftermath-desktop`) of this host's own
      // auth Worker, nothing else. A host with no auth Worker verifies nobody ("not verified"), so it
      // never classes an owner.
      let verified: VerifiedAccount | undefined;
      const verification = yield* deps.auth.accountVerification;
      if (idToken !== undefined && verification.discoveryUrl !== undefined) {
        verified = yield* verifyAccountIdToken(idToken, {
          discoveryUrl: verification.discoveryUrl,
          clientId: ACCOUNT_DESKTOP_CLIENT,
          expectedNonce: idTokenNonce(hello.devicePub, hostNonce),
        }).pipe(Effect.option, Effect.map((o) => (o._tag === "Some" ? o.value : undefined)));
      }
      const owner = yield* deps.auth.owner;
      const ownerSub = owner._tag === "Some" ? owner.value.accountSub : null;
      // A phone that scanned this window's QR code is the owner's device (iPhone spec §5.2): the token
      // travelled optically from the owner's unlocked screen. A wrong MAC goes on as another person.
      const qrToken = current.qrToken;
      const phone = hello.phone;
      const qrOwner =
        phone !== undefined &&
        qrToken !== null &&
        owner._tag === "Some" &&
        phone.qrMac !== undefined &&
        qrMacMatches(qrMac(qrToken, { hostId: identity.hostId, alg: phone.alg, devicePub: hello.devicePub, pushKexPub: phone.pushKexPub }), phone.qrMac);
      if (phone !== undefined && phone.qrMac !== undefined && !qrOwner) current.peerFailures.qr += 1;
      const kind: PairedAs = qrOwner || (verified !== undefined && ownerSub !== null && verified.sub === ownerSub) ? "owner" : "person";
      // The QR owner lands on the owner's account, found by the owner's own `sub` (when it has one).
      const matchSub = qrOwner ? ownerSub : (verified?.sub ?? null);
      const holders =
        matchSub === null
          ? []
          : yield* withSql(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                return yield* sql<{ id: string; kind: string; revoked: number }>`SELECT id, kind, revoked_at IS NOT NULL AS revoked
                  FROM remote_accounts WHERE google_sub = ${matchSub}`;
              }),
            ).pipe(Effect.orDie);
      const matched = holders.filter((h) => h.kind === kind && h.revoked === 0);
      const matchedId = matched[0]?.id ?? null;
      // A person: the account it matched, else the known people it may be linked to ("Same person as").
      const accounts = kind === "person" ? yield* personAccounts(matchedId) : [];
      const ownerValue = owner._tag === "Some" ? owner.value : undefined;
      const name = qrOwner && ownerValue !== undefined ? ownerValue.name : (verified?.name ?? hello.account.name);
      const email = qrOwner && ownerValue !== undefined ? ownerValue.email : verified === undefined ? hello.account.email : verified.email;
      session.approval = {
        devicePub: hello.devicePub,
        deviceName: hello.deviceName,
        name,
        email,
        googleSub: matchSub,
        phone:
          phone === undefined || kex === undefined ? null : { alg: phone.alg, kex: kex.ecdh, pushKexPub: phone.pushKexPub, hostNonce, clientNonce },
      };
      const code =
        phone === undefined || kex === undefined
          ? sas(identity.publicKeyRaw, hello.devicePub, hostNonce, clientNonce)
          : sasV2({ alg: phone.alg, hostPub: identity.publicKeyRaw, devicePub: hello.devicePub, pushKexPub: phone.pushKexPub, hostPushKexPub: kex.pub, hostNonce, clientNonce });
      session.request = {
        requestId: randomId(ACCOUNT_ID_BYTES),
        account: { name, email },
        verification: qrOwner ? "qr" : verified === undefined ? "none" : "account",
        kind,
        ...(phone === undefined ? {} : { deviceKind: "phone" as const }),
        matchedAccountId: matchedId,
        // Review M5: the owner is told this verified account was revoked here before.
        previouslyRevoked: holders.some((h) => h.revoked === 1),
        deviceName: hello.deviceName,
        // UI 14: who is asking, as a key the owner can compare with the other device's Settings.
        deviceFingerprint: fingerprintOf(hello.devicePub),
        code,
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
        : (() => {
            const url = window.qrToken === null ? undefined : phoneUrl(window.qrToken);
            return {
              closesAt: window.closesAt,
              connecting: window.session !== null && window.session.request === null,
              pending: window.session?.request ?? null,
              ...(url === undefined ? {} : { phoneUrl: url }),
            };
          })(),
    decide,
    route,
  };
};
