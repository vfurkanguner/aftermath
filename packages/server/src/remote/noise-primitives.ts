/*
 * BLAKE2s-256 (RFC 7693), HMAC-BLAKE2s and ChaCha20-Poly1305 (RFC 8439) in plain TypeScript: the
 * Noise suite's hash and cipher where `node:crypto` lacks them. Electron's Node is built on BoringSSL,
 * which has neither `blake2s256` nor `chacha20-poly1305`, so the app's own server (in Electron) could
 * not run a single Noise handshake (main is red, part 2). `noise.ts` uses `node:crypto` when it has
 * them (plain Node: OpenSSL) and these otherwise; both are checked against the same vectors.
 *
 * Poly1305 follows TweetNaCl's `crypto_onetimeauth` (17 byte-sized limbs, no secret-dependent branches).
 */

const BLAKE2S_IV = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
] as const;
const BLAKE2S_BLOCK = 64;
const BLAKE2S_OUT = 32;
const TWO_32 = 0x1_0000_0000;

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
const rotl = (x: number, n: number): number => (x << n) | (x >>> (32 - n));

const blake2sCompress = (h: Uint32Array, block: Uint8Array, t: number, last: boolean): void => {
  const v = new Uint32Array(16);
  const m = new Uint32Array(16);
  for (let i = 0; i < 16; i++) m[i] = block[4 * i]! | (block[4 * i + 1]! << 8) | (block[4 * i + 2]! << 16) | (block[4 * i + 3]! << 24);
  for (let i = 0; i < 8; i++) {
    v[i] = h[i]!;
    v[i + 8] = BLAKE2S_IV[i]!;
  }
  v[12] = (v[12]! ^ t) >>> 0;
  v[13] = (v[13]! ^ Math.floor(t / TWO_32)) >>> 0;
  if (last) v[14] = ~v[14]! >>> 0;
  const g = (a: number, b: number, c: number, d: number, x: number, y: number) => {
    v[a] = v[a]! + v[b]! + x;
    v[d] = rotr(v[d]! ^ v[a]!, 16);
    v[c] = v[c]! + v[d]!;
    v[b] = rotr(v[b]! ^ v[c]!, 12);
    v[a] = v[a]! + v[b]! + y;
    v[d] = rotr(v[d]! ^ v[a]!, 8);
    v[c] = v[c]! + v[d]!;
    v[b] = rotr(v[b]! ^ v[c]!, 7);
  };
  for (const s of SIGMA) {
    g(0, 4, 8, 12, m[s[0]]!, m[s[1]]!);
    g(1, 5, 9, 13, m[s[2]]!, m[s[3]]!);
    g(2, 6, 10, 14, m[s[4]]!, m[s[5]]!);
    g(3, 7, 11, 15, m[s[6]]!, m[s[7]]!);
    g(0, 5, 10, 15, m[s[8]]!, m[s[9]]!);
    g(1, 6, 11, 12, m[s[10]]!, m[s[11]]!);
    g(2, 7, 8, 13, m[s[12]]!, m[s[13]]!);
    g(3, 4, 9, 14, m[s[14]]!, m[s[15]]!);
  }
  for (let i = 0; i < 8; i++) h[i] = h[i]! ^ v[i]! ^ v[i + 8]!;
};

/** BLAKE2s-256 of the parts, concatenated (unkeyed). */
export const blake2s = (...parts: Uint8Array[]): Buffer => {
  const data = Buffer.concat(parts);
  const h = new Uint32Array(BLAKE2S_IV);
  h[0] = h[0]! ^ 0x01010000 ^ BLAKE2S_OUT;
  let at = 0;
  // Every full block but the last is compressed as not-final; the last (padded) one is final.
  while (data.length - at > BLAKE2S_BLOCK) {
    at += BLAKE2S_BLOCK;
    blake2sCompress(h, data.subarray(at - BLAKE2S_BLOCK, at), at, false);
  }
  const last = new Uint8Array(BLAKE2S_BLOCK);
  last.set(data.subarray(at));
  blake2sCompress(h, last, data.length, true);
  const out = Buffer.alloc(BLAKE2S_OUT);
  for (let i = 0; i < 8; i++) out.writeUInt32LE(h[i]!, 4 * i);
  return out;
};

