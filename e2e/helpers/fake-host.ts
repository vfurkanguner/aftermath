import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { WebSocketServer } from "ws";

/*
 * Phase 14, Task 7 fix round: a scripted host on loopback, from this process, for the client link's
 * states that a real host does not produce on demand. It answers `/hello` as the spec says (or as the
 * script says: a 401, another host id, a wrong key), takes `/rpc` upgrades (or refuses them, bare or
 * `Aftermath-Refusal: unpaired`), answers the link's `GetAppInfo`, and can then close with a code.
 * Every request is logged in arrival order with whether it carried a device signature.
 */

export const HOST_PROOF_CONTEXT = "aftermath-host-v1";
const HELLO_PATH = "/hello";
const RPC_PATH = "/rpc";
const HEADER_SIG = "aftermath-sig";
const HEADER_REFUSAL = "Aftermath-Refusal";
const REFUSAL_UNPAIRED = "unpaired";
const CLOSE_AFTER_ONLINE_MS = 200;

export type HelloAnswer = "ok" | "unauthorized" | "foreign-id" | "wrong-key";
export type UpgradeAnswer = "ok" | "unauthorized" | "unpaired";
export type FakeHostLog = { at: number; kind: "hello" | "upgrade" | "other"; path: string; signed: boolean; answered: string };

export type FakeHost = {
  readonly port: number;
  readonly hostId: string;
  /** The key the host's identity really is (base64url raw public key): what a client pins. */
  readonly hostPub: string;
  readonly log: FakeHostLog[];
  close(): Promise<void>;
};

export const newHostKey = (): { privateKey: KeyObject; hostPub: string } => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, hostPub: (publicKey.export({ format: "jwk" }) as { x: string }).x };
};

export async function startFakeHost(o: {
  hostId: string;
  /** The answer to the n-th `/hello` (0-based). */
  hello: (n: number) => HelloAnswer;
  upgrade: UpgradeAnswer;
  /** The version `GetAppInfo` reports (the client's own, for online). */
  version: string;
  /** Close the control socket with this code once it is online. */
  closeWith?: number;
}): Promise<FakeHost> {
  const identity = newHostKey();
  const other = newHostKey();
  const log: FakeHostLog[] = [];
  let hellos = 0;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const signed = req.headers[HEADER_SIG] !== undefined;
    if (url.pathname !== HELLO_PATH) {
      log.push({ at: Date.now(), kind: "other", path: url.pathname, signed, answered: "404" });
      res.writeHead(404, { connection: "close" }).end();
      return;
    }
    const answer = o.hello(hellos++);
    log.push({ at: Date.now(), kind: "hello", path: url.pathname, signed, answered: answer });
    if (answer === "unauthorized") {
      res.writeHead(401, { connection: "close" }).end();
      return;
    }
    const c = url.searchParams.get("c") ?? "";
    const id = answer === "foreign-id" ? `${o.hostId}x` : o.hostId;
    const key = answer === "wrong-key" ? other.privateKey : identity.privateKey;
    const sig = sign(null, Buffer.from([HOST_PROOF_CONTEXT, id, c].join("\n"), "utf8"), key).toString("base64url");
    res.writeHead(200, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ hostId: id, sig }));
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const path = new URL(req.url ?? "/", "http://fake").pathname;
    const signed = req.headers[HEADER_SIG] !== undefined;
    log.push({ at: Date.now(), kind: "upgrade", path, signed, answered: o.upgrade });
    if (path !== RPC_PATH || o.upgrade !== "ok") {
      const extra = o.upgrade === "unpaired" ? `${HEADER_REFUSAL}: ${REFUSAL_UNPAIRED}\r\n` : "";
      socket.end(`HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data) => {
        const m = JSON.parse(String(data)) as { _tag?: string; id?: string; tag?: string };
        if (m._tag !== "Request" || m.tag !== "GetAppInfo") return;
        ws.send(JSON.stringify({ _tag: "Exit", requestId: m.id, exit: { _tag: "Success", value: { version: o.version, serverStartedAt: new Date().toISOString(), dataDir: "/fake", pid: 1 } } }));
        if (o.closeWith !== undefined) setTimeout(() => ws.close(o.closeWith), CLOSE_AFTER_ONLINE_MS);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    hostId: o.hostId,
    hostPub: identity.hostPub,
    log,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
