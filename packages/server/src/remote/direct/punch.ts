import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { bindingRequest, isStun, parseBindingResponse } from "./stun.js";
import { DIRECT_TOKEN_BYTES, makeUdpStream, PacketType, packet, readPacket } from "./udp-stream.js";

/*
 * The direct path's punch (AFT-551): UDP hole punching between a device and the host Mac, with the
 * relay room as the signalling channel.
 *
 * 1. Each end opens a fresh UDP socket and gathers its candidates: its own interface addresses at
 *    the socket's port, and the address a public STUN server saw it come from (its NAT's mapping).
 * 2. The device sends `{ v, token, candidates }` as a relay `signal`; the host answers with its own
 *    `{ v, candidates }`. The token (8 random bytes) marks every direct-path datagram of this session.
 * 3. Both send PROBEs to every candidate of the other every `PUNCH_INTERVAL_MS`: each opens its own
 *    NAT toward the other, and a PROBE that gets through is answered with a PROBE_ACK. The device
 *    takes the first address a PROBE_ACK came from; the host takes the address the first stream
 *    datagram comes from. Either gives up after `PUNCH_TIMEOUT_MS` and the session stays relayed.
 *
 * Works through most home and mobile NATs (endpoint-independent mapping); a symmetric NAT maps each
 * destination to another port, so the address STUN saw is not the one the other end must reach, and
 * against a filtering NAT on the other side the punch times out: the relay stays the route.
 */

export const DIRECT_SIGNAL_VERSION = 1;
export const PUNCH_INTERVAL_MS = 100;
/** How long the device waits for a direct path before it keeps the relay (from the room's `ready`). */
export const PUNCH_TIMEOUT_MS = 2500;
/** How long STUN gathering may take (then the interface addresses go alone). */
export const GATHER_TIMEOUT_MS = 700;
/** The host waits this long for the device's first stream datagram after answering its signal. */
export const HOST_WAIT_MS = PUNCH_TIMEOUT_MS + 3000;
/** The `remoteAddress` a direct-path stream carries (presence and the link show it as Direct). */
export const DIRECT_PATH_ADDRESS = "relay-direct";
export const DEFAULT_STUN_SERVERS: readonly StunServer[] = [
  { host: "stun.cloudflare.com", port: 3478 },
  { host: "stun.l.google.com", port: 19302 },
];
const MAX_CANDIDATES = 8;
/** A PROBE or PROBE_ACK says which end sent it, so an end never answers or picks its own. */
const ROLE_DEVICE = Uint8Array.of(0);
const ROLE_HOST = Uint8Array.of(1);

export interface StunServer {
  readonly host: string;
  readonly port: number;
}
export interface Candidate {
  readonly ip: string;
  readonly port: number;
}
export interface Rinfo {
  readonly address: string;
  readonly port: number;
}

/** One UDP socket (real: `dgram`; tests: a fake network with NATs). */
export interface Datagram {
  send(data: Uint8Array, port: number, address: string): void;
  onMessage(listener: (data: Buffer, from: Rinfo) => void): void;
  /** The local port it is bound to. */
  port(): number;
  close(): void;
}
/** Where the direct path's sockets come from. */
export interface DirectNet {
  open(): Promise<Datagram>;
  /** This machine's IPv4 interface addresses (not loopback). */
  localAddresses(): readonly string[];
  readonly stunServers: readonly StunServer[];
}

