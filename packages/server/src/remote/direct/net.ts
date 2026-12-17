import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { DEFAULT_STUN_SERVERS, type Datagram, type DirectNet, type StunServer } from "./punch.js";

/** The real network for the direct path (AFT-551): `dgram` IPv4 sockets on an ephemeral port. */
export const nodeDirectNet = (stunServers: readonly StunServer[] = DEFAULT_STUN_SERVERS): DirectNet => ({
  stunServers,
  localAddresses: () =>
    Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .filter((i) => i.family === "IPv4" && !i.internal)
      .map((i) => i.address),
  open: () =>
    new Promise<Datagram>((resolve, reject) => {
      const sock = createSocket({ type: "udp4" });
      let closed = false;
      sock.once("error", reject);
      sock.bind(0, () => {
        sock.off("error", reject);
        // A send to an unreachable candidate errors asynchronously; the punch just tries the others.
        sock.on("error", () => undefined);
        sock.unref();
        resolve({
          send: (data, port, address) => {
            if (!closed) sock.send(data, port, address, () => undefined);
          },
          onMessage: (listener) => sock.on("message", (data, rinfo) => listener(data, { address: rinfo.address, port: rinfo.port })),
          port: () => sock.address().port,
          close: () => {
            if (closed) return;
            closed = true;
            sock.close();
          },
        });
      });
    }),
});
