import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import {
  ADVERT_RETRY_DELAYS_MS,
  BONJOUR_TXT_VERSION,
  NotFound,
  type PairingNotConfirmed,
  NotSignedIn,
  PAIRING_WINDOW_MS,
  REMOTE_CLOSE,
  REMOTE_PRESENCE_GRACE_MS,
  RemoteOff,
  RemoteUnavailable,
  type RemoteAccountView,
  type RemoteAuditEntry,
  type RemoteHostState,
  type RemoteNotice,
  type RemoteProblem,
  LAN_BIND_HOST,
  REMOTE_REACH_DEFAULT,
  REMOTE_REACHES,
  type HostRoute,
  type RemoteReach,
  type RouteKind,
  TAILNET_POLL_MS,
  LAN_HEADER_TIMEOUT_MS,
  LAN_PREAUTH_CONNECTIONS_MAX,
  DIRECT_PENDING_MAX,
  directoryRouteText,
} from "@aftermath/contracts";
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, PubSub, Scope, Semaphore, Stream, SubscriptionRef } from "effect";
import { SqlClient } from "effect/sql";
import { AuthService } from "../auth/auth-service.js";
import type { Sealer } from "../auth/sealed.js";
import {
  deviceTransportOf,
  endPairingsMadeBy,
  findEndedDevice,
  findLiveDevice,
  findLiveDeviceByNoise,
  readHost,
  setDeviceNoisePub,
  setHostEnabled,
  setHostPort,
} from "../db/remote.js";
import {
  deviceInfo,
  ENDED_HOST_SIGNED_OUT,
  ENDED_REVOKED,
  ENDED_SIGNED_OUT,
  readAccounts,
  revokeAccountRow,
  revokeDeviceRow,
  touchLastSeen,
  relayAccessSubs,
} from "../db/remote-accounts.js";
import { appendAudit, listAudit, pruneAll } from "./audit.js";
import type { RemoteAccessRegistryShape } from "./registry.js";
import * as settingsDb from "../db/settings.js";
import { isIP } from "node:net";
import { type AcceptedPeer, ADDRESS_IN_USE, LanTcpAcceptor, type ListenFailed } from "./acceptor.js";
import { type Advert, advertise } from "./bonjour.js";
import { openRemotePids, setDnsSdBinary } from "./dns-sd.js";
import { ensureIdentity, type HostIdentity, loadIdentity, resetIdentity } from "./identity.js";
import { type LanCapRoutes, type LanControl, type LanPresence, type LanRpcRoute, serveLan } from "./lan-listener.js";
import { makeNonceCache } from "./nonce-cache.js";
import { secureAcceptor } from "./noise-acceptor.js";
import { verifyDeviceBinding } from "./noise-keys.js";
import { watchNonceSet } from "./remote-stats.js";
import { makeAccountAdmission, type ServerClaim } from "./account-admission.js";
import type { TeamMember } from "../cloud-host/team-roster.js";
import { DirectAcceptor, type DirectEndpointOptions } from "./direct-endpoint.js";
import { DIRECT_PATH_ADDRESS, type DirectNet } from "./direct/punch.js";
import { RELAY_REMOTE_ADDRESS, RelayHostAcceptor, type RelayTickets } from "./relay-link.js";
import { type GuestReach, guestReach } from "./guest-links.js";
import type { X25519KeyPair } from "./noise.js";
import { makePairingHost, type PairingHost } from "./pairing-host.js";
import { makeVerifier, type RemoteCaller } from "./signing.js";
import { makeTailscale, type Tailscale } from "./tailscale.js";

/** WebSocket "service restart": the client reconnects (not a revocation). */
const SESSION_RESTART = 1012;

/*
 * Remote access on the host (remote-access spec, "Host identity and the LAN listener"). Off by
 * default. On needs this Mac's owner signed in; it makes the identity the first time (sealed with
 * the Keychain data key), binds the LAN listener on the persisted port and advertises it. A sign-out
 * turns it off: listener, connections and advert gone within `REMOTE_REVOKE_REACH_MS`; it also
 * cancels an On still in progress. The choice persists, so a relaunch while signed in comes back on,
 * on the same port. One change at a time.
 *
 * A lost advert (its `dns-sd` ended while On: the daemon restarted, say) never turns remote access
 * off: the listener and its connections stay, and the advert is registered again after each of
 * `ADVERT_RETRY_DELAYS_MS` (`advert-retrying`); if every retry fails, the host stays On but not
 * discoverable (`advert-failed`), and the saved choice is untouched.
 *
 * Tailscale (2026-12-06 spec): "Reachable on" picks the bind and which connections are admitted.
 * `lan-and-tailscale` binds as before (`0.0.0.0`): tailnet connections arrive on the same listener.
 * `tailscale-only` binds the tailnet IPv4 alone and does not advertise; with no tailnet address it
 * stays On, not listening (`tailnet-missing`), and the tailnet poll binds once one appears (and
 * rebinds when the bound one goes or changes). `lan-only` refuses, at accept, every connection that
 * arrived on a tailnet address. A tailnet connection must also pass the silent same-user check
 * (`whois`, on by default; fail closed while on). Neither grants anything: signatures still decide.
 */

/**
 * Cloud 2: the routes this host's directory row names. A host with a direct endpoint names that
 * endpoint alone (`directoryRouteText`, with its kind): its LAN listener is on loopback, and a
 * loopback address would send other devices to themselves. Anything else: its LAN/tailnet routes.
 */
export const directoryRoutes = (
  direct: RemoteServiceConfig["direct"],
  lanRoutes: () => readonly string[],
): readonly string[] =>
  direct === undefined
    ? lanRoutes()
    : direct.publicAddress === undefined
      ? []
      : [directoryRouteText({ address: direct.publicAddress, port: direct.publicPort ?? 443, kind: direct.machineKind })];

/** Cloud 2: where a server with a direct endpoint binds its LAN listener (never a public interface). */
const DIRECT_LAN_BIND = "127.0.0.1";

