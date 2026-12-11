import { randomBytes } from "node:crypto";
import { ACCOUNT_IOS_CLIENT, DEVICE_ID_BITS, P256_POINT_BYTES, PAIR_NAME_MAX, PAIR_NONCE_BITS } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { AuthServiceShape } from "../auth/auth-service.js";
import { type Invalid, type VerifiedAccount, verifyAccountIdToken } from "./account-verify.js";
import { derivePushKey, makePushKex } from "./sas.js";

/*
 * A phone admitted by its Aftermath account (spec 2026-12-11, "Desktop"): a phone signed in to the
 * same account as this Mac connects over Noise IK with a static this Mac does not know yet, and
 * carries in message 1's payload (encrypted to this Mac's static, bound to the phone's) its Worker
 * ID token and what a QR pairing would carry:
 *
 *   `{ v: 1, idToken, deviceName, devicePub, pushKexPub?, clientNonce? }`
 *
 * (`devicePub`: the phone's P-256 signing key, 65-byte point, base64url; `pushKexPub` and
 * `clientNonce`: for its push key, as pairing v2.) The token must verify against the auth Worker's
 * JWKS (issuer, audience `aftermath-ios`, expiry) and its `sub` must be the account this Mac is
 * signed in with (and holds a Worker token for). Then the phone is registered as the owner's device,
 * the way an approved QR pairing registers it (with its Noise static, so the handshake goes on),
 * the owner is notified, and message 2's payload answers `{ v: 1, deviceId, pairedAs: "owner",
 * hostPushKexPub?, hostNonce? }`. No approval click: it is the same account (owner's call, may be
 * overruled). Anything else refuses (the handshake is dropped, nothing written, nothing sent).
 *
 * The token, its claims and the email are never logged or stored; an audit row records the admission.
 */

export const ADMISSION_VERSION = 1;
/** The most message 1's payload may carry (a Worker ID token is about 1 KB). */
export const ADMISSION_PAYLOAD_MAX = 8 * 1024;
const ID_TOKEN_MAX = 4096;
const B64URL = "base64url";
const B64URL_TEXT = /^[A-Za-z0-9_-]+$/;
const DEVICE_ID_BYTES = DEVICE_ID_BITS / 8;
const ACCOUNT_ID_BYTES = 16;
const NONCE_BYTES = PAIR_NONCE_BITS / 8;
const AUDIT_PAIR = "pair";
const AUDIT_DENY = "deny";

const isB64url = (value: unknown, bytes: number): value is string => {
  if (typeof value !== "string" || !B64URL_TEXT.test(value)) return false;
  const decoded = Buffer.from(value, B64URL);
  return decoded.length === bytes && decoded.toString(B64URL) === value;
};

interface Request {
  readonly idToken: string;
  readonly deviceName: string;
  readonly devicePub: string;
  readonly push: { readonly pushKexPub: string; readonly clientNonce: string } | undefined;
}