/** HMAC (RFC 2104) over BLAKE2s-256, block size 64, as Noise's `HMAC-HASH`. */
export const hmacBlake2s = (key: Uint8Array, ...parts: Uint8Array[]): Buffer => {
  const k = new Uint8Array(BLAKE2S_BLOCK);
  k.set(key.length > BLAKE2S_BLOCK ? blake2s(key) : key);
  const ipad = new Uint8Array(BLAKE2S_BLOCK);
  const opad = new Uint8Array(BLAKE2S_BLOCK);
  for (let i = 0; i < BLAKE2S_BLOCK; i++) {
    ipad[i] = k[i]! ^ 0x36;
    opad[i] = k[i]! ^ 0x5c;
  }
  const inner = blake2s(ipad, ...parts);
  k.fill(0);
  ipad.fill(0);
  const out = blake2s(opad, inner);
  opad.fill(0);
  inner.fill(0);
  return out;
};

const CHACHA_BLOCK = 64;
/** "expand 32-byte k" */
const SIGMA_CHACHA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574] as const;

const chachaBlock = (key: Uint32Array, counter: number, nonce: Uint32Array, out: Uint8Array): void => {
  const s = new Uint32Array(16);
  s.set(SIGMA_CHACHA, 0);
  s.set(key, 4);
  s[12] = counter;
  s.set(nonce, 13);
  const x = new Uint32Array(s);
  const qr = (a: number, b: number, c: number, d: number) => {
    x[a] = x[a]! + x[b]!;
    x[d] = rotl(x[d]! ^ x[a]!, 16);
    x[c] = x[c]! + x[d]!;
    x[b] = rotl(x[b]! ^ x[c]!, 12);
    x[a] = x[a]! + x[b]!;
    x[d] = rotl(x[d]! ^ x[a]!, 8);
    x[c] = x[c]! + x[d]!;
    x[b] = rotl(x[b]! ^ x[c]!, 7);
  };
  for (let i = 0; i < 10; i++) {
    qr(0, 4, 8, 12);
    qr(1, 5, 9, 13);
    qr(2, 6, 10, 14);
    qr(3, 7, 11, 15);
    qr(0, 5, 10, 15);
    qr(1, 6, 11, 12);
    qr(2, 7, 8, 13);
    qr(3, 4, 9, 14);
  }
  for (let i = 0; i < 16; i++) {
    const w = (x[i]! + s[i]!) >>> 0;
    out[4 * i] = w & 0xff;
    out[4 * i + 1] = (w >>> 8) & 0xff;
    out[4 * i + 2] = (w >>> 16) & 0xff;
    out[4 * i + 3] = w >>> 24;
  }
  x.fill(0);
  s.fill(0);
};

const words = (b: Uint8Array): Uint32Array => {
  const w = new Uint32Array(b.length / 4);
  for (let i = 0; i < w.length; i++) w[i] = b[4 * i]! | (b[4 * i + 1]! << 8) | (b[4 * i + 2]! << 16) | (b[4 * i + 3]! << 24);
  return w;
};

/** ChaCha20 (RFC 8439 §2.4): `input` XOR the keystream from block `counter` on. */
export const chacha20 = (key: Uint8Array, nonce: Uint8Array, counter: number, input: Uint8Array): Buffer => {
  const k = words(key);
  const n = words(nonce);
  const out = Buffer.alloc(input.length);
  const ks = new Uint8Array(CHACHA_BLOCK);
  for (let at = 0, c = counter; at < input.length; at += CHACHA_BLOCK, c++) {
    chachaBlock(k, c >>> 0, n, ks);
    const end = Math.min(CHACHA_BLOCK, input.length - at);
    for (let i = 0; i < end; i++) out[at + i] = input[at + i]! ^ ks[i]!;
  }
  k.fill(0);
  ks.fill(0);
  return out;
};

const add1305 = (h: Uint32Array, c: Uint32Array): void => {
  let u = 0;
  for (let j = 0; j < 17; j++) {
    u += h[j]! + c[j]!;
    h[j] = u & 255;
    u >>>= 8;
  }
};
const MINUS_P = new Uint32Array([5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 252]);