export interface ClientSignal {
  readonly v: number;
  readonly token: string;
  readonly candidates: readonly Candidate[];
}
export interface HostSignal {
  readonly v: number;
  readonly candidates: readonly Candidate[];
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * AFT-575: rejects invalid octets and non-peer IPv4 ranges (loopback 127/8, unspecified 0/8,
 * link-local 169.254/16, multicast/reserved >= 224) so a signal cannot make the host probe itself
 * or broadcast/multicast addresses.
 */
const isRoutableCandidateIpv4 = (ip: string): boolean => {
  const m = IPV4.exec(ip);
  if (m === null) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 0 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  return true;
};

const isCandidate = (x: unknown): x is Candidate => {
  const c = x as Candidate;
  return typeof c === "object" && c !== null && typeof c.ip === "string" && isRoutableCandidateIpv4(c.ip) && Number.isInteger(c.port) && c.port > 0 && c.port < 65536;
};
const candidatesOf = (x: unknown): Candidate[] | null => (Array.isArray(x) ? x.filter(isCandidate).slice(0, MAX_CANDIDATES) : null);

export const parseClientSignal = (d: unknown): ClientSignal | null => {
  const s = d as Partial<ClientSignal> | null;
  if (typeof s !== "object" || s === null || s.v !== DIRECT_SIGNAL_VERSION || typeof s.token !== "string") return null;
  const token = Buffer.from(s.token, "base64url");
  const candidates = candidatesOf(s.candidates);
  return token.byteLength === DIRECT_TOKEN_BYTES && candidates !== null ? { v: s.v, token: s.token, candidates } : null;
};
export const parseHostSignal = (d: unknown): HostSignal | null => {
  const s = d as Partial<HostSignal> | null;
  if (typeof s !== "object" || s === null || s.v !== DIRECT_SIGNAL_VERSION) return null;
  const candidates = candidatesOf(s.candidates);
  return candidates === null ? null : { v: s.v, candidates };
};

const key = (c: Rinfo | Candidate): string => `${"ip" in c ? c.ip : c.address}:${c.port}`;

/**
 * Datagrams of one socket, split: STUN answers to `stun`, direct-path ones to whoever listens now
 * (the punch, then the stream).
 */
const demux = (sock: Datagram) => {
  let stun: (data: Buffer) => void = () => undefined;
  let path: (data: Buffer, from: Rinfo) => void = () => undefined;
  sock.onMessage((data, from) => (isStun(data) ? stun(data) : path(data, from)));
  return {
    onStun: (f: typeof stun) => (stun = f),
    onPath: (f: typeof path) => (path = f),
  };
};

/** This socket's candidates: interface addresses at its port, then what STUN saw (each once). */
export const gather = async (net: DirectNet, sock: Datagram, mux: ReturnType<typeof demux>, timeoutMs = GATHER_TIMEOUT_MS): Promise<Candidate[]> => {
  const own = net.localAddresses().map((ip) => ({ ip, port: sock.port() }));
  const seen = await new Promise<Candidate | undefined>((resolve) => {
    if (net.stunServers.length === 0) return resolve(undefined);
    const asks = net.stunServers.map(() => bindingRequest());
    const send = () => {
      net.stunServers.forEach((s, i) => {
        try {
          sock.send(asks[i]!.packet, s.port, s.host);
        } catch {
          // An unresolvable server: the others may answer.
        }
      });
    };
    const resends = [setTimeout(send, timeoutMs / 3), setTimeout(send, (2 * timeoutMs) / 3)];
    const timer = setTimeout(() => done(undefined), timeoutMs);
    const done = (c: Candidate | undefined) => {
      clearTimeout(timer);
      for (const r of resends) clearTimeout(r);
      mux.onStun(() => undefined);
      resolve(c);
    };
    mux.onStun((data) => {
      for (const ask of asks) {
        const mapped = parseBindingResponse(data, ask.txid);
        if (mapped !== null) return done(mapped);
      }
    });
    send();
  });
  const all = seen === undefined ? own : [...own, seen];
  const unique = new Map(all.map((c) => [key(c), c]));
  return [...unique.values()].slice(0, MAX_CANDIDATES);
};

/** A direct-path stream as a duplex, with the address the link and presence read (`DIRECT_PATH_ADDRESS`). */
const asDirect = (duplex: Duplex): Duplex => {
  Object.defineProperty(duplex, "remoteAddress", { value: DIRECT_PATH_ADDRESS, enumerable: true });
  return duplex;
};

/** Whether a dialed socket runs on a direct path (`connect`'s route kind; the host's presence). */
export const isDirectPath = (socket: object): boolean => (socket as { remoteAddress?: unknown }).remoteAddress === DIRECT_PATH_ADDRESS;

export interface ClientPunch {
  /** The signal to send through the room. */
  readonly signal: ClientSignal;
  /** Runs the punch once the host's signal is in: a direct stream, or null (the relay stays). */
  readonly connect: (host: HostSignal) => Promise<Duplex | null>;
  /** Gives up (no host signal came): closes the socket. */
  readonly cancel: () => void;
}

/** The device's side: opens a socket and gathers; `connect` punches toward the host's candidates. */
export const startClientPunch = async (net: DirectNet, o: { readonly timeoutMs?: number; readonly startedAt?: number } = {}): Promise<ClientPunch> => {
  const started = o.startedAt ?? Date.now();
  const sock = await net.open();
  const mux = demux(sock);
  const token = randomBytes(DIRECT_TOKEN_BYTES);
  const candidates = await gather(net, sock, mux);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    sock.close();
  };
  const connect = (host: HostSignal): Promise<Duplex | null> =>
    new Promise((resolve) => {
      if (closed || host.candidates.length === 0) {
        close();
        return resolve(null);
      }
      const probe = packet(PacketType.probe, token, ROLE_DEVICE);
      const tick = () => {
        for (const c of host.candidates) sock.send(probe, c.port, c.ip);
      };
      const interval = setInterval(tick, PUNCH_INTERVAL_MS);
      const left = Math.max(0, (o.timeoutMs ?? PUNCH_TIMEOUT_MS) - (Date.now() - started));
      const timer = setTimeout(() => {
        clearInterval(interval);
        close();
        resolve(null);
      }, left);
      mux.onPath((data, from) => {
        const p = readPacket(data, token);
        if (p === null) return;
        // Only the host's: a candidate that is this very socket (two homes on the same private address) never wins.
        if (p.body[0] !== ROLE_HOST[0]) return;
        if (p.type === PacketType.probe) sock.send(packet(PacketType.probeAck, token, ROLE_DEVICE), from.port, from.address);
        if (p.type !== PacketType.probeAck) return;
        clearInterval(interval);
        clearTimeout(timer);
        const stream = makeUdpStream({ token, send: (d) => sock.send(d, from.port, from.address), onClose: close });
        mux.onPath((d, f) => {
          if (f.address === from.address && f.port === from.port) stream.receive(d);
        });
        // Tells the host which address won before the first Noise bytes do.
        sock.send(packet(PacketType.ping, token), from.port, from.address);
        resolve(asDirect(stream.duplex));
      });
      tick();
    });
  return { signal: { v: DIRECT_SIGNAL_VERSION, token: token.toString("base64url"), candidates }, connect, cancel: close };
};