/** Message 1's payload, or undefined when it is not an admission request. */
export const parseAdmission = (payload: Buffer): Request | undefined => {
  if (payload.length === 0 || payload.length > ADMISSION_PAYLOAD_MAX) return undefined;
  let m: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(payload.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    m = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (m.v !== ADMISSION_VERSION) return undefined;
  if (typeof m.idToken !== "string" || m.idToken === "" || m.idToken.length > ID_TOKEN_MAX) return undefined;
  if (typeof m.deviceName !== "string" || m.deviceName.trim() === "" || m.deviceName.length > PAIR_NAME_MAX) return undefined;
  if (!isB64url(m.devicePub, P256_POINT_BYTES)) return undefined;
  const wantsPush = m.pushKexPub !== undefined || m.clientNonce !== undefined;
  if (wantsPush && (!isB64url(m.pushKexPub, P256_POINT_BYTES) || !isB64url(m.clientNonce, NONCE_BYTES))) return undefined;
  return {
    idToken: m.idToken,
    deviceName: m.deviceName.trim(),
    devicePub: m.devicePub,
    push: wantsPush ? { pushKexPub: m.pushKexPub as string, clientNonce: m.clientNonce as string } : undefined,
  };
};

export interface AdmissionDeps {
  readonly auth: Pick<AuthServiceShape, "connectedAccount" | "accountVerification">;
  readonly sql: SqlClient.SqlClient;
  /** The host id (push key derivation); undefined while remote access is off. */
  readonly hostId: () => string | undefined;
  /** Seals a phone's push key for `device_push_keys` (the Keychain data key); none: no push key. */
  readonly sealPushKey?: ((key: Uint8Array) => string) | undefined;
  /** "{deviceName} connected with your account". */
  readonly notify?: ((deviceName: string, accountName: string) => Effect.Effect<void>) | undefined;
  readonly log: (line: string) => void;
  /** Tests: the token check (the Worker's JWKS otherwise). */
  readonly verify?: ((token: string, discoveryUrl: string) => Effect.Effect<VerifiedAccount, Invalid>) | undefined;
}

export interface Admitted {
  readonly deviceId: string;
  /** Message 2's payload. */
  readonly reply: Buffer;
}

/** Why a request was refused, for the audit row (never the token or its claims). */
type Refusal = "not-connected" | "invalid-token" | "other-account" | "no-host" | "removed";

export const makeAccountAdmission = (deps: AdmissionDeps) => {
  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, deps.sql);
  const verify = deps.verify ?? ((token: string, discoveryUrl: string) => verifyAccountIdToken(token, { discoveryUrl, clientId: ACCOUNT_IOS_CLIENT }));

  const deny = (reason: Refusal, deviceName: string) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO remote_audit (at, event, account_id, device_id, detail)
          VALUES (${new Date().toISOString()}, ${AUDIT_DENY}, NULL, NULL, ${JSON.stringify({ reason: `account-${reason}`, device: deviceName })})`;
      }),
    ).pipe(Effect.ignore, Effect.as(undefined));

  /** Registers the phone on the owner's account in one transaction; its device id and push reply. */
  const register = (noisePub: string, request: Request, account: { sub: string; name: string; email: string }, hostId: string) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = new Date().toISOString();
        // The owner's Remove sticks (spec: "Remove on the Mac revokes the phone key"): a Noise static or
        // a signing key of a device that was removed, or of an account that was revoked, is never
        // admitted again by its account. Checked inside the transaction that would register it.
        const removed = yield* sql<{ id: string }>`SELECT d.id FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id
          WHERE (d.noise_pub = ${noisePub} OR d.device_pub = ${request.devicePub}) AND (d.revoked_at IS NOT NULL OR a.revoked_at IS NOT NULL) LIMIT 1`;
        if (removed.length > 0) return { refused: "removed" as const };
        // The owner's account holding this Worker `sub` (as a QR pairing of the owner finds it), else a new one.
        const live = yield* sql<{ id: string }>`SELECT id FROM remote_accounts
          WHERE google_sub = ${account.sub} AND kind = 'owner' AND revoked_at IS NULL LIMIT 1`;
        let accountId = live[0]?.id;
        if (accountId === undefined) {
          accountId = randomBytes(ACCOUNT_ID_BYTES).toString(B64URL);
          // The `sub` moves off a revoked account (it stays revoked); a live one of the other class keeps it.
          yield* sql`UPDATE remote_accounts SET google_sub = NULL WHERE google_sub = ${account.sub} AND revoked_at IS NOT NULL`;
          const taken = yield* sql<{ id: string }>`SELECT id FROM remote_accounts WHERE google_sub = ${account.sub}`;
          const sub = taken.length > 0 ? null : account.sub;
          yield* sql`INSERT INTO remote_accounts (id, kind, name, email, google_sub, verified, created_at)
            VALUES (${accountId}, 'owner', ${account.name}, ${account.email}, ${sub}, 1, ${now})`;
        }
        const deviceId = randomBytes(DEVICE_ID_BYTES).toString(B64URL);
        yield* sql`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, key_alg, device_kind, noise_pub)
          VALUES (${deviceId}, ${accountId}, ${request.deviceName}, ${request.devicePub}, ${now}, 'p256', 'phone', ${noisePub})`;
        let push: { hostPushKexPub: string; hostNonce: string } | undefined;
        if (request.push !== undefined && deps.sealPushKey !== undefined) {
          const kex = makePushKex();
          const hostNonce = randomBytes(NONCE_BYTES).toString(B64URL);
          const key = derivePushKey({ ownPrivate: kex.ecdh, peerPub: request.push.pushKexPub, hostNonce, clientNonce: request.push.clientNonce, hostId, deviceId });
          yield* sql`INSERT INTO device_push_keys (device_id, key_sealed, created_at) VALUES (${deviceId}, ${deps.sealPushKey(key)}, ${now})`;
          key.fill(0);
          push = { hostPushKexPub: kex.pub, hostNonce };
        }
        yield* sql`INSERT INTO remote_audit (at, event, account_id, device_id, detail)
          VALUES (${now}, ${AUDIT_PAIR}, ${accountId}, ${deviceId}, ${JSON.stringify({ kind: "owner", verification: "account", account: live[0] === undefined ? "new" : "existing", grants: null, deviceKind: "phone" })})`;
        return { refused: undefined, deviceId, push };
      }).pipe((effect) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect))),
    );

  /**
   * The request in `payload` from the holder of the Noise static `noisePub` (base64url): admitted
   * (registered, notified) or undefined (refused). Never fails.
   */
  const admit = (noisePub: string, payload: Buffer): Effect.Effect<Admitted | undefined> =>
    Effect.gen(function* () {
      const request = parseAdmission(payload);
      if (request === undefined) return undefined;
      const account = yield* deps.auth.connectedAccount;
      const { discoveryUrl } = yield* deps.auth.accountVerification;
      if (account === undefined || discoveryUrl === undefined) return yield* deny("not-connected", request.deviceName);
      const verified = yield* verify(request.idToken, discoveryUrl).pipe(Effect.option);
      if (verified._tag === "None") return yield* deny("invalid-token", request.deviceName);
      if (verified.value.sub !== account.sub) return yield* deny("other-account", request.deviceName);
      const hostId = deps.hostId();
      if (hostId === undefined) return yield* deny("no-host", request.deviceName);
      const registered = yield* register(noisePub, request, account, hostId);
      if (registered.refused !== undefined) return yield* deny("removed", request.deviceName);
      const { deviceId, push } = registered;
      if (deps.notify !== undefined) yield* deps.notify(request.deviceName, account.name).pipe(Effect.ignore);
      const reply = Buffer.from(JSON.stringify({ v: ADMISSION_VERSION, deviceId, pairedAs: "owner", ...(push ?? {}) }), "utf8");
      return { deviceId, reply };
    }).pipe(
      Effect.catchCause(() =>
        Effect.sync(() => {
          deps.log("[remote] an account admission could not be recorded");
          return undefined;
        }),
      ),
    );

  return { admit };
};
