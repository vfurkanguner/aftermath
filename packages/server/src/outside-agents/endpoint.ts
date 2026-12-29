import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { OutsideAgent } from "@aftermath/contracts";
import { clientIdOf, type OutsideRegistry, redirectAllowed } from "./registry.js";

/*
 * Outside agents' own listener, on this Mac's loopback only and apart from the app's server: the
 * MCP endpoint and the OAuth sign-in in front of it. Nothing else answers here, and a request a
 * web page makes is refused (its Origin, or a Host that is not this one's: DNS rebinding).
 */

export const OUTSIDE_PORT = 4780;
/** Tried after it when another program holds a port. */
const PORTS_TRIED = 20;
const BODY_MAX = 1_000_000;
const MCP_PATH = "/mcp";

const escaped = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title: string, text: string, script = ""): string => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Aftermath</title><meta name="viewport" content="width=device-width">
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:light-dark(#fff,#0d0d0e);color:light-dark(#18181b,#ececee);font:15px/22px system-ui,sans-serif}main{max-width:360px;padding:24px;text-align:center}h1{margin:0 0 6px;font-size:18px;line-height:26px;font-weight:600}p{margin:0;color:light-dark(#6b6b72,#9a9aa0)}</style>
<main role="status"><h1 id="t">${escaped(title)}</h1><p id="p">${escaped(text)}</p></main>${script}</html>`;
const WAITING_SCRIPT = `<script>
const say=(t,p)=>{document.getElementById("t").textContent=t;document.getElementById("p").textContent=p};
const ask=async()=>{try{const r=await fetch(location.pathname+"/wait"+location.hash.replace("#","?id="));const {next}=await r.json();
if(r.status===404)return say("This took too long","Start the connection again from the agent.");
if(next){say("You can close this page","Go on in the agent.");location.href=next;return}}catch{}setTimeout(ask,700)};ask()</script>`;

export interface Endpoint {
  readonly port: number;
  readonly close: () => Promise<void>;
}

const bodyOf = (req: IncomingMessage): Promise<string | null> =>
  new Promise((resolve) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (d: Buffer) => {
      size += d.length;
      if (size <= BODY_MAX) parts.push(d);
    });
    req.on("end", () => resolve(size > BODY_MAX ? null : Buffer.concat(parts).toString("utf8")));
    req.on("error", () => resolve(null));
  });
const parsed = (raw: string | null): unknown => {
  try {
    return JSON.parse(raw ?? "");
  } catch {
    return undefined;
  }
};

export const outsideHandler =
  (registry: OutsideRegistry, port: () => number, to: {
    readonly mcp: (agent: OutsideAgent, message: unknown) => Promise<object | null>;
    readonly terminal: (agent: OutsideAgent, args: ReadonlyArray<string>, cwd: string) => Promise<string>;
    /** The terminal's sign-in: null asks for one, an id asks whether it was answered. */
    readonly terminalSignIn: (id: string | null) => string;
  }) =>
  async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const send = (status: number, body: object | string | null, headers: Record<string, string> = {}): void => {
      const html = typeof body === "string";
      res.writeHead(status, {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        ...(body === null ? {} : { "content-type": html ? "text/html; charset=utf-8" : "application/json" }),
        ...(html ? { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } : {}),
        ...headers,
      });
      res.end(body === null ? undefined : html ? body : JSON.stringify(body));
    };
    const hosts = [`localhost:${port()}`, `127.0.0.1:${port()}`, `[::1]:${port()}`];
    const host = req.headers.host ?? "";
    const origin = req.headers.origin;
    if (!hosts.includes(host) || (origin !== undefined && !hosts.includes(origin.replace(/^http:\/\//, "")))) return send(403, { error: "forbidden" });
    const base = `http://${host}`;
    const url = new URL(req.url ?? "/", base);
    const post = req.method === "POST";
    const signedIn = (): OutsideAgent | null => registry.byToken(/^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "");
    const plain = (text: string): void => {
      res.writeHead(200, { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" });
      res.end(text);
    };
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource":
      case `/.well-known/oauth-protected-resource${MCP_PATH}`:
        return send(200, { resource: `${base}${MCP_PATH}`, resource_name: "Aftermath", authorization_servers: [base], bearer_methods_supported: ["header"] });
      case "/.well-known/oauth-authorization-server":
      case `/.well-known/oauth-authorization-server${MCP_PATH}`:
        return send(200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      case "/register": {
        if (!post) return send(405, null, { allow: "POST" });
        const c = parsed(await bodyOf(req)) as { readonly client_name?: unknown; readonly redirect_uris?: unknown } | null | undefined;
        const redirects = Array.isArray(c?.redirect_uris) ? (c.redirect_uris as unknown[]) : [];
        const good = redirects.filter((r): r is string => typeof r === "string" && r.length <= 300 && redirectAllowed(r)).slice(0, 5);
        if (good.length === 0) return send(400, { error: "invalid_redirect_uri", error_description: "Aftermath lets in agents on this Mac only" });
        const name = typeof c?.client_name === "string" ? c.client_name : "";
        return send(201, {
          client_id: clientIdOf({ name, redirects: good }),
          client_name: name,
          redirect_uris: good,
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        });
      }
      case "/authorize": {
        if (req.method !== "GET") return send(405, null, { allow: "GET" });
        const asked = registry.authorize(url.searchParams);
        // The page finds its id after "#".
        return asked.ok ? send(302, null, { location: `/authorize/page#${asked.id}` }) : send(400, page("Could not connect", asked.error));
      }
      case "/authorize/page":
        return send(200, page("Allow it in Aftermath", "This page goes on by itself once you have.", WAITING_SCRIPT));
      case "/authorize/page/wait": {
        const next = registry.next(url.searchParams.get("id") ?? "");
        return next === undefined ? send(404, { next: null }) : send(200, { next });
      }
      case "/token": {
        if (!post) return send(405, null, { allow: "POST" });
        const token = registry.exchange(new URLSearchParams((await bodyOf(req)) ?? ""));
        return token === null ? send(400, { error: "invalid_grant" }) : send(200, { access_token: token, token_type: "Bearer" });
      }
      case "/command/sign-in":
        if (!post) return send(405, null, { allow: "POST" });
        return plain(to.terminalSignIn(new URLSearchParams((await bodyOf(req)) ?? "").get("id")));
      case "/command": {
        if (!post) return send(405, null, { allow: "POST" });
        const typed = new URLSearchParams((await bodyOf(req)) ?? "");
        const agent = signedIn();
        return plain(agent === null ? "sign-in" : await to.terminal(agent, typed.getAll("arg"), typed.get("cwd") ?? ""));
      }
      case MCP_PATH: {
        const agent = signedIn();
        if (agent === null) return send(401, { error: "invalid_token" }, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource${MCP_PATH}"` });
        if (!post) return send(405, null, { allow: "POST" });
        const message = parsed(await bodyOf(req));
        if (message === undefined) return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Not JSON" } });
        const answer = await to.mcp(agent, message);
        return answer === null ? send(202, null) : send(200, answer);
      }
      default:
        return send(404, { error: "not_found" });
    }
  };

const listen = (server: Server, port: number, host: string): Promise<number | null> =>
  new Promise((resolve, reject) => {
    server.once("error", (e: NodeJS.ErrnoException) => (e.code === "EADDRINUSE" || e.code === "EACCES" ? resolve(null) : reject(e)));
    server.listen(port, host, () => {
      const at = server.address();
      resolve(typeof at === "object" && at !== null ? at.port : port);
    });
  });
const closed = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

/**
 * Opens it on the port it had, else the first free one. `localhost` may mean `::1` to an agent, so
 * a port another program holds there is not free either (it would be handed the agent's token).
 */
export const openEndpoint = async (wanted: number, make: (port: () => number) => (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<Endpoint | null> => {
  for (let i = 0; i < (wanted === 0 ? 5 : PORTS_TRIED); i += 1) {
    let port = 0;
    const handle = make(() => port);
    const answer = (req: IncomingMessage, res: ServerResponse): void => {
      handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    };
    const four = createServer(answer);
    const got = await listen(four, wanted === 0 ? 0 : wanted + i, "127.0.0.1");
    if (got === null) continue;
    port = got;
    const six = createServer(answer);
    // No IPv6 here at all: `localhost` is 127.0.0.1 then.
    const also = await listen(six, port, "::1").catch(() => undefined);
    if (also === null) {
      await closed(four);
      continue;
    }
    return { port, close: async () => void (await Promise.all([closed(four), also === undefined ? undefined : closed(six)])) };
  }
  return null;
};
