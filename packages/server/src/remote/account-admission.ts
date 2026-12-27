import { randomBytes } from "node:crypto";
import { belowMinimumVersion, encodePermissions } from "@aftermath/contracts";
import { ACCOUNT_DESKTOP_CLIENT, ACCOUNT_IOS_CLIENT, HOST_TOKEN_AUDIENCE_PREFIX, HOST_TOKEN_TYP, DEVICE_ID_BITS, type DeviceKeyAlg, type MachineKind, P256_POINT_BYTES, PAIR_NAME_MAX, PAIR_NONCE_BITS } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { AuthServiceShape } from "../auth/auth-service.js";
import { grantOf, type TeamMember } from "../cloud-host/team-roster.js";
import { hostTokenNonce, type Invalid, type VerifiedAccount, verifyAccountIdToken } from "./account-verify.js";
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
 *
 * Cloud 2 (direct connections): a **Mac** is admitted the same way by a cloud host or an own server,
 * over its public endpoint: `keyAlg: "ed25519"` with a 32-byte `devicePub` (its Ed25519 signing key
 * for this host), its host admission token (`/host-token`: `aud` this host, `nonce` its Noise static), `deviceKind` `mac`. The reply also carries the
 * host's Ed25519 key, name and machine kind (`hostPub`, `hostName`, `machineKind`): authenticated by
 * the handshake (the client pinned the host's static from the account directory or the pair link),
 * so the client can keep an ordinary pairing row.
 *
 * An own server that nobody signed in to (`server` deps): message 1 may carry `claim`, the one-time
 * code the server printed; a valid code plus a valid token binds the server to that token's account
 * (its owner from then on) and admits the device. Later devices of that account need no code.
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
  /** `p256`: a phone (the default); `ed25519`: a Mac (Cloud 2). */
  readonly keyAlg: DeviceKeyAlg;
  readonly push: { readonly pushKexPub: string; readonly clientNonce: string } | undefined;
  /** An own server's one-time claim code. */
  readonly claim: string | undefined;
  /** Cloud 4d: the connecting app's version (absent: an app from before it). */
  readonly appVersion: string | undefined;
}

const ED25519_PUB_BYTES = 32;
const CLAIM_MAX = 32;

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
  if (m.keyAlg !== undefined && m.keyAlg !== "p256" && m.keyAlg !== "ed25519") return undefined;
  const keyAlg: DeviceKeyAlg = m.keyAlg === "ed25519" ? "ed25519" : "p256";
  if (!isB64url(m.devicePub, keyAlg === "ed25519" ? ED25519_PUB_BYTES : P256_POINT_BYTES)) return undefined;
  if (m.claim !== undefined && (typeof m.claim !== "string" || m.claim === "" || m.claim.length > CLAIM_MAX)) return undefined;
  if (m.appVersion !== undefined && (typeof m.appVersion !== "string" || m.appVersion === "" || m.appVersion.length > PAIR_NAME_MAX)) return undefined;
  const wantsPush = m.pushKexPub !== undefined || m.clientNonce !== undefined;
  if (wantsPush && (!isB64url(m.pushKexPub, P256_POINT_BYTES) || !isB64url(m.clientNonce, NONCE_BYTES))) return undefined;
  return {
    idToken: m.idToken,
    deviceName: m.deviceName.trim(),
    devicePub: m.devicePub,
    keyAlg,
    claim: m.claim as string | undefined,
    appVersion: m.appVersion as string | undefined,
    push: wantsPush ? { pushKexPub: m.pushKexPub as string, clientNonce: m.clientNonce as string } : undefined,
  };
};

/** The owner an own server was claimed by (Cloud 2), and the claim itself. */
export interface ServerClaim {
  /** The account that claimed this server; undefined while unclaimed. */
  readonly owner: Effect.Effect<{ readonly sub: string; readonly name: string; readonly email: string } | undefined>;
  /** Redeems a one-time code for `account`; false when the code is wrong, used or expired. */
  readonly redeem: (code: string, account: { readonly sub: string; readonly name: string; readonly email: string }) => Effect.Effect<boolean>;
  /**
   * Undoes the claim `sub` just redeemed when its admission did not go through: the server is
   * nobody's again and the printed code works again (until it expires).
   */
  readonly release: (sub: string) => Effect.Effect<void>;
}

/** What the reply tells a Mac about this host (Cloud 2), so it can keep an ordinary pairing row. */
export interface HostFacts {
  readonly hostPub: string;
  readonly hostName: string;
  readonly machineKind: MachineKind;
}

