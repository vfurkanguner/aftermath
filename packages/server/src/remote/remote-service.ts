import { execFile } from "node:child_process";
import { hostname } from "node:os";
import {
  ADVERT_RETRY_DELAYS_MS,
  BONJOUR_TXT_VERSION,
  type NotFound,
  type PairingNotConfirmed,
  NotSignedIn,
  PAIRING_WINDOW_MS,
  RemoteOff,
  RemoteUnavailable,
  type RemoteHostState,
  type RemoteNotice,
  type RemoteProblem,
} from "@aftermath/contracts";
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Scope, Semaphore, Stream, SubscriptionRef } from "effect";
import { SqlClient } from "effect/sql";
import { AuthService } from "../auth/auth-service.js";
import type { Sealer } from "../auth/sealed.js";
import { findEndedDevice, findLiveDevice, readHost, setHostEnabled, setHostPort } from "../db/remote.js";
import * as settingsDb from "../db/settings.js";
import { ADDRESS_IN_USE, LanTcpAcceptor, type ListenFailed } from "./acceptor.js";
import { type Advert, advertise } from "./bonjour.js";
import { openRemotePids, setDnsSdBinary } from "./dns-sd.js";
import { ensureIdentity, type HostIdentity, loadIdentity, resetIdentity } from "./identity.js";
import { type LanCapRoutes, type LanRpcRoute, serveLan } from "./lan-listener.js";
import { makeNonceCache } from "./nonce-cache.js";
import { makePairingHost, type PairingHost } from "./pairing-host.js";
import { makeVerifier } from "./signing.js";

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
 */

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
}

export interface RemoteServiceShape {
  readonly setOn: (on: boolean) => Effect.Effect<void, NotSignedIn | RemoteUnavailable>;
  /** The owner saw the notice (`identity-reset`): it goes. */
  readonly dismissNotice: Effect.Effect<void>;
  /** Emits at once, then on every change. */
  readonly watch: Stream.Stream<RemoteHostState>;
  /** The owner opens the pairing window (remote access must be on, the owner signed in). */
  readonly openPairing: Effect.Effect<void, NotSignedIn | RemoteOff>;
  readonly closePairing: Effect.Effect<void>;
  /** The owner's answer to the pending pairing request. */
  readonly decidePairing: (
    requestId: string,
    decision: "approve" | "deny",
    grants: readonly string[],
    sameAs: string | undefined,
  ) => Effect.Effect<void, NotFound | PairingNotConfirmed>;
}

export class RemoteService extends Context.Service<RemoteService, RemoteServiceShape>()("aftermath/RemoteService") {}

