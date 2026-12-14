import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { IK_MESSAGE1_BYTES, IkInitiator, IkResponder, NOISE_MAX_MESSAGE, type NoiseSession, TAGLEN, type X25519KeyPair } from "./noise.js";

/*
 * The Noise transport (Noise spec, "Framing"): every message is `uint16 BE length ‖ bytes`; a
 * transport message's plaintext is `type(1) ‖ data` (type 0 data, type 1 rekey). The duplex looks
 * enough like a `net.Socket` (addresses, `setTimeout`/`setNoDelay`/`setKeepAlive`) for Node's HTTP
 * server and client and `ws` to run over it unchanged.
 *
 * `initiate` is the **only constructor of `EncryptedDuplex`**: the brand is this module's private
 * symbol, so a relay route (or anything else typed to need encryption) cannot get a plaintext socket.
 * Any bad length, failed decryption or unknown type destroys the connection, sending nothing.
 */

declare const encrypted: unique symbol;
/** A duplex whose bytes are end-to-end encrypted between paired keys; only `initiate` makes one. */
export type EncryptedDuplex = NoiseDuplex & { readonly [encrypted]: true };

const LENGTH_BYTES = 2;
const TYPE_BYTES = 1;
const TYPE_DATA = 0;
const TYPE_REKEY = 1;
/** The most data one transport message carries. */
export const NOISE_MAX_DATA = NOISE_MAX_MESSAGE - TAGLEN - TYPE_BYTES;
/** Spec: a direction rekeys after 2^20 messages or 1 hour, whichever comes first. */
export const REKEY_AFTER_MESSAGES = 2 ** 20;
export const REKEY_AFTER_MS = 60 * 60 * 1000;
const EMPTY = Buffer.alloc(0);
/** A Noise connection starts with message 1's length, 96 (`0x00 0x60`): its first byte is 0. */
export const NOISE_FIRST_BYTE = 0;
/**
 * Whether a connection's first byte opens a Noise message 1: the high byte of its 2-byte length.
 * Message 1 is at most `IK_MESSAGE1_BYTES + MESSAGE1_PAYLOAD_MAX` long, so that byte is 0 for a bare
 * message 1 but up to 0x20 for one carrying an account admission (a phone's or a Mac's ID token is
 * several hundred bytes: Cloud 2 found those were taken for plaintext). An HTTP request starts with a
 * method letter (≥ 0x41), so the two never overlap.
 */
export const isNoiseFirstByte = (b: number): boolean => b <= (IK_MESSAGE1_BYTES + MESSAGE1_PAYLOAD_MAX) >>> 8;

export class NoiseRefused extends Error {}

export interface RekeyPolicy {
  readonly afterMessages: number;
  readonly afterMs: number;
  readonly now: () => number;
}
const DEFAULT_REKEY: RekeyPolicy = { afterMessages: REKEY_AFTER_MESSAGES, afterMs: REKEY_AFTER_MS, now: Date.now };

const frame = (body: Buffer): Buffer => {
  const head = Buffer.alloc(LENGTH_BYTES);
  head.writeUInt16BE(body.length, 0);
  return Buffer.concat([head, body]);
};

/** Pulls whole frames out of a byte buffer; `undefined` until one is complete. */
const takeFrame = (buf: Buffer): { frame: Buffer; rest: Buffer } | undefined => {
  if (buf.length < LENGTH_BYTES) return undefined;
  const len = buf.readUInt16BE(0);
  if (buf.length < LENGTH_BYTES + len) return undefined;
  return { frame: buf.subarray(LENGTH_BYTES, LENGTH_BYTES + len), rest: buf.subarray(LENGTH_BYTES + len) };
};

const deviceOf = new WeakMap<object, string>();
/** The paired device a host-side Noise connection authenticated as (undefined: not Noise). */
export const noiseDeviceOf = (socket: object): string | undefined => deviceOf.get(socket);

export class NoiseDuplex extends Duplex {
  private buffered: Buffer;
  private sentSinceRekey = 0;
  private sendKeyAt: number;
  private readonly onData = (chunk: Buffer) => this.receive(chunk);
  /** E2E only: sees the plaintext each way (the tap's decrypted view). */
  observe: ((dir: "in" | "out", chunk: Buffer) => void) | undefined;

  /** @internal Use `initiate` / `respond`. */
  constructor(
    private readonly inner: Duplex,
    private readonly session: NoiseSession,
    leftover: Buffer,
    private readonly rekey: RekeyPolicy,
  ) {
    super({ allowHalfOpen: false });
    this.buffered = leftover;
    this.sendKeyAt = rekey.now();
    inner.on("data", this.onData);
    inner.once("end", () => this.push(null));
    inner.once("close", () => this.destroy());
    inner.on("error", (e: Error) => this.destroy(e));
    inner.on("timeout", () => this.emit("timeout"));
    if (leftover.length > 0) queueMicrotask(() => this.receive(EMPTY));
  }

