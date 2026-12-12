import { readFileSync } from "node:fs";
import { expect, test, vi } from "vite-plus/test";
import { IkInitiator, IkResponder, x25519FromPrivate, x25519Generate } from "./noise.js";

/*
 * Main is red, part 2: the app's server runs in Electron, whose Node is built on BoringSSL. BoringSSL
 * has no `blake2s256` digest and no `chacha20-poly1305` cipher, so every Noise handshake threw
 * ("Digest method not supported") and the host dropped every Mac's connection: a Mac-kind link stayed
 * "connecting". Here `node:crypto` is made to look like Electron's (both missing, asking for them
 * throws as BoringSSL does), and Noise must still match the published cacophony vector.
 */
vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:crypto")>();
  const unsupported = (what: string) => {
    throw new Error(what);
  };
  return {
    ...real,
    getHashes: () => real.getHashes().filter((h) => !h.toLowerCase().includes("blake2")),
    getCiphers: () => real.getCiphers().filter((c) => !c.toLowerCase().includes("chacha")),
    createHash: (alg: string, ...rest: unknown[]) => (alg.toLowerCase().includes("blake2") ? unsupported("Digest method not supported") : Reflect.apply(real.createHash, real, [alg, ...rest])),
    createHmac: (alg: string, ...rest: unknown[]) => (alg.toLowerCase().includes("blake2") ? unsupported("Invalid digest: " + alg) : Reflect.apply(real.createHmac, real, [alg, ...rest])),
    createCipheriv: (alg: string, ...rest: unknown[]) => (alg.toLowerCase().includes("chacha") ? unsupported("Unknown cipher") : Reflect.apply(real.createCipheriv, real, [alg, ...rest])),
    createDecipheriv: (alg: string, ...rest: unknown[]) => (alg.toLowerCase().includes("chacha") ? unsupported("Unknown cipher") : Reflect.apply(real.createDecipheriv, real, [alg, ...rest])),
  };
});

interface Vector {
  readonly init_prologue: string;
  readonly init_static: string;
  readonly init_ephemeral: string;
  readonly resp_prologue: string;
  readonly resp_static: string;
  readonly resp_ephemeral: string;
  readonly handshake_hash: string;
  readonly messages: ReadonlyArray<{ readonly payload: string; readonly ciphertext: string }>;
}
const vector = JSON.parse(readFileSync(new URL("./noise-vectors.json", import.meta.url), "utf8")) as Vector;
const hex = (s: string) => Buffer.from(s, "hex");
const EMPTY = Buffer.alloc(0);

test("without BLAKE2s and ChaCha20-Poly1305 in node:crypto (Electron's BoringSSL), Noise still matches the cacophony vector", () => {
  const is = x25519FromPrivate(hex(vector.init_static));
  const rsKp = x25519FromPrivate(hex(vector.resp_static));
  const initiator = new IkInitiator({ prologue: hex(vector.init_prologue), s: is, rs: rsKp.publicKey, e: x25519FromPrivate(hex(vector.init_ephemeral)) });
  const responder = new IkResponder({ prologue: hex(vector.resp_prologue), s: rsKp, e: x25519FromPrivate(hex(vector.resp_ephemeral)) });
  const [p0, p1] = [hex(vector.messages[0]!.payload), hex(vector.messages[1]!.payload)];

  const m1 = initiator.writeMessage1(p0);
  expect(m1.toString("hex")).toBe(vector.messages[0]!.ciphertext);
  expect(responder.readMessage1(m1).payload.equals(p0)).toBe(true);
  const w2 = responder.writeMessage2(p1);
  expect(w2.message.toString("hex")).toBe(vector.messages[1]!.ciphertext);
  const r2 = initiator.readMessage2(w2.message);
  expect(r2.session.handshakeHash.toString("hex")).toBe(vector.handshake_hash);

  for (let i = 2; i < vector.messages.length; i++) {
    const payload = hex(vector.messages[i]!.payload);
    const [from, to] = i % 2 === 0 ? [r2.session, w2.session] : [w2.session, r2.session];
    const sealed = from.send.encryptWithAd(EMPTY, payload);
    expect(sealed.toString("hex")).toBe(vector.messages[i]!.ciphertext);
    expect(to.recv.decryptWithAd(EMPTY, sealed).equals(payload)).toBe(true);
  }
});

test("without them, a random handshake agrees, a rekey keeps both sides in step, and a flipped byte fails", () => {
  const host = x25519Generate();
  const initiator = new IkInitiator({ prologue: Buffer.from("p"), s: x25519Generate(), rs: host.publicKey });
  const responder = new IkResponder({ prologue: Buffer.from("p"), s: host });
  responder.readMessage1(initiator.writeMessage1(EMPTY));
  const w2 = responder.writeMessage2(undefined);
  const r2 = initiator.readMessage2(w2.message);
  const big = Buffer.alloc(5000, 7);
  expect(w2.session.recv.decryptWithAd(EMPTY, r2.session.send.encryptWithAd(EMPTY, big)).equals(big)).toBe(true);
  r2.session.send.rekey();
  w2.session.recv.rekey();
  const sealed = r2.session.send.encryptWithAd(EMPTY, Buffer.from("after rekey"));
  expect(w2.session.recv.decryptWithAd(EMPTY, sealed).toString()).toBe("after rekey");
  const tampered = Buffer.from(r2.session.send.encryptWithAd(EMPTY, Buffer.from("x")));
  tampered[0]! ^= 1;
  expect(() => w2.session.recv.decryptWithAd(EMPTY, tampered)).toThrow();
});
