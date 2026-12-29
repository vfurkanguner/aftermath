import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { connect, isIP } from "node:net";
import type { Duplex } from "node:stream";
import { addressOpen, addressPublic, isLoopback } from "./addresses.js";

/*
 * The one way out of the host's Chromium. It runs outside the agents' sandbox, so what its pages may
 * reach is decided here, not in the page: Chromium sends every request, WebSocket and TLS connection
 * to this forward proxy (it resolves no name and opens no other socket), which resolves the name,
 * checks the address and connects to that same address.
 *
 * It listens on loopback, where the agents' own commands could find it: each browser context has
 * credentials of its own, given to Chromium over its pipe, and nothing is forwarded without them.
 * They also say what the context may reach:
 *  - `web`: any web address but the closed ones (`addresses.ts`); this machine's dev servers included.
 *  - `frame`: a page being printed or drawn: its own folder on this server, and nothing else.
 *  - `away`: on a person's own Mac, the browser tabs of a thread that works on another machine
 *    (`browser/away-routes.ts`): that machine's localhost, and public addresses. Never this Mac's own
 *    localhost nor the networks it is on.
 */

export type ProxyPolicy =
  | { readonly kind: "web"; /** The chat's checkout, when known: which dev server a shared port means. */ readonly near?: string | undefined }
  | { readonly kind: "frame"; /** `http://127.0.0.1:<port>/frame/<cap>/` */ readonly folder: string }
  | { readonly kind: "away"; /** To that machine's own localhost. */ readonly connect: (port: number) => Promise<Duplex>; /** Whether `port` is this server's: its pages (`/frame/<cap>/`) are shown in these tabs too. */ readonly framesOn: (port: number) => boolean };

/** Why the proxy did not connect. */
export type ProxyFailure = "blocked" | "refused" | "unresolved" | "unreachable" | "timeout";

export interface ProxyGrant {
  readonly username: string;
  readonly password: string;
  /** Why the last connection for `url`'s host and port failed, or undefined when it did not. */
  readonly failure: (url: string) => ProxyFailure | undefined;
  readonly revoke: () => void;
}

export interface FilterProxy {
  readonly port: number;
  readonly grant: (policy: ProxyPolicy) => ProxyGrant;
  readonly close: () => Promise<void>;
}

export interface FilterProxyOptions {
  /** This server's own ports: closed on every address of this machine. */
  readonly ownPorts: () => ReadonlySet<number>;
  /** Connects to a dev server on this machine, in whichever network namespace it listens. */
  readonly connectLocal: (port: number, opts?: { near?: string }) => Promise<Duplex>;
  readonly resolve?: (host: string) => Promise<ReadonlyArray<string>>;
}

const LOOPBACK = "127.0.0.1";
const CONNECT_TIMEOUT_MS = 10_000;
/** More than Chromium opens for a few busy pages. */
const MAX_CONNECTIONS = 512;
const MAX_NOTES = 200;
/** Between two hops only: never passed on. */
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "expect"]);

/** What an `away` tab shows in place of the page. */
const AWAY_TEXT: Readonly<Record<ProxyFailure, string>> = {
  blocked: "This address is on your own network. A thread that works on another machine can't open it.",
  refused: "Nothing answers there right now. Is the server running?",
  unresolved: "There is no site with this name.",
  unreachable: "The thread's machine can't be reached right now.",
  timeout: "It took too long to answer.",
};

class ConnectError extends Error {
  constructor(readonly reason: ProxyFailure) {
    super(reason);
  }
}

interface Grant {
  readonly password: Buffer;
  readonly policy: ProxyPolicy;
  readonly notes: Map<string, ProxyFailure>;
}

const reasonOf = (error: unknown): ProxyFailure => {
  if (error instanceof ConnectError) return error.reason;
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
  return code === "ETIMEDOUT" ? "timeout" : code === "EHOSTUNREACH" || code === "ENETUNREACH" ? "unreachable" : "refused";
};

const within = <A>(work: Promise<A>, late: (made: A) => void): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    let over = false;
    const timer = setTimeout(() => {
      over = true;
      reject(new ConnectError("timeout"));
    }, CONNECT_TIMEOUT_MS);
    work.then(
      (made) => {
        clearTimeout(timer);
        if (over) late(made);
        else resolve(made);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

const dial = (address: string, port: number): Promise<Duplex> =>
  new Promise((resolve, reject) => {
    const socket = connect({ host: address, port });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("error", reject);
      socket.setNoDelay(true);
      resolve(socket);
    });
  });