  private receive(chunk: Buffer): void {
    if (this.destroyed) return;
    this.buffered = this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    for (;;) {
      const next = takeFrame(this.buffered);
      if (next === undefined) return;
      this.buffered = next.rest;
      let plain: Buffer;
      try {
        plain = this.session.recv.decryptWithAd(EMPTY, Buffer.from(next.frame));
      } catch {
        this.destroy();
        return;
      }
      const type = plain[0];
      if (type === TYPE_REKEY && plain.length === TYPE_BYTES) {
        this.session.recv.rekey();
        continue;
      }
      if (type !== TYPE_DATA) {
        this.destroy();
        return;
      }
      if (plain.length <= TYPE_BYTES) continue;
      const data = plain.subarray(TYPE_BYTES);
      this.observe?.("in", data);
      if (!this.push(data)) this.inner.pause();
    }
  }

  private sealed(type: number, data: Buffer): Buffer {
    return frame(this.session.send.encryptWithAd(EMPTY, Buffer.concat([Buffer.from([type]), data])));
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (chunk.length === 0) return callback();
    this.observe?.("out", chunk);
    const frames: Buffer[] = [];
    try {
      for (let at = 0; at < chunk.length; at += NOISE_MAX_DATA) {
        if (this.sentSinceRekey >= this.rekey.afterMessages || this.rekey.now() - this.sendKeyAt >= this.rekey.afterMs) {
          frames.push(this.sealed(TYPE_REKEY, EMPTY));
          this.session.send.rekey();
          this.sentSinceRekey = 0;
          this.sendKeyAt = this.rekey.now();
        }
        frames.push(this.sealed(TYPE_DATA, chunk.subarray(at, at + NOISE_MAX_DATA)));
        this.sentSinceRekey++;
      }
    } catch (e) {
      callback(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    if (this.inner.write(Buffer.concat(frames))) callback();
    else this.inner.once("drain", () => callback());
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.inner.end();
    callback();
  }

  override _read(): void {
    if (this.inner.isPaused()) this.inner.resume();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.inner.off("data", this.onData);
    this.inner.destroy();
    this.session.send.destroy();
    this.session.recv.destroy();
    callback(error);
  }

  // The `net.Socket` surface Node's HTTP stack and `ws` use.
  get remoteAddress(): string | undefined {
    return (this.inner as Socket).remoteAddress;
  }
  get remotePort(): number | undefined {
    return (this.inner as Socket).remotePort;
  }
  get localAddress(): string | undefined {
    return (this.inner as Socket).localAddress;
  }
  get localPort(): number | undefined {
    return (this.inner as Socket).localPort;
  }
  setTimeout(ms: number, callback?: () => void): this {
    const s = this.inner as Partial<Socket>;
    if (typeof s.setTimeout === "function") s.setTimeout(ms);
    if (callback !== undefined) this.once("timeout", callback);
    return this;
  }
  setNoDelay(noDelay?: boolean): this {
    const s = this.inner as Partial<Socket>;
    if (typeof s.setNoDelay === "function") s.setNoDelay(noDelay);
    return this;
  }
  /** `net.Socket.destroySoon`: end, then destroy once everything written has been flushed. */
  destroySoon(): void {
    if (this.writable) this.end(() => this.destroy());
    else this.destroy();
  }
  setKeepAlive(enable?: boolean, delay?: number): this {
    const s = this.inner as Partial<Socket>;
    if (typeof s.setKeepAlive === "function") s.setKeepAlive(enable, delay);
    return this;
  }
  /**
   * `net.Socket.ref`/`unref`: a keep-alive `http.Agent` unrefs a socket it pools after a response
   * and refs it when it hands it out again (`keepSocketAlive`/`reuseSocket`). Without them the
   * pooling threw an uncaught TypeError on the link's `VerifiedAgent` (a host report copy).
   */
  ref(): this {
    const s = this.inner as Partial<Socket>;
    if (typeof s.ref === "function") s.ref();
    return this;
  }
  unref(): this {
    const s = this.inner as Partial<Socket>;
    if (typeof s.unref === "function") s.unref();
    return this;
  }
}

/**
 * Collects whole frames from `socket` until `want` returns a result (or the deadline). The socket's
 * listener is removed before resolving, synchronously, so the bytes after the last frame (returned as
 * `rest`) are never lost to a reader attached next.
 */
const readFrame = (socket: Duplex, initial: Buffer, timeoutMs: number): Promise<{ frame: Buffer; rest: Buffer }> =>
  new Promise((resolve, reject) => {
    let buf = initial;
    const done = (err: Error | undefined, value?: { frame: Buffer; rest: Buffer }) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onClose);
      socket.off("end", onClose);
      if (err !== undefined) reject(err);
      else if (value !== undefined) resolve(value);
    };
    const check = () => {
      const next = takeFrame(buf);
      if (next !== undefined) done(undefined, { frame: Buffer.from(next.frame), rest: Buffer.from(next.rest) });
    };
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      check();
    };
    const onClose = () => done(new NoiseRefused("closed during the handshake"));
    const timer = setTimeout(() => done(new NoiseRefused("handshake timeout")), timeoutMs);
    socket.on("data", onData);
    socket.once("close", onClose);
    socket.once("error", onClose);
    socket.once("end", onClose);
    check();
  });

