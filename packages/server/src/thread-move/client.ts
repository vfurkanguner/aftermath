import { createReadStream } from "node:fs";
import { type Agent, type IncomingMessage, request as httpRequest } from "node:http";
import { REMOTE_LINK_FINAL_STATES } from "@aftermath/contracts";
import { Effect } from "effect";
import type { HostLink } from "../remote/link-manager.js";

/*
 * Thread move: HTTP to the other machine's move routes. Over a paired host's link every request is
 * signed with this Mac's device key and runs inside Noise (`link.agent`); tests hand in a plain one.
 */

const JSON_MAX = 64 * 1024 * 1024;
/** No answer at all for this long: the request is given up (a transfer keeps its connection busy). */
const IDLE_TIMEOUT_MS = 60_000;
/** How long a move waits for the link to come up before saying the other machine is offline. */
export const LINK_WAIT_MS = 15_000;

export interface PeerHttp {
  readonly name: string;
  readonly hostId: string;
  /** A JSON (or empty) request; the status and the parsed body (null when none). Rejects on a transport failure. */
  readonly json: (method: string, path: string, body?: unknown) => Promise<{ readonly status: number; readonly body: unknown }>;
  /** A GET whose body is handed to `sink` (which consumes it); the status. Rejects on a transport failure. */
  readonly download: (path: string, sink: (res: IncomingMessage) => Promise<void>) => Promise<number>;
  /** A PUT of `file` from `offset` to its end; the status and JSON body. Rejects on a transport failure. */
  readonly upload: (path: string, file: string, offset: number, length: number) => Promise<{ readonly status: number; readonly body: unknown }>;
  /** One RPC there, payload and exit as the wire has them. Rejects on a transport failure. */
  readonly rpc: HostLink["request"];
  /** Lets the link go (the move holds it while it runs). */
  readonly release: () => void;
}

export interface RequestTarget {
  readonly agent: Agent;
  readonly headers: (method: string, pathAndQuery: string) => Record<string, string>;
  /** The Host header's value (the link's own connections ignore it). */
  readonly host: string;
  readonly port?: number;
}

const readJson = (res: IncomingMessage): Promise<unknown> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on("data", (c: Buffer) => {
      size += c.length;
      if (size > JSON_MAX) res.destroy();
      else chunks.push(c);
    });
    res.once("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text === "") return resolve(null);
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(null);
      }
    });
    res.once("error", () => resolve(null));
    res.once("aborted", () => resolve(null));
  });

export const makePeerHttp = (target: RequestTarget, who: { readonly name: string; readonly hostId: string }, release: () => void, rpc: HostLink["request"]): PeerHttp => {
  const send = (method: string, path: string, headers: Record<string, string>, onReq: (req: ReturnType<typeof httpRequest>) => void) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest({ method, path, host: target.host, ...(target.port === undefined ? {} : { port: target.port }), agent: target.agent, headers: { ...target.headers(method, path), ...headers } });
      req.setTimeout(IDLE_TIMEOUT_MS, () => req.destroy(new Error("idle")));
      req.once("error", reject);
      req.once("response", resolve);
      onReq(req);
    });
  return {
    name: who.name,
    hostId: who.hostId,
    json: async (method, path, body) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
      const res = await send(method, path, payload === null ? { "content-length": "0" } : { "content-type": "application/json", "content-length": String(payload.length) }, (req) =>
        req.end(payload ?? undefined),
      );
      return { status: res.statusCode ?? 0, body: await readJson(res) };
    },
    download: async (path, sink) => {
      const res = await send("GET", path, {}, (req) => req.end());
      if (res.statusCode !== 200) {
        res.resume();
        return res.statusCode ?? 0;
      }
      await sink(res);
      return 200;
    },
    upload: async (path, file, offset, length) => {
      const res = await send("PUT", path, { "content-type": "application/octet-stream", "content-length": String(length) }, (req) => {
        if (length === 0) {
          req.end();
          return;
        }
        const input = createReadStream(file, { start: offset, end: offset + length - 1 });
        input.once("error", (e) => req.destroy(e));
        input.pipe(req);
      });
      return { status: res.statusCode ?? 0, body: await readJson(res) };
    },
    rpc,
    release,
  };
};

/** The move's HTTP over a paired host's link, once the link is online (else `null`: offline). */
export const peerOverLink = (link: HostLink): Effect.Effect<PeerHttp | null> =>
  Effect.promise(async () => {
    const release = link.acquire();
    const state = await link.settled(LINK_WAIT_MS);
    if (state !== "online") {
      release();
      return null;
    }
    return makePeerHttp({ agent: link.agent, headers: link.signedHeaders, host: "remote" }, { name: link.hostName, hostId: link.hostId }, release, link.request);
  });

/** Whether a link state means it will not come back without the user (never worth a retry). */
export const linkFinal = (link: HostLink): boolean => REMOTE_LINK_FINAL_STATES.has(link.current());
