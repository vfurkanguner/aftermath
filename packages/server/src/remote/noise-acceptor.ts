import type { Duplex } from "node:stream";
import { Effect, Stream } from "effect";
import { type RemoteAcceptor, tapConnOf, tapWriter } from "./acceptor.js";
import type { X25519KeyPair } from "./noise.js";
import { type Authorized, isNoiseFirstByte, noisePrologue, respond } from "./noise-duplex.js";

/*
 * The host's Noise responder (Noise spec, "Host"), a decorator on the `RemoteAcceptor`: it runs after
 * `admit` and after the E2E tap, so the tap records what crosses the network. Each connection's
 * first byte decides: message 1's length high byte (`isNoiseFirstByte`) → the IK responder, whose accepted duplex carries
 * the authenticated device (`noiseDeviceOf`); anything else (an HTTP method letter) → handed on as
 * plaintext, which the LAN guard then restricts (`/hello`, `/pair`, `/noise-key`, unregistered phones).
 *
 * An unknown or revoked static (unless its message 1 carries an account admission this Mac accepts),
 * a slow or malformed handshake, or more than `maxPending` handshakes in flight: the socket is
 * destroyed, nothing sent.
 */

export interface SecureAcceptorOptions {
  readonly hostId: string;
  readonly noise: X25519KeyPair;
  /** The live device holding this static (base64url), else undefined. */
  readonly findDevice: (pub: string) => Promise<string | undefined>;
  /**
   * An unknown static whose message 1 carries a payload: a phone asking to be admitted by its
   * Aftermath account (`account-admission.ts`). Undefined refuses.
   */
  readonly admit?: ((pub: string, payload: Buffer) => Promise<Authorized | undefined>) | undefined;
  readonly timeoutMs: number;
  readonly maxPending: number;
  /**
   * E2E only (with `AFTERMATH_TEST_LAN_TAP`): the decrypted bytes of each Noise connection are appended
   * to this file in the tap's own line format and connection numbers (the app's view; the tap itself
   * stays the wire's view).
   */
  readonly plainTap?: string | undefined;
  /**
   * Cloud 2, the direct endpoint: only the Noise handshake answers. A connection whose first byte is
   * not message 1's is dropped instead of handed on as plaintext (no `/hello`, `/pair` or `/noise-key`).
   */
  readonly noiseOnly?: boolean | undefined;
}

/** The first byte, read without changing the socket's mode: it is pushed back, and the socket is left as it was found. */
const sniff = (socket: Duplex, timeoutMs: number): Promise<number | undefined> =>
  new Promise((resolve) => {
    const done = (value: number | undefined) => {
      clearTimeout(timer);
      socket.off("readable", onReadable);
      socket.off("close", onEnd);
      socket.off("end", onEnd);
      resolve(value);
    };
    const onReadable = () => {
      const b = socket.read(1) as Buffer | null;
      if (b === null) return;
      socket.unshift(b);
      done(b[0]);
    };
    const onEnd = () => done(undefined);
    const timer = setTimeout(() => done(undefined), timeoutMs);
    socket.on("readable", onReadable);
    socket.once("close", onEnd);
    socket.once("end", onEnd);
  });

/** Lets the stream drop back to its initial mode (removing a `readable` listener settles on the next tick). */
const settle = () => new Promise<void>((r) => setImmediate(r));

export const secureAcceptor = (inner: RemoteAcceptor, o: SecureAcceptorOptions): RemoteAcceptor => {
  const prologue = noisePrologue(o.hostId);
  let pending = 0;
  const plainWrite = o.plainTap === undefined ? undefined : tapWriter(o.plainTap);
  const classify = async (socket: Duplex): Promise<Duplex | undefined> => {
    socket.on("error", () => socket.destroy());
    const first = await sniff(socket, o.timeoutMs);
    if (first === undefined) {
      socket.destroy();
      return undefined;
    }
    if (!isNoiseFirstByte(first)) {
      if (o.noiseOnly === true) {
        socket.destroy();
        return undefined;
      }
      await settle();
      return socket.destroyed ? undefined : socket;
    }
    if (pending >= o.maxPending) {
      socket.destroy();
      return undefined;
    }
    pending++;
    const conn = tapConnOf(socket);
    try {
      return await respond(socket, {
        prologue,
        s: o.noise,
        timeoutMs: o.timeoutMs,
        authorize: async (rs, payload) => {
          const pub = rs.toString("base64url");
          const known = await o.findDevice(pub);
          if (known !== undefined || payload.length === 0 || o.admit === undefined) return known;
          return o.admit(pub, payload);
        },
        observe: plainWrite === undefined || conn === undefined ? undefined : (dir, chunk) => plainWrite(dir, conn, chunk),
      });
    } catch {
      return undefined;
    } finally {
      pending--;
    }
  };
  return {
    port: inner.port,
    accept: inner.accept.pipe(
      Stream.mapEffect((socket) => Effect.promise(() => classify(socket)), { concurrency: "unbounded", unordered: true }),
      Stream.filter((d): d is Duplex => d !== undefined),
    ),
  };
};