const portOf = (url: URL): number => (url.port !== "" ? Number(url.port) : url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80);
const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
/** A page this Mac's own server holds, by its secret address: read only. */
const isFrame = (method: string | undefined, url: URL): boolean =>
  (method === "GET" || method === "HEAD") && (url.hostname === LOOPBACK || url.hostname === "localhost") && /^\/frame\/[A-Za-z0-9_-]{20,}\//.test(url.pathname);
const noteKey = (url: URL): string => `${hostOf(url)}:${portOf(url)}`;

const headersOf = (raw: ReadonlyArray<string>, dropHost: boolean): string[] => {
  const kept: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i]!.toLowerCase();
    if (!HOP.has(name) && !(dropHost && name === "host")) kept.push(raw[i]!, raw[i + 1]!);
  }
  return kept;
};

export const makeFilterProxy = async (opts: FilterProxyOptions): Promise<FilterProxy> => {
  const grants = new Map<string, Grant>();
  const sockets = new Set<Duplex>();
  const resolveName = opts.resolve ?? (async (host: string) => (await lookup(host, { all: true })).map((a) => a.address));

  const grantOf = (header: string | undefined): Grant | undefined => {
    const m = /^basic\s+([A-Za-z0-9+/=]+)$/i.exec(header ?? "");
    if (m === null) return undefined;
    const text = Buffer.from(m[1]!, "base64").toString("utf8");
    const colon = text.indexOf(":");
    const grant = grants.get(text.slice(0, colon));
    const given = Buffer.from(text.slice(colon + 1));
    return grant !== undefined && given.length === grant.password.length && timingSafeEqual(given, grant.password) ? grant : undefined;
  };

  const addressesOf = async (host: string): Promise<ReadonlyArray<string>> => {
    if (isIP(host) !== 0) return [host];
    // Always this machine, whatever a resolver would say.
    if (host === "localhost" || host.endsWith(".localhost")) return [LOOPBACK];
    const found = await within(resolveName(host), () => undefined).catch((error: unknown) => {
      throw error instanceof ConnectError ? error : new ConnectError("unresolved");
    });
    if (found.length === 0) throw new ConnectError("unresolved");
    return found;
  };

  /** For an `away` page: that machine's localhost, or a public address that was checked. */
  const openAway = async (url: URL, there: (port: number) => Promise<Duplex>): Promise<Duplex> => {
    const port = portOf(url);
    const addresses = await addressesOf(hostOf(url));
    if (addresses.every(isLoopback)) return within(there(port), (made) => made.destroy());
    const allowed = addresses.filter(addressPublic);
    if (allowed.length === 0) throw new ConnectError("blocked");
    let failed: unknown;
    for (const address of allowed) {
      try {
        return await within(dial(address, port), (made) => made.destroy());
      } catch (error) {
        failed = error;
      }
    }
    throw failed;
  };

  /** A connection to `url`'s host for a `web` page: to an address that was checked, and only to it. */
  const open = async (url: URL, near: string | undefined): Promise<Duplex> => {
    const port = portOf(url);
    const addresses = await addressesOf(hostOf(url));
    const own = opts.ownPorts();
    const allowed = addresses.filter((a) => addressOpen(a, port, own));
    if (allowed.length === 0) throw new ConnectError("blocked");
    let failed: unknown;
    let local = false;
    for (const address of allowed) {
      const loop = isLoopback(address);
      // `127.0.0.1` and `::1` are one question to it.
      if (loop && local) continue;
      local ||= loop;
      try {
        return await within(loop ? opts.connectLocal(port, near === undefined ? {} : { near }) : dial(address, port), (made) => made.destroy());
      } catch (error) {
        failed = error;
      }
    }
    throw failed;
  };

  const connectFor = async (grant: Grant, url: URL): Promise<Duplex> => {
    const key = noteKey(url);
    grant.notes.delete(key);
    try {
      // `frame`: its URL was held to its folder already, whose origin is this server.
      const { policy } = grant;
      const socket = await (policy.kind === "frame"
        ? within(dial(LOOPBACK, portOf(url)), (made) => made.destroy())
        : policy.kind === "away"
          ? openAway(url, policy.connect)
          : open(url, policy.near));
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      return socket;
    } catch (error) {
      if (grant.notes.size >= MAX_NOTES) grant.notes.clear();
      grant.notes.set(key, reasonOf(error));
      throw error;
    }
  };

  const refuse = (res: ServerResponse, status: number, headers: Record<string, string> = {}, text = ""): void => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { "content-length": String(Buffer.byteLength(text)), ...(text === "" ? {} : { "content-type": "text/plain; charset=utf-8" }), ...headers });
    res.end(text);
  };
  const NEED_AUTH = { "proxy-authenticate": 'Basic realm="aftermath"' };

  const forward = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const grant = grantOf(req.headers["proxy-authorization"]);
    if (grant === undefined) return refuse(res, 407, NEED_AUTH);
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      return refuse(res, 400);
    }
    if (url.protocol !== "http:") return refuse(res, 400);
    const { policy } = grant;
    if (policy.kind === "frame" && !((req.method === "GET" || req.method === "HEAD") && url.href.startsWith(policy.folder))) return refuse(res, 403);
    let upstream: Duplex;
    try {
      upstream = await (policy.kind === "away" && isFrame(req.method, url) && policy.framesOn(portOf(url)) ? within(dial(LOOPBACK, portOf(url)), (made) => made.destroy()) : connectFor(grant, url));
    } catch (error) {
      const reason = reasonOf(error);
      return refuse(res, reason === "blocked" ? 403 : 502, {}, policy.kind === "away" ? AWAY_TEXT[reason] : "");
    }
    if (res.destroyed) {
      upstream.destroy();
      return;
    }
    // The Host is the address that was checked, whatever the header said.
    const out = request({
      createConnection: () => upstream,
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers: ["Host", url.host, ...headersOf(req.rawHeaders, true)],
      setHost: false,
    });
    const drop = (): void => {
      out.destroy();
      upstream.destroy();
    };
    out.on("response", (answer) => {
      try {
        res.sendDate = false;
        res.writeHead(answer.statusCode ?? 502, answer.statusMessage, headersOf(answer.rawHeaders, false));
      } catch {
        drop();
        return refuse(res, 502);
      }
      answer.on("error", () => res.destroy());
      answer.pipe(res);
    });
    // An `Upgrade` was never passed on: a server that switches protocols anyway is not followed.
    out.on("upgrade", drop);
    out.on("error", () => refuse(res, 502));
    res.on("close", drop);
    req.on("error", drop);
    req.pipe(out);
  };

  const server = createServer((req, res) => {
    void forward(req, res).catch(() => refuse(res, 502));
  });
  server.maxConnections = MAX_CONNECTIONS;
  // TLS and WebSockets.
  server.on("connect", (req: IncomingMessage, client: Duplex, head: Buffer) => {
    client.on("error", () => client.destroy());
    const say = (line: string, extra = ""): void => void client.end(`HTTP/1.1 ${line}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
    const grant = grantOf(req.headers["proxy-authorization"]);
    if (grant === undefined) return say("407 Proxy Authentication Required", `Proxy-Authenticate: ${NEED_AUTH["proxy-authenticate"]}\r\n`);
    let url: URL;
    try {
      url = new URL(`http://${req.url ?? ""}`);
    } catch {
      return say("400 Bad Request");
    }
    if (grant.policy.kind === "frame") return say("403 Forbidden");
    connectFor(grant, url).then(
      (upstream) => {
        if (client.destroyed) return upstream.destroy();
        upstream.on("error", () => client.destroy());
        upstream.on("close", () => client.destroy());
        client.on("close", () => upstream.destroy());
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      },
      (error: unknown) => say(reasonOf(error) === "blocked" ? "403 Forbidden" : "502 Bad Gateway"),
    );
  });
  server.on("upgrade", (_req, socket: Duplex) => socket.destroy());
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the browser's proxy has no port");

  return {
    port: address.port,
    grant: (policy) => {
      const username = randomBytes(12).toString("hex");
      const password = randomBytes(32).toString("hex");
      const grant: Grant = { password: Buffer.from(password), policy, notes: new Map() };
      grants.set(username, grant);
      return {
        username,
        password,
        failure: (url) => {
          try {
            return grant.notes.get(noteKey(new URL(url)));
          } catch {
            return undefined;
          }
        },
        revoke: () => void grants.delete(username),
      };
    },
    close: () => {
      grants.clear();
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
};
