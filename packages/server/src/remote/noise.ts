import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  getCiphers,
  getHashes,
  type KeyObject,
} from "node:crypto";
import { blake2s, chachaPolyOpen, chachaPolySeal, hmacBlake2s } from "./noise-primitives.js";

/*
 * `Noise_IK_25519_ChaChaPoly_BLAKE2s` (Noise rev. 34), on `node:crypto` (Noise spec,
 * 2026-12-07-remote-noise-e2e-design). Only the IK pattern is implemented; it is tested against the
 * published cacophony vector (`noise-vectors.json`).
 *
 *   IK:
 *     <- s
 *     ...
 *     -> e, es, s, ss
 *     <- e, ee, se
 *
 * Nothing here logs or returns a private key; cipher keys are zeroed when replaced.
 *
 * BLAKE2s and ChaCha20-Poly1305 come from `node:crypto` when it has them (Node's OpenSSL), else from
 * `noise-primitives.ts`: Electron's Node is built on BoringSSL, which has neither, and the app's
 * server runs in Electron (main is red, part 2: every Mac's handshake failed there).
 */

export const NOISE_PROTOCOL = "Noise_IK_25519_ChaChaPoly_BLAKE2s";
const HASHLEN = 32;
const DHLEN = 32;
export const TAGLEN = 16;
/** The largest Noise message (spec §3). */
export const NOISE_MAX_MESSAGE = 65535;
/** Message 1 with an empty payload: e (32) + encrypted s (32 + 16) + encrypted payload (0 + 16). */
export const IK_MESSAGE1_BYTES = DHLEN + DHLEN + TAGLEN + TAGLEN;
/** Message 2 with an empty payload: e (32) + encrypted payload (0 + 16). */
export const IK_MESSAGE2_BYTES = DHLEN + TAGLEN;
/** 2^64 − 1: reserved for `REKEY` (spec §5.1); a cipher state never encrypts with it. */
const MAX_NONCE = (1n << 64n) - 1n;
const NONCE_BYTES = 12;
const NONCE_COUNTER_OFFSET = 4;
const EMPTY = Buffer.alloc(0);
const ZEROS32 = Buffer.alloc(32);

/** DER wrappers that make a raw X25519 key a `KeyObject` (RFC 8410). */
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");

export class NoiseError extends Error {}

export interface X25519KeyPair {
  readonly privateKey: KeyObject;
  /** The raw 32-byte public key. */
  readonly publicKey: Buffer;
}

const rawPublic = (key: KeyObject): Buffer => {
  const der = key.export({ format: "der", type: "spki" });
  return Buffer.from(der.subarray(der.length - DHLEN));
};

/** A key pair from a raw 32-byte private key (clamped by X25519 itself). */
export const x25519FromPrivate = (raw: Uint8Array): X25519KeyPair => {
  if (raw.length !== DHLEN) throw new NoiseError("bad private key");
  const der = Buffer.concat([PKCS8_X25519, raw]);
  try {
    const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    return { privateKey, publicKey: rawPublic(createPublicKey(privateKey)) };
  } finally {
    der.fill(0);
  }
};

export const x25519Generate = (): X25519KeyPair => {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return { privateKey, publicKey: rawPublic(publicKey) };
};

export const x25519PublicKey = (raw: Uint8Array): KeyObject => {
  if (raw.length !== DHLEN) throw new NoiseError("bad public key");
  return createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: "der", type: "spki" });
};

/** DH(kp, pub); a low-order public key (all-zero output) fails in OpenSSL and so here. */
const dh = (kp: X25519KeyPair, pub: Buffer): Buffer => {
  try {
    return diffieHellman({ privateKey: kp.privateKey, publicKey: x25519PublicKey(pub) });
  } catch {
    throw new NoiseError("dh failed");
  }
};

const NATIVE_BLAKE2S = getHashes().includes("blake2s256");
const NATIVE_CHACHA = getCiphers().includes("chacha20-poly1305");

const hash = (...parts: Buffer[]): Buffer => {
  if (!NATIVE_BLAKE2S) return blake2s(...parts);
  const h = createHash("blake2s256");
  for (const p of parts) h.update(p);
  return h.digest();
};
const hmac = (key: Buffer, ...parts: Buffer[]): Buffer => {
  if (!NATIVE_BLAKE2S) return hmacBlake2s(key, ...parts);
  const h = createHmac("blake2s256", key);
  for (const p of parts) h.update(p);
  return h.digest();
};
/** Noise `HKDF(chaining_key, input_key_material, 2)`. */
const hkdf2 = (ck: Buffer, ikm: Buffer): [Buffer, Buffer] => {
  const temp = hmac(ck, ikm);
  const out1 = hmac(temp, Buffer.from([1]));
  const out2 = hmac(temp, out1, Buffer.from([2]));
  temp.fill(0);
  return [out1, out2];
};

