import {
  RELAY_CLOSE,
  RELAY_CONNECTION_BYTE_CAP,
  RELAY_MAX_MESSAGE,
  RELAY_MAX_SESSIONS,
  RELAY_MAX_SIGNAL,
  RELAY_MAX_SIGNALS,
  RELAY_PAIR_TIMEOUT_MS,
  RELAY_SID,
  type OpenMessage,
  type RelayTicket,
  parseRelayMessage,
} from "./protocol.ts";
import { randomId, sameString } from "./ticket.ts";

/*
 * One host Mac's room: the whole relay logic, on abstract sockets. Every bit of state lives in the
 * sockets' attachments (what each socket is, its session, its byte count), so a Durable Object that
 * hibernated between two messages rebuilds the room from `getWebSockets()` alone; the Node host
 * keeps the same attachments on its own sockets. Each forwarding socket also counts what it sent,
 * so a host that loses its memory (hibernation) still adds up exact totals: what closed sockets
 * carried (stored at close) plus `live()`.
 */

export type Attachment =
  | { readonly kind: "control"; readonly sub: string }
  | { readonly kind: "client"; readonly sub: string; readonly sid: string; readonly key: string; readonly since: number; readonly paired: boolean; readonly bytes: number; readonly messages: number; readonly signals?: number }
  | { readonly kind: "data"; readonly sid: string; readonly bytes: number; readonly messages: number; readonly signals?: number };

export interface RelaySocket {
  send(data: string | Uint8Array): void;
  close(code: number, reason: string): void;
  attachment(): Attachment | null;
  setAttachment(value: Attachment): void;
}

/** How a socket asks in: a verified ticket, a data socket's `sid` and `key`, or nothing usable. */
export type Admission = { readonly kind: "ticket"; readonly ticket: RelayTicket } | { readonly kind: "data"; readonly sid: string; readonly key: string } | { readonly kind: "none" };

/** What the room counts for the cost guard (the host decides where the numbers go). */
export interface RelayCounters {
  /** Binary messages forwarded, and their bytes. */
  messages: number;
  bytes: number;
  /** Sockets admitted, and sockets refused. */
  admitted: number;
  refused: number;
}

export const emptyCounters = (): RelayCounters => ({ messages: 0, bytes: 0, admitted: 0, refused: 0 });

export interface RoomDeps {
  /** Every socket the room holds (the Durable Object: `ctx.getWebSockets()`). */
  readonly sockets: () => readonly RelaySocket[];
  readonly now: () => number;
  readonly counters: RelayCounters;
  readonly limits?: { readonly maxSessions?: number; readonly byteCap?: number; readonly pairTimeoutMs?: number } | undefined;
}

export interface Presence {
  readonly hostOnline: boolean;
  readonly waiting: number;
  readonly paired: number;
}

const byteLength = (data: string | ArrayBuffer | Uint8Array): number => (typeof data === "string" ? new TextEncoder().encode(data).byteLength : data.byteLength);

