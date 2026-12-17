import { Duplex } from "node:stream";

/*
 * A reliable, ordered byte stream over one UDP path (AFT-551): what the direct path carries the
 * Noise IK bytes on, so the Noise layer sees the same stream the relay's WebSocket gives it.
 *
 * Every direct-path datagram starts `0xAF <type> <token: 8 bytes>`: the token is the one the two
 * ends agreed through the relay room, so a datagram from anyone else is dropped before it is read
 * (the Noise layer above authenticates every byte anyway; the token keeps strangers from even
 * disturbing the stream). STUN datagrams never start with 0xAF, so one socket carries both.
 *
 * - `DATA <seq u32> <payload>` and `FIN <seq u32>` take one sequence number each; the receiver
 *   delivers them in order, keeps those that came early, and answers each with `ACK <next u32> <bitmap>`
 *   (cumulative, plus which later segments it already holds). The sender keeps at most
 *   `UDP_STREAM_WINDOW` segments in flight, resends a hole below a selectively acked segment once a
 *   round trip, and the oldest unacked one after the retransmit timeout (doubling it each time;
 *   Karn's rule for the RTT).
 * - `PING` every `UDP_KEEPALIVE_MS` of quiet keeps the NAT mappings open (answered with an ACK); a
 *   path silent for `UDP_DEAD_MS` is dead and the stream ends with an error (the link redials).
 * - `RST` ends the stream at once (the other end was destroyed).
 * - `PROBE`/`PROBE_ACK` are the punch's (`punch.ts`), not the stream's.
 */

export const DIRECT_MAGIC = 0xaf;
export const DIRECT_TOKEN_BYTES = 8;
export const PacketType = { probe: 1, probeAck: 2, data: 3, ack: 4, fin: 5, ping: 6, rst: 7 } as const;
const HEAD = 2 + DIRECT_TOKEN_BYTES;

/** Payload bytes per DATA datagram: well under the common 1280-byte path MTU with IP and UDP headers. */
export const UDP_SEGMENT_BYTES = 1180;
export const UDP_STREAM_WINDOW = 128;
export const UDP_RTO_INITIAL_MS = 400;
export const UDP_RTO_MIN_MS = 150;
export const UDP_RTO_MAX_MS = 4000;
export const UDP_KEEPALIVE_MS = 10 * 1000;
export const UDP_DEAD_MS = 30 * 1000;
/** A write waits once this much is queued or in flight. */
const HIGH_WATER = 512 * 1024;
/** The selective-ack bitmap covers the whole window. */
const SACK_BYTES = UDP_STREAM_WINDOW / 8;

/** A direct-path datagram: the header, then `body` as is, or a segment's `seq` and payload. */
export const packet = (type: number, token: Uint8Array, body?: Uint8Array | { readonly seq: number; readonly payload?: Uint8Array }): Buffer => {
  const rest =
    body === undefined
      ? Buffer.alloc(0)
      : body instanceof Uint8Array
        ? Buffer.from(body)
        : Buffer.concat([ackBody(body.seq), Buffer.from(body.payload ?? new Uint8Array(0))]);
  const p = Buffer.alloc(HEAD + rest.byteLength);
  p[0] = DIRECT_MAGIC;
  p[1] = type;
  Buffer.from(token).copy(p, 2);
  rest.copy(p, HEAD);
  return p;
};

/** A direct-path datagram carrying `token`: its type and what follows the header; null for anything else. */
export const readPacket = (b: Uint8Array, token: Uint8Array): { readonly type: number; readonly body: Buffer } | null => {
  if (b.byteLength < HEAD || b[0] !== DIRECT_MAGIC) return null;
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  if (!buf.subarray(2, HEAD).equals(Buffer.from(token))) return null;
  return { type: buf[1]!, body: buf.subarray(HEAD) };
};

interface InFlight {
  readonly seq: number;
  readonly packet: Buffer;
  readonly size: number;
  sentAt: number;
  retransmitted: boolean;
  /** The receiver said it has it (selective ack); it stays until the cumulative ack passes it. */
  sacked: boolean;
}

