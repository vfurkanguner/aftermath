import { type ClientHttp2Session, connect as http2Connect, constants, performServerHandshake, type ServerHttp2Session } from "node:http2";
import { connect as netConnect, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";

/*
 * A dev server of another machine, on this Mac's localhost ("Try it" for a thread that works
 * there). One connection to that machine carries HTTP/2, and each connection a browser makes here
 * is a `CONNECT` in it, so a page that opens many at once takes one of the few sockets a device has.
 */

/** No connection for this long: the tunnel is let go (a cloud host may sleep). */
const IDLE_MS = 60_000;
/** A whole page's assets, not one round trip per 64 KB. */
const WINDOW_BYTES = 1024 * 1024;
/** How long a page that was opened counts as looked at: one forgotten in a tab goes on asking by itself for ever. */
const PAGE_SEEN_MS = 30 * 60_000;
/** Ports open here at most; the one unused for longest goes first. */
const FORWARDS_MAX = 16;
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

/**
 * What came through is a person's for a while after they opened a page (a browser says so of the
 * request for it), and no longer: a page left open polls, and a dev server's own socket pings.
 */
export const pageUse = (used: () => void, now: () => number = Date.now): ((chunk: Buffer) => void) => {
  let openedAt = -PAGE_SEEN_MS;
  return (chunk) => {
    if (/^[A-Z]+ \S+ HTTP\/1\.[01]\r\n[^]*\r\nsec-fetch-mode: *navigate\r\n/i.test(chunk.toString("latin1"))) openedAt = now();
    if (now() - openedAt < PAGE_SEEN_MS) used();
  };
};

/** The machine's side: each `CONNECT` reaches what `reach` finds; `came` with all that the browser sends. */
export const serveTunnel = (raw: Duplex, reach: (threadId: string, port: number) => Promise<Duplex>, came: (chunk: Buffer) => void): ServerHttp2Session => {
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
    if (headers[":method"] !== "CONNECT" || typeof threadId !== "string" || !Number.isInteger(port)) return no();
    reach(threadId, port).then((local) => {
      if (stream.destroyed) return void local.destroy();
      stream.respond({ ":status": 200 });
      stream.on("data", came);
      join(stream, local);
    }, no);
  });
  return session;
};

export interface PortForwards {
  /** `port` of that thread's machine, on this one: the port it got here. Asked again, the same one. */
  readonly open: (to: {
    readonly hostId: string;
    readonly threadId: string;
    readonly port: number;
    /** The thread here that shows it. */
    readonly shownBy: string;
    /** A connection to that machine; null: it is not reached. */
    readonly connect: () => Promise<{ readonly tunnel: () => Promise<Duplex>; readonly release: () => void } | null>;
  }) => Promise<number>;
  readonly threads: () => ReadonlySet<string>;
  /** The thread works here again: its ports are this machine's own. */
  readonly dropThread: (threadId: string) => void;
  readonly close: () => void;
}

const listen = (server: Server, host: string, port: number): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port }, () => {
      server.off("error", reject);
      resolve((server.address() as { port: number }).port);
    });
  });
const LOOPBACKS = ["127.0.0.1", "::1"] as const;
const PROBE_MS = 500;
const answers = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = netConnect({ host, port });
    const done = (yes: boolean): void => {
      s.destroy();
      resolve(yes);
    };
    s.setTimeout(PROBE_MS, () => done(true));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
const ANY_PORT_TRIES = 5;
/**
 * `localhost:<port>` in a browser is either loopback address: both are taken, or another number. Asked
 * first: a server of this machine's on every address would let one of them be taken from under it.
 */
const listenLocal = async (make: () => Server, wanted: number): Promise<{ readonly port: number; readonly servers: ReadonlyArray<Server> }> => {
  const free = !(await Promise.all(LOOPBACKS.map((host) => answers(host, wanted)))).includes(true);
  for (let n = free ? 0 : 1; ; n++) {
    const v4 = make();
    const v6 = make();
    try {
      const port = await listen(v4, LOOPBACKS[0], n === 0 ? wanted : 0);
      // A machine without IPv6 has no other server there either.
      await listen(v6, LOOPBACKS[1], port).catch((e: NodeJS.ErrnoException) => (e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT" ? undefined : Promise.reject(e)));
      return { port, servers: [v4, v6] };
    } catch (e) {
      v4.close();
      v6.close();
      if (n >= ANY_PORT_TRIES) throw e;
    }
  }
};

export const makePortForwards = (idleMs: number = IDLE_MS): PortForwards => {
  interface Forward {
    readonly threadId: string;
    readonly at: Promise<number>;
    readonly close: () => void;
    readonly sockets: Set<Socket>;
  }
  const forwards = new Map<string, Forward>();
  /** By host: one session for all its ports. */
  const sessions = new Map<string, Promise<ClientHttp2Session>>();

  const sessionTo = (hostId: string, connect: Parameters<PortForwards["open"]>[0]["connect"]): Promise<ClientHttp2Session> => {
    const open = sessions.get(hostId);
    if (open !== undefined) return open;
    const made = (async () => {
      const peer = await connect();
      if (peer === null) throw new Error("offline");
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

  const carry = async (local: Socket, to: Parameters<PortForwards["open"]>[0]): Promise<void> => {
    const session = await sessionTo(to.hostId, to.connect);
    if (local.destroyed) return void hold(session)();
    const free = hold(session);
    const stream = session.request({ [constants.HTTP2_HEADER_METHOD]: "CONNECT", [constants.HTTP2_HEADER_AUTHORITY]: `localhost:${to.port}`, [THREAD_HEADER]: to.threadId });
    stream.once("close", free);
    stream.on("error", () => local.destroy());
    stream.once("close", () => local.destroy());
    local.once("close", () => stream.destroy());
    stream.once("response", (headers) => {
      if (headers[":status"] !== 200) return void local.destroy();
      join(local, stream);
    });
  };

  const drop = (key: string): void => {
    const f = forwards.get(key);
    if (f === undefined) return;
    forwards.delete(key);
    f.close();
    for (const s of f.sockets) s.destroy();
  };

  return {
    open: (to) => {
      const key = `${to.hostId} ${to.threadId} ${to.port}`;
      const kept = forwards.get(key);
      if (kept !== undefined) {
        // The last asked for is the last to go.
        forwards.delete(key);
        forwards.set(key, kept);
        return kept.at;
      }
      const sockets = new Set<Socket>();
      const take = (local: Socket): void => {
        sockets.add(local);
        local.once("close", () => sockets.delete(local));
        local.on("error", () => local.destroy());
        local.setNoDelay(true);
        carry(local, to).catch(() => local.destroy());
      };
      // Its own number when that is free here: a page's links to itself stay right.
      const open = listenLocal(() => createServer({ allowHalfOpen: true }, take), to.port);
      const at = open.then((o) => o.port);
      const close = (): void => void open.then((o) => o.servers.forEach((s) => s.close()), () => undefined);
      forwards.set(key, { threadId: to.shownBy, at, close, sockets });
      at.catch(() => forwards.delete(key));
      for (const old of [...forwards.keys()].slice(0, Math.max(0, forwards.size - FORWARDS_MAX))) drop(old);
      return at;
    },
    threads: () => new Set([...forwards.values()].map((f) => f.threadId)),
    dropThread: (threadId) => {
      for (const [key, f] of [...forwards]) if (f.threadId === threadId) drop(key);
    },
    close: () => {
      for (const key of [...forwards.keys()]) drop(key);
      for (const s of sessions.values()) s.then((session) => session.destroy(), () => undefined);
    },
  };
};
