import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";
import {
  type DiscoveredHost,
  type LocalNetworkState,
  NotSignedIn,
  PAIR_ID_MAX,
  PAIR_MESSAGE_MAX_BYTES,
  PAIR_NAME_MAX,
  PAIR_NONCE_BITS,
  PAIR_PATH,
  PAIR_PROTOCOL_VERSION,
  PAIR_STEP_TIMEOUT_MS,
  PAIRED_AS,
  PAIRING_WINDOW_MS,
  type PairedAs,
  type PairedHost,
  type PairingPhase,
  RemoteUnavailable,
} from "@aftermath/contracts";
import { Context, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect";
import { SqlClient } from "effect/sql";
import WebSocket from "ws";
import { routeKindOf } from "./tailscale.js";
import { AuthService } from "../auth/auth-service.js";
import type { Sealer } from "../auth/sealed.js";
import { readHost } from "../db/remote.js";
import { discoverHosts } from "./discovery.js";
import { watchLocalNetwork } from "./local-network.js";
import { BAD_REPLY, NO_REPLY, type OpenFailure, phaseOfException, phaseOfOpenFailure, phaseOfRefusal } from "./pairing-errors.js";
import { UNPAIR_PENDING_KEY } from "./link-manager.js";
import { commit, idTokenNonce, sas } from "./sas.js";

/*
 * The client's side of pairing (remote-access spec, "Pairing protocol"; the host's side and the
 * messages are in `pairing-host.ts`). This Mac's own window drives it (every RPC here is local-only):
 * it lists the hosts discovery sees, pairs with one by address, and keeps what an approval hands
 * back (`paired_hosts`: the host's pinned key and the device key made for it, sealed with the
 * Keychain data key). The device key is made per pairing and never leaves this server; the
 * renderer sees only the phases. The account step is a fresh, nonce-bound Worker ID token from a
 * short browser round (`AuthService.freshIdToken`), sent when the signed-in account has its
 * Aftermath account connected.
 *
 * A pin is stored only after this Mac's user said "Codes match" **and** the host answered `paired`
 * (the host owner's Approve). A host that answers `paired` before the user confirmed broke the
 * protocol (a real host cannot approve before the client's confirmation): it is refused and never
 * pinned, so a rogue host advertising under a known Mac's name gets nothing without the user.
 */

const B64URL = "base64url";
const NONCE_BYTES = PAIR_NONCE_BITS / 8;
const ED25519_KEY_BYTES = 32;
const B64URL_TEXT = /^[A-Za-z0-9_-]+$/;
/** "Codes match" and "Codes don't match" on the wire. */
const CONFIRM_MATCH = "match";
const REJECT_MISMATCH = "mismatch";
/** A pairing's handle for `ConfirmCode` / `RejectCode`: random, local to this server. */
const PAIRING_ID_BYTES = 16;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PKCS8_DER = { format: "der", type: "pkcs8" } as const;
const OPEN_TIMEOUT_MS = 10_000;
const COMPUTER_NAME_TIMEOUT_MS = 2_000;
const LOCAL_SUFFIX = /\.local\.?$/;

export interface PairingClientConfig {
  /** The data key's sealer; undefined (standalone server): pairing is unavailable. */
  readonly sealer: Sealer | undefined;
  /** The service type discovery browses. */
  readonly bonjourType: string;
  /** E2E (`AFTERMATH_TEST_REMOTE_BIND`): the address every test host binds. */
  readonly testBind: string | undefined;
  readonly appVersion: string;
  /** E2E (`AFTERMATH_TEST_DEVICE_NAME`): the name this Mac gives itself instead of its Computer Name. */
  readonly testDeviceName?: string | undefined;
}

export interface PairingClientShape {
  readonly discovered: Stream.Stream<readonly DiscoveredHost[]>;
  /** Whether macOS lets this app reach the LAN Macs discovery sees (`local-network.ts`). */
  readonly localNetwork: Stream.Stream<LocalNetworkState>;
  readonly start: (address: string, port: number) => Stream.Stream<PairingPhase, NotSignedIn | RemoteUnavailable>;
  /** "Codes don't match" / "Codes match" for the pairing `pairingId` (its `code` phase names it). */
  readonly rejectCode: (pairingId: string) => Effect.Effect<void>;
  readonly confirmCode: (pairingId: string) => Effect.Effect<void>;
  readonly list: Effect.Effect<readonly PairedHost[]>;
  readonly forget: (hostId: string) => Effect.Effect<void>;
}

export class PairingClient extends Context.Service<PairingClient, PairingClientShape>()("aftermath/PairingClient") {}

const isB64url = (value: unknown, bytes: number): value is string => {
  if (typeof value !== "string" || !B64URL_TEXT.test(value)) return false;
  const decoded = Buffer.from(value, B64URL);
  return decoded.length === bytes && decoded.toString(B64URL) === value;
};
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
/** The host's `refused` answer as a phase; none (the socket ended mid-protocol): the host dropped the request. */
const refusalOf = (value: unknown): PairingPhase => (value === undefined ? { phase: "refused", reason: "closed" } : phaseOfRefusal(value));

/**
 * Whether `address` names this Mac: one of its interfaces' addresses (its LAN and Tailscale ones
 * included), loopback, or its own host name. Compared with the port this Mac listens on before
 * dialing, so a typed own address says "this Mac itself" even while its pairing window is closed.
 */
export const isOwnAddress = (address: string, interfaces = networkInterfaces(), name = hostname()): boolean => {
  const a = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (a === "localhost" || a === "::1" || /^127\./.test(a)) return true;
  const own = name.toLowerCase().replace(LOCAL_SUFFIX, "");
  if (a === own || a.replace(LOCAL_SUFFIX, "") === own) return true;
  return Object.values(interfaces).some((list) => (list ?? []).some((i) => i.address.toLowerCase() === a));
};

/** The Mac's name as Sharing shows it: what the host's prompt names this device. */
const deviceName = (): Promise<string> =>
  new Promise((resolve) => {
    execFile("/usr/sbin/scutil", ["--get", "ComputerName"], { timeout: COMPUTER_NAME_TIMEOUT_MS }, (error, stdout) => {
      const name = stdout.trim();
      resolve((error === null && name !== "" ? name : hostname().replace(LOCAL_SUFFIX, "")).slice(0, PAIR_NAME_MAX));
    });
  });

/** A JSON message channel over one WebSocket: `next` resolves with the next message, or undefined once closed. */
interface Conn {
  readonly next: () => Promise<Record<string, unknown> | undefined>;
  readonly send: (message: unknown) => void;
  readonly close: () => void;
}

const openConn = (address: string, port: number): Promise<Conn | OpenFailure> =>
  new Promise((resolve) => {
    const host = address.includes(":") ? `[${address}]` : address;
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://${host}:${port}${PAIR_PATH}`, { handshakeTimeout: OPEN_TIMEOUT_MS, maxPayload: PAIR_MESSAGE_MAX_BYTES });
    } catch (error) {
      // An address `ws` cannot make a URL of.
      return resolve({ kind: "error", error });
    }
    const inbox: (Record<string, unknown> | undefined)[] = [];
    const waiters: ((m: Record<string, unknown> | undefined) => void)[] = [];
    let closed = false;
    const push = (m: Record<string, unknown> | undefined) => {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(m);
      else inbox.push(m);
    };
    ws.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        parsed = undefined;
      }
      push(record(parsed) ?? {});
    });
    ws.on("close", () => {
      closed = true;
      for (const waiter of waiters.splice(0)) waiter(undefined);
    });
    ws.on("error", () => undefined);
    ws.once("unexpected-response", (_request, response) => {
      resolve({ kind: "http", status: response.statusCode ?? 0 });
      ws.terminate();
    });
    ws.once("error", (error) => resolve({ kind: "error", error }));
    ws.once("open", () =>
      resolve({
        next: () => {
          if (inbox.length > 0) return Promise.resolve(inbox.shift());
          if (closed) return Promise.resolve(undefined);
          return new Promise((r) => waiters.push(r));
        },
        send: (message) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
        },
        close: () => ws.close(),
      }),
    );
  });