export interface AdmissionDeps {
  readonly auth: Pick<AuthServiceShape, "connectedAccount" | "accountVerification">;
  /** An own server's claim (headless servers only). */
  readonly server?: ServerClaim | undefined;
  /** The host's key, name and kind, for a Mac's reply; undefined: Macs are not admitted here. */
  readonly hostFacts?: (() => Effect.Effect<HostFacts | undefined>) | undefined;
  readonly sql: SqlClient.SqlClient;
  /** The host id (push key derivation); undefined while remote access is off. */
  readonly hostId: () => string | undefined;
  /** Seals a phone's push key for `device_push_keys` (the Keychain data key); none: no push key. */
  readonly sealPushKey?: ((key: Uint8Array) => string) | undefined;
  /** "{deviceName} connected with your account". */
  readonly notify?: ((deviceName: string, accountName: string) => Effect.Effect<void>) | undefined;
  readonly log: (line: string) => void;
  /**
   * Cloud 4: a team's host admits the team's members by their own tokens: the member holding
   * `accountId` (the token's `sub`), or undefined (not a member: refused as another account).
   */
  readonly team?: ((accountId: string) => TeamMember | undefined) | undefined;
  /**
   * Cloud 4: the host has a team roster from its control plane. Then the roster decides for every
   * account, the one that claimed or signed in to the host included: an account the roster does
   * not hold is refused, and the claimant is admitted with the roster's permissions, not as owner
   * for good.
   */
  readonly rosterActive?: (() => boolean) | undefined;
  /**
   * Cloud 4d: the minimum app version the team's policy sets (null: none). A Mac below it, or one
   * that does not say its version, is refused (`update-required`): it reads the team's signed policy
   * and tells its person to update. Phones are not checked (the iPhone app sends no version yet).
   */
  readonly minAppVersion?: (() => string | null) | undefined;
  /** Tests: the token check (the Worker's JWKS otherwise). */
  readonly verify?: ((token: string, discoveryUrl: string, clientId: string, nonce?: string) => Effect.Effect<VerifiedAccount, Invalid>) | undefined;
}

export interface Admitted {
  readonly deviceId: string;
  /** Message 2's payload. */
  readonly reply: Buffer;
}

/** Why a request was refused, for the audit row (never the token or its claims). */
type Refusal = "not-connected" | "invalid-token" | "other-account" | "no-host" | "removed" | "bad-claim" | "mac-not-accepted" | "update-required";

