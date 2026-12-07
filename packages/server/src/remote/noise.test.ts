import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { IkInitiator, IkResponder, NOISE_PROTOCOL, NoiseError, x25519FromPrivate, x25519Generate } from "./noise.js";

/** Noise spec: the published cacophony vector for exactly this protocol name. */
interface Vector {
  readonly protocol_name: string;
  readonly init_prologue: string;
  readonly init_static: string;
  readonly init_ephemeral: string;
  readonly init_remote_static: string;
  readonly resp_prologue: string;
  readonly resp_static: string;
  readonly resp_ephemeral: string;
  readonly handshake_hash: string;
  readonly messages: ReadonlyArray<{ readonly payload: string; readonly ciphertext: string }>;
}
const vector = JSON.parse(readFileSync(new URL("./noise-vectors.json", import.meta.url), "utf8")) as Vector;
const hex = (s: string) => Buffer.from(s, "hex");
const msg = (i: number) => {
  const m = vector.messages[i];
  if (m === undefined) throw new Error(`no message ${i}`);
  return { payload: hex(m.payload), ciphertext: hex(m.ciphertext) };
};

test("the vector is the IK BLAKE2s one", () => {
  expect(vector.protocol_name).toBe(NOISE_PROTOCOL);
  expect(vector.messages.length).toBeGreaterThanOrEqual(4);
});

test("matches the cacophony vector: both handshake messages, the hash and every transport message", () => {
  const is = x25519FromPrivate(hex(vector.init_static));
  const rsKp = x25519FromPrivate(hex(vector.resp_static));
  expect(rsKp.publicKey.toString("hex")).toBe(vector.init_remote_static);
  const initiator = new IkInitiator({ prologue: hex(vector.init_prologue), s: is, rs: rsKp.publicKey, e: x25519FromPrivate(hex(vector.init_ephemeral)) });
  const responder = new IkResponder({ prologue: hex(vector.resp_prologue), s: rsKp, e: x25519FromPrivate(hex(vector.resp_ephemeral)) });

  const m1 = initiator.writeMessage1(msg(0).payload);
  expect(m1.toString("hex")).toBe(msg(0).ciphertext.toString("hex"));
  const r1 = responder.readMessage1(m1);
  expect(r1.payload.equals(msg(0).payload)).toBe(true);
  expect(r1.remoteStatic.equals(is.publicKey)).toBe(true);

  const w2 = responder.writeMessage2(msg(1).payload);
  expect(w2.message.toString("hex")).toBe(msg(1).ciphertext.toString("hex"));
  const r2 = initiator.readMessage2(w2.message);
  expect(r2.payload.equals(msg(1).payload)).toBe(true);
  expect(r2.session.handshakeHash.toString("hex")).toBe(vector.handshake_hash);
  expect(w2.session.handshakeHash.toString("hex")).toBe(vector.handshake_hash);

  const empty = Buffer.alloc(0);
  for (let i = 2; i < vector.messages.length; i++) {
    const { payload, ciphertext } = msg(i);
    // Even messages go initiator → responder, odd ones back.
    const [from, to] = i % 2 === 0 ? [r2.session, w2.session] : [w2.session, r2.session];
    expect(from.send.encryptWithAd(empty, payload).toString("hex")).toBe(ciphertext.toString("hex"));
    expect(to.recv.decryptWithAd(empty, ciphertext).equals(payload)).toBe(true);
  }
});

const pair = (prologue = Buffer.from("p")) => {
  const client = x25519Generate();
  const host = x25519Generate();
  return { client, host, initiator: new IkInitiator({ prologue, s: client, rs: host.publicKey }), responder: new IkResponder({ prologue, s: host }) };
};

test("a random-key handshake agrees and the transport keys work both ways, also after a rekey", () => {
  const { client, initiator, responder } = pair();
  const r1 = responder.readMessage1(initiator.writeMessage1());
  expect(r1.remoteStatic.equals(client.publicKey)).toBe(true);
  const w2 = responder.writeMessage2();
  const { session } = initiator.readMessage2(w2.message);
  const ad = Buffer.alloc(0);
  expect(w2.session.recv.decryptWithAd(ad, session.send.encryptWithAd(ad, Buffer.from("hi"))).toString()).toBe("hi");
  session.send.rekey();
  w2.session.recv.rekey();
  expect(w2.session.recv.decryptWithAd(ad, session.send.encryptWithAd(ad, Buffer.from("again"))).toString()).toBe("again");
  expect(session.recv.decryptWithAd(ad, w2.session.send.encryptWithAd(ad, Buffer.from("back"))).toString()).toBe("back");
});

test("a tampered message 1 fails; so does a wrong prologue or a responder with another static", () => {
  const a = pair();
  const m1 = a.initiator.writeMessage1();
  m1[40] = (m1[40] ?? 0) ^ 1;
  expect(() => a.responder.readMessage1(m1)).toThrow(NoiseError);

  const b = pair();
  const other = new IkResponder({ prologue: Buffer.from("other"), s: b.host });
  expect(() => other.readMessage1(b.initiator.writeMessage1())).toThrow(NoiseError);

  const c = pair();
  const stranger = new IkResponder({ prologue: Buffer.from("p"), s: x25519Generate() });
  expect(() => stranger.readMessage1(c.initiator.writeMessage1())).toThrow(NoiseError);
});

test("a transport message replayed or reordered fails", () => {
  const { initiator, responder } = pair();
  responder.readMessage1(initiator.writeMessage1());
  const w2 = responder.writeMessage2();
  const { session } = initiator.readMessage2(w2.message);
  const ad = Buffer.alloc(0);
  const one = session.send.encryptWithAd(ad, Buffer.from("1"));
  const two = session.send.encryptWithAd(ad, Buffer.from("2"));
  expect(() => w2.session.recv.decryptWithAd(ad, two)).toThrow(NoiseError);
  expect(w2.session.recv.decryptWithAd(ad, one).toString()).toBe("1");
  expect(() => w2.session.recv.decryptWithAd(ad, one)).toThrow(NoiseError);
});