export interface RemoteServiceConfig {
  /** The data key's sealer; undefined (standalone server): remote access is unavailable. */
  readonly sealer: Sealer | undefined;
  /** `LAN_BIND_HOST` in production; the test bind (`AFTERMATH_TEST_REMOTE_BIND`) otherwise. */
  readonly bindHost: string;
  /** `BONJOUR_SERVICE_TYPE` in production; a per-test type otherwise. */
  readonly bonjourType: string;
  /** The data dir: `remote-pids` (the `dns-sd` guards' floor) lives there. */
  readonly dataDir: string;
  /** E2E (`AFTERMATH_TEST_LAN_TAP`): the raw LAN bytes, appended to this file. */
  readonly lanTap: string | undefined;
  /** The wall clock the signature check reads (E2E: `AFTERMATH_TEST_CLOCK_OFFSET_FILE`); `Date.now` when absent. */
  readonly now?: () => number;
  /** The RPC server's WebSocket route (shared with the loopback app); the LAN app serves it at `/rpc`. */
  readonly rpc?: LanRpcRoute | undefined;
  /** The capability routes (`/files`, `/device`, `/test-report`), served on the LAN to signed devices (Task 7). */
  readonly capRoutes?: LanCapRoutes | undefined;
  /** E2E (`AFTERMATH_TEST_DNS_SD`): a stand-in for `/usr/bin/dns-sd`. */
  readonly testDnsSd?: string | undefined;
  /** E2E (`AFTERMATH_TEST_REMOTE_VERIFY_DELAY_MS`): each device lookup waits this long. */
  readonly testVerifyDelayMs?: number | undefined;
  /** E2E (`AFTERMATH_TEST_PAIRING_WINDOW_MS`): the pairing window lasts this long instead of `PAIRING_WINDOW_MS`. */
  readonly testPairingWindowMs?: number | undefined;
  /**
   * The access registry's `announceGranted` (Task 9): a pairing that added grants to an existing
   * person account announces them, so its live streams hear of them. Absent: nobody to tell.
   */
  readonly announceGranted?: ((accountId: string, projectIds: readonly string[]) => Effect.Effect<void>) | undefined;
  /** The access registry (Task 10): a revoke ends the device's or account's registered streams too. */
  readonly registry?: Pick<RemoteAccessRegistryShape, "revokeDevice" | "revokeAccount" | "allChanges"> | undefined;
  /** Task 10: the host tells its present owner `{deviceName} connected`. */
  readonly notifyConnected?: ((deviceName: string, accountName: string) => Effect.Effect<void>) | undefined;
  /** Spec 2026-12-11: a phone admitted by its Aftermath account, `{deviceName} connected with your account`. */
  readonly notifyAdmitted?: ((deviceName: string, accountName: string) => Effect.Effect<void>) | undefined;
  /** E2E (`AFTERMATH_TEST_FAIL_END_PAIRINGS_FILE`): while this file exists, ending the pairings fails. */
  readonly testFailEndPairingsFile?: string | undefined;
  /** This Mac's Tailscale (the interfaces and the optional CLI); none found when absent. */
  readonly tailscale?: Tailscale | undefined;
  /** The headless VPS: always `tailscale-only`, whatever is stored. */
  readonly fixedReach?: RemoteReach | undefined;
  /** The tailnet poll's period; `TAILNET_POLL_MS` when absent (E2E with the fake interface: shorter). */
  readonly tailnetPollMs?: number | undefined;
  /** iPhone M4: `POST /rpc-once` on the LAN app (a notification's Approve / Deny). */
  readonly rpcOnce?: ((caller: RemoteCaller, body: unknown) => Effect.Effect<{ readonly status: number; readonly body: unknown }>) | undefined;
  /** iPhone M4: a device's socket carried bytes (`ThreadWatchers.heard`). */
  readonly heard?: ((deviceId: string) => void) | undefined;
  /**
   * Cloud 2: a cloud host's or own server's public endpoint (`direct-endpoint.ts`), served beside the
   * LAN listener while remote access is on. Only the Noise handshake answers there; Macs are admitted
   * by their account token (and, on an own server nobody owns yet, the claim code).
   */
  readonly direct?: (DirectEndpointOptions & { readonly machineKind: "cloud" | "server"; readonly publicAddress?: string; readonly publicPort?: number }) | undefined;
  /** Cloud 2: an own server's claim (the headless server without a signed-in owner). */
  readonly serverClaim?: ServerClaim | undefined;
  /** Cloud 4: a team's cloud host admits the team's members (the control plane's roster). */
  readonly teamMember?: ((accountId: string) => TeamMember | undefined) | undefined;
  /** Cloud 4: the host has a team roster (it then decides for every account, the host's own too). */
  readonly rosterActive?: (() => boolean) | undefined;
  /** An Aftermath Cloud host: the id the control plane knows it by. */
  readonly hostId?: string | undefined;
  /** Cloud 4d: the team policy's minimum app version (null: none). */
  readonly minAppVersion?: (() => string | null) | undefined;
  /** Cloud 2: the direct endpoint is up (its host id and Noise static): the server prints its pair link. */
  readonly announceDirect?: ((host: { readonly hostId: string; readonly noisePub: string; readonly noise: X25519KeyPair }) => void) | undefined;
  /**
   * AFT-546: relay tickets from the auth Worker. Set, this Mac keeps a control socket open to its
   * relay room while remote access is on, and the devices the room pairs join the same app as the
   * LAN's, Noise only (no plaintext route): a device away from home reaches it with no setup.
   * Without a Worker token the tickets are refused and the socket waits for the next sign-in.
   */
  readonly relayTickets?: RelayTickets | undefined;
  /**
   * AFT-551: the network a relayed device's direct path is punched on. Set, a device that offers
   * its candidates through the room gets this Mac's back, and its direct stream joins like a relayed one.
   */
  readonly directNet?: DirectNet | undefined;
}

export interface RemoteServiceShape {
  readonly setOn: (on: boolean) => Effect.Effect<void, NotSignedIn | RemoteUnavailable>;
  /** The owner saw the notice (`identity-reset`): it goes. */
  readonly dismissNotice: Effect.Effect<void>;
  /** Emits at once, then on every change. */
  readonly watch: Stream.Stream<RemoteHostState>;
  /** The owner opens the pairing window (remote access must be on, the owner signed in). */
  /** `phone`: "Pair a phone" (the window also carries a QR token, iPhone spec §5.1). */
  readonly openPairing: (phone?: boolean) => Effect.Effect<void, NotSignedIn | RemoteOff>;
  readonly closePairing: Effect.Effect<void>;
  /** The owner's answer to the pending pairing request. */
  readonly decidePairing: (
    requestId: string,
    decision: "approve" | "deny",
    grants: readonly string[],
    sameAs: string | undefined,
  ) => Effect.Effect<void, NotFound | PairingNotConfirmed>;
  /** Task 10: the live accounts, their grants and devices (online, address), at once and on every change. */
  readonly watchAccounts: Stream.Stream<readonly RemoteAccountView[]>;
  /** Ends one device; its sockets close with `REMOTE_CLOSE.revoked`. */
  readonly revokeDevice: (deviceId: string) => Effect.Effect<void, NotFound>;
  /** Ends an account and all its devices; their sockets close with `REMOTE_CLOSE.revoked`. */
  readonly revokeAccount: (accountId: string) => Effect.Effect<void, NotFound>;
  /**
   * Cloud 4: ends the account's live sessions without revoking anything (its access changed kind):
   * streams end and sockets close with 1012 (a restart), so its apps reconnect and are admitted as
   * what they are now.
   */
  readonly endAccountSessions: (accountId: string) => Effect.Effect<void>;
  /** Keeps the host id, replaces the key, ends every pairing (`REMOTE_CLOSE.identityReset`); stays on if it was. */
  readonly resetIdentity: Effect.Effect<void, RemoteUnavailable>;
  readonly listAudit: (limit: number) => Effect.Effect<readonly RemoteAuditEntry[]>;
  /** Advanced → "Reachable on" and "Only my Tailscale devices"; a reach change while On rebinds. */
  readonly setReach: (reach: RemoteReach, sameUserCheck: boolean) => Effect.Effect<void, RemoteUnavailable>;
  /** The routes a paired device may also use (`GetHostRoutes`): the tailnet ones, while listening on it. */
  readonly hostRoutes: Effect.Effect<readonly HostRoute[]>;
  /**
   * Cloud 4c: the `address:port` routes a browser on another device reaches this host's LAN
   * listener on (its LAN, then tailnet addresses unless the same-user check refuses guests there),
   * or why there is none (`guestReach`). Guest links are built from them (`guestLinkUrls`), never
   * from a window's loopback address.
   */
  readonly guestReach: Effect.Effect<GuestReach>;
  /** The name this host goes by (`GetHostInfo`, the pairing `hostName`, Bonjour). */
  readonly hostName: Effect.Effect<string>;
}

export class RemoteService extends Context.Service<RemoteService, RemoteServiceShape>()("aftermath/RemoteService") {}

const COMPUTER_NAME_TIMEOUT_MS = 2_000;
/** The settings row that keeps the owner's notice (`identity-reset`) until dismissed. */
const NOTICE_KEY = "remote.notice";
/**
 * Remote final wave I1: set (to the sign-out's ISO time) before the sign-out ends the pairings, and
 * cleared once they have ended. While set, the end is retried at boot, at the next sign-in and at
 * every On, and remote access does not turn on: no device paired before that sign-out reconnects.
 */