export const makeAccountAdmission = (deps: AdmissionDeps) => {
  const kindOf = (request: Request): "mac" | "phone" => (request.keyAlg === "ed25519" ? "mac" : "phone");
  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, deps.sql);
  const verify =
    deps.verify ??
    ((token: string, discoveryUrl: string, clientId: string, nonce?: string) =>
      verifyAccountIdToken(token, { discoveryUrl, clientId, ...(nonce === undefined ? {} : { expectedNonce: nonce, typ: HOST_TOKEN_TYP }) }));

  const deny = (reason: Refusal, deviceName: string) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO remote_audit (at, event, account_id, device_id, detail)
          VALUES (${new Date().toISOString()}, ${AUDIT_DENY}, NULL, NULL, ${JSON.stringify({ reason: `account-${reason}`, device: deviceName })})`;
      }),
    ).pipe(Effect.ignore, Effect.as(undefined));

  /**
   * Registers the device on the account in one transaction; its device id and push reply. `member`
   * (Cloud 4): a team member that is not an owner, registered as a person with its project grants.
   */
  const register = (noisePub: string, request: Request, account: { sub: string; name: string; email: string }, hostId: string, teamMember?: TeamMember) =>
    withSql(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = new Date().toISOString();
        // Cloud 4: membership is read again here, inside the transaction that would register it, so a
        // roster that dropped the member since the request was read admits nobody.
        let member = teamMember;
        if (member !== undefined) {
          const still = deps.team?.(account.sub);
          if (still === undefined) return { refused: "removed" as const };
          member = still;
        }
        // The owner's Remove sticks (spec: "Remove on the Mac revokes the phone key"): a Noise static or
        // a signing key of a device that was removed, or of an account that was revoked, is never
        // admitted again by its account. Checked inside the transaction that would register it.
        // Cloud 4: a team account revoked because its member left the team (the roster's revocation,
        // which revokes its devices with it, at the same moment) does not bar that device for good:
        // the member, back in the roster now, is admitted again. A device removed on its own (before
        // its account was) still is.
        const rejoining = member === undefined ? 0 : 1;
        const removed = yield* sql<{ id: string }>`SELECT d.id FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id
          WHERE (d.noise_pub = ${noisePub} OR d.device_pub = ${request.devicePub}) AND (d.revoked_at IS NOT NULL OR a.revoked_at IS NOT NULL)
            AND NOT (${rejoining} = 1 AND a.team_member = 1 AND a.revoked_at IS NOT NULL AND (d.revoked_at IS NULL OR d.revoked_at = a.revoked_at))
          LIMIT 1`;
        if (removed.length > 0) return { refused: "removed" as const };
        // The owner's account holding this Worker `sub` (as a QR pairing of the owner finds it), else a new one.
        // Cloud 4: the host's own account once a team roster governed it (`team_member = 1`), admitted
        // while no roster is loaded yet (the first heartbeat after a start or a wake): the access
        // table the last roster left is the authority. Its live row is used as it is (its kind, its
        // grants); a revoked one (removed from the team) admits nobody; never a fresh owner row.
        const governed =
          member === undefined
            ? (yield* sql<{ id: string; kind: "owner" | "person"; revokedAt: string | null }>`
                SELECT id, kind, revoked_at AS revokedAt FROM remote_accounts
                WHERE google_sub = ${account.sub} AND team_member = 1 ORDER BY revoked_at IS NULL DESC LIMIT 1`)[0]
            : undefined;
        if (governed !== undefined && governed.revokedAt !== null) return { refused: "removed" as const };
        const kind = governed?.kind ?? (member === undefined || member.projects === null ? "owner" : "person");
        // A team member's account is found whatever kind it had (its kind follows the roster).
        const live =
          governed !== undefined
            ? [{ id: governed.id }]
            : member === undefined
            ? yield* sql<{ id: string }>`SELECT id FROM remote_accounts
                WHERE google_sub = ${account.sub} AND kind = 'owner' AND team_member = 0 AND revoked_at IS NULL LIMIT 1`
            : yield* sql<{ id: string }>`SELECT id FROM remote_accounts
                WHERE google_sub = ${account.sub} AND revoked_at IS NULL ORDER BY team_member DESC LIMIT 1`;
        if (member !== undefined && live[0] !== undefined) {
          // From now on the roster decides this account (the host's claimant's own row included).
          yield* sql`UPDATE remote_accounts SET kind = ${kind}, team_member = 1 WHERE id = ${live[0].id}`;
          if (kind === "owner") yield* sql`DELETE FROM remote_grants WHERE account_id = ${live[0].id}`;
        }
        let accountId = live[0]?.id;
        if (accountId === undefined) {
          accountId = randomBytes(ACCOUNT_ID_BYTES).toString(B64URL);
          // The `sub` moves off a revoked account (it stays revoked); a live one of the other class keeps it.
          yield* sql`UPDATE remote_accounts SET google_sub = NULL WHERE google_sub = ${account.sub} AND revoked_at IS NOT NULL`;
          const taken = yield* sql<{ id: string }>`SELECT id FROM remote_accounts WHERE google_sub = ${account.sub}`;
          const sub = taken.length > 0 ? null : account.sub;
          yield* sql`INSERT INTO remote_accounts (id, kind, name, email, google_sub, verified, created_at, team_member)
            VALUES (${accountId}, ${kind}, ${account.name}, ${account.email}, ${sub}, 1, ${now}, ${member === undefined ? 0 : 1})`;
        }
        if (kind === "person" && member !== undefined) {
          // Its grants as the team gave them (the roster sync keeps them in line from then on).
          const stored = encodePermissions(grantOf(member));
          yield* sql`DELETE FROM remote_grants WHERE account_id = ${accountId}`;
          if (stored !== "") {
            for (const projectId of member.projects ?? []) {
              yield* sql`INSERT INTO remote_grants (account_id, project_id, granted_at, permissions)
                SELECT ${accountId}, id, ${now}, ${stored} FROM projects WHERE id = ${projectId}`;
            }
          }
        }
        const deviceId = randomBytes(DEVICE_ID_BYTES).toString(B64URL);
        yield* sql`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, key_alg, device_kind, noise_pub)
          VALUES (${deviceId}, ${accountId}, ${request.deviceName}, ${request.devicePub}, ${now}, ${request.keyAlg}, ${kindOf(request)}, ${noisePub})`;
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
          VALUES (${now}, ${AUDIT_PAIR}, ${accountId}, ${deviceId}, ${JSON.stringify({ kind, verification: request.claim === undefined ? (member === undefined && governed === undefined ? "account" : "team") : "claim", account: live[0] === undefined ? "new" : "existing", grants: kind === "owner" ? null : governed !== undefined ? "kept" : (member?.projects ?? []), deviceKind: kindOf(request) })})`;
        return { refused: undefined, deviceId, push, kind };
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
      // Cloud 4d: the team's minimum app version, for Macs (which say their version). The iPhone
      // app does not send its version yet: refusing it would refuse every phone, so phones are
      // not checked until it does.
      const min = request.keyAlg === "ed25519" ? (deps.minAppVersion?.() ?? null) : null;
      if (min !== null && belowMinimumVersion({ minAppVersion: min }, request.appVersion ?? "")) return yield* deny("update-required", request.deviceName);
      // A Mac is admitted only where the host can tell it who it is (Cloud 2: the direct endpoint).
      const facts = request.keyAlg === "ed25519" ? yield* (deps.hostFacts?.() ?? Effect.succeed(undefined)) : undefined;
      if (request.keyAlg === "ed25519" && facts === undefined) return yield* deny("mac-not-accepted", request.deviceName);
      const { discoveryUrl } = yield* deps.auth.accountVerification;
      if (discoveryUrl === undefined) return yield* deny("not-connected", request.deviceName);
      const connected = yield* deps.auth.connectedAccount;
      const claimed = connected === undefined && deps.server !== undefined ? yield* deps.server.owner : undefined;
      const owner = connected ?? claimed;
      // An Aftermath Cloud host signs in to no account: the control plane's roster says whose it is.
      const managed = owner === undefined && deps.rosterActive?.() === true;
      // A claim code is only for a server nobody owns yet.
      if (owner === undefined && !managed && (request.claim === undefined || deps.server === undefined)) return yield* deny("not-connected", request.deviceName);
      const hostId = deps.hostId();
      if (hostId === undefined) return yield* deny("no-host", request.deviceName);
      // Cloud 2: a host with a direct endpoint admits only a token minted for it and for this very
      // Noise static (`/host-token`): one it received can never be replayed at another host, nor
      // with another key. A Mac's plain ID token is good for phones' Macs only (the LAN, unchanged).
      const hostBound = deps.hostFacts !== undefined;
      const clientId = hostBound ? `${HOST_TOKEN_AUDIENCE_PREFIX}${hostId}` : request.keyAlg === "ed25519" ? ACCOUNT_DESKTOP_CLIENT : ACCOUNT_IOS_CLIENT;
      const verified = yield* verify(request.idToken, discoveryUrl, clientId, hostBound ? hostTokenNonce(noisePub) : undefined).pipe(Effect.option);
      if (verified._tag === "None") return yield* deny("invalid-token", request.deviceName);
      let account = owner;
      let claimedNow = false;
      if (account === undefined && !managed) {
        const claimant = { sub: verified.value.sub, name: verified.value.name ?? verified.value.email ?? "Owner", email: verified.value.email ?? "" };
        if (!(yield* deps.server!.redeem(request.claim!, claimant))) return yield* deny("bad-claim", request.deviceName);
        account = claimant;
        claimedNow = true;
      }
      // Cloud 4: another account is admitted only as a member of the team this host belongs to; once
      // the host has a roster, the host's own account is admitted only as the roster says too.
      const rosterOn = deps.rosterActive?.() === true;
      const isHostAccount = verified.value.sub === account?.sub;
      const member = rosterOn || !isHostAccount ? deps.team?.(verified.value.sub) : undefined;
      if ((rosterOn || !isHostAccount) && member === undefined) return yield* deny("other-account", request.deviceName);
      const who =
        isHostAccount && account !== undefined
          ? account
          : { sub: verified.value.sub, name: verified.value.name ?? verified.value.email ?? "Team member", email: verified.value.email ?? "" };
      // A claim whose device is not admitted after all is undone: the server is not left owned by
      // an account with no device on it, and its printed code still works.
      const unclaim = claimedNow && account !== undefined ? deps.server!.release(account.sub) : Effect.void;
      const registered = yield* register(noisePub, request, who, hostId, member).pipe(Effect.onError(() => unclaim));
      if (registered.refused !== undefined) {
        yield* unclaim;
        return yield* deny("removed", request.deviceName);
      }
      const { deviceId, push } = registered;
      if (deps.notify !== undefined) yield* deps.notify(request.deviceName, who.name).pipe(Effect.ignore);
      const reply = Buffer.from(JSON.stringify({ v: ADMISSION_VERSION, deviceId, pairedAs: registered.kind, ...(push ?? {}), ...(facts ?? {}) }), "utf8");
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