const COMPUTER_NAME_TIMEOUT_MS = 2_000;
/** The settings row that keeps the owner's notice (`identity-reset`) until dismissed. */
const NOTICE_KEY = "remote.notice";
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
      // A request signed before this server started is refused (no replay across a restart).
      const bootedAt = Date.now();

      let hostName = hostname().replace(LOCAL_SUFFIX, "");
      let identity: HostIdentity | undefined;
      /** A stored identity whose key no longer opens: the next On makes a new one. */
      let identityUnopenable = false;
      let port: number | null = null;
      let running: Scope.Closeable | null = null;
      let problem: RemoteProblem | null = null;
      const storedNotice = yield* withSql(settingsDb.get(NOTICE_KEY));
      let notice: RemoteNotice | null = Option.getOrUndefined(storedNotice) === "identity-reset" ? "identity-reset" : null;
      /** The On in progress, so a sign-out can cancel it instead of waiting behind it. */
      let starting: Fiber.Fiber<void, NotSignedIn | RemoteUnavailable> | null = null;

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
        pairing: pairingHost?.state() ?? null,
        connected: [],
        problem,
        notice,
      });
      const stateRef = yield* SubscriptionRef.make<RemoteHostState>(snapshot());
      const publish = Effect.suspend(() => SubscriptionRef.set(stateRef, snapshot()));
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
      });
      pairingHost = pairing;

      // The advert carries the Computer Name: an On waits for it (≤ the `scutil` timeout).
      const nameReady = computerName().then((name) => {
        if (name === undefined || name === hostName) return;
        hostName = name;
        Effect.runFork(publish);
      });

      const unavailable = (reason: RemoteUnavailable["reason"]) => Effect.fail(new RemoteUnavailable({ reason }));

      /** Binds the persisted port; another process holding it → a new free port (persisted by the caller). */
      const bind = (scope: Scope.Closeable, wanted: number) =>
        LanTcpAcceptor({ host: config.bindHost, port: wanted, tap: config.lanTap }).pipe(
          Effect.catchTag("ListenFailed", (error: ListenFailed) =>
            error.code === ADDRESS_IN_USE && wanted !== 0
              ? Effect.sync(() => log("the remote port is taken; binding a new one")).pipe(
                  Effect.andThen(LanTcpAcceptor({ host: config.bindHost, port: 0, tap: config.lanTap })),
                )
              : Effect.fail(error),
          ),
          Scope.provide(scope),
        );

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
          return yield* withSql(ensureIdentity(sealer)).pipe(Effect.catchTag("KeyUnopenable", () => resetNow(sealer)));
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

      const start = Effect.gen(function* () {
        const sealer = config.sealer;
        if (sealer === undefined) return yield* unavailable("no-keychain");
        const id = yield* identityFor(sealer);
        identity = id;
        yield* Effect.promise(() => nameReady);
        // Finalizers in parallel: a sign-out closes the listener without waiting on the advert's guard.
        const scope = yield* Scope.make("parallel");
        const opened = yield* Effect.gen(function* () {
          const acceptor = yield* bind(scope, port ?? 0);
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
          yield* serveLan({ rpc: config.rpc, capRoutes: config.capRoutes, pair: pairing.route, acceptor, host: config.bindHost, identity: id, verifier, pairingOpen: pairing.isOpen }).pipe(
            Scope.provide(scope),
          );
          const advert = yield* advertOf(id, acceptor.port).pipe(Scope.provide(scope));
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
        problem = null;
        log(`remote access on, port ${port}`);
        watchAdvert(scope, opened.value.advert, id, opened.value.listenPort);
      });

      /** Off: the state flips at once; the scope's finalizers (listener, advert guard) run after. */
      const stop = Effect.suspend(() => {
        const scope = running;
        if (scope === null) return Effect.void;
        running = null;
        if (problem !== null) problem = null;
        // Off (or a sign-out) closes the pairing window: `/pair` is gone with the listener.
        return pairing.close.pipe(
          Effect.andThen(publish),
          Effect.andThen(Scope.close(scope, Exit.void)),
          Effect.tap(() => Effect.sync(() => log("remote access off"))),
        );
      });

      const turnOn = Effect.gen(function* () {
        if (!(yield* auth.signedIn)) return yield* new NotSignedIn();
        if (running === null) yield* start;
        yield* withSql(setHostEnabled(true));
      });

      const setOn: RemoteServiceShape["setOn"] = (on) =>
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
                return yield* exit;
              })
            : Effect.gen(function* () {
                yield* stop;
                if (identity !== undefined) yield* withSql(setHostEnabled(false));
              }),
        ).pipe(Effect.ensuring(publish));

      // Sign-out ends remote access (spec): an On in progress is cancelled (never waited for), then
      // off, and it stays off until the owner turns it on again.
      yield* Stream.runForEach(auth.onSignOut, () =>
        Effect.suspend(() => (starting === null ? Effect.void : Fiber.interrupt(starting))).pipe(
          Effect.andThen(setOn(false)),
          Effect.ignore,
        ),
      ).pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Semaphore.withPermit(lock, stop));

      // A relaunch while signed in, with remote access left on: back on, on the same port.
      if (stored?.enabled === true && (yield* auth.signedIn)) {
        yield* setOn(true).pipe(Effect.catch(() => Effect.sync(() => log("remote access could not resume"))));
      }

      const dismissNotice = Effect.gen(function* () {
        notice = null;
        yield* withSql(settingsDb.set(NOTICE_KEY, ""));
        yield* publish;
      });

      const openPairing = Effect.gen(function* () {
        if (!(yield* auth.signedIn)) return yield* new NotSignedIn();
        if (running === null) return yield* new RemoteOff();
        yield* pairing.open;
      });

      return {
        setOn,
        dismissNotice,
        watch: SubscriptionRef.changes(stateRef),
        openPairing,
        closePairing: pairing.close,
        decidePairing: pairing.decide,
      };
    }),
  );