export interface InitiateOptions {
  readonly prologue: Buffer;
  /** This Mac's static (for this pairing). */
  readonly s: X25519KeyPair;
  /** The host's static, from the signed exchange. */
  readonly rs: Buffer;
  readonly timeoutMs: number;
  readonly rekey?: RekeyPolicy;
}

/**
 * The client's side: message 1, then message 2, over a freshly dialed `socket`. Any failure destroys
 * the socket and rejects `NoiseRefused` (the host dropped it: an unknown or revoked static, or not this
 * host's static).
 */
export const initiate = async (socket: Duplex, o: InitiateOptions): Promise<EncryptedDuplex> => (await initiateWith(socket, o)).duplex;

/**
 * `initiate` with message 1 carrying `payload` (an account admission's request, encrypted to the
 * host's static) and message 2's payload returned (its answer). Cloud 2: a Mac admitted by a cloud host.
 */
export const initiateWith = async (
  socket: Duplex,
  o: InitiateOptions & { readonly payload?: Buffer | undefined },
): Promise<{ readonly duplex: EncryptedDuplex; readonly reply: Buffer }> => {
  try {
    const hs = new IkInitiator({ prologue: o.prologue, s: o.s, rs: o.rs });
    socket.write(frame(hs.writeMessage1(o.payload ?? EMPTY)));
    const { frame: m2, rest } = await readFrame(socket, EMPTY, o.timeoutMs);
    const { session, payload } = hs.readMessage2(m2);
    return { duplex: new NoiseDuplex(socket, session, rest, o.rekey ?? DEFAULT_REKEY) as EncryptedDuplex, reply: payload };
  } catch (e) {
    socket.destroy();
    throw e instanceof NoiseRefused ? e : new NoiseRefused(e instanceof Error ? e.message : "handshake failed");
  }
};

/** What `authorize` admits: a device id, or a device id and message 2's payload (an account admission's answer). */
export type Authorized = string | { readonly deviceId: string; readonly reply: Buffer };

/** The most message 1's payload may carry (an account admission: a Worker ID token and the phone's keys). */
export const MESSAGE1_PAYLOAD_MAX = 8 * 1024;

export interface RespondOptions {
  readonly prologue: Buffer;
  readonly s: X25519KeyPair;
  readonly timeoutMs: number;
  /**
   * The paired, live device holding this static, given message 1's payload (empty for every paired
   * device; an account admission's request otherwise); undefined refuses (nothing is sent).
   */
  readonly authorize: (remoteStatic: Buffer, payload: Buffer) => Promise<Authorized | undefined>;
  readonly rekey?: RekeyPolicy;
  /** E2E only: the decrypted bytes each way (set before any byte is delivered). */
  readonly observe?: ((dir: "in" | "out", chunk: Buffer) => void) | undefined;
}

/** The host's side, on a socket whose first byte was `NOISE_FIRST_BYTE`. Rejects (socket destroyed) on any failure. */
export const respond = async (socket: Duplex, o: RespondOptions): Promise<NoiseDuplex> => {
  try {
    const { frame: m1, rest } = await readFrame(socket, EMPTY, o.timeoutMs);
    if (m1.length < IK_MESSAGE1_BYTES || m1.length > IK_MESSAGE1_BYTES + MESSAGE1_PAYLOAD_MAX) throw new NoiseRefused("bad message 1");
    const hs = new IkResponder({ prologue: o.prologue, s: o.s });
    const { remoteStatic, payload } = hs.readMessage1(m1);
    const authorized = await o.authorize(remoteStatic, payload);
    if (authorized === undefined || socket.destroyed) throw new NoiseRefused("unknown static");
    const deviceId = typeof authorized === "string" ? authorized : authorized.deviceId;
    const { message, session } = hs.writeMessage2(typeof authorized === "string" ? undefined : authorized.reply);
    socket.write(frame(message));
    const duplex = new NoiseDuplex(socket, session, rest, o.rekey ?? DEFAULT_REKEY);
    duplex.observe = o.observe;
    deviceOf.set(duplex, deviceId);
    return duplex;
  } catch (e) {
    socket.destroy();
    throw e instanceof NoiseRefused ? e : new NoiseRefused(e instanceof Error ? e.message : "handshake failed");
  }
};

/** The Noise prologue binds the host id (spec "Protocol"). */
export const noisePrologue = (hostId: string): Buffer => Buffer.from(`aftermath-noise-v1\n${hostId}`, "utf8");