const nonceOf = (n: bigint): Buffer => {
  const nonce = Buffer.alloc(NONCE_BYTES);
  nonce.writeBigUInt64LE(n, NONCE_COUNTER_OFFSET);
  return nonce;
};

const aeadEncrypt = (k: Buffer, n: bigint, ad: Buffer, plaintext: Buffer): Buffer => {
  if (!NATIVE_CHACHA) return chachaPolySeal(k, nonceOf(n), ad, plaintext);
  const c = createCipheriv("chacha20-poly1305", k, nonceOf(n), { authTagLength: TAGLEN });
  c.setAAD(ad, { plaintextLength: plaintext.length });
  const body = c.update(plaintext);
  c.final();
  return Buffer.concat([body, c.getAuthTag()]);
};

const aeadDecrypt = (k: Buffer, n: bigint, ad: Buffer, ciphertext: Buffer): Buffer => {
  if (ciphertext.length < TAGLEN) throw new NoiseError("short ciphertext");
  if (!NATIVE_CHACHA) {
    const body = chachaPolyOpen(k, nonceOf(n), ad, ciphertext);
    if (body === undefined) throw new NoiseError("decrypt failed");
    return body;
  }
  const d = createDecipheriv("chacha20-poly1305", k, nonceOf(n), { authTagLength: TAGLEN });
  d.setAAD(ad, { plaintextLength: ciphertext.length - TAGLEN });
  d.setAuthTag(ciphertext.subarray(ciphertext.length - TAGLEN));
  const body = d.update(ciphertext.subarray(0, ciphertext.length - TAGLEN));
  try {
    d.final();
  } catch {
    body.fill(0);
    throw new NoiseError("decrypt failed");
  }
  return body;
};

/** Noise `CipherState` (spec §5.1). */
export class CipherState {
  private k: Buffer | undefined;
  private n = 0n;
  constructor(k?: Buffer) {
    this.k = k;
  }
  /** Messages encrypted or decrypted so far (the nonce). */
  get count(): bigint {
    return this.n;
  }
  private next(): bigint {
    if (this.n >= MAX_NONCE) throw new NoiseError("nonce exhausted");
    return this.n++;
  }
  encryptWithAd(ad: Buffer, plaintext: Buffer): Buffer {
    if (this.k === undefined) return Buffer.from(plaintext);
    const n = this.n;
    this.next();
    return aeadEncrypt(this.k, n, ad, plaintext);
  }
  decryptWithAd(ad: Buffer, ciphertext: Buffer): Buffer {
    if (this.k === undefined) return Buffer.from(ciphertext);
    // The nonce only advances on success (spec §5.1).
    const out = aeadDecrypt(this.k, this.n, ad, ciphertext);
    this.next();
    return out;
  }
  /** Noise `REKEY()`: `k = ENCRYPT(k, maxnonce, zerolen, zeros)[0:32]`; the nonce is kept. */
  rekey(): void {
    if (this.k === undefined) return;
    const next = aeadEncrypt(this.k, MAX_NONCE, EMPTY, ZEROS32).subarray(0, DHLEN);
    this.k.fill(0);
    this.k = Buffer.from(next);
  }
  /** Zeroes the key; the state is unusable after. */
  destroy(): void {
    this.k?.fill(0);
    this.k = undefined;
    this.n = MAX_NONCE;
  }
}

/** Noise `SymmetricState` (spec §5.2). */
class SymmetricState {
  private ck: Buffer;
  h: Buffer;
  private cs = new CipherState();
  constructor(protocolName: string) {
    const name = Buffer.from(protocolName, "ascii");
    this.h = name.length <= HASHLEN ? Buffer.concat([name, Buffer.alloc(HASHLEN - name.length)]) : hash(name);
    this.ck = Buffer.from(this.h);
  }
  mixKey(ikm: Buffer): void {
    const [ck, temp] = hkdf2(this.ck, ikm);
    this.ck.fill(0);
    this.ck = ck;
    this.cs.destroy();
    this.cs = new CipherState(temp);
    ikm.fill(0);
  }
  mixHash(data: Buffer): void {
    this.h = hash(this.h, data);
  }
  encryptAndHash(plaintext: Buffer): Buffer {
    const c = this.cs.encryptWithAd(this.h, plaintext);
    this.mixHash(c);
    return c;
  }
  decryptAndHash(ciphertext: Buffer): Buffer {
    const p = this.cs.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return p;
  }
  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf2(this.ck, EMPTY);
    this.ck.fill(0);
    this.cs.destroy();
    return [new CipherState(k1), new CipherState(k2)];
  }
}

