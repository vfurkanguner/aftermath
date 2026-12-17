import { bindingResponse, isStun } from "./stun.js";
import type { Datagram, DirectNet, Rinfo, StunServer } from "./punch.js";

/*
 * A fake internet for the direct path's tests (AFT-551): homes behind NATs, public STUN servers,
 * and datagrams between them, all in memory.
 *
 * A NAT is either `cone` (endpoint-independent mapping, address-and-port-dependent filtering: the
 * port-restricted cone most home routers and many carriers are) or `symmetric` (a new public port
 * for each destination, same filtering: what defeats hole punching). Two homes may use the same
 * private addresses; a private address is reachable only from inside its own home.
 */

export type NatMode = "cone" | "symmetric";

interface Endpoint {
  deliver(data: Buffer, from: Rinfo): void;
}

export interface FakeInternetOptions {
  readonly latencyMs?: number;
  /** Drops this share of direct-path datagrams (not STUN), from a fixed seed. */
  readonly loss?: number;
  readonly seed?: number;
}

export const makeFakeInternet = (o: FakeInternetOptions = {}) => {
  const latency = o.latencyMs ?? 1;
  let seed = o.seed ?? 42;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  /** Public `ip:port` → what answers there. */
  const publicEndpoints = new Map<string, Endpoint>();
  /** Public ip → the NAT that owns it. */
  const nats = new Map<string, (dstPort: number, data: Buffer, from: Rinfo) => void>();
  let delivered = 0;
  let dropped = 0;

  const later = (f: () => void) => setTimeout(f, latency);
  const lost = (data: Buffer) => !isStun(data) && o.loss !== undefined && random() < o.loss;

  /** A datagram on the public internet, from a public `from`. */
  const route = (dstIp: string, dstPort: number, data: Buffer, from: Rinfo) => {
    if (lost(data)) {
      dropped += 1;
      return;
    }
    later(() => {
      const nat = nats.get(dstIp);
      if (nat !== undefined) return nat(dstPort, data, from);
      const endpoint = publicEndpoints.get(`${dstIp}:${dstPort}`);
      if (endpoint === undefined) return;
      delivered += 1;
      endpoint.deliver(data, from);
    });
  };

  const stunServer = (ip: string, port = 3478): StunServer => {
    publicEndpoints.set(`${ip}:${port}`, {
      deliver: (data, from) => {
        const answer = bindingResponse(data, { ip: from.address, port: from.port });
        if (answer !== null) route(from.address, from.port, answer, { address: ip, port });
      },
    });
    return { host: ip, port };
  };

  /** A home behind a NAT at `publicIp`; `net(privateIp)` is a machine in it. */
  const home = (publicIp: string, mode: NatMode) => {
    const inside = new Map<string, Endpoint>();
    /** Mapping key → public port; public port → the inside socket and who may answer. */
    const mappings = new Map<string, number>();
    const byPort = new Map<number, { readonly inside: string; readonly allowed: Set<string> }>();
    let nextPort = 20000;
    nats.set(publicIp, (dstPort, data, from) => {
      const m = byPort.get(dstPort);
      // Filtering: only an address this mapping sent to may answer through it.
      if (m === undefined || !m.allowed.has(`${from.address}:${from.port}`)) {
        dropped += 1;
        return;
      }
      delivered += 1;
      inside.get(m.inside)?.deliver(data, from);
    });
    const send = (src: string, dstIp: string, dstPort: number, data: Buffer) => {
      const local = inside.get(`${dstIp}:${dstPort}`);
      if (local !== undefined) {
        // Same home: straight across the LAN.
        if (lost(data)) return;
        const [address, port] = src.split(":");
        later(() => local.deliver(data, { address: address!, port: Number(port) }));
        return;
      }
      if (/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(dstIp)) return; // another home's private address: nowhere
      const mappingKey = mode === "cone" ? src : `${src}->${dstIp}:${dstPort}`;
      let port = mappings.get(mappingKey);
      if (port === undefined) {
        port = nextPort++;
        mappings.set(mappingKey, port);
        byPort.set(port, { inside: src, allowed: new Set() });
      }
      byPort.get(port)!.allowed.add(`${dstIp}:${dstPort}`);
      route(dstIp, dstPort, data, { address: publicIp, port });
    };
    const net = (privateIp: string, stunServers: readonly StunServer[]): DirectNet => {
      let nextLocal = 50000;
      return {
        stunServers,
        localAddresses: () => [privateIp],
        open: async () => {
          const port = nextLocal++;
          const self = `${privateIp}:${port}`;
          const listeners: ((data: Buffer, from: Rinfo) => void)[] = [];
          let closed = false;
          inside.set(self, { deliver: (data, from) => !closed && listeners.forEach((l) => l(data, from)) });
          const sock: Datagram = {
            send: (data, dstPort, dstIp) => {
              if (!closed) send(self, dstIp, dstPort, Buffer.from(data));
            },
            onMessage: (l) => listeners.push(l),
            port: () => port,
            close: () => {
              closed = true;
              inside.delete(self);
            },
          };
          return sock;
        },
      };
    };
    return { net, publicIp };
  };

  return { stunServer, home, stats: () => ({ delivered, dropped }) };
};