/** Poly1305 (RFC 8439 §2.5) of `m` under the one-time 32-byte key `k`. */
export const poly1305 = (m: Uint8Array, k: Uint8Array): Buffer => {
  const r = new Uint32Array(17);
  const h = new Uint32Array(17);
  const c = new Uint32Array(17);
  const g = new Uint32Array(17);
  const x = new Float64Array(17);
  for (let j = 0; j < 16; j++) r[j] = k[j]!;
  r[3] = r[3]! & 15;
  r[4] = r[4]! & 252;
  r[7] = r[7]! & 15;
  r[8] = r[8]! & 252;
  r[11] = r[11]! & 15;
  r[12] = r[12]! & 252;
  r[15] = r[15]! & 15;
  let at = 0;
  let n = m.length;
  while (n > 0) {
    c.fill(0);
    let j = 0;
    for (; j < 16 && j < n; j++) c[j] = m[at + j]!;
    c[j] = 1;
    at += j;
    n -= j;
    add1305(h, c);
    for (let i = 0; i < 17; i++) {
      let sum = 0;
      for (let jj = 0; jj < 17; jj++) sum += h[jj]! * (jj <= i ? r[i - jj]! : 320 * r[i + 17 - jj]!);
      x[i] = sum;
    }
    for (let i = 0; i < 17; i++) h[i] = x[i]!;
    let u = 0;
    for (let jj = 0; jj < 16; jj++) {
      u += h[jj]!;
      h[jj] = u & 255;
      u >>>= 8;
    }
    u += h[16]!;
    h[16] = u & 3;
    u = 5 * (u >>> 2);
    for (let jj = 0; jj < 16; jj++) {
      u += h[jj]!;
      h[jj] = u & 255;
      u >>>= 8;
    }
    u += h[16]!;
    h[16] = u;
  }
  g.set(h);
  add1305(h, MINUS_P);
  // h − p is negative (its top bit set): keep the original h; else h − p. No branch on the secret.
  const s = -(h[16]! >>> 7);
  for (let j = 0; j < 17; j++) h[j] = h[j]! ^ (s & (g[j]! ^ h[j]!));
  c.fill(0);
  for (let j = 0; j < 16; j++) c[j] = k[j + 16]!;
  add1305(h, c);
  const out = Buffer.alloc(16);
  for (let j = 0; j < 16; j++) out[j] = h[j]!;
  r.fill(0);
  h.fill(0);
  g.fill(0);
  c.fill(0);
  x.fill(0);
  return out;
};

const TAG_BYTES = 16;
const pad16 = (n: number): Buffer => Buffer.alloc((16 - (n % 16)) % 16);
const lengths = (ad: number, ct: number): Buffer => {
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(BigInt(ad), 0);
  b.writeBigUInt64LE(BigInt(ct), 8);
  return b;
};
const tagOf = (key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, ct: Uint8Array): Buffer => {
  const otk = chacha20(key, nonce, 0, new Uint8Array(32));
  const tag = poly1305(Buffer.concat([ad, pad16(ad.length), ct, pad16(ct.length), lengths(ad.length, ct.length)]), otk);
  otk.fill(0);
  return tag;
};

/** AEAD_CHACHA20_POLY1305 (RFC 8439 §2.8): ciphertext ‖ 16-byte tag. */
export const chachaPolySeal = (key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, plaintext: Uint8Array): Buffer => {
  const ct = chacha20(key, nonce, 1, plaintext);
  return Buffer.concat([ct, tagOf(key, nonce, ad, ct)]);
};

/** The plaintext, or undefined when the tag does not verify (compared in constant time). */
export const chachaPolyOpen = (key: Uint8Array, nonce: Uint8Array, ad: Uint8Array, sealed: Uint8Array): Buffer | undefined => {
  if (sealed.length < TAG_BYTES) return undefined;
  const ct = sealed.subarray(0, sealed.length - TAG_BYTES);
  const want = tagOf(key, nonce, ad, ct);
  let diff = 0;
  for (let i = 0; i < TAG_BYTES; i++) diff |= want[i]! ^ sealed[ct.length + i]!;
  if (diff !== 0) return undefined;
  return chacha20(key, nonce, 1, ct);
};
