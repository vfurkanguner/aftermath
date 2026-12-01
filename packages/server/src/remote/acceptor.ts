import { appendFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { Data, Effect, Queue, type Scope, Stream } from "effect";

/*
 * The `RemoteAcceptor` seam (remote-access spec, "The relay seam"): where remote connections come
 * from. The LAN app never listens itself; it serves whatever duplex streams an acceptor hands it.
 * `LanTcpAcceptor` is the plain TCP listener (`0.0.0.0` in production; the test bind otherwise); the
 * internet relay will be another acceptor. Closing the acceptor's scope stops listening and ends
 * every connection it accepted.
 *
 * E2E only (`AFTERMATH_TEST_LAN_TAP=<file>`): every byte each way is appended to `file` as a JSON line
 * `{dir:"in"|"out", conn, b64}` (the sniffer's view). The tapped connection is relayed through a
 * loopback pair, so the app still gets a real socket.
 */

export interface RemoteAcceptor {
  readonly accept: Stream.Stream<Duplex>;
  /** The bound port. */
  readonly port: number;
}

export class ListenFailed extends Data.TaggedError("ListenFailed")<{ readonly code: string }> {}

const LOOPBACK = "127.0.0.1";
const ADDRESS_IN_USE = "EADDRINUSE";

const listen = (server: Server, port: number, host: string): Effect.Effect<number, ListenFailed> =>
  Effect.callback<number, ListenFailed>((resume) => {
    const onError = (error: NodeJS.ErrnoException) => resume(Effect.fail(new ListenFailed({ code: error.code ?? "error" })));
    server.once("error", onError);
    server.listen({ port, host, exclusive: true }, () => {
      server.off("error", onError);
      const address = server.address();
      resume(typeof address === "object" && address !== null ? Effect.succeed(address.port) : Effect.fail(new ListenFailed({ code: "no-address" })));
    });
  });

const closeServer = (server: Server, sockets: Set<Socket>): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    if (!server.listening) return resume(Effect.void);
    server.close(() => resume(Effect.void));
  });

/** Appends one tap line per chunk; a failed write never touches the connection. */
const tapWriter = (file: string) => (dir: "in" | "out", conn: number, chunk: Buffer) => {
  try {
    appendFileSync(file, `${JSON.stringify({ dir, conn, b64: chunk.toString("base64") })}\n`);
  } catch {
    // the tap is test evidence; losing a line never breaks the app
  }
};

/**
 * Listens on `host:port` (`port` 0: a free one). `port` taken (`EADDRINUSE`) → `ListenFailed`; the
 * caller decides whether to bind another.
 */
export const LanTcpAcceptor = (opts: {
  readonly host: string;
  readonly port: number;
  readonly tap?: string | undefined;
}): Effect.Effect<RemoteAcceptor, ListenFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Duplex>();
    const sockets = new Set<Socket>();
    const track = (s: Socket): void => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    };
    const server = createServer({ noDelay: true });
    yield* Effect.addFinalizer(() => closeServer(server, sockets).pipe(Effect.andThen(Queue.shutdown(queue))));
    const port = yield* listen(server, opts.port, opts.host);

    if (opts.tap === undefined) {
      server.on("connection", (socket) => {
        track(socket);
        Queue.offerUnsafe(queue, socket);
      });
      return { accept: Stream.fromQueue(queue), port };
    }

    // Tap mode: outer socket ↔ loopback pair ↔ app; the bytes are logged as they cross.
    const write = tapWriter(opts.tap);
    const relay = createServer({ noDelay: true });
    const relaySockets = new Set<Socket>();
    yield* Effect.addFinalizer(() => closeServer(relay, relaySockets));
    const relayPort = yield* listen(relay, 0, LOOPBACK);
    // The two ends of a loopback pair meet by port: the inner client's local port is the relay
    // end's remote port. Whichever side shows up first waits for the other.
    const outers = new Map<number, { outer: Socket; conn: number }>();
    const relayEnds = new Map<number, Socket>();
    let next = 0;
    const join = (outer: Socket, conn: number, relayEnd: Socket): void => {
      outer.on("data", (chunk: Buffer) => {
        write("in", conn, chunk);
        if (!relayEnd.write(chunk)) outer.pause();
      });
      relayEnd.on("drain", () => outer.resume());
      relayEnd.on("data", (chunk: Buffer) => {
        write("out", conn, chunk);
        if (!outer.write(chunk)) relayEnd.pause();
      });
      outer.on("drain", () => relayEnd.resume());
      const end = () => {
        outer.destroy();
        relayEnd.destroy();
      };
      outer.once("close", end);
      relayEnd.once("close", end);
      outer.on("error", end);
      relayEnd.on("error", end);
      outer.resume();
    };
    relay.on("connection", (relayEnd) => {
      relaySockets.add(relayEnd);
      relayEnd.once("close", () => relaySockets.delete(relayEnd));
      const key = relayEnd.remotePort ?? -1;
      const outer = outers.get(key);
      if (outer === undefined) {
        relayEnds.set(key, relayEnd);
        relayEnd.once("close", () => relayEnds.delete(key));
        return;
      }
      outers.delete(key);
      join(outer.outer, outer.conn, relayEnd);
    });
    server.on("connection", (outer) => {
      track(outer);
      // A reset before the relay end joins must not surface as an uncaught 'error'.
      outer.on("error", () => outer.destroy());
      outer.pause();
      const conn = ++next;
      const inner = connect({ host: LOOPBACK, port: relayPort, noDelay: true }, () => {
        const key = inner.localPort ?? -1;
        const relayEnd = relayEnds.get(key);
        if (relayEnd === undefined) outers.set(key, { outer, conn });
        else {
          relayEnds.delete(key);
          join(outer, conn, relayEnd);
        }
        Queue.offerUnsafe(queue, inner);
      });
      track(inner);
      inner.once("error", () => outer.destroy());
      outer.once("close", () => inner.destroy());
    });
    return { accept: Stream.fromQueue(queue), port };
  });

export { ADDRESS_IN_USE };
