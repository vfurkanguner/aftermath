import { Duplex } from "node:stream";
import { makeCoalescer, parseRelayMessage, RELAY_CLOSE, RELAY_MAX_MESSAGE, relayRoomUrl } from "@aftermath/relay";
import { REMOTE_DIAL_TIMEOUT_MS, RECONNECT_BACKOFF_MS } from "@aftermath/contracts";
import { Effect, Exit, Queue, Scope, Stream } from "effect";
import WebSocket from "ws";
import type { RemoteAcceptor } from "./acceptor.js";
import { DialError } from "./dialer.js";

/*
 * This Mac's side of the relay (AFT-546; protocol in `packages/relay`).
 *
 * - As a host: `RelayHostAcceptor` keeps one control socket open to this Mac's relay room (a host
 *   ticket per connect; reconnects with the link backoff; a WebSocket ping every
 *   `RELAY_KEEPALIVE_MS` keeps NATs open and does not wake a hibernating Durable Object). Each
 *   `open` it hears becomes a data socket, handed on as a duplex to the Noise responder exactly like
 *   the direct endpoint's sockets (`secureAcceptor` with `noiseOnly`): only the Noise handshake
 *   answers, and an unknown static gets in only with an account token, as there.
 * - As a device: `dialRelay` opens a client socket with a client ticket and resolves once the room
 *   says `ready`; the link then runs Noise IK over it with the host's pinned static, as on every route.
 *
 * Both sides write through a coalescer (`RELAY_COALESCE_MS`): the Noise stream frames itself, so
 * frames written close together go out as one WebSocket message (the relay bills per message).
 */

/** A one-minute relay ticket from the auth Worker, and the relay origin to use it on. */
export interface RelayTicket {
  readonly ticket: string;
  readonly url: string;
}
export type RelayTickets = (hostId: string, role: "host" | "client") => Promise<RelayTicket | undefined>;

export const RELAY_KEEPALIVE_MS = 25 * 1000;
/**
 * After the Worker refused a host ticket (no directory row yet, another account's Mac, no relay
 * bound, rate-limited), or a control socket that never opened, the Mac waits these in turn (then
 * the last, steadily): one ask every two minutes at most, not the link's 5 s redial, so a Worker
 * without a relay is not polled by every Mac and the account's ticket budget stays for its phones.
 */
export const RELAY_REFUSED_BACKOFF_MS = [30 * 1000, 60 * 1000, 2 * 60 * 1000] as const;
/** The `remoteAddress` a relayed device's socket carries (the host's presence shows it as Relayed). */
export const RELAY_REMOTE_ADDRESS = "relay";

/** The WebSocket as a byte stream: binary messages in; writes coalesced into binary messages out. */
export const relayDuplex = (ws: WebSocket, coalesce: { delayMs?: number } = {}): Duplex => {
  const coalescer = makeCoalescer((batch) => {
    if (ws.readyState === ws.OPEN) ws.send(batch);
  }, coalesce);
  const duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, done) {
      coalescer.push(chunk);
      done();
    },
    final(done) {
      coalescer.flush();
      ws.close(1000);
      done();
    },
    destroy(error, done) {
      coalescer.flush();
      coalescer.stop();
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1000);
      done(error);
    },
  });
  ws.on("message", (data, isBinary) => {
    if (!isBinary) return;
    duplex.push(Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));
  });
  ws.once("close", () => {
    coalescer.stop();
    duplex.push(null);
    duplex.destroy();
  });
  ws.on("error", () => duplex.destroy());
  return duplex;
};

const openSocket = (url: string): WebSocket => new WebSocket(url, { perMessageDeflate: false, maxPayload: RELAY_MAX_MESSAGE, handshakeTimeout: REMOTE_DIAL_TIMEOUT_MS });

/** A device's dial: a paired relay session to `hostId`'s room, as a duplex (Noise runs over it next). */
export const dialRelay = async (hostId: string, tickets: RelayTickets, coalesce: { delayMs?: number } = {}): Promise<Duplex> => {
  const ticket = await tickets(hostId, "client");
  if (ticket === undefined) throw new DialError({ reason: "unresolved" });
  const ws = openSocket(relayRoomUrl(ticket.url, hostId, { ticket: ticket.ticket }));
  return new Promise<Duplex>((resolve, reject) => {
    const timer = setTimeout(() => fail("timeout"), REMOTE_DIAL_TIMEOUT_MS * 2);
    const fail = (reason: DialError["reason"]) => {
      clearTimeout(timer);
      ws.removeAllListeners();
      ws.on("error", () => undefined);
      ws.terminate();
      reject(new DialError({ reason }));
    };
    ws.once("error", () => fail("refused"));
    ws.once("unexpected-response", () => fail("refused"));
    ws.once("close", (code) => fail(code === RELAY_CLOSE.timeout ? "timeout" : "refused"));
    const onMessage = (data: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary || parseRelayMessage(data.toString())?.t !== "ready") return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.removeAllListeners("close");
      ws.removeAllListeners("error");
      ws.removeAllListeners("unexpected-response");
      resolve(relayDuplex(ws, coalesce));
    };
    ws.on("message", onMessage);
  });
};

