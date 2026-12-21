import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type WebSocket, WebSocketServer } from "ws";
import { describe, expect, it } from "vite-plus/test";
import { handle } from "../src/app.js";
import type { DurableObjectNamespace, Env } from "../src/env.js";
import { signingKeys, signJwt } from "../src/jose.js";
import { type HibernatingSocket, RelayObject, type RelayObjectState } from "../src/relay.js";
import { HOST, relayConformance, type RelayUnderTest } from "../../../packages/relay/test/conformance.ts";
import { RELAY_AUDIENCE_PREFIX, RELAY_TICKET_TYP } from "../../../packages/relay/src/index.ts";
import { ISSUER, setup } from "./harness.js";

/*
 * The relay's Durable Object host, run as the Worker runs it: requests go through `handle` (ticket
 * checked there), the namespace makes a **new** `RelayObject` for every request and every socket
 * event, as after hibernation, so the room must live entirely in the sockets' attachments. A small
 * Node server bridges real WebSockets to the object's hibernatable sockets.
 */

class FakeHibernating implements HibernatingSocket {
  attachment: unknown = null;
  real: WebSocket | null = null;
  queued: (() => void)[] = [];
  closed = false;
  private run(op: () => void) {
    if (this.real === null) this.queued.push(op);
    else op();
  }
  send(data: string | ArrayBuffer | Uint8Array) {
    if (this.closed) throw new Error("closed");
    this.run(() => this.real!.send(data));
  }
  close(code?: number, reason?: string) {
    if (this.closed) throw new Error("closed");
    this.closed = true;
    this.run(() => this.real!.close(code, reason));
  }
  serializeAttachment(value: unknown) {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment() {
    return this.attachment;
  }
}

const fakeNamespace = () => {
  const states = new Map<string, RelayObjectState & { sockets: FakeHibernating[]; store: Map<string, unknown> }>();
  const stateOf = (name: string) => {
    let s = states.get(name);
    if (s === undefined) {
      const sockets: FakeHibernating[] = [];
      const store = new Map<string, unknown>();
      s = {
        sockets,
        store,
        acceptWebSocket: (ws) => void sockets.push(ws as FakeHibernating),
        getWebSockets: () => [...sockets],
        storage: { get: async <T,>(k: string) => store.get(k) as T | undefined, put: async (k, v) => void store.set(k, structuredClone(v)) },
      };
      states.set(name, s);
    }
    return s;
  };
  const ns: DurableObjectNamespace = {
    idFromName: (name) => name,
    get: (id) => ({ fetch: (request) => new RelayObject(stateOf(id as string), {}).fetch(request) }),
  };
  return { ns, stateOf, states };
};

RelayObject.newPair = () => {
  const server = new FakeHibernating();
  return [server, server];
};
RelayObject.upgradeResponse = (client) => Object.assign(new Response(null, { status: 200 }), { upgradedTo: client });

const startWorkerRelay = async (overrides: Partial<Env> = {}) => {
  const { ns, stateOf } = fakeNamespace();
  const w = await setup({ RELAY: ns, ...overrides });
  // The conformance host has a live directory row (a data socket is refused for an id nobody wrote).
  w.sqlite.prepare("INSERT INTO accounts (id, email, email_verified, created_at) VALUES ('acct-conformance', NULL, 0, 0)").run();
  w.sqlite
    .prepare("INSERT INTO macs (host_id, account_id, name, noise_pub, routes_json, updated_at) VALUES (?, 'acct-conformance', 'Mac', ?, '[]', ?)")
    .run(HOST, "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE=", w.nowS());
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const server = createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const headers: Record<string, string> = { "cf-connecting-ip": "203.0.113.7" };
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    void w.call(req.url ?? "/", { headers }).then((response) => {
      const fake = (response as Response & { upgradedTo?: FakeHibernating }).upgradedTo;
      if (fake === undefined) {
        socket.end(`HTTP/1.1 ${response.status} Refused\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
        return;
      }
      const hostId = decodeURIComponent(new URL(req.url!, ISSUER).pathname.split("/")[2]!);
      const state = stateOf(hostId);
      wss.handleUpgrade(req, socket, head, (ws) => {
        fake.real = ws;
        for (const op of fake.queued.splice(0)) op();
        // Every event wakes a fresh object, as after hibernation.
        ws.on("message", (data, isBinary) => {
          const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          const message = isBinary ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes.toString("utf8");
          void new RelayObject(state, {}).webSocketMessage(fake, message as ArrayBuffer | string);
        });
        ws.once("close", () => {
          fake.closed = true;
          void new RelayObject(state, {}).webSocketClose(fake).then(() => {
            state.sockets.splice(state.sockets.indexOf(fake), 1);
          });
        });
      });
    });
  });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  return { w, port, stateOf, close: () => new Promise<void>((resolve) => {
    for (const c of wss.clients) c.terminate();
    server.close(() => resolve());
  }) };
};

relayConformance("Durable Object on the auth Worker", async (): Promise<RelayUnderTest> => {
  const r = await startWorkerRelay();
  const keys = await signingKeys(r.w.env.SIGNING_KEY, undefined);
  const forger = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const forgedKeys = { ...keys, privateKey: forger.privateKey };
  const claims = (hostId: string, role: string, sub: string) => ({ iss: ISSUER, aud: `${RELAY_AUDIENCE_PREFIX}${hostId}`, role, sub, exp: r.w.nowS() + 60 });
  return {
    url: `ws://127.0.0.1:${r.port}`,
    ticket: (hostId, role, sub) => signJwt(keys, RELAY_TICKET_TYP, claims(hostId, role, sub)),
    forgedTicket: (hostId, role, sub) => signJwt(forgedKeys, RELAY_TICKET_TYP, claims(hostId, role, sub)),
    advance: (seconds) => r.w.advance(seconds),
    counters: async () => {
      // The object's stored totals, as `/relay/<hostId>/stats` reads them.
      const response = await new RelayObject(r.stateOf(HOST), {}).fetch(new Request("https://relay.internal/stats"));
      return (await response.json()) as { messages: number; bytes: number };
    },
    close: r.close,
  };
});

// ---- tickets: who gets one ---------------------------------------------------------------------

const NOISE_PUB = "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE=";
type World = Awaited<ReturnType<typeof setup>>;
const putMac = (w: World, token: string, hostId: string, relayAccess?: string[]) =>
  w.call(`/directory/macs/${hostId}`, {
    method: "PUT",
    body: JSON.stringify({ name: "Ada's Mac", noisePub: NOISE_PUB, routes: [], ...(relayAccess === undefined ? {} : { relayAccess }) }),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
const askTicket = (w: World, token: string, body: unknown) =>
  w.call("/relay/ticket", { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
const phoneToken = async (w: World) => {
  const flow = await w.webSignIn("google", { clientId: "aftermath-ios", redirectUri: "aftermath://auth/callback" });
  const t = (await (
    await w.form("/token", { grant_type: "authorization_code", code: flow.code!, code_verifier: flow.verifier, client_id: "aftermath-ios", redirect_uri: "aftermath://auth/callback" })
  ).json()) as { access_token: string };
  return t.access_token;
};

describe("/relay/ticket", () => {
  it("the Mac's own account gets a host ticket on the desktop and a client ticket on its phone", async () => {
    const { ns } = fakeNamespace();
    const w = await setup({ RELAY: ns });
    const ada = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    expect((await putMac(w, ada.access_token, HOST)).status).toBe(200);
    const host = await askTicket(w, ada.access_token, { hostId: HOST, role: "host" });
    expect(host.status).toBe(200);
    const body = (await host.json()) as { ticket: string; expiresIn: number; url: string };
    expect(body.expiresIn).toBe(60);
    expect(body.url).toBe(ISSUER);
    const phone = await phoneToken(w);
    expect((await askTicket(w, phone, { hostId: HOST, role: "client" })).status).toBe(200);
    // A phone never opens the Mac's side of the room.
    expect((await askTicket(w, phone, { hostId: HOST, role: "host" })).status).toBe(403);
  });

  it("a stranger gets nothing: another account, an unknown Mac, no token", async () => {
    const { ns } = fakeNamespace();
    const w = await setup({ RELAY: ns });
    const ada = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    await putMac(w, ada.access_token, HOST);
    const eve = await w.tokensFor({ sub: "g-eve", email: "eve@example.com", email_verified: true });
    expect((await askTicket(w, eve.access_token, { hostId: HOST, role: "client" })).status).toBe(403);
    expect((await askTicket(w, eve.access_token, { hostId: HOST, role: "host" })).status).toBe(403);
    expect((await askTicket(w, ada.access_token, { hostId: "host-9999-nothere", role: "client" })).status).toBe(403);
    expect((await w.call("/relay/ticket", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await askTicket(w, ada.access_token, { hostId: "x", role: "client" })).status).toBe(400);
  });

  it("an account the Mac lists (a paired device, an invited guest) gets a client ticket", async () => {
    const { ns } = fakeNamespace();
    const w = await setup({ RELAY: ns });
    const ada = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    const bob = await w.tokensFor({ sub: "g-bob", email: "bob@example.com", email_verified: true });
    const bobSub = JSON.parse(atob(bob.access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).sub as string;
    await putMac(w, ada.access_token, HOST, [bobSub]);
    expect((await askTicket(w, bob.access_token, { hostId: HOST, role: "client" })).status).toBe(200);
    expect((await askTicket(w, bob.access_token, { hostId: HOST, role: "host" })).status).toBe(403);
    // Taken off the list: refused again.
    await putMac(w, ada.access_token, HOST, []);
    expect((await askTicket(w, bob.access_token, { hostId: HOST, role: "client" })).status).toBe(403);
  });

  it("tickets are rate-limited per account, and the relay answers 503 where it is not set up", async () => {
    const { ns } = fakeNamespace();
    const w = await setup({ RELAY: ns });
    const ada = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    await putMac(w, ada.access_token, HOST);
    w.env.RELAY_LIMITER = { limit: async () => ({ success: false }) };
    expect((await askTicket(w, ada.access_token, { hostId: HOST, role: "host" })).status).toBe(429);
    const bare = await setup();
    const t = await bare.tokensFor();
    expect((await askTicket(bare, t.access_token, { hostId: HOST, role: "host" })).status).toBe(503);
  });

  it("a minted ticket opens the room through the Worker, and expires after a minute", async () => {
    const r = await startWorkerRelay();
    // Not the conformance host: the harness owns that row.
    const H = "host-0003-abcdef";
    try {
      const ada = await r.w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
      await putMac(r.w, ada.access_token, H);
      const { ticket } = (await (await askTicket(r.w, ada.access_token, { hostId: H, role: "host" })).json()) as { ticket: string };
      const ok = await r.w.call(`/relay/${H}?ticket=${ticket}`, { headers: { upgrade: "websocket" } });
      expect((ok as Response & { upgradedTo?: unknown }).upgradedTo).toBeDefined();
      r.w.advance(61);
      expect((await r.w.call(`/relay/${H}?ticket=${ticket}`, { headers: { upgrade: "websocket" } })).status).toBe(401);
    } finally {
      await r.close();
    }
  });

  it("the owner reads the room's counters; nobody else does", async () => {
    const { ns } = fakeNamespace();
    const w = await setup({ RELAY: ns });
    const ada = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    await putMac(w, ada.access_token, HOST);
    const stats = await w.call(`/relay/${HOST}/stats`, { headers: { authorization: `Bearer ${ada.access_token}` } });
    expect(stats.status).toBe(200);
    expect(await stats.json()).toMatchObject({ messages: 0, bytes: 0, hostOnline: false, paired: 0, waiting: 0 });
    const eve = await w.tokensFor({ sub: "g-eve", email: "eve@example.com", email_verified: true });
    expect((await w.call(`/relay/${HOST}/stats`, { headers: { authorization: `Bearer ${eve.access_token}` } })).status).toBe(404);
  });

  it("an anonymous data socket never makes a room: bad shapes, an unknown Mac, too many from one IP", async () => {
    const { ns, states } = fakeNamespace();
    const w = await setup({ RELAY: ns });
    const ada = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    await putMac(w, ada.access_token, HOST);
    const sid = "s".repeat(32);
    const key = "k".repeat(43);
    const up = (path: string) => w.call(path, { headers: { upgrade: "websocket" } });
    expect((await up(`/relay/${HOST}?sid=a&key=b`)).status).toBe(401);
    expect((await up(`/relay/${HOST}?sid=${sid}&key=short`)).status).toBe(401);
    expect((await up(`/relay/%E0%A4%A?sid=${sid}&key=${key}`)).status).toBe(404);
    // A made-up host id: refused at the Worker, no object made for it.
    expect((await up(`/relay/host-made-up-1234?sid=${sid}&key=${key}`)).status).toBe(401);
    expect(states.has("host-made-up-1234")).toBe(false);
    // A live Mac's room with a wrong key: the room refuses it, and nothing is written for it.
    const refused = (await up(`/relay/${HOST}?sid=${sid}&key=${key}`)) as Response & { upgradedTo?: { closed: boolean } };
    expect(refused.upgradedTo?.closed).toBe(true);
    expect(states.get(HOST)?.store.size ?? 0).toBe(0);
    // Per IP: past the limit, refused before the room.
    w.env.RELAY_LIMITER = { limit: async ({ key: k }) => ({ success: !k.startsWith("relay-data:") }) };
    expect((await up(`/relay/${HOST}?sid=${sid}&key=${key}`)).status).toBe(429);
  });

  it("ticketed upgrades are rate-limited per account and refused sockets are tracked in stats", async () => {
    const { ns, stateOf } = fakeNamespace();
    const w = await setup({ RELAY: ns });
    const ada = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    await putMac(w, ada.access_token, HOST);
    const { ticket } = (await (await askTicket(w, ada.access_token, { hostId: HOST, role: "client" })).json()) as { ticket: string };
    // Per-account connect limit blocks reusing a valid ticket past the budget.
    w.env.RELAY_LIMITER = { limit: async ({ key: k }) => ({ success: !k.startsWith("relay-connect:") }) };
    expect((await w.call(`/relay/${HOST}?ticket=${ticket}`, { headers: { upgrade: "websocket" } })).status).toBe(429);
    // Warm Durable Object instance: a refusal followed by an admission folds refused into stored totals.
    w.env.RELAY_LIMITER = undefined;
    const obj = new RelayObject(stateOf(HOST), {});
    await obj.fetch(new Request("https://relay.internal/room", { headers: { "x-aftermath-relay-admission": JSON.stringify({ kind: "none" }) } }));
    const warm = (await (await obj.fetch(new Request("https://relay.internal/stats"))).json()) as { refused: number; admitted: number };
    expect(warm.refused).toBe(1);
    await obj.fetch(
      new Request("https://relay.internal/room", {
        headers: { "x-aftermath-relay-admission": JSON.stringify({ kind: "ticket", ticket: { sub: "acct-ada", role: "host", hostId: HOST, exp: w.nowS() + 60 } }) },
      }),
    );
    const persisted = (await (await new RelayObject(stateOf(HOST), {}).fetch(new Request("https://relay.internal/stats"))).json()) as { refused: number; admitted: number };
    expect(persisted.refused).toBe(1);
    expect(persisted.admitted).toBe(1);
  });
});