/**
 * The host's side, for one device's signal: opens a socket, gathers, answers through `reply`, and
 * punches toward the device. `onStream` gets the stream once the device's first stream datagram
 * arrives; nothing comes when the device kept the relay (the socket closes after `HOST_WAIT_MS`).
 */
export const answerClientPunch = async (
  net: DirectNet,
  client: ClientSignal,
  reply: (signal: HostSignal) => void,
  onStream: (duplex: Duplex) => void,
  o: { readonly waitMs?: number } = {},
): Promise<void> => {
  const sock = await net.open();
  const mux = demux(sock);
  const token = Buffer.from(client.token, "base64url");
  const candidates = await gather(net, sock, mux);
  reply({ v: DIRECT_SIGNAL_VERSION, candidates });
  const probe = packet(PacketType.probe, token, ROLE_HOST);
  const tick = () => {
    for (const c of client.candidates) sock.send(probe, c.port, c.ip);
  };
  const interval = setInterval(tick, PUNCH_INTERVAL_MS);
  const timer = setTimeout(() => {
    clearInterval(interval);
    sock.close();
  }, o.waitMs ?? HOST_WAIT_MS);
  mux.onPath((data, from) => {
    const p = readPacket(data, token);
    if (p === null) return;
    if (p.type === PacketType.probe) {
      if (p.body[0] === ROLE_DEVICE[0]) sock.send(packet(PacketType.probeAck, token, ROLE_HOST), from.port, from.address);
      return;
    }
    if (p.type !== PacketType.data && p.type !== PacketType.ping) return;
    // The device chose this address: the stream lives there from now on.
    clearInterval(interval);
    clearTimeout(timer);
    const stream = makeUdpStream({ token, send: (d) => sock.send(d, from.port, from.address), onClose: () => sock.close() });
    mux.onPath((d, f) => {
      if (f.address === from.address && f.port === from.port) stream.receive(d);
    });
    stream.receive(data);
    onStream(asDirect(stream.duplex));
  });
  tick();
};
