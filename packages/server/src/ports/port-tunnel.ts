import { type ClientHttp2Session, connect as http2Connect, constants, performServerHandshake, type ServerHttp2Session } from "node:http2";
import type { Duplex } from "node:stream";

/*
 * The dev servers of another machine, for the browser tabs of the threads that work there
 * (`browser/away-routes.ts`). One connection to that machine carries HTTP/2, and each connection a
 * browser makes is a `CONNECT` in it, so a page that opens many at once takes one of the few sockets
 * a device has. No port is opened on this Mac.
 */

/** No connection for this long: the tunnel is let go (a cloud host may sleep). */
const IDLE_MS = 60_000;
/** A whole page's assets, not one round trip per 64 KB. */
const WINDOW_BYTES = 1024 * 1024;
/** A person looks at a page that came this way: the machine counts as used. */
const SEEN_PATH = "/seen";
const THREAD_HEADER = "aftermath-thread";

/** Both ways until either is done; one that breaks ends the other. */
const join = (a: Duplex, b: Duplex): void => {
  a.pipe(b);
  b.pipe(a);
  for (const [one, other] of [[a, b], [b, a]] as const) {
    one.on("error", () => other.destroy());
    one.once("close", () => other.destroy());
  }
};

/** The machine's side: each `CONNECT` reaches what `reach` finds; `seen` while a person looks at one of its pages. */
export const serveTunnel = (raw: Duplex, reach: (threadId: string, port: number) => Promise<Duplex>, seen: () => void): ServerHttp2Session => {
  const session = performServerHandshake(raw, { settings: { initialWindowSize: WINDOW_BYTES, enableConnectProtocol: false } });
  session.on("error", () => raw.destroy());
  session.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    const port = Number(/:(\d{1,5})$/.exec(String(headers[":authority"] ?? ""))?.[1]);
    const threadId = headers[THREAD_HEADER];
    const no = (): void => {
      if (stream.destroyed) return;
      stream.respond({ ":status": 502 }, { endStream: true });
    };
    if (headers[":method"] === "POST" && headers[":path"] === SEEN_PATH) {
      seen();
      return stream.respond({ ":status": 204 }, { endStream: true });
    }
    if (headers[":method"] !== "CONNECT" || typeof threadId !== "string" || !Number.isInteger(port)) return no();
    reach(threadId, port).then((local) => {
      if (stream.destroyed) return void local.destroy();
      stream.respond({ ":status": 200 });
      join(stream, local);
    }, no);
  });
  return session;
};

/** A connection to a machine; null: it is not reached. */
export type TunnelTo = () => Promise<{ readonly tunnel: () => Promise<Duplex>; readonly release: () => void } | null>;

export interface Tunnels {
  /** A connection to `port` on that machine's localhost: the server of that thread's, where several hold it. */
  readonly dial: (to: { readonly hostId: string; readonly threadId: string; readonly port: number; readonly connect: TunnelTo }) => Promise<Duplex>;
  /** A person looks at a page of that machine's: said there. A page that has loaded holds no connection, so one is made for it. */
  readonly seen: (hostId: string, connect: TunnelTo) => void;
  readonly close: () => void;
}

export const makeTunnels = (idleMs: number = IDLE_MS): Tunnels => {
  /** By host: one session for all its ports. */
  const sessions = new Map<string, Promise<ClientHttp2Session>>();

  const sessionTo = (hostId: string, connect: TunnelTo): Promise<ClientHttp2Session> => {
    const open = sessions.get(hostId);
    if (open !== undefined) return open;
    const made = (async () => {
      const peer = await connect();
      if (peer === null) throw Object.assign(new Error("offline"), { code: "EHOSTUNREACH" });
      let raw: Duplex;
      try {
        raw = await peer.tunnel();
      } catch (e) {
        peer.release();
        throw e;
      }
      const session = http2Connect("http://localhost", { createConnection: () => raw, settings: { initialWindowSize: WINDOW_BYTES, enablePush: false } });
      session.once("connect", () => session.setLocalWindowSize(WINDOW_BYTES * 4));
      session.on("error", () => undefined);
      session.once("close", () => {
        if (sessions.get(hostId) === made) sessions.delete(hostId);
        raw.destroy();
        peer.release();
      });
      raw.once("close", () => session.destroy());
      return session;
    })();
    sessions.set(hostId, made);
    made.catch(() => {
      if (sessions.get(hostId) === made) sessions.delete(hostId);
    });
    return made;
  };

  /** Streams of each session, so an unused one is let go. */
  const using = new WeakMap<ClientHttp2Session, number>();
  const hold = (session: ClientHttp2Session): (() => void) => {
    using.set(session, (using.get(session) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      using.set(session, (using.get(session) ?? 1) - 1);
      setTimeout(() => {
        if (using.get(session) === 0) session.close();
      }, idleMs).unref();
    };
  };

  return {
    dial: async (to) => {
      const session = await sessionTo(to.hostId, to.connect);
      const free = hold(session);
      const stream = session.request({ [constants.HTTP2_HEADER_METHOD]: "CONNECT", [constants.HTTP2_HEADER_AUTHORITY]: `localhost:${to.port}`, [THREAD_HEADER]: to.threadId });
      stream.once("close", free);
      return new Promise<Duplex>((resolve, reject) => {
        stream.on("error", reject);
        stream.once("close", () => reject(new Error("closed")));
        stream.once("response", (headers) => {
          if (headers[":status"] === 200) return resolve(stream);
          stream.destroy();
          reject(new Error("refused"));
        });
      });
    },
    seen: (hostId, connect) =>
      void sessionTo(hostId, connect).then(
        (session) => {
          if (session.closed || session.destroyed) return;
          const free = hold(session);
          const said = session.request({ [constants.HTTP2_HEADER_METHOD]: "POST", [constants.HTTP2_HEADER_PATH]: SEEN_PATH }, { endStream: true });
          said.on("error", () => undefined);
          said.once("close", free);
          said.resume();
        },
        () => undefined,
      ),
    close: () => {
      for (const s of sessions.values()) s.then((session) => session.destroy(), () => undefined);
    },
  };
};
