import { randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server, type Socket } from "node:net";
import { WebSocketServer } from "ws";
import { x25519FromPrivate, x25519Generate } from "../remote/noise.js";
import { noisePrologue, respond } from "../remote/noise-duplex.js";

/*
 * The host side of the iPhone's `NoiseInteropTests` (AftermathKit): the host's real `noise.ts` /
 * `noise-duplex.ts` responder (rekeying every 2 messages, so the phone sees many rekeys) in front of
 * Node's own HTTP server and the `ws` WebSocket server, as the LAN listener puts them.
 *
 *   GET  /hello?n=5        → "xxxxx" (Node adds `Date`)
 *   GET  /big?n=300000     → n bytes
 *   POST /chunked          → chunked "part-one;" + "part-two:" + the body
 *   WS   /rpc              → "hello <Aftermath-Sig>", then "echo <message>" per message
 *
 * `spec` is the `AFTERMATH_NOISE_INTEROP` value the Swift test reads:
 * `<port>,<hostStaticHex>,<hostId>,<phonePrivHex>`. Run both sides with
 * `AFTERMATH_SWIFT_INTEROP=1 npx vp test run src/remote/noise-interop.test.ts` (from packages/server).
 */

export interface NoiseInteropHost {
  readonly port: number;
  readonly hostId: string;
  readonly hostStatic: Buffer;
  /** The one phone static the host accepts. */
  readonly phonePrivate: Buffer;
  readonly spec: string;
  readonly close: () => Promise<void>;
}

export const startNoiseInteropHost = async (hostId = "interop-host"): Promise<NoiseInteropHost> => {
  const host = x25519Generate();
  const phonePrivate = randomBytes(32);
  const phone = x25519FromPrivate(phonePrivate);

  const http = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://interop");
    const n = Number(url.searchParams.get("n") ?? "0");
    if (url.pathname === "/hello") return void res.end("x".repeat(n));
    if (url.pathname === "/big") return void res.end(Buffer.alloc(n, 0x61));
    if (url.pathname === "/chunked" && req.method === "POST") {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        res.write("part-one;");
        res.end(`part-two:${Buffer.concat(parts).toString("utf8")}`);
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (req, socket, head) => {
    if (new URL(req.url ?? "/", "http://interop").pathname !== "/rpc") return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(`hello ${String(req.headers["aftermath-sig"] ?? "")}`);
      ws.on("message", (m) => ws.send(`echo ${String(m)}`));
    });
  });

  const sockets = new Set<Socket>();
  const tcp: Server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    respond(socket, {
      prologue: noisePrologue(hostId),
      s: host,
      timeoutMs: 5000,
      authorize: async (rs) => (rs.equals(phone.publicKey) ? "interop-phone" : undefined),
      rekey: { afterMessages: 2, afterMs: 1e9, now: Date.now },
    }).then(
      (duplex) => http.emit("connection", duplex),
      () => undefined,
    );
  });
  const port = await new Promise<number>((resolve) => tcp.listen(0, "127.0.0.1", () => resolve((tcp.address() as { port: number }).port)));

  return {
    port,
    hostId,
    hostStatic: host.publicKey,
    phonePrivate,
    spec: `${port},${host.publicKey.toString("hex")},${hostId},${phonePrivate.toString("hex")}`,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      wss.close();
      http.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => tcp.close(() => resolve()));
    },
  };
};
