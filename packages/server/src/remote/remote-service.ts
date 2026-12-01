import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { BONJOUR_TXT_VERSION, NotSignedIn, RemoteUnavailable, type RemoteHostState, type RemoteProblem } from "@aftermath/contracts";
import { Cause, Context, Effect, Exit, Layer, Option, Scope, Semaphore, Stream, SubscriptionRef } from "effect";
import { SqlClient } from "effect/sql";
import { AuthService } from "../auth/auth-service.js";
import type { Sealer } from "../auth/sealed.js";
import { findLiveDevice, readHost, setHostEnabled, setHostPort } from "../db/remote.js";
import { ADDRESS_IN_USE, LanTcpAcceptor, type ListenFailed } from "./acceptor.js";
import { advertise } from "./bonjour.js";
import { openRemotePids } from "./dns-sd.js";
import { ensureIdentity, type HostIdentity, loadIdentity, resetIdentity } from "./identity.js";
import { serveLan } from "./lan-listener.js";
import { makeNonceCache } from "./nonce-cache.js";
import { makeVerifier } from "./signing.js";

/*
 * Remote access on the host (remote-access spec, "Host identity and the LAN listener"). Off by
 * default. On needs this Mac's owner signed in; it makes the identity the first time (sealed with
 * the Keychain data key), binds the LAN listener on the persisted port and advertises it. A sign-out
 * turns it off: listener, connections and advert gone within `REMOTE_REVOKE_REACH_MS`. The choice
 * persists, so a relaunch while signed in comes back on, on the same port. One change at a time.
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
}

export interface RemoteServiceShape {
  readonly setOn: (on: boolean) => Effect.Effect<void, NotSignedIn | RemoteUnavailable>;
  /** Emits at once, then on every change. */
  readonly watch: Stream.Stream<RemoteHostState>;
}

export class RemoteService extends Context.Service<RemoteService, RemoteServiceShape>()("aftermath/RemoteService") {}

const COMPUTER_NAME_TIMEOUT_MS = 2_000;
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

      const stored = yield* withSql(readHost);
      if (stored !== undefined) port = stored.port;
      if (stored !== undefined && config.sealer !== undefined) {
        const sealer = config.sealer;
        identity = yield* withSql(loadIdentity(sealer)).pipe(
          Effect.catchDefect(() =>
            Effect.sync(() => {
              identityUnopenable = true;
              log("the host key does not open with this data key; the next On makes a new identity");
              return undefined;
            }),
          ),
        );
      }

      const snapshot = (): RemoteHostState => ({
        on: running !== null,
        hostId: identity?.hostId ?? null,
        hostPub: identity?.publicKeyRaw ?? null,
        port: identity === undefined ? null : port,
        hostName,
        pairing: null,
        connected: [],
        problem,
      });
      const stateRef = yield* SubscriptionRef.make<RemoteHostState>(snapshot());
      const publish = Effect.suspend(() => SubscriptionRef.set(stateRef, snapshot()));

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

      /** The identity to serve with: the stored one, a first one, or a new one when the key will not open. */
      const identityFor = (sealer: Sealer) =>
        Effect.gen(function* () {
          if (identity !== undefined) return identity;
          if (identityUnopenable) {
            const fresh = yield* withSql(resetIdentity(sealer, port ?? 0));
            identityUnopenable = false;
            problem = "identity-reset";
            log("a new remote identity was made; every pairing ended");
            return fresh;
          }
          return yield* withSql(ensureIdentity(sealer));
        }).pipe(Effect.catchDefect(() => unavailable("no-keychain")));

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
          const verifier = makeVerifier({
            hostId: id.hostId,
            findDevice: (deviceId) => withSql(findLiveDevice(deviceId)),
            nonces,
            now: Date.now,
            notBefore: bootedAt,
          });
          yield* serveLan({ acceptor, host: config.bindHost, identity: id, verifier, pairingOpen: () => false }).pipe(Scope.provide(scope));
          return yield* advertise({ type: config.bonjourType, name: hostName, port: acceptor.port, txt: { v: BONJOUR_TXT_VERSION, id: id.hostId } }).pipe(
            Scope.provide(scope),
          );
        }).pipe(Effect.exit);
        if (Exit.isFailure(opened)) {
          yield* Scope.close(scope, Exit.void);
          const advertFailed = Cause.findErrorOption(opened.cause).pipe(Option.exists((e) => (e as { _tag?: string })._tag === "AdvertFailed"));
          log(advertFailed ? "remote access stays off: the advert failed" : "the remote listener could not start");
          if (advertFailed) problem = "advert-failed";
          return yield* unavailable(advertFailed ? "advert-failed" : "listen-failed");
        }
        running = scope;
        if (problem === "advert-failed") problem = null;
        log(`remote access on, port ${port}`);
        // The advert's `dns-sd` ending while on (the daemon restarted, say): not discoverable, so off.
        void opened.value.lost.then(() =>
          Effect.runFork(
            Semaphore.withPermit(
              lock,
              Effect.suspend(() => {
                if (running !== scope) return Effect.void;
                log("the advert stopped; remote access is off");
                problem = "advert-failed";
                return stop.pipe(Effect.andThen(withSql(setHostEnabled(false))));
              }),
            ).pipe(Effect.ensuring(publish)),
          ),
        );
      });

      const stop = Effect.suspend(() => {
        const scope = running;
        if (scope === null) return Effect.void;
        running = null;
        return Scope.close(scope, Exit.void).pipe(Effect.tap(() => Effect.sync(() => log("remote access off"))));
      });

      const setOn: RemoteServiceShape["setOn"] = (on) =>
        Semaphore.withPermit(
          lock,
          Effect.gen(function* () {
            if (on) {
              if (!(yield* auth.signedIn)) return yield* new NotSignedIn();
              if (running === null) yield* start;
              yield* withSql(setHostEnabled(true));
            } else {
              yield* stop;
              if (problem === "advert-failed") problem = null;
              if (identity !== undefined) yield* withSql(setHostEnabled(false));
            }
          }).pipe(Effect.ensuring(publish)),
        );

      // Sign-out ends remote access (spec): off, and it stays off until the owner turns it on again.
      yield* Stream.runForEach(auth.onSignOut, () => setOn(false).pipe(Effect.ignore)).pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Semaphore.withPermit(lock, stop));

      // A relaunch while signed in, with remote access left on: back on, on the same port.
      if (stored?.enabled === true && (yield* auth.signedIn)) {
        yield* setOn(true).pipe(Effect.catch(() => Effect.sync(() => log("remote access could not resume"))));
      }

      return { setOn, watch: SubscriptionRef.changes(stateRef) };
    }),
  );