const withTimeout = <A>(promise: Promise<A>, ms: number, fallback: A): Promise<A> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });

export const pairingClientLayer = (config: PairingClientConfig) =>
  Layer.effect(
    PairingClient,
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const sql = yield* SqlClient.SqlClient;
      const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, sql);
      /** The pairing in progress says "Codes don't match" / "Codes match" through these. */
      // Review M9: each pairing's handles under its own id, so one pairing never answers for another.
      const handles = new Map<string, { readonly reject: () => void; readonly confirm: () => void }>();

      const pairedHostIds = run(
        Effect.gen(function* () {
          const s = yield* SqlClient.SqlClient;
          const rows = yield* s<{ hostId: string }>`SELECT host_id AS hostId FROM paired_hosts`;
          return new Set(rows.map((r) => r.hostId)) as ReadonlySet<string>;
        }),
      ).pipe(Effect.orDie);

      /** This Mac's own host id (undefined before its first On): never listed, never paired with. */
      const ownHostId = run(readHost).pipe(Effect.map((row) => row?.hostId));
      /** The port this Mac's own host listens on (undefined before its first On). */
      const ownPort = run(readHost).pipe(Effect.map((row) => row?.port));

      const pinnedHostOf = (hostId: string) =>
        run(
          Effect.gen(function* () {
            const s = yield* SqlClient.SqlClient;
            const rows = yield* s<{ hostPub: string; name: string }>`SELECT host_pub AS hostPub, name FROM paired_hosts WHERE host_id = ${hostId}`;
            return rows[0];
          }),
        ).pipe(Effect.orDie);

      /**
       * Stores the pairing; false when the host id is pinned to another key (never overwritten). The
       * address it was reached at is the first route, with its kind (a pairing over Tailscale: `tailnet`).
       */
      const store = (row: { hostId: string; name: string; hostPub: string; deviceId: string; sealedKey: string; address: string; port: number; pairedAs: PairedAs }) =>
        run(
          Effect.gen(function* () {
            const s = yield* SqlClient.SqlClient;
            yield* s`INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, last_addresses, paired_as, paired_at)
              VALUES (${row.hostId}, ${row.name}, ${row.hostPub}, ${row.deviceId}, ${row.sealedKey}, ${JSON.stringify([{ address: row.address, port: row.port, kind: routeKindOf(row.address) }])}, ${row.pairedAs}, ${new Date().toISOString()})
              ON CONFLICT(host_id) DO UPDATE SET name = excluded.name, device_id = excluded.device_id,
                device_key_sealed = excluded.device_key_sealed, last_addresses = excluded.last_addresses, paired_as = excluded.paired_as,
                paired_at = excluded.paired_at, host_noise_pub = NULL
              WHERE paired_hosts.host_pub = excluded.host_pub`;
            const rows = yield* s<{ hostPub: string; deviceId: string }>`SELECT host_pub AS hostPub, device_id AS deviceId FROM paired_hosts WHERE host_id = ${row.hostId}`;
            return rows[0]?.hostPub === row.hostPub && rows[0]?.deviceId === row.deviceId;
          }),
        ).pipe(Effect.orDie);

      /** One pairing, step by step; `emit` reports each phase, the last being `paired` or `refused`. */
      const pair = async (address: string, port: number, sealer: Sealer, emit: (p: PairingPhase) => void, aborted: Promise<void>): Promise<void> => {
        const account = await Effect.runPromise(auth.account);
        if (account === undefined) return emit({ phase: "failed", reason: "not-signed-in" });
        // This Mac's own address and port: said before dialing (its own window may be closed, which
        // would read as the other Mac "not accepting pairings").
        if (port === (await Effect.runPromise(ownPort)) && isOwnAddress(address)) return emit({ phase: "failed", reason: "self" });
        emit({ phase: "connecting" });
        const opened = await Promise.race([openConn(address, port), aborted.then(() => undefined)]);
        // The dialog closed meanwhile: nobody is told.
        if (opened === undefined) return;
        if (!("next" in opened)) return emit(phaseOfOpenFailure(opened));
        const conn: Conn = opened;
        const link: Conn = conn;
        void aborted.then(() => conn.close());
        try {
          const { privateKey, publicKey } = generateKeyPairSync("ed25519");
          const devicePub = (publicKey.export({ format: "jwk" }) as { x: string }).x;
          const clientNonce = randomBytes(NONCE_BYTES).toString(B64URL);
          const verification = await Effect.runPromise(auth.accountVerification);
          const hasAccount = account.accountSub !== null && verification.discoveryUrl !== undefined;
          conn.send({
            v: PAIR_PROTOCOL_VERSION,
            deviceName: config.testDeviceName ?? (await deviceName()),
            appVersion: config.appVersion,
            account: { name: account.name.slice(0, PAIR_NAME_MAX), email: account.email, clientAccountId: account.userId },
            devicePub,
            commit: commit(clientNonce),
          });
          const host = await withTimeout(conn.next(), PAIR_STEP_TIMEOUT_MS, undefined);
          if (host === undefined) return emit(NO_REPLY);
          if (host.refused !== undefined) return emit(phaseOfRefusal(host.refused));
          const { hostId, hostPub, hostNonce, hostName } = host;
          if (!text(hostId, PAIR_ID_MAX) || !isB64url(hostPub, ED25519_KEY_BYTES) || !isB64url(hostNonce, NONCE_BYTES) || !text(hostName, PAIR_NAME_MAX * 2)) {
            return emit(BAD_REPLY);
          }
          // This Mac's own host answered (its own address typed, or its own advert picked).
          if (hostId === (await Effect.runPromise(ownHostId))) return emit({ phase: "failed", reason: "self" });
          // Review I3: a host id this Mac already pinned must answer with the pinned key. Another key
          // is refused before anything else is sent; the pin is never replaced (Forget it first).
          const pinned = await Effect.runPromise(pinnedHostOf(hostId));
          if (pinned !== undefined && pinned.hostPub !== hostPub) return emit({ phase: "refused", reason: "identity-changed", hostName: pinned.name });

          // Step 3: a fresh ID token bound to this device key and this host nonce.
          if (hasAccount) {
            const round = await Effect.runPromiseExit(auth.freshIdToken(idTokenNonce(devicePub, hostNonce)));
            if (Exit.isSuccess(round)) {
              emit({ phase: "browser", url: round.value.url });
              const fiber = Effect.runFork(round.value.token);
              void aborted.then(() => Effect.runFork(Fiber.interrupt(fiber)));
              // The host may end the request meanwhile (its window closed): that wins.
              const early = conn.next();
              const token = await Promise.race([
                Effect.runPromise(Fiber.await(fiber)).then((exit) => ({ kind: "token" as const, value: Exit.isSuccess(exit) ? exit.value : undefined })),
                early.then((m) => ({ kind: "host" as const, value: m })),
              ]);
              if (token.kind === "host") {
                Effect.runFork(Fiber.interrupt(fiber));
                return emit(refusalOf(token.value?.refused));
              }
              // Without a token (the round was cancelled) the pairing goes on, "not verified".
              if (token.value !== undefined) conn.send({ accountIdToken: token.value });
              conn.send({ clientNonce });
              return await afterCode(early);
            }
          }
          conn.send({ clientNonce });
          return await afterCode(conn.next());

          /**
           * Step 4 sent: show the code. The user says "Codes match" (the host is told, and the host
           * owner's Approve is awaited) or "Codes don't match". A `paired` before the user's
           * confirmation is refused and never pinned.
           */
          async function afterCode(answer: Promise<Record<string, unknown> | undefined>): Promise<void> {
            const code = sas(hostPub as string, devicePub, hostNonce as string, clientNonce);
            const pairingId = randomBytes(PAIRING_ID_BYTES).toString(B64URL);
            let reject = () => {};
            let confirm = () => {};
            const rejected = new Promise<"reject">((resolve) => {
              reject = () => resolve("reject");
            });
            const confirmed = new Promise<"confirm">((resolve) => {
              confirm = () => resolve("confirm");
            });
            handles.set(pairingId, { reject, confirm });
            emit({ phase: "code", pairingId, code, hostName: hostName as string });
            try {
              const first = await Promise.race([answer, rejected, confirmed]);
              if (first === "reject") return mismatch();
              if (first !== "confirm") {
                // The host answered before the user confirmed: a refusal is passed on; a `paired`
                // is a host that skipped the user's confirmation, refused and never pinned.
                if (first !== undefined && first.paired !== true) return emit(refusalOf(first.refused));
                return emit({ phase: "refused", reason: "closed" });
              }
              link.send({ confirm: CONFIRM_MATCH });
              emit({ phase: "confirmed", pairingId, code, hostName: hostName as string });
              // Review M8: a real host answers within its window; a host that never does is let go.
              let timer: ReturnType<typeof setTimeout> | undefined;
              const late = new Promise<"timeout">((resolve) => {
                timer = setTimeout(() => resolve("timeout"), PAIRING_WINDOW_MS);
              });
              const outcome = await Promise.race([answer, rejected, late]).finally(() => clearTimeout(timer));
              if (outcome === "timeout") return emit({ phase: "refused", reason: "timeout" });
              if (outcome === "reject") return mismatch();
              if (outcome === undefined) return emit({ phase: "refused", reason: "closed" });
              if (outcome.paired !== true) return emit(refusalOf(outcome.refused));
              const deviceId = outcome.deviceId;
              const pairedAs = (PAIRED_AS as readonly unknown[]).includes(outcome.pairedAs) ? (outcome.pairedAs as PairedAs) : undefined;
              if (typeof deviceId !== "string" || !DEVICE_ID.test(deviceId) || pairedAs === undefined) return emit(BAD_REPLY);
              const der = privateKey.export(PKCS8_DER);
              const sealedKey = sealer.seal(der);
              der.fill(0);
              const kept = await Effect.runPromise(
                store({ hostId: hostId as string, name: hostName as string, hostPub: hostPub as string, deviceId, sealedKey, address, port, pairedAs }),
              );
              if (!kept) return emit({ phase: "refused", reason: "identity-changed", hostName: hostName as string });
              emit({ phase: "paired", hostId: hostId as string });
            } finally {
              handles.delete(pairingId);
            }
          }

          function mismatch(): void {
            link.send({ reject: REJECT_MISMATCH });
            emit({ phase: "refused", reason: "mismatch" });
          }
        } finally {
          conn.close();
        }
      };

      const start: PairingClientShape["start"] = (address, port) =>
        Stream.fromEffect(
          Effect.gen(function* () {
            if ((yield* auth.account) === undefined) return yield* new NotSignedIn();
            if (config.sealer === undefined) return yield* new RemoteUnavailable({ reason: "no-keychain" });
            return config.sealer;
          }),
        ).pipe(
          Stream.flatMap((sealer) =>
            Stream.callback<PairingPhase>((queue) =>
              Effect.gen(function* () {
                let abort = () => {};
                const aborted = new Promise<void>((resolve) => {
                  abort = resolve;
                });
                // The renderer let go (the dialog closed): the socket and the browser round end.
                yield* Effect.addFinalizer(() => Effect.sync(() => abort()));
                void pair(address, port, sealer, (p) => Queue.offerUnsafe(queue, p), aborted)
                  .catch((error: unknown) => Queue.offerUnsafe(queue, phaseOfException(error)))
                  .finally(() => Queue.endUnsafe(queue));
              }),
            ),
          ),
        );

      const discovered = discoverHosts({ type: config.bonjourType, testBind: config.testBind, pairedHostIds, ownHostId });
      return {
        discovered,
        localNetwork: watchLocalNetwork(discovered),
        start,
        rejectCode: (pairingId) => Effect.sync(() => handles.get(pairingId)?.reject()),
        confirmCode: (pairingId) => Effect.sync(() => handles.get(pairingId)?.confirm()),
        list: run(
          Effect.gen(function* () {
            const s = yield* SqlClient.SqlClient;
            // Remote final wave I1: a host of a sign-out whose unpairing has not finished is not listed
            // (it is not this account's any more, and no link to it is made).
            const rows = yield* s<{ hostId: string; name: string; pairedAs: PairedAs }>`
              SELECT host_id AS hostId, name, paired_as AS pairedAs FROM paired_hosts
              WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = ${UNPAIR_PENDING_KEY} AND value <> '' AND paired_hosts.paired_at <= settings.value)
              ORDER BY paired_at, host_id`;
            return rows.map((r) => ({ hostId: r.hostId, name: r.name, pairedAs: r.pairedAs }));
          }),
        ).pipe(Effect.orDie),
        forget: (hostId) =>
          run(
            Effect.gen(function* () {
              const s = yield* SqlClient.SqlClient;
              yield* s`DELETE FROM paired_hosts WHERE host_id = ${hostId}`;
            }),
          ).pipe(Effect.orDie),
      } satisfies PairingClientShape;
    }),
  );
