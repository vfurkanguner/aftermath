import { readFileSync } from "node:fs";

/*
 * Phase 14 harness: the sniffer's view. `AFTERMATH_TEST_LAN_TAP=<file>` makes the LAN acceptor
 * append every raw byte it carries as one JSON line `{dir:"in"|"out", conn, at, b64}` (`in`: from the
 * peer, `out`: to it; `conn` numbers the accepted connections). A passive observer on the Wi-Fi
 * sees exactly these bytes.
 *
 * Noise spec (2026-12-07): a Mac's connections are Noise IK, so the tap shows ciphertext there. The
 * host also writes `<file>.plain`: each Noise connection's decrypted bytes, same line format, same
 * `conn` numbers. `tapConnections` (and the helpers built on it) read the **app's view**: a Noise
 * connection's decrypted bytes, a plaintext one's (`/hello`, `/pair`, `/noise-key`) as they crossed
 * the wire. `wireConnections` is the sniffer's view; `isNoiseWire` tells a Noise connection apart.
 */

/** `at`: when the chunk crossed, epoch ms, as the host stamped it (the tap's own clock: `Date.now`). */
export type TapLine = { dir: "in" | "out"; conn: number; at: number; b64: string };

/** Every line recorded so far (an absent file reads as none; a torn last line is skipped). */
export function tapLines(file: string): TapLine[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: TapLine[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const parsed = JSON.parse(line) as TapLine;
      if ((parsed.dir === "in" || parsed.dir === "out") && Number.isInteger(parsed.conn) && Number.isFinite(parsed.at) && typeof parsed.b64 === "string") out.push(parsed);
    } catch {
      // a line still being written
    }
  }
  return out;
}

/** The bytes of each connection as the LAN app read and wrote them (see the header). */
export function tapConnections(file: string): Map<number, { in: Buffer; out: Buffer }> {
  const view = wireConnections(file);
  for (const [conn, bytes] of connectionsOf(tapLines(`${file}.plain`))) view.set(conn, bytes);
  return view;
}

/** The bytes of each connection as they crossed the network, per direction, in arrival order. */
export function wireConnections(file: string): Map<number, { in: Buffer; out: Buffer }> {
  return connectionsOf(tapLines(file));
}

/** Noise spec: a Noise connection opens with message 1's length, 96 (`0x00 0x60`). */
export const isNoiseWire = (inbound: Buffer): boolean => inbound.length >= 2 && inbound[0] === 0 && inbound[1] === 96;

function connectionsOf(lines: TapLine[]): Map<number, { in: Buffer; out: Buffer }> {
  const byConn = new Map<number, { in: Buffer[]; out: Buffer[] }>();
  for (const line of lines) {
    const entry = byConn.get(line.conn) ?? { in: [], out: [] };
    entry[line.dir].push(Buffer.from(line.b64, "base64"));
    byConn.set(line.conn, entry);
  }
  const out = new Map<number, { in: Buffer; out: Buffer }>();
  for (const [conn, e] of byConn) out.set(conn, { in: Buffer.concat(e.in), out: Buffer.concat(e.out) });
  return out;
}

/** The connection whose inbound bytes begin with `requestLine` (e.g. `GET /hello?c=… HTTP/1.1`). */
export function tapConnectionFor(file: string, requestLine: string): { in: Buffer; out: Buffer } | undefined {
  for (const conn of tapConnections(file).values()) if (conn.in.toString("latin1").startsWith(requestLine)) return conn;
  return undefined;
}

const HTTP_HEAD_END = "\r\n\r\n";
const WS_FIN = 0x80;
const WS_RSV1 = 0x40;
const WS_OPCODE = 0x0f;
const WS_MASKED = 0x80;
const WS_LEN = 0x7f;
const WS_LEN_16 = 126;
const WS_LEN_64 = 127;
const WS_MASK_BYTES = 4;
const WS_OP_CONTINUATION = 0;
const WS_OP_TEXT = 1;

/**
 * The text messages of one direction of a WebSocket connection, as a sniffer decodes them: the HTTP
 * upgrade head is skipped, client frames are unmasked (the mask travels in the clear), fragments
 * joined. A compressed frame (RSV1) throws: the sniffer's view would then need inflating.
 */
export function wsTextMessages(bytes: Buffer): string[] {
  const head = bytes.indexOf(HTTP_HEAD_END);
  let at = head < 0 ? 0 : head + HTTP_HEAD_END.length;
  const out: string[] = [];
  let parts: Buffer[] = [];
  while (at + 2 <= bytes.length) {
    const b0 = bytes[at]!;
    const b1 = bytes[at + 1]!;
    if ((b0 & WS_RSV1) !== 0) throw new Error("a compressed WebSocket frame on the tap");
    let len = b1 & WS_LEN;
    let p = at + 2;
    if (len === WS_LEN_16) {
      if (p + 2 > bytes.length) break;
      len = bytes.readUInt16BE(p);
      p += 2;
    } else if (len === WS_LEN_64) {
      if (p + 8 > bytes.length) break;
      len = Number(bytes.readBigUInt64BE(p));
      p += 8;
    }
    let mask: Buffer | undefined;
    if ((b1 & WS_MASKED) !== 0) {
      if (p + WS_MASK_BYTES > bytes.length) break;
      mask = bytes.subarray(p, p + WS_MASK_BYTES);
      p += WS_MASK_BYTES;
    }
    if (p + len > bytes.length) break;
    const payload = Buffer.from(bytes.subarray(p, p + len));
    if (mask !== undefined) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % WS_MASK_BYTES]!;
    const op = b0 & WS_OPCODE;
    if (op === WS_OP_TEXT || op === WS_OP_CONTINUATION) {
      parts.push(payload);
      if ((b0 & WS_FIN) !== 0) {
        out.push(Buffer.concat(parts).toString("utf8"));
        parts = [];
      }
    }
    at = p + len;
  }
  return out;
}

/**
 * Phase 14 Task 8 (replay): each connection's first request head as the sniffer captured it, byte
 * for byte up to and including the blank line, with whether it carried a device signature. A
 * replay writes exactly these bytes to the host again.
 */
export function tapRequestHeads(file: string): { conn: number; at: number; head: Buffer; requestLine: string; signed: boolean }[] {
  // When each connection's first inbound bytes crossed the wire, as the host stamped them.
  const arrived = new Map<number, number>();
  for (const line of tapLines(file)) if (line.dir === "in" && !arrived.has(line.conn)) arrived.set(line.conn, line.at);
  const out: { conn: number; at: number; head: Buffer; requestLine: string; signed: boolean }[] = [];
  for (const [conn, bytes] of [...tapConnections(file).entries()].sort((x, y) => x[0] - y[0])) {
    const end = bytes.in.indexOf(HTTP_HEAD_END);
    if (end < 0) continue;
    const head = Buffer.from(bytes.in.subarray(0, end + HTTP_HEAD_END.length));
    const text = head.toString("latin1");
    out.push({ conn, at: arrived.get(conn)!, head, requestLine: text.slice(0, text.indexOf("\r\n")), signed: /\r\naftermath-sig:/i.test(text) });
  }
  return out;
}

/** What each `/pair` connection's peer sent (its inbound text messages), one array per connection. */
export function tapPairMessages(file: string, pairPath: string): string[][] {
  const out: string[][] = [];
  for (const conn of tapConnections(file).values()) {
    if (conn.in.toString("latin1").startsWith(`GET ${pairPath} `)) out.push(wsTextMessages(conn.in));
  }
  return out;
}