export const makeRoom = (deps: RoomDeps) => {
  const maxSessions = deps.limits?.maxSessions ?? RELAY_MAX_SESSIONS;
  const byteCap = deps.limits?.byteCap ?? RELAY_CONNECTION_BYTE_CAP;
  const pairTimeoutMs = deps.limits?.pairTimeoutMs ?? RELAY_PAIR_TIMEOUT_MS;

  const all = () => deps.sockets().map((socket) => ({ socket, a: socket.attachment() }));
  const controls = () => all().filter((s) => s.a?.kind === "control");
  const clientOf = (sid: string) => all().find((s) => s.a?.kind === "client" && s.a.sid === sid);
  const dataOf = (sid: string) => all().find((s) => s.a?.kind === "data" && s.a.sid === sid);

  const refuse = (socket: RelaySocket, code: number, reason: string) => {
    deps.counters.refused += 1;
    socket.close(code, reason);
  };

  /** Waiting clients the Mac never paired in time are dropped (checked on every event). */
  const sweep = () => {
    const t = deps.now();
    for (const { socket, a } of all()) if (a?.kind === "client" && !a.paired && t - a.since > pairTimeoutMs) socket.close(RELAY_CLOSE.timeout, "the Mac did not answer");
  };

  const connect = (socket: RelaySocket, admission: Admission): void => {
    sweep();
    if (admission.kind === "none") return refuse(socket, RELAY_CLOSE.stranger, "not admitted");
    if (admission.kind === "data") {
      const client = RELAY_SID.test(admission.sid) ? clientOf(admission.sid) : undefined;
      if (client === undefined || client.a?.kind !== "client" || client.a.paired || !sameString(client.a.key, admission.key) || dataOf(admission.sid) !== undefined) {
        return refuse(socket, RELAY_CLOSE.stranger, "not admitted");
      }
      socket.setAttachment({ kind: "data", sid: admission.sid, bytes: 0, messages: 0 });
      client.socket.setAttachment({ ...client.a, paired: true });
      deps.counters.admitted += 1;
      client.socket.send(JSON.stringify({ t: "ready", signal: true }));
      return;
    }
    const { ticket } = admission;
    if (ticket.role === "host") {
      for (const old of controls()) old.socket.close(RELAY_CLOSE.replaced, "replaced");
      socket.setAttachment({ kind: "control", sub: ticket.sub });
      deps.counters.admitted += 1;
      return;
    }
    // The newest: a replaced one may still be listed until its close completes.
    const control = controls().at(-1);
    if (control === undefined) return refuse(socket, RELAY_CLOSE.hostOffline, "the Mac is not connected to the relay");
    const sessions = all().filter((s) => s.a?.kind === "client").length;
    if (sessions >= maxSessions) return refuse(socket, RELAY_CLOSE.busy, "too many sessions");
    const open: OpenMessage = { t: "open", sid: randomId(24), key: randomId(32) };
    socket.setAttachment({ kind: "client", sub: ticket.sub, sid: open.sid, key: open.key, since: deps.now(), paired: false, bytes: 0, messages: 0 });
    deps.counters.admitted += 1;
    control.socket.send(JSON.stringify(open));
  };

  const peerOf = (a: Attachment) => (a.kind === "client" ? dataOf(a.sid) : a.kind === "data" ? clientOf(a.sid) : undefined);

  const message = (socket: RelaySocket, data: string | ArrayBuffer | Uint8Array): void => {
    const a = socket.attachment();
    if (a === null) return socket.close(RELAY_CLOSE.stranger, "not admitted");
    const size = byteLength(data);
    if (size > RELAY_MAX_MESSAGE) return socket.close(RELAY_CLOSE.protocol, "message too large");
    if (a.kind === "control") {
      if (typeof data !== "string") return;
      const m = parseRelayMessage(data);
      if (m?.t === "refuse") {
        const client = clientOf(m.sid);
        if (client !== undefined) client.socket.close(RELAY_CLOSE.refused, "the Mac refused this device");
      }
      return;
    }
    if (a.kind === "client" && !a.paired) return socket.close(RELAY_CLOSE.protocol, "binary frames only, after ready");
    if (typeof data === "string") {
      // AFT-551: a paired session's candidate exchange, forwarded as is; any other text ends it.
      // At most `RELAY_MAX_SIGNALS` per socket (the exchange needs one each way), counted like
      // binary: the byte cap, the session's totals and the cost guard's counters all see them.
      const signals = (a.signals ?? 0) + 1;
      if (size > RELAY_MAX_SIGNAL || signals > RELAY_MAX_SIGNALS || parseRelayMessage(data)?.t !== "signal") return socket.close(RELAY_CLOSE.protocol, "binary frames only, after ready");
      const other = peerOf(a);
      if (other === undefined || other.a === null || other.a.kind === "control") return socket.close(RELAY_CLOSE.peerGone, "the other end left");
      const signalBytes = a.bytes + size;
      if (signalBytes > byteCap) {
        socket.close(RELAY_CLOSE.byteCap, "byte cap reached");
        other.socket.close(RELAY_CLOSE.byteCap, "byte cap reached");
        return;
      }
      socket.setAttachment({ ...a, bytes: signalBytes, messages: a.messages + 1, signals });
      deps.counters.messages += 1;
      deps.counters.bytes += size;
      other.socket.send(data);
      return;
    }
    const peer = peerOf(a);
    if (peer === undefined || peer.a === null || peer.a.kind === "control") return socket.close(RELAY_CLOSE.peerGone, "the other end left");
    const bytes = a.bytes + size;
    if (bytes > byteCap) {
      socket.close(RELAY_CLOSE.byteCap, "byte cap reached");
      peer.socket.close(RELAY_CLOSE.byteCap, "byte cap reached");
      return;
    }
    socket.setAttachment({ ...a, bytes, messages: a.messages + 1 });
    deps.counters.messages += 1;
    deps.counters.bytes += size;
    peer.socket.send(data instanceof Uint8Array ? data : new Uint8Array(data));
  };

  /** A socket closed (or errored): its paired other end goes with it; the Mac's waiting devices too. */
  const close = (socket: RelaySocket): void => {
    const a = socket.attachment();
    if (a === null) return;
    if (a.kind === "control") {
      // Paired sessions are their own pipes and live on; devices still waiting cannot be paired now.
      if (controls().some((c) => c.socket !== socket)) return;
      for (const { socket: s, a: other } of all()) if (other?.kind === "client" && !other.paired) s.close(RELAY_CLOSE.hostOffline, "the Mac left the relay");
      return;
    }
    const peer = peerOf(a);
    if (peer !== undefined && peer.socket !== socket) peer.socket.close(RELAY_CLOSE.peerGone, "the other end left");
  };

  const presence = (): Presence => {
    const items = all();
    return {
      hostOnline: items.some((s) => s.a?.kind === "control"),
      waiting: items.filter((s) => s.a?.kind === "client" && !s.a.paired).length,
      paired: items.filter((s) => s.a?.kind === "client" && s.a.paired).length,
    };
  };

  /** What the sockets still open have forwarded (each counts what it sent). */
  const live = (): { messages: number; bytes: number } => {
    let messages = 0;
    let bytes = 0;
    for (const { a } of all()) {
      if (a?.kind === "client" || a?.kind === "data") {
        messages += a.messages;
        bytes += a.bytes;
      }
    }
    return { messages, bytes };
  };

  return { connect, message, close, sweep, presence, live };
};

export type Room = ReturnType<typeof makeRoom>;