const PAIRINGS_END_KEY = "remote.pairingsEndPending";
/**
 * Remote closing patch (I1): the last explicit sign-out's ISO time, written with the pending mark
 * and never cleared. At boot and at each sign-in, every live pairing made at or before it ends.
 */
const LAST_SIGN_OUT_KEY = "remote.lastSignOutAt";
/** Tailscale spec: Advanced → "Reachable on" (`RemoteReach`). */
const REACH_KEY = "remote.reach";
/** Tailscale spec: "Only my Tailscale devices" (`on` | `off`; absent: on). */
const SAME_USER_KEY = "remote.sameTailnetUser";
/** Set to `"1"` only when the owner explicitly switches Remote Access off; cleared on On or sign-out. */
const EXPLICITLY_DISABLED_KEY = "remote.explicitlyDisabled";
const NO_TAILSCALE: Tailscale = makeTailscale({ e2e: true });
const LOCAL_SUFFIX = /\.local\.?$/;
const log = (line: string) => console.error(`[remote] ${line}`);

/** The Mac's name as Sharing shows it ("Mac Studio"); the host name until `scutil` answers. */
const computerName = (): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile("/usr/sbin/scutil", ["--get", "ComputerName"], { timeout: COMPUTER_NAME_TIMEOUT_MS }, (error, stdout) => {
      const name = stdout.trim();
      resolve(error === null && name !== "" ? name : undefined);
    });
  });