export interface RelayHostOptions {
  readonly hostId: string;
  readonly tickets: RelayTickets;
  readonly log?: ((line: string) => void) | undefined;
  readonly coalesceMs?: number | undefined;
  readonly keepaliveMs?: number | undefined;
  /** Tests: the backoff steps after a dropped socket (default `RECONNECT_BACKOFF_MS`). */
  readonly backoffMs?: readonly number[] | undefined;
  /** Tests: the backoff steps after a refused ticket or a socket that never opened (default `RELAY_REFUSED_BACKOFF_MS`). */
  readonly refusedBackoffMs?: readonly number[] | undefined;
  /** Whether the control socket is connected now (for Settings' and the tests' eyes). */
  readonly onState?: ((connected: boolean) => void) | undefined;
}

/** The relay as a `RemoteAcceptor`: each device the room pairs, as a duplex. Runs until the scope closes. */
export const RelayHostAcceptor = (o: RelayHostOptions): Effect.Effect<RemoteAcceptor, never, Scope.Scope> =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Duplex>();
    const backoff = o.backoffMs ?? RECONNECT_BACKOFF_MS;
    const refusedBackoff = o.refusedBackoffMs ?? RELAY_REFUSED_BACKOFF_MS;
    let stopped = false;
    let control: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let refusals = 0;
    const data = new Set<WebSocket>();

    const openData = (url: string, sid: string, key: string) => {
      const ws = openSocket(relayRoomUrl(url, o.hostId, { sid, key }));
      data.add(ws);
      ws.once("close", () => data.delete(ws));
      ws.on("error", () => ws.terminate());
      ws.once("open", () => {
        const duplex = relayDuplex(ws, { delayMs: o.coalesceMs });
        // Trackers read the peer's address off the socket; a relayed device has none we know.
        Object.defineProperty(duplex, "remoteAddress", { value: RELAY_REMOTE_ADDRESS, enumerable: true });
        Queue.offerUnsafe(queue, duplex);
      });
    };

    const schedule = (refused = false) => {
      if (stopped) return;
      const ms = refused ? (refusedBackoff[Math.min(refusals, refusedBackoff.length - 1)] ?? 120_000) : (backoff[Math.min(failures, backoff.length - 1)] ?? 5000);
      if (refused) refusals += 1;
      else failures += 1;
      retry = setTimeout(() => void connect(), ms);
    };

    const connect = async (): Promise<void> => {
      if (stopped) return;
      const ticket = await o.tickets(o.hostId, "host").catch(() => undefined);
      if (stopped) return;
      if (ticket === undefined) return schedule(true);
      const ws = openSocket(relayRoomUrl(ticket.url, o.hostId, { ticket: ticket.ticket }));
      control = ws;
      let ping: ReturnType<typeof setInterval> | undefined;
      let opened = false;
      ws.on("error", () => ws.terminate());
      ws.once("open", () => {
        opened = true;
        failures = 0;
        refusals = 0;
        o.onState?.(true);
        ping = setInterval(() => ws.ping(), o.keepaliveMs ?? RELAY_KEEPALIVE_MS);
        ping.unref();
      });
      ws.on("message", (raw, isBinary) => {
        if (isBinary) return;
        const m = parseRelayMessage(raw.toString());
        if (m?.t === "open") openData(ticket.url, m.sid, m.key);
      });
      ws.once("close", (code) => {
        clearInterval(ping);
        if (control === ws) control = undefined;
        o.onState?.(false);
        // Replaced by our own newer socket: that one carries on.
        if (code === RELAY_CLOSE.replaced && control !== undefined) return;
        o.log?.(`[relay] control socket closed (${code}); reconnecting`);
        // Never opened (the relay refused the upgrade or is unreachable): the long backoff.
        schedule(!opened);
      });
    };

    void connect();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        stopped = true;
        clearTimeout(retry);
        control?.terminate();
        for (const ws of data) ws.terminate();
      }),
    );
    return { port: 0, accept: Stream.fromQueue(queue) } satisfies RemoteAcceptor;
  });

/**
 * `RelayHostAcceptor` for callers outside Effect (the e2e against a local Worker): each paired
 * device goes to `onAccept`; the returned function stops the host side.
 */
export const startRelayHost = async (o: RelayHostOptions & { readonly onAccept: (duplex: Duplex) => void }): Promise<() => Promise<void>> => {
  const scope = await Effect.runPromise(Scope.make());
  const acceptor = await Effect.runPromise(RelayHostAcceptor(o).pipe(Scope.provide(scope)));
  void Effect.runPromise(Stream.runForEach(acceptor.accept, (d) => Effect.sync(() => o.onAccept(d))).pipe(Scope.provide(scope))).catch(() => undefined);
  return () => Effect.runPromise(Scope.close(scope, Exit.void));
};
