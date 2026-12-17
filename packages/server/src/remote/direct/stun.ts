import { randomBytes } from "node:crypto";

/*
 * The least of STUN (RFC 8489) the direct path needs (AFT-551): a Binding request, and the mapped
 * address out of its answer (XOR-MAPPED-ADDRESS, or the old MAPPED-ADDRESS). IPv4 only, like the
 * path itself. `bindingResponse` is the server's half, for the fake networks in the tests.
 */

const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const MAGIC_COOKIE = 0x2112a442;
const ATTR_MAPPED_ADDRESS = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const HEADER = 20;
const FAMILY_IPV4 = 0x01;

export interface MappedAddress {
  readonly ip: string;
  readonly port: number;
}

/** Whether a datagram looks like STUN (top two bits zero, the magic cookie in place). */
export const isStun = (b: Uint8Array): boolean =>
  b.byteLength >= HEADER && (b[0]! & 0xc0) === 0 && Buffer.from(b.buffer, b.byteOffset, b.byteLength).readUInt32BE(4) === MAGIC_COOKIE;

/** A Binding request and its 12-byte transaction id. */
export const bindingRequest = (): { readonly packet: Buffer; readonly txid: Buffer } => {
  const txid = randomBytes(12);
  const packet = Buffer.alloc(HEADER);
  packet.writeUInt16BE(BINDING_REQUEST, 0);
  packet.writeUInt16BE(0, 2);
  packet.writeUInt32BE(MAGIC_COOKIE, 4);
  txid.copy(packet, 8);
  return { packet, txid };
};

const ipv4 = (n: number): string => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join(".");
const ipv4Number = (ip: string): number => ip.split(".").reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);

/** The mapped address in a Binding success answer for `txid`; null for anything else. Never throws. */
export const parseBindingResponse = (b: Uint8Array, txid: Uint8Array): MappedAddress | null => {
  if (!isStun(b)) return null;
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  if (buf.readUInt16BE(0) !== BINDING_SUCCESS || !buf.subarray(8, 20).equals(Buffer.from(txid))) return null;
  const end = Math.min(buf.byteLength, HEADER + buf.readUInt16BE(2));
  let plain: MappedAddress | null = null;
  for (let at = HEADER; at + 4 <= end; ) {
    const type = buf.readUInt16BE(at);
    const length = buf.readUInt16BE(at + 2);
    const value = at + 4;
    if (value + length > end) break;
    if ((type === ATTR_XOR_MAPPED_ADDRESS || type === ATTR_MAPPED_ADDRESS) && length >= 8 && buf[value + 1] === FAMILY_IPV4) {
      const port = buf.readUInt16BE(value + 2);
      const address = buf.readUInt32BE(value + 4);
      if (type === ATTR_XOR_MAPPED_ADDRESS) return { port: port ^ (MAGIC_COOKIE >>> 16), ip: ipv4((address ^ MAGIC_COOKIE) >>> 0) };
      plain = { port, ip: ipv4(address) };
    }
    at = value + length + ((4 - (length % 4)) % 4);
  }
  return plain;
};

/** A STUN server's Binding success answer to `request`, saying it came from `from`; null if `request` is no Binding request. */
export const bindingResponse = (request: Uint8Array, from: MappedAddress): Buffer | null => {
  if (!isStun(request)) return null;
  const req = Buffer.from(request.buffer, request.byteOffset, request.byteLength);
  if (req.readUInt16BE(0) !== BINDING_REQUEST) return null;
  const packet = Buffer.alloc(HEADER + 12);
  packet.writeUInt16BE(BINDING_SUCCESS, 0);
  packet.writeUInt16BE(12, 2);
  packet.writeUInt32BE(MAGIC_COOKIE, 4);
  req.copy(packet, 8, 8, 20);
  packet.writeUInt16BE(ATTR_XOR_MAPPED_ADDRESS, 20);
  packet.writeUInt16BE(8, 22);
  packet.writeUInt8(0, 24);
  packet.writeUInt8(FAMILY_IPV4, 25);
  packet.writeUInt16BE(from.port ^ (MAGIC_COOKIE >>> 16), 26);
  packet.writeUInt32BE((ipv4Number(from.ip) ^ MAGIC_COOKIE) >>> 0, 28);
  return packet;
};