/** The transport keys after a handshake, from this side's point of view. */
export interface NoiseSession {
  readonly send: CipherState;
  readonly recv: CipherState;
  readonly handshakeHash: Buffer;
}

export interface IkInitiatorOptions {
  readonly prologue: Buffer;
  /** This side's static. */
  readonly s: X25519KeyPair;
  /** The responder's static public key, known in advance. */
  readonly rs: Buffer;
  /** Tests only (the vectors): a fixed ephemeral. */
  readonly e?: X25519KeyPair;
}

/** The IK initiator: `writeMessage1`, then `readMessage2`. */
export class IkInitiator {
  private readonly ss = new SymmetricState(NOISE_PROTOCOL);
  private readonly e: X25519KeyPair;
  private step = 0;
  constructor(private readonly o: IkInitiatorOptions) {
    if (o.rs.length !== DHLEN) throw new NoiseError("bad remote static");
    this.e = o.e ?? x25519Generate();
    this.ss.mixHash(o.prologue);
    this.ss.mixHash(o.rs);
  }
  /** `-> e, es, s, ss` + payload. */
  writeMessage1(payload: Buffer = EMPTY): Buffer {
    if (this.step++ !== 0) throw new NoiseError("out of order");
    const e = this.e.publicKey;
    this.ss.mixHash(e);
    this.ss.mixKey(dh(this.e, this.o.rs));
    const s = this.ss.encryptAndHash(this.o.s.publicKey);
    this.ss.mixKey(dh(this.o.s, this.o.rs));
    const p = this.ss.encryptAndHash(payload);
    const out = Buffer.concat([e, s, p]);
    if (out.length > NOISE_MAX_MESSAGE) throw new NoiseError("message too large");
    return out;
  }
  /** `<- e, ee, se` + payload; then the transport keys. */
  readMessage2(message: Buffer): { readonly payload: Buffer; readonly session: NoiseSession } {
    if (this.step++ !== 1) throw new NoiseError("out of order");
    if (message.length < IK_MESSAGE2_BYTES) throw new NoiseError("short message");
    const re = Buffer.from(message.subarray(0, DHLEN));
    this.ss.mixHash(re);
    this.ss.mixKey(dh(this.e, re));
    this.ss.mixKey(dh(this.o.s, re));
    const payload = this.ss.decryptAndHash(message.subarray(DHLEN));
    const handshakeHash = Buffer.from(this.ss.h);
    const [c1, c2] = this.ss.split();
    return { payload, session: { send: c1, recv: c2, handshakeHash } };
  }
}

export interface IkResponderOptions {
  readonly prologue: Buffer;
  readonly s: X25519KeyPair;
  readonly e?: X25519KeyPair;
}

/** The IK responder: `readMessage1` (learns the initiator's static), then `writeMessage2`. */
export class IkResponder {
  private readonly ss = new SymmetricState(NOISE_PROTOCOL);
  private readonly e: X25519KeyPair;
  private re: Buffer | undefined;
  private rs: Buffer | undefined;
  private step = 0;
  constructor(private readonly o: IkResponderOptions) {
    this.e = o.e ?? x25519Generate();
    this.ss.mixHash(o.prologue);
    this.ss.mixHash(o.s.publicKey);
  }
  readMessage1(message: Buffer): { readonly payload: Buffer; readonly remoteStatic: Buffer } {
    if (this.step++ !== 0) throw new NoiseError("out of order");
    if (message.length < IK_MESSAGE1_BYTES) throw new NoiseError("short message");
    const re = Buffer.from(message.subarray(0, DHLEN));
    this.ss.mixHash(re);
    this.ss.mixKey(dh(this.o.s, re));
    const rs = this.ss.decryptAndHash(message.subarray(DHLEN, DHLEN + DHLEN + TAGLEN));
    this.ss.mixKey(dh(this.o.s, rs));
    const payload = this.ss.decryptAndHash(message.subarray(DHLEN + DHLEN + TAGLEN));
    this.re = re;
    this.rs = rs;
    return { payload, remoteStatic: Buffer.from(rs) };
  }
  writeMessage2(payload: Buffer = EMPTY): { readonly message: Buffer; readonly session: NoiseSession } {
    if (this.step++ !== 1 || this.re === undefined || this.rs === undefined) throw new NoiseError("out of order");
    const e = this.e.publicKey;
    this.ss.mixHash(e);
    this.ss.mixKey(dh(this.e, this.re));
    this.ss.mixKey(dh(this.e, this.rs));
    const p = this.ss.encryptAndHash(payload);
    const handshakeHash = Buffer.from(this.ss.h);
    const [c1, c2] = this.ss.split();
    return { message: Buffer.concat([e, p]), session: { send: c2, recv: c1, handshakeHash } };
  }
}