export const remoteServiceLayer = (config: RemoteServiceConfig) =>
  Layer.effect(
    RemoteService,
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const sql = yield* SqlClient.SqlClient;
      const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, sql);
      const lock = yield* Semaphore.make(1);
      setDnsSdBinary(config.testDnsSd);
      // Before any advert: a previous server's `dns-sd` guards and children (identity checked) end.
      yield* Effect.promise(() => openRemotePids(config.dataDir));
      const nonces = makeNonceCache();
      watchNonceSet(nonces.size);
      // A request signed before this server started is refused (no replay across a restart).
      const bootedAt = Date.now();

      let hostName = hostname().replace(LOCAL_SUFFIX, "");
      const tailscale = config.tailscale ?? NO_TAILSCALE;
      const storedReach = Option.getOrUndefined(yield* withSql(settingsDb.get(REACH_KEY)));
      let reach: RemoteReach = config.fixedReach ?? ((REMOTE_REACHES as readonly string[]).includes(storedReach ?? "") ? (storedReach as RemoteReach) : REMOTE_REACH_DEFAULT);
      let sameUserCheck = Option.getOrUndefined(yield* withSql(settingsDb.get(SAME_USER_KEY))) !== "off";
      /** The tailnet as last scanned (the poll and each On refresh it). */
      let tailnet: { readonly addresses: readonly string[]; readonly dnsName: string | null } | null = null;
      /** The address the running listener is bound to; null while On but waiting for a tailnet (or Off). */
      let boundHost: string | null = null;
      let identity: HostIdentity | undefined;
      /** A stored identity whose key no longer opens: the next On makes a new one. */
      let identityUnopenable = false;
      let port: number | null = null;
      let running: Scope.Closeable | null = null;
      let problem: RemoteProblem | null = null;
      /**
       * Tailscale spec: the same-user check is refusing tailnet connections for want of a whois
       * answer. Kept apart from `problem` (the advert's), and shown over it while it lasts: the owner
       * must learn why tailnet connections fail even while the advert is in trouble.
       */
      let checkFailed = false;
      /**
       * A rebind (a reach change, the tailnet address moving) stopped the listener and could not start
       * it again: remote access is meant to be On. The tailnet poll keeps trying; an explicit Off or a
       * sign-out drops it.
       */
      let rebindPending = false;
      const storedNotice = yield* withSql(settingsDb.get(NOTICE_KEY));
      let notice: RemoteNotice | null = Option.getOrUndefined(storedNotice) === "identity-reset" ? "identity-reset" : null;
      /** The On in progress, so a sign-out can cancel it instead of waiting behind it. */
      let starting: Fiber.Fiber<void, NotSignedIn | RemoteUnavailable> | null = null;
      /** The running listener's live sockets (Task 10): a revoke, a sign-out or a reset closes them with a code. */
      let control: LanControl | null = null;
      /**
       * Presence (Task 10): devices with a socket open (or closed less than `REMOTE_PRESENCE_GRACE_MS`
       * ago). `info` is filled once the device's names are read; until then it is not shown.
       */
      interface Present {
        address: string;
        via: RouteKind;
        info: { readonly accountId: string; readonly accountName: string; readonly owner: boolean; readonly deviceName: string } | undefined;
        gone: ReturnType<typeof setTimeout> | undefined;
      }
      const present = new Map<string, Present>();
      /**
       * Presence work runs in the service's own scope (fix round 1, M3): a lookup or a grace timer
       * still pending at shutdown is interrupted or cleared, never left to write after the database
       * closed.
       */
      const serviceScope = yield* Effect.scope;
      let shuttingDown = false;
      const runScoped = (effect: Effect.Effect<void>): void => {
        if (shuttingDown) return;
        Effect.runFork(effect.pipe(Effect.forkIn(serviceScope)));
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          shuttingDown = true;
          for (const entry of present.values()) if (entry.gone !== undefined) clearTimeout(entry.gone);
        }),
      );
      /** Anything the accounts view shows changed (a revoke, a sign-out, presence). */
      const ticks = yield* PubSub.unbounded<void>();
      const tick = PubSub.publish(ticks, undefined).pipe(Effect.asVoid);
      yield* withSql(pruneAll);

      /** Remote final wave I1: the sign-out whose pairings have not all ended yet (its ISO time), else null. */
      let pairingsEndPending: string | null = Option.getOrNull(yield* withSql(settingsDb.get(PAIRINGS_END_KEY))) || null;

      const stored = yield* withSql(readHost);
      if (stored !== undefined) port = stored.port;
      if (stored !== undefined && config.sealer !== undefined) {
        identity = yield* withSql(loadIdentity(config.sealer)).pipe(
          Effect.catchTag("KeyUnopenable", () =>
            Effect.sync(() => {
              identityUnopenable = true;
              log("the host key does not open with this data key; the next On makes a new identity");
              return undefined;
            }),
          ),
        );
      }

      /** Made below (it publishes this state); read by the snapshot. */
      let pairingHost: PairingHost | undefined;
      const snapshot = (): RemoteHostState => ({
        on: running !== null,
        hostId: identity?.hostId ?? null,
        hostPub: identity?.publicKeyRaw ?? null,
        port: identity === undefined ? null : port,
        hostName,
        reach,
        reachFixed: config.fixedReach !== undefined,
        sameUserCheck,
        tailnet: tailnet === null ? null : { addresses: [...tailnet.addresses], dnsName: tailnet.dnsName },
        pairing: pairingHost?.state() ?? null,
        connected: [...present.values()].flatMap((p) =>
          p.info === undefined ? [] : [{ accountId: p.info.accountId, name: p.info.accountName, deviceName: p.info.deviceName, owner: p.info.owner }],
        ),
        problem: checkFailed ? "tailnet-check-failed" : problem,
        notice,
      });
      const stateRef = yield* SubscriptionRef.make<RemoteHostState>(snapshot());
      // Every change of the state may change this Mac's directory row (on/off, routes, name): the
      // auth service writes it again only when it did.
      /** AFT-546: the verified accounts this host admits, as last read (the directory row's `relayAccess`). */
      let relayAccess: readonly string[] = [];
      const publish = Effect.suspend(() => SubscriptionRef.set(stateRef, snapshot())).pipe(
        Effect.tap(() =>
          config.relayTickets === undefined
            ? Effect.void
            : withSql(relayAccessSubs).pipe(
                Effect.tap((subs) => Effect.sync(() => (relayAccess = subs))),
                Effect.catchCause(() => Effect.void),
              ),
        ),
        Effect.tap(() => Effect.sync(() => auth.directoryChanged?.())),
      );

      /**
       * A step that must not stop what follows it (fix round 1, I2): a failure or a defect is logged
       * and the caller goes on; an interruption stays an interruption.
       */
      const safely = (label: string) => <E, R>(effect: Effect.Effect<void, E, R>): Effect.Effect<void, never, R> =>
        effect.pipe(
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : Effect.sync(() => log(`${label} failed`)))),
        );

      /** A device is no longer present: the access log, its last seen, the views. */
      const presenceEnded = (deviceId: string, entry: Present) =>
        Effect.gen(function* () {
          if (present.get(deviceId) !== entry) return;
          present.delete(deviceId);
          if (entry.gone !== undefined) clearTimeout(entry.gone);
          if (entry.info === undefined) return;
          yield* withSql(appendAudit("disconnect", entry.info.accountId, deviceId, { address: entry.address }));
          yield* withSql(touchLastSeen(deviceId)).pipe(safely("last seen"));
          yield* publish;
          yield* tick;
        });
      /** Ended devices leave presence at once (no grace): their sockets were closed on purpose. */
      const dropPresence = (deviceIds: Iterable<string>) =>
        Effect.forEach([...deviceIds], (id) => {
          const entry = present.get(id);
          return entry === undefined ? Effect.void : presenceEnded(id, entry);
        }, { discard: true });
      const presenceStarted = (deviceId: string, entry: Present) =>
        Effect.gen(function* () {
          const info = yield* withSql(deviceInfo(deviceId)).pipe(
            Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed(undefined))),
          );
          if (present.get(deviceId) !== entry) return;
          if (info === undefined) {
            present.delete(deviceId);
            return;
          }
          entry.info = info;
          yield* withSql(appendAudit("connect", info.accountId, deviceId, { address: entry.address }));
          yield* withSql(touchLastSeen(deviceId)).pipe(safely("last seen"));
          yield* publish;
          yield* tick;
          if (config.notifyConnected !== undefined) yield* config.notifyConnected(info.deviceName, info.accountName).pipe(safely("the connected notification"));
        });
      const presence: LanPresence = {
        up: (deviceId, address, local) => {
          // AFT-546: a relayed device's socket carries the relay's label, not an address of its own.
          // AFT-551: a device on the direct path through the NATs shows as Direct.
          const via: RouteKind =
            address === RELAY_REMOTE_ADDRESS ? "relay" : address === DIRECT_PATH_ADDRESS ? "direct" : tailscale.isLocalTailnet(local) ? "tailnet" : "lan";
          const entry = present.get(deviceId);
          if (entry !== undefined) {
            // Back within the grace: the same connection, as far as anyone is told.
            if (entry.gone !== undefined) clearTimeout(entry.gone);
            entry.gone = undefined;
            entry.address = address;
            if (entry.via !== via) {
              entry.via = via;
              runScoped(tick);
            }
            return;
          }
          const fresh: Present = { address, via, info: undefined, gone: undefined };
          present.set(deviceId, fresh);
          runScoped(presenceStarted(deviceId, fresh));
        },
        down: (deviceId) => {
          const entry = present.get(deviceId);
          if (entry === undefined) return;
          if (entry.gone !== undefined) clearTimeout(entry.gone);
          if (shuttingDown) return;
          entry.gone = setTimeout(() => runScoped(presenceEnded(deviceId, entry)), REMOTE_PRESENCE_GRACE_MS);
        },
      };
      // Pairing (Task 5): the window lives only while remote access is on.
      const pairing = makePairingHost({
        identity: () => (running === null ? undefined : identity),
        hostName: () => hostName,
        windowMs: config.testPairingWindowMs ?? PAIRING_WINDOW_MS,
        auth,
        sql,
        publish,
        announceGranted: config.announceGranted ?? (() => Effect.void),
        log,
        phoneRoutes: () => phoneRoutes(),
        ...(config.sealer === undefined ? {} : { sealPushKey: (key: Uint8Array) => config.sealer!.seal(key) }),
      });
      pairingHost = pairing;
      // Spec 2026-12-11: phones signed in to this Mac's account are admitted over Noise.
      const admission = makeAccountAdmission({
        auth,
        sql,
        hostId: () => (running === null ? undefined : identity?.hostId),
        sealPushKey: config.sealer === undefined ? undefined : (key: Uint8Array) => config.sealer!.seal(key),
        notify: config.notifyAdmitted,
        log,
        // Cloud 2: Macs over the direct endpoint, told this host's key, name and kind.
        server: config.serverClaim,
        team: config.teamMember,
        rosterActive: config.rosterActive,
        minAppVersion: config.minAppVersion,
        hostFacts:
          config.direct === undefined
            ? undefined
            : () =>
                Effect.sync(() =>
                  running === null || identity === undefined
                    ? undefined
                    : { hostPub: identity.publicKeyRaw, hostName, machineKind: config.direct!.machineKind },
                ),
      });
      // This Mac's row in the account's directory: while remote access is on (its routes, its Noise static).
      auth.setDirectoryRow?.(() => {
        const id = identity;
        if (running === null || id === undefined) return undefined;
        // Cloud 2: a host with a direct endpoint is reached there (its LAN listener is on loopback).
        return {
          hostId: id.hostId,
          name: hostName,
          noisePub: id.noise.publicKey.toString("base64url"),
          routes: directoryRoutes(config.direct, phoneRoutes),
          // AFT-546: who besides this account may ask the Worker for a ticket to this Mac's relay room.
          ...(config.relayTickets === undefined ? {} : { relayAccess }),
        };
      });

      // The advert carries the Computer Name: an On waits for it (≤ the `scutil` timeout).
      const nameReady = computerName().then((name) => {
        if (name === undefined || name === hostName) return;
        hostName = name;
        Effect.runFork(publish);
      });

      const unavailable = (reason: RemoteUnavailable["reason"]) => Effect.fail(new RemoteUnavailable({ reason }));

      /** The same-user check's state shows to the owner: refusing for want of an answer is a problem. */
      const checkAnswered = (answered: boolean) => {
        if (answered === !checkFailed) return;
        checkFailed = !answered;
        if (checkFailed) log("Tailscale could not say who is connecting; tailnet connections are refused");
        runScoped(publish);
      };
      /**
       * Who may connect at all (Tailscale spec), before a byte is read. A connection is a tailnet one
       * when it arrived on one of this Mac's tailnet addresses, whatever the peer claims.
       */
      const admit = (peer: AcceptedPeer): boolean | Promise<boolean> => {
        if (!tailscale.isLocalTailnet(peer.local)) return reach !== "tailscale-only";
        if (reach === "lan-only") return false;
        if (!sameUserCheck) return true;
        return tailscale.sameUser(peer.remote).then((verdict) => {
          // Fail closed while the check is on: an unanswered whois refuses.
          checkAnswered(verdict !== "unknown" || !sameUserCheck);
          return verdict === "same" || !sameUserCheck;
        });
      };

      /** Binds the persisted port on `host`; another process holding it → a new free port (persisted by the caller). */
      const bind = (scope: Scope.Closeable, host: string, wanted: number) =>
        LanTcpAcceptor({ host, port: wanted, tap: config.lanTap, admit }).pipe(
          Effect.catchTag("ListenFailed", (error: ListenFailed) =>
            error.code === ADDRESS_IN_USE && wanted !== 0
              ? Effect.sync(() => log("the remote port is taken; binding a new one")).pipe(
                  Effect.andThen(LanTcpAcceptor({ host, port: 0, tap: config.lanTap, admit })),
                )
              : Effect.fail(error),
          ),
          Scope.provide(scope),
        );

      /**
       * Re-reads the tailnet; publishes a change. The interfaces always; the CLI (`status`, for the
       * MagicDNS name) only with `withCli`, i.e. while remote access is On or turning on (spec: the CLI
       * runs only then). While Off the last known name is kept.
       */
      const refreshTailnet = (withCli: boolean) =>
        Effect.promise(async () => {
          const addresses = tailscale.addresses();
          if (addresses.length === 0) return null;
          const dnsName = withCli ? ((await tailscale.status())?.dnsName ?? null) : (tailnet?.dnsName ?? null);
          return { addresses, dnsName };
        }).pipe(
        Effect.flatMap((next) => {
          if (JSON.stringify(next) === JSON.stringify(tailnet)) return Effect.void;
          tailnet = next;
          return publish;
        }),
      );
      /** Where to listen: the bind host, or (`tailscale-only`) the tailnet IPv4; null: no tailnet to bind. */
      const wantedHost = (): string | null =>
        reach === "tailscale-only"
          ? (tailscale.addresses().find((a) => isIP(a) === 4) ?? null)
          : // Cloud 2: a public server's only public face is its direct endpoint (Noise only); the
            // LAN listener (plaintext `/hello`, `/pair`) stays on loopback there.
            config.direct !== undefined
            ? DIRECT_LAN_BIND
            : config.bindHost;

      const resetNow = (sealer: Sealer) =>
        Effect.gen(function* () {
          const fresh = yield* withSql(resetIdentity(sealer, port ?? 0));
          identityUnopenable = false;
          // Sticky (persisted) until the owner dismisses it: no later problem or On clears it.
          notice = "identity-reset";
          yield* withSql(settingsDb.set(NOTICE_KEY, notice));
          log("a new remote identity was made; every pairing ended");
          return fresh;
        });

      /** The identity to serve with: the stored one, a first one, or a new one when the key will not open. */
      const identityFor = (sealer: Sealer) =>
        Effect.gen(function* () {
          if (identity !== undefined) return identity;
          if (identityUnopenable) return yield* resetNow(sealer);
          return yield* withSql(ensureIdentity(sealer, config.hostId)).pipe(Effect.catchTag("KeyUnopenable", () => resetNow(sealer)));
        }).pipe(Effect.catchDefect(() => unavailable("no-keychain")));

      const advertOf = (id: HostIdentity, listenPort: number) =>
        advertise({ type: config.bonjourType, name: hostName, port: listenPort, txt: { v: BONJOUR_TXT_VERSION, id: id.hostId } });

      /**
       * While `scope` is the running one: when its advert is lost, register it again after each retry
       * delay, into a scope of its own that the running scope closes. The listener is never touched.
       */
      const watchAdvert = (scope: Scope.Closeable, advert: Advert, id: HostIdentity, listenPort: number): void => {
        void advert.lost.then(() => Effect.runFork(retryAdvert(scope, id, listenPort)));
      };
      const retryAdvert = (scope: Scope.Closeable, id: HostIdentity, listenPort: number): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (running !== scope) return;
          log("the advert stopped; registering it again");
          problem = "advert-retrying";
          yield* publish;
          for (const delay of ADVERT_RETRY_DELAYS_MS) {
            yield* Effect.sleep(delay);
            const outcome = yield* Semaphore.withPermit(
              lock,
              Effect.gen(function* () {
                if (running !== scope) return "stopped" as const;
                const attempt = yield* Scope.fork(scope, "sequential");
                const advert = yield* advertOf(id, listenPort).pipe(Scope.provide(attempt), Effect.option);
                if (Option.isNone(advert)) {
                  yield* Scope.close(attempt, Exit.void);
                  return "failed" as const;
                }
                problem = null;
                watchAdvert(scope, advert.value, id, listenPort);
                return "registered" as const;
              }),
            );
            if (outcome === "stopped") return;
            if (outcome === "registered") {
              log("the advert is back");
              return yield* publish;
            }
          }
          if (running !== scope) return;
          log("the advert could not be registered again; remote access stays on, not discoverable");
          problem = "advert-failed";
          yield* publish;
        });

      /** A client signed out (its signed `/unpair`): that device ends (`signed-out`). */
      const unpairDevice = (caller: RemoteCaller) =>
        Effect.gen(function* () {
          const accountId = yield* withSql(revokeDeviceRow(caller.deviceId, ENDED_SIGNED_OUT));
          if (accountId === undefined) return;
          yield* withSql(appendAudit("signed-out", accountId, caller.deviceId, { side: "client" }));
          if (config.registry !== undefined) yield* config.registry.revokeDevice(caller.deviceId);
          yield* dropPresence([caller.deviceId]);
          yield* tick;
        }).pipe(Effect.catchDefect(() => Effect.sync(() => log("an unpair could not be recorded"))));

      const start = Effect.gen(function* () {
        const sealer = config.sealer;
        if (sealer === undefined) return yield* unavailable("no-keychain");
        const id = yield* identityFor(sealer);
        identity = id;
        yield* Effect.promise(() => nameReady);
        yield* refreshTailnet(true);
        // Finalizers in parallel: a sign-out closes the listener without waiting on the advert's guard.
        const scope = yield* Scope.make("parallel");
        const host = wantedHost();
        if (host === null) {
          // `tailscale-only` with no tailnet: On, not listening; the tailnet poll binds when one appears.
          running = scope;
          boundHost = null;
          problem = "tailnet-missing";
          log("remote access on, waiting for Tailscale");
          return;
        }
        const opened = yield* Effect.gen(function* () {
          // Noise spec: every connection is offered the IK responder first (after `admit` and the tap).
          const noiseOptions = {
            hostId: id.hostId,
            noise: id.noise,
            findDevice: (pub: string) => Effect.runPromise(withSql(findLiveDeviceByNoise(pub))),
            admit: (pub: string, payload: Buffer) => Effect.runPromise(admission.admit(pub, payload)),
            timeoutMs: LAN_HEADER_TIMEOUT_MS,
            maxPending: LAN_PREAUTH_CONNECTIONS_MAX,
            plainTap: config.lanTap === undefined ? undefined : `${config.lanTap}.plain`,
          };
          const lanAcceptor = secureAcceptor(yield* bind(scope, host, port ?? 0), noiseOptions);
          // Cloud 2: the public endpoint's connections join the same app, Noise only (no plaintext route).
          const direct =
            config.direct === undefined
              ? undefined
              : secureAcceptor(yield* DirectAcceptor(config.direct).pipe(Scope.provide(scope)), { ...noiseOptions, maxPending: DIRECT_PENDING_MAX, noiseOnly: true });
          const relayed =
            config.relayTickets === undefined
              ? undefined
              : secureAcceptor(
                  yield* RelayHostAcceptor({
                    hostId: id.hostId,
                    tickets: config.relayTickets,
                    log,
                    direct: config.directNet,
                    onNudge: auth.onDirectoryPublished,
                  }).pipe(Scope.provide(scope)),
                  {
                    ...noiseOptions,
                    maxPending: DIRECT_PENDING_MAX,
                    noiseOnly: true,
                  },
                );
          const remotes = [direct, relayed].flatMap((a) => (a === undefined ? [] : [a.accept]));
          const acceptor = remotes.length === 0 ? lanAcceptor : { port: lanAcceptor.port, accept: Stream.mergeAll([lanAcceptor.accept, ...remotes], { concurrency: "unbounded" }) };
          if (acceptor.port !== port) {
            port = acceptor.port;
            yield* withSql(setHostPort(acceptor.port));
          }
          const lookup = (deviceId: string) => withSql(findLiveDevice(deviceId));
          const delay = config.testVerifyDelayMs;
          const verifier = makeVerifier({
            hostId: id.hostId,
            findDevice: delay === undefined ? lookup : (deviceId) => Effect.sleep(delay).pipe(Effect.andThen(lookup(deviceId))),
            findEnded: (deviceId) => withSql(findEndedDevice(deviceId)),
            nonces,
            now: config.now ?? Date.now,
            notBefore: bootedAt,
          });
          const lan = yield* serveLan({
            rpc: config.rpc,
            capRoutes: config.capRoutes,
            pair: pairing.route,
            acceptor,
            host,
            identity: id,
            verifier,
            pairingOpen: pairing.isOpen,
            presence,
            unpair: unpairDevice,
            rpcOnce: config.rpcOnce,
            heard: config.heard,
            now: config.now,
            noiseKey: (caller, body) =>
              withSql(
                Effect.gen(function* () {
                  const device = yield* findLiveDevice(caller.deviceId);
                  if (device === undefined) return "bad" as const;
                  if (verifyDeviceBinding(device.keyAlg ?? "ed25519", device.devicePub, caller.deviceId, body) === undefined) return "bad" as const;
                  if ((yield* setDeviceNoisePub(caller.deviceId, body.pub as string)) === "taken") return "taken" as const;
                  return id.noiseBinding;
                }),
              ),
            // A Mac never sends app traffic in plaintext; a phone may until it registers a static (iPhone follow-up).
            plaintextAllowed: (deviceId) =>
              withSql(deviceTransportOf(deviceId)).pipe(Effect.map((t) => t !== undefined && t.kind === "phone" && t.noisePub === null)),
          }).pipe(Scope.provide(scope));
          control = lan;
          if (direct !== undefined) config.announceDirect?.({ hostId: id.hostId, noisePub: id.noise.publicKey.toString("base64url"), noise: id.noise });
          // `tailscale-only` is not advertised: Bonjour does not cross a tailnet, and the LAN must not hear of it.
          // Cloud 2: a server with a direct endpoint is not advertised either (no LAN to tell; no `dns-sd` on Linux).
          const advert = reach === "tailscale-only" || config.direct !== undefined ? undefined : yield* advertOf(id, acceptor.port).pipe(Scope.provide(scope));
          return { advert, listenPort: acceptor.port };
        }).pipe(
          Effect.exit,
          // Cancelled (a sign-out during this On): nothing it opened stays open.
          Effect.onInterrupt(() => Scope.close(scope, Exit.void)),
        );
        if (Exit.isFailure(opened)) {
          yield* Scope.close(scope, Exit.void);
          const advertFailed = Cause.findErrorOption(opened.cause).pipe(Option.exists((e) => (e as { _tag?: string })._tag === "AdvertFailed"));
          log(advertFailed ? "remote access stays off: the advert failed" : "the remote listener could not start");
          if (advertFailed) problem = "advert-failed";
          return yield* unavailable(advertFailed ? "advert-failed" : "listen-failed");
        }
        running = scope;
        boundHost = host;
        problem = null;
        log(`remote access on, port ${port}`);
        if (opened.value.advert !== undefined) watchAdvert(scope, opened.value.advert, id, opened.value.listenPort);
      });

      /** Off: the state flips at once; the scope's finalizers (listener, advert guard) run after. */
      const stop = Effect.suspend(() => {
        const scope = running;
        if (scope === null) return Effect.void;
        running = null;
        control = null;
        boundHost = null;
        if (problem !== null) problem = null;
        checkFailed = false;
        // Off (or a sign-out) closes the pairing window: `/pair` is gone with the listener.
        return pairing.close.pipe(
          Effect.andThen(publish),
          Effect.andThen(Scope.close(scope, Exit.void)),
          Effect.tap(() => Effect.sync(() => log("remote access off"))),
        );
      });

      /**
       * Remote final wave I1: ends the pairings a sign-out could not (a failure is logged and kept
       * for the next try). True when nothing is pending afterwards.
       */
      const finishPendingEnd: Effect.Effect<boolean> = Effect.suspend(() => {
        const at = pairingsEndPending;
        if (at === null) return Effect.succeed(true);
        const failing = config.testFailEndPairingsFile !== undefined && existsSync(config.testFailEndPairingsFile);
        const end = failing ? Effect.die(new Error("ending the pairings failed (test switch)")) : withSql(endPairingsMadeBy(ENDED_HOST_SIGNED_OUT, at));
        return Effect.exit(end).pipe(
          Effect.flatMap((exit) => {
            if (Exit.isFailure(exit)) {
              if (Cause.hasInterruptsOnly(exit.cause)) return Effect.failCause(exit.cause as Cause.Cause<never>);
              log("the pairings of a sign-out could not end; tried again at the next boot, sign-in or On");
              return Effect.succeed(false);
            }
            if (pairingsEndPending === at) pairingsEndPending = null;
            log("the pairings of a sign-out have ended");
            return withSql(settingsDb.set(PAIRINGS_END_KEY, "")).pipe(safely("clearing the pending end of the pairings"), Effect.as(true));
          }),
        );
      });

      const turnOn = Effect.gen(function* () {
        // Cloud 2: a server with a direct endpoint serves it without a signed-in owner (an own server is
        // claimed by its pair link; admission still needs an account token).
        if (!(yield* auth.signedIn) && config.direct === undefined) return yield* new NotSignedIn();
        // Remote final wave I1: a device paired before the last sign-out never reconnects.
        if (!(yield* finishPendingEnd)) return yield* new RemoteUnavailable({ reason: "pairings-not-ended" });
        if (running === null) yield* start;
        rebindPending = false;
        yield* withSql(setHostEnabled(true));
      });

      const setEnabled = (on: boolean, recordExplicitOff: boolean): Effect.Effect<void, NotSignedIn | RemoteUnavailable> =>
        Semaphore.withPermit(
          lock,
          on
            ? Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(turnOn);
                starting = fiber;
                const exit = yield* Fiber.await(fiber);
                starting = null;
                // Cancelled by a sign-out: this On did not happen because the owner signed out.
                if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return yield* new NotSignedIn();
                const res = yield* exit;
                yield* withSql(settingsDb.set(EXPLICITLY_DISABLED_KEY, "")).pipe(safely("clearing remote explicit-off flag"));
                return res;
              })
            : Effect.gen(function* () {
                rebindPending = false;
                yield* stop;
                if (identity !== undefined) yield* withSql(setHostEnabled(false));
                yield* withSql(settingsDb.set(EXPLICITLY_DISABLED_KEY, recordExplicitOff ? "1" : "")).pipe(
                  safely("recording remote explicit-off flag"),
                );
              }),
        ).pipe(Effect.ensuring(publish));

      const setOn: RemoteServiceShape["setOn"] = (on) => setEnabled(on, true);

      /**
       * Every step stands on its own (fix round 1, I2): a database failure ending the pairings is
       * logged, and the sockets are still told and closed; the caller turns remote access off after
       * this whatever happened here.
       */
      const endPairingsOnSignOut = Effect.gen(function* () {
        // Remote final wave I1: recorded first (memory, then the database), so a failed end below
        // is retried at boot, at the next sign-in and at On, which refuses until it has ended.
        const at = new Date().toISOString();
        pairingsEndPending = at;
        yield* withSql(settingsDb.set(PAIRINGS_END_KEY, at)).pipe(safely("recording the pending end of the pairings"));
        yield* withSql(settingsDb.set(LAST_SIGN_OUT_KEY, at)).pipe(safely("recording the sign-out's time"));
        yield* finishPendingEnd.pipe(Effect.asVoid);
        yield* withSql(appendAudit("signed-out", null, null, { side: "host" }));
        control?.closeAll(REMOTE_CLOSE.hostSignedOut);
        yield* dropPresence(present.keys()).pipe(safely("dropping presence at sign-out"));
        yield* tick;
      });

      // Sign-out ends remote access (spec): an On in progress is cancelled (never waited for), then
      // off, and it stays off until the owner turns it on again.
      // Task 10: the owner's sign-out also ends every pairing (database first), and every remote
      // socket hears why (`REMOTE_CLOSE.hostSignedOut`) before the listener goes.
      // Fix round 1 (I2): Off runs whatever ending the pairings did (`ensuring`), and nothing in one
      // sign-out (a failure or a defect) ends this listener: the next sign-out is handled too.
      yield* Stream.runForEach(auth.onSignOut, () =>
        Effect.suspend(() => (starting === null ? Effect.void : Fiber.interrupt(starting))).pipe(
          Effect.andThen(endPairingsOnSignOut),
          safely("ending remote access at sign-out"),
          Effect.ensuring(setEnabled(false, false).pipe(Effect.asVoid, safely("turning remote access off at sign-out"))),
          safely("sign-out"),
        ),
      ).pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Semaphore.withPermit(lock, stop));
      /**
       * Remote closing patch (I1, corrected by owner ruling): no live pairing made at or before the
       * last explicit sign-out (`remote.lastSignOutAt`, written with the pending mark). It survives
       * only if that sign-out could neither end it nor record that it owed that; this ends it. A
       * session that expires or is replaced without a sign-out ends nothing ("no time limit").
       */
      const endPairingsBeforeSignIn = Effect.gen(function* () {
        const at = Option.getOrUndefined(yield* withSql(settingsDb.get(LAST_SIGN_OUT_KEY)));
        if (at === undefined || at === "") return;
        // The test switch fails every end of the pairings (a database refusing writes would too).
        if (config.testFailEndPairingsFile !== undefined && existsSync(config.testFailEndPairingsFile)) {
          return yield* Effect.die(new Error("ending the pairings failed (test switch)"));
        }
        yield* withSql(endPairingsMadeBy(ENDED_HOST_SIGNED_OUT, at));
      }).pipe(safely("ending the pairings of the last sign-out"));
      /**
       * Same-account auto-connect: when signed into an Aftermath Worker account on this Mac, turn
       * Remote Access on automatically (so the Mac publishes to the account directory and admits
       * the owner's iPhone without manual pairing), unless the owner explicitly turned it off.
       * Checked under `lock` so a concurrent `setOn(false)` cannot be undone.
       */
      const autoEnableForAccount = Semaphore.withPermit(
        lock,
        Effect.gen(function* () {
          if (running !== null || config.sealer === undefined) return;
          if (!(yield* auth.signedIn)) return;
          if ((yield* auth.connectedAccount) === undefined) return;
          const explicitOff = Option.getOrUndefined(yield* withSql(settingsDb.get(EXPLICITLY_DISABLED_KEY)));
          if (explicitOff === "1") return;
          const fiber = yield* Effect.forkChild(turnOn);
          starting = fiber;
          const exit = yield* Fiber.await(fiber);
          starting = null;
          if (Exit.isFailure(exit)) {
            if (!Cause.hasInterruptsOnly(exit.cause)) {
              log("remote access could not auto-enable for signed-in account");
            }
            return;
          }
          yield* withSql(settingsDb.set(EXPLICITLY_DISABLED_KEY, "")).pipe(safely("clearing remote explicit-off flag"));
        }),
      ).pipe(Effect.ensuring(publish), safely("auto-enabling remote access for signed-in account"));

      // Remote final wave I1: a pending end is retried at boot and at each sign-in (with the check above).
      yield* finishPendingEnd.pipe(Effect.asVoid);
      yield* endPairingsBeforeSignIn;
      yield* Stream.runForEach(
        auth.state.pipe(Stream.filter((s) => s.signedIn)),
        () => finishPendingEnd.pipe(Effect.asVoid, Effect.andThen(endPairingsBeforeSignIn), Effect.andThen(autoEnableForAccount)),
      ).pipe(Effect.forkScoped);

      // A relaunch while signed in, with remote access left on (or with a Worker account unless explicitly turned off): back on.
      if ((stored?.enabled === true && (yield* auth.signedIn)) || config.direct !== undefined) {
        yield* setEnabled(true, false).pipe(Effect.catch(() => Effect.sync(() => log("remote access could not resume"))));
      } else {
        yield* autoEnableForAccount;
      }

      /**
       * The tailnet poll (Tailscale spec): the tailnet shown in Settings stays current, and a
       * `tailscale-only` listener follows its address: bound once it appears, rebound when it changes,
       * waiting (`tailnet-missing`) when it goes.
       */
      /** Stop, then start again; a start that fails leaves `rebindPending` for the poll to retry. */
      const restart = Effect.gen(function* () {
        yield* stop;
        yield* start.pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              rebindPending = true;
              log("remote access could not start again after a rebind; retrying");
            }),
          ),
        );
        rebindPending = false;
      });
      const pollTailnet = Effect.gen(function* () {
        yield* refreshTailnet(running !== null || rebindPending);
        if (running === null && rebindPending) {
          // A rebind that failed: try again (remote access is meant to be On).
          return yield* Semaphore.withPermit(
            lock,
            Effect.gen(function* () {
              if (running !== null || !rebindPending) return;
              yield* start;
              rebindPending = false;
              log("remote access is back after a failed rebind");
            }).pipe(Effect.catch(() => Effect.void)),
          ).pipe(Effect.ensuring(publish));
        }
        if (running === null || reach !== "tailscale-only" || wantedHost() === boundHost) return;
        yield* Semaphore.withPermit(
          lock,
          Effect.gen(function* () {
            const next = wantedHost();
            if (running === null || reach !== "tailscale-only" || next === boundHost) return;
            log(next === null ? "the tailnet address went away; waiting for Tailscale" : "binding the tailnet address");
            yield* restart.pipe(Effect.catch(() => Effect.void));
          }),
        ).pipe(Effect.ensuring(publish));
      });
      yield* Effect.forever(Effect.sleep(config.tailnetPollMs ?? TAILNET_POLL_MS).pipe(Effect.andThen(pollTailnet.pipe(safely("the tailnet poll"))))).pipe(
        Effect.forkScoped,
      );
      // Off at boot: the interfaces only (no CLI while remote access is off).
      if (running === null) yield* refreshTailnet(false).pipe(safely("reading the tailnet"));

      const setReach: RemoteServiceShape["setReach"] = (next, check) =>
        Semaphore.withPermit(
          lock,
          Effect.gen(function* () {
            if (config.fixedReach !== undefined && next !== config.fixedReach) return yield* unavailable("reach-fixed");
            // Another path, or the check turned on: the live sockets were admitted under the old rule.
            const rebind = next !== reach || (check && !sameUserCheck);
            reach = next;
            sameUserCheck = check;
            if (!check) checkFailed = false;
            yield* withSql(settingsDb.set(REACH_KEY, next));
            yield* withSql(settingsDb.set(SAME_USER_KEY, check ? "on" : "off"));
            if (!rebind || running === null) return;
            log("rebinding remote access for its new reach");
            yield* restart;
          }).pipe(Effect.catchDefect(() => unavailable("listen-failed"))),
        ).pipe(Effect.ensuring(publish));

      /** The tailnet routes the running listener answers on: its IPv4 tailnet addresses, then the MagicDNS name. */
      const hostRoutes: RemoteServiceShape["hostRoutes"] = Effect.sync(() => {
        const listening = boundHost;
        if (running === null || listening === null || port === null || reach === "lan-only") return [];
        const v4 = tailscale.addresses().filter((a) => isIP(a) === 4);
        // `0.0.0.0` answers on every IPv4 tailnet address; a specific bind only on itself (never IPv6: not bound).
        const covered = listening === LAN_BIND_HOST ? v4 : v4.filter((a) => a === listening);
        if (covered.length === 0) return [];
        const listenPort = port;
        const names = tailnet?.dnsName == null ? [] : [tailnet.dnsName];
        return [...covered, ...names].map((address): HostRoute => ({ kind: "tailnet", address, port: listenPort }));
      });

      /**
       * The `address:port` routes a phone's QR code lists (iPhone spec §5.1): the LAN IPv4 addresses
       * the listener answers on (a specific bind: itself), then the tailnet routes.
       */
      const listenerRoutes = (): { readonly lan: readonly string[]; readonly tailnet: readonly string[] } => {
        const listening = boundHost;
        if (running === null || listening === null || port === null) return { lan: [], tailnet: [] };
        const tailnetV4 = new Set(tailscale.addresses());
        const lan =
          reach === "tailscale-only"
            ? []
            : listening === LAN_BIND_HOST
              ? Object.values(networkInterfaces())
                  .flatMap((list) => list ?? [])
                  .filter((i) => i.family === "IPv4" && !i.internal && !tailnetV4.has(i.address))
                  .map((i) => i.address)
              : [listening];
        const tail = Effect.runSync(hostRoutes).map((r) => r.address);
        const at = (address: string) => `${address}:${port}`;
        return { lan: lan.map(at), tailnet: tail.map(at) };
      };
      const phoneRoutes = (): readonly string[] => {
        const { lan, tailnet } = listenerRoutes();
        return [...new Set([...lan, ...tailnet])];
      };

      const dismissNotice = Effect.gen(function* () {
        notice = null;
        yield* withSql(settingsDb.set(NOTICE_KEY, ""));
        yield* publish;
      });

      const openPairing = (phone?: boolean) =>
        Effect.gen(function* () {
          if (!(yield* auth.signedIn)) return yield* new NotSignedIn();
          if (running === null) return yield* new RemoteOff();
          yield* pairing.open(phone);
        });

      const revokeDevice: RemoteServiceShape["revokeDevice"] = (deviceId) =>
        Effect.gen(function* () {
          // The database first: from here on every new request with the key is refused.
          const accountId = yield* withSql(revokeDeviceRow(deviceId, ENDED_REVOKED));
          if (accountId === undefined) return yield* new NotFound({ what: "device", id: deviceId });
          yield* withSql(appendAudit("revoke", accountId, deviceId));
          if (config.registry !== undefined) yield* config.registry.revokeDevice(deviceId);
          control?.closeDevice(deviceId, REMOTE_CLOSE.revoked);
          yield* dropPresence([deviceId]);
          yield* publish;
          yield* tick;
        });

      const revokeAccount: RemoteServiceShape["revokeAccount"] = (accountId) =>
        Effect.gen(function* () {
          const devices = yield* withSql(revokeAccountRow(accountId));
          if (devices === undefined) return yield* new NotFound({ what: "account", id: accountId });
          yield* withSql(appendAudit("revoke", accountId, null, { devices: devices.length }));
          if (config.registry !== undefined) yield* config.registry.revokeAccount(accountId);
          for (const deviceId of devices) control?.closeDevice(deviceId, REMOTE_CLOSE.revoked);
          yield* dropPresence(devices);
          yield* publish;
          yield* tick;
        });

      const endAccountSessions: RemoteServiceShape["endAccountSessions"] = (accountId) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const devices = (yield* sql<{ id: string }>`SELECT id FROM paired_devices WHERE account_id = ${accountId} AND revoked_at IS NULL`).map((d) => d.id);
          if (config.registry !== undefined) yield* config.registry.revokeAccount(accountId);
          for (const deviceId of devices) control?.closeDevice(deviceId, SESSION_RESTART);
          yield* dropPresence(devices);
        }).pipe((effect) => withSql(effect), Effect.orDie);

      /**
       * The owner's "Reset identity" (Task 10, through Task 4/8's reset path): the host id stays, the
       * key is replaced and every pairing ends. Every remote socket hears `identityReset` first; a host
       * that was on comes back on, on the same port, with the new key.
       */
      const resetIdentityNow: RemoteServiceShape["resetIdentity"] = Semaphore.withPermit(
        lock,
        Effect.gen(function* () {
          const sealer = config.sealer;
          if (sealer === undefined) return yield* unavailable("no-keychain");
          const wasOn = running !== null;
          // The database first (new key, every pairing ended): no old key is accepted from here on.
          identity = yield* resetNow(sealer).pipe(Effect.catchDefect(() => unavailable("no-keychain")));
          yield* withSql(appendAudit("reset", null, null));
          control?.closeAll(REMOTE_CLOSE.identityReset);
          yield* dropPresence(present.keys());
          if (wasOn) yield* stop;
          yield* tick;
          if (wasOn) yield* start;
        }),
      ).pipe(Effect.ensuring(publish));

      const watchAccounts: RemoteServiceShape["watchAccounts"] = Stream.merge(
        Stream.merge(SubscriptionRef.changes(stateRef).pipe(Stream.map(() => undefined)), Stream.fromPubSub(ticks)),
        (config.registry?.allChanges ?? Stream.empty).pipe(Stream.map(() => undefined)),
      ).pipe(
        Stream.mapEffect(() =>
          withSql(readAccounts).pipe(
            Effect.map(({ accounts, devices, grants }) =>
              accounts.map(
                (a): RemoteAccountView => ({
                  ...a,
                  grants: a.kind === "owner" ? [] : grants.filter((g) => g.accountId === a.accountId).map((g) => g.projectId),
                  devices: devices
                    .filter((d) => d.accountId === a.accountId)
                    .map((d) => {
                      const p = present.get(d.deviceId);
                      const online = p?.info !== undefined;
                      return {
                        deviceId: d.deviceId,
                        name: d.name,
                        pairedAt: d.pairedAt,
                        lastSeenAt: d.lastSeenAt,
                        kind: d.kind === "phone" ? ("phone" as const) : ("mac" as const),
                        notifies: d.notifies === 1,
                        address: online ? p!.address : null,
                        online,
                        via: online ? p!.via : null,
                      };
                    }),
                }),
              ),
            ),
          ),
        ),
        Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      );

      return {
        revokeDevice,
        revokeAccount,
        endAccountSessions,
        resetIdentity: resetIdentityNow,
        watchAccounts,
        listAudit: (limit) => withSql(listAudit(limit)),
        setOn,
        setReach,
        hostRoutes,
        guestReach: Effect.sync(() => guestReach({ direct: config.direct !== undefined, sameUserCheck, ...listenerRoutes() })),
        hostName: Effect.sync(() => hostName),
        dismissNotice,
        watch: SubscriptionRef.changes(stateRef),
        openPairing,
        closePairing: pairing.close,
        decidePairing: pairing.decide,
      };
    }),
  );