export interface UdpStreamOptions {
  readonly token: Uint8Array;
  /** Sends one datagram to the other end of the path. */
  readonly send: (packet: Buffer) => void;
  /** Called once when the stream is over (the caller closes its socket). */
  readonly onClose?: (() => void) | undefined;
  readonly now?: () => number;
  readonly keepaliveMs?: number;
  readonly deadMs?: number;
}

export interface UdpStream {
  readonly duplex: Duplex;
  /** Feeds a datagram that came from the path (already checked to be from the chosen address). */
  readonly receive: (datagram: Uint8Array) => void;
}

export const makeUdpStream = (o: UdpStreamOptions): UdpStream => {
  const now = o.now ?? Date.now;
  const queue: { type: number; payload: Buffer }[] = [];
  const inFlight: InFlight[] = [];
  const early = new Map<number, { type: number; payload: Buffer }>();
  let nextSeq = 0;
  let expected = 0;
  let queuedBytes = 0;
  let rto = UDP_RTO_INITIAL_MS;
  let srtt: number | undefined;
  let rttvar = 0;
  let lastAck = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastSent = now();
  let lastHeard = now();
  let pendingWrite: (() => void) | undefined;
  let closed = false;
  let ended = false;

  const transmit = (p: Buffer) => {
    lastSent = now();
    if (!closed) o.send(p);
  };

  const arm = () => {
    clearTimeout(timer);
    timer = undefined;
    if (closed || inFlight.length === 0) return;
    timer = setTimeout(onTimeout, rto);
  };

  /** Resends a segment (Karn: its ACK gives no RTT sample). */
  const resend = (seg: InFlight) => {
    seg.retransmitted = true;
    seg.sentAt = now();
    transmit(seg.packet);
  };

  const onTimeout = () => {
    const oldest = inFlight.find((s) => !s.sacked);
    if (oldest === undefined || closed) return;
    rto = Math.min(rto * 2, UDP_RTO_MAX_MS);
    resend(oldest);
    arm();
  };

  const releaseWriter = () => {
    if (pendingWrite !== undefined && queuedBytes < HIGH_WATER) {
      const done = pendingWrite;
      pendingWrite = undefined;
      done();
    }
  };

  const pump = () => {
    while (!closed && inFlight.length < UDP_STREAM_WINDOW && queue.length > 0) {
      const next = queue.shift()!;
      const seq = nextSeq++;
      const p = packet(next.type, o.token, { seq, payload: next.payload });
      inFlight.push({ seq, packet: p, size: next.payload.byteLength, sentAt: now(), retransmitted: false, sacked: false });
      transmit(p);
    }
    if (timer === undefined) arm();
  };

  const onAck = (next: number, sack: Buffer) => {
    let sample: number | undefined;
    if (next > lastAck) {
      lastAck = next;
      while (inFlight.length > 0 && inFlight[0]!.seq < next) {
        const seg = inFlight.shift()!;
        queuedBytes -= seg.size;
        if (!seg.retransmitted) sample = now() - seg.sentAt;
      }
      clearTimeout(timer);
      timer = undefined;
    }
    // Selective acks: what arrived beyond `next`; a hole below the highest of them was lost
    // (resent at most once a round trip).
    let highest = -1;
    for (const seg of inFlight) {
      const bit = seg.seq - next - 1;
      if (bit < 0 || bit >= sack.byteLength * 8) continue;
      if ((sack[bit >>> 3]! >>> (bit & 7)) & 1) {
        if (!seg.sacked && !seg.retransmitted) sample = now() - seg.sentAt;
        seg.sacked = true;
        highest = Math.max(highest, seg.seq);
      }
    }
    if (sample !== undefined) {
      if (srtt === undefined) {
        srtt = sample;
        rttvar = sample / 2;
      } else {
        rttvar = 0.75 * rttvar + 0.25 * Math.abs(srtt - sample);
        srtt = 0.875 * srtt + 0.125 * sample;
      }
      rto = Math.min(UDP_RTO_MAX_MS, Math.max(UDP_RTO_MIN_MS, srtt + 4 * rttvar));
    }
    const roundTrip = srtt ?? UDP_RTO_MIN_MS;
    for (const seg of inFlight) {
      if (seg.seq >= highest) break;
      if (!seg.sacked && now() - seg.sentAt > roundTrip) resend(seg);
    }
    pump();
    if (timer === undefined) arm();
    releaseWriter();
    if (ended && inFlight.length === 0 && queue.length === 0) finish();
  };

  let remoteFinished = false;
  const deliver = (type: number, payload: Buffer) => {
    if (type === PacketType.fin) {
      remoteFinished = true;
      duplex.push(null);
      return;
    }
    if (payload.byteLength > 0) duplex.push(payload);
  };

  const onSegment = (type: number, seq: number, payload: Buffer) => {
    if (seq === expected) {
      expected += 1;
      deliver(type, payload);
      for (let n = early.get(expected); n !== undefined; n = early.get(expected)) {
        early.delete(expected);
        expected += 1;
        deliver(n.type, n.payload);
      }
    } else if (seq > expected && seq < expected + UDP_STREAM_WINDOW * 2 && !early.has(seq)) {
      early.set(seq, { type, payload: Buffer.from(payload) });
    }
    sendAck();
  };

  /** `ACK <next> <bitmap>`: bit i of the bitmap says segment next+1+i is already here. */
  const sendAck = () => {
    const body = Buffer.alloc(4 + SACK_BYTES);
    body.writeUInt32BE(expected >>> 0, 0);
    for (const seq of early.keys()) {
      const bit = seq - expected - 1;
      if (bit >= 0 && bit < SACK_BYTES * 8) body[4 + (bit >>> 3)]! |= 1 << (bit & 7);
    }
    transmit(packet(PacketType.ack, o.token, body));
  };

  const receive = (datagram: Uint8Array) => {
    if (closed) return;
    const p = readPacket(datagram, o.token);
    if (p === null) return;
    lastHeard = now();
    switch (p.type) {
      case PacketType.data:
      case PacketType.fin:
        if (p.body.byteLength >= 4 && !remoteFinished) onSegment(p.type, p.body.readUInt32BE(0), p.body.subarray(4));
        else if (remoteFinished) sendAck();
        return;
      case PacketType.ack:
        if (p.body.byteLength >= 4) onAck(p.body.readUInt32BE(0), p.body.subarray(4));
        return;
      case PacketType.ping:
        sendAck();
        return;
      case PacketType.rst:
        // Like the relay's socket closing: the stream ends (no error for nobody to catch).
        hangUp();
        return;
      default:
        // A late PROBE or PROBE_ACK from the punch: harmless.
        return;
    }
  };

  const keepalive = setInterval(
    () => {
      if (closed) return;
      if (now() - lastHeard > (o.deadMs ?? UDP_DEAD_MS)) {
        // A path silent this long is gone: the stream ends and the link redials.
        hangUp();
        return;
      }
      if (now() - lastSent >= (o.keepaliveMs ?? UDP_KEEPALIVE_MS) / 2) transmit(packet(PacketType.ping, o.token));
    },
    Math.max(50, Math.floor((o.keepaliveMs ?? UDP_KEEPALIVE_MS) / 2)),
  );
  keepalive.unref?.();

  /** The other end is gone: what it sent is delivered, then the stream ends and closes. */
  const hangUp = () => {
    finish();
    if (!remoteFinished) duplex.push(null);
    duplex.destroy();
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearInterval(keepalive);
    o.onClose?.();
  };

  const duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, done) {
      for (let at = 0; at < chunk.byteLength; at += UDP_SEGMENT_BYTES) {
        const payload = chunk.subarray(at, Math.min(chunk.byteLength, at + UDP_SEGMENT_BYTES));
        queue.push({ type: PacketType.data, payload });
        queuedBytes += payload.byteLength;
      }
      pump();
      if (queuedBytes >= HIGH_WATER) pendingWrite = () => done();
      else done();
    },
    final(done) {
      queue.push({ type: PacketType.fin, payload: Buffer.alloc(0) });
      ended = true;
      pump();
      done();
    },
    destroy(error, done) {
      if (!closed) {
        // Tell the other end at once (best effort), unless both sides already finished cleanly.
        if (!(ended && remoteFinished && inFlight.length === 0)) o.send(packet(PacketType.rst, o.token));
        finish();
      }
      done(error);
    },
  });
  duplex.once("end", () => {
    if (ended && inFlight.length === 0) duplex.destroy();
  });

  return { duplex, receive };
};

const ackBody = (next: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(next >>> 0, 0);
  return b;
};
