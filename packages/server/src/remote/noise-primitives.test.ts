import { createCipheriv, createHash, createHmac, getCiphers, getHashes, randomBytes } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { blake2s, chacha20, chachaPolyOpen, chachaPolySeal, hmacBlake2s, poly1305 } from "./noise-primitives.js";

/** The TypeScript BLAKE2s and ChaCha20-Poly1305 Noise uses where `node:crypto` lacks them (Electron). */

const hex = (s: string) => Buffer.from(s.replace(/\s/g, ""), "hex");
const NATIVE = getHashes().includes("blake2s256") && getCiphers().includes("chacha20-poly1305");

test("BLAKE2s-256 matches RFC 7693 (\"abc\") and the empty-input digest", () => {
  expect(blake2s(Buffer.from("abc")).toString("hex")).toBe("508c5e8c327c14e2e1a72ba34eeb452f37458b209ed63a294d999b4c86675982");
  expect(blake2s(Buffer.alloc(0)).toString("hex")).toBe("69217a3079908094e11121d042354a7c1f55b6482ca1a51e1b250dfd1ed0eef9");
});

test("Poly1305, ChaCha20 and the AEAD match RFC 8439 §2.5.2, §2.4.2 and §2.8.2", () => {
  const polyKey = hex("85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b");
  expect(poly1305(Buffer.from("Cryptographic Forum Research Group"), polyKey).toString("hex")).toBe("a8061dc1305136c6c22b8baf0c0127a9");

  const key = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
  const sunscreen = Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
  const ct = chacha20(key, hex("000000000000004a00000000"), 1, sunscreen);
  expect(ct.subarray(0, 16).toString("hex")).toBe("6e2e359a2568f98041ba0728dd0d6981");

  const aeadKey = hex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
  const nonce = hex("070000004041424344454647");
  const aad = hex("50515253c0c1c2c3c4c5c6c7");
  const sealed = chachaPolySeal(aeadKey, nonce, aad, sunscreen);
  expect(sealed.subarray(sealed.length - 16).toString("hex")).toBe("1ae10b594f09e26a7e902ecbd0600691");
  expect(sealed.subarray(0, 16).toString("hex")).toBe("d31a8d34648e60db7b86afbc53ef7ec2");
  expect(chachaPolyOpen(aeadKey, nonce, aad, sealed)?.equals(sunscreen)).toBe(true);
  const bad = Buffer.from(sealed);
  bad[3]! ^= 0x80;
  expect(chachaPolyOpen(aeadKey, nonce, aad, bad)).toBeUndefined();
  expect(chachaPolyOpen(aeadKey, nonce, Buffer.from("other"), sealed)).toBeUndefined();
});

test.skipIf(!NATIVE)("agrees with node:crypto (OpenSSL) on random inputs of every length around the block sizes", () => {
  for (const n of [0, 1, 15, 16, 17, 63, 64, 65, 127, 128, 129, 1000, 4096, 65_000]) {
    const data = randomBytes(n);
    const key = randomBytes(32);
    expect(blake2s(data).equals(createHash("blake2s256").update(data).digest())).toBe(true);
    for (const k of [key, randomBytes(64), randomBytes(100)]) expect(hmacBlake2s(k, data).equals(createHmac("blake2s256", k).update(data).digest())).toBe(true);
    const nonce = randomBytes(12);
    const ad = randomBytes(n % 40);
    const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    c.setAAD(ad, { plaintextLength: n });
    const body = c.update(data);
    c.final();
    expect(chachaPolySeal(key, nonce, ad, data).equals(Buffer.concat([body, c.getAuthTag()]))).toBe(true);
  }
});
