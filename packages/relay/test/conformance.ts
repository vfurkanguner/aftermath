import WebSocket from "ws";
import { describe, expect, it } from "vite-plus/test";
import { parseRelayMessage, RELAY_CLOSE, relayRoomUrl } from "../src/index.ts";

/*
 * The relay's conformance suite (AFT-546): every host of the relay protocol (the Durable Object on
 * the auth Worker, the standalone Node service) runs these same tests over real WebSockets.
 */

export interface RelayUnderTest {
  /** `ws://127.0.0.1:<port>` (rooms are under `/relay/<hostId>`). */
  readonly url: string;
  /** A ticket the relay admits for `hostId` (signed by its issuer). */
  ticket(hostId: string, role: "host" | "client", sub: string): Promise<string>;
  /** A ticket with the right claims, signed by a key the relay does not know. */
  forgedTicket(hostId: string, role: "host" | "client", sub: string): Promise<string>;
  /** Moves the clock tickets are checked against. */
  advance(seconds: number): void;
  /** Forwarded binary messages and bytes so far. */
  counters(): Promise<{ messages: number; bytes: number }>;
  close(): Promise<void>;
}

export const HOST = "host-0001-abcdef";
export const OTHER_HOST = "host-0002-abcdef";

/** A test socket: its text messages, binary bytes, and how it ended. */
export interface Probe {
  readonly ws: WebSocket;
  readonly texts: string[];
  readonly binary: Buffer[];
  /** Resolves when the socket opened (true) or the upgrade was refused (false). */
  readonly opened: Promise<boolean>;
  /** Close code (or the refused upgrade's HTTP status as a negative number). */
  readonly ended: Promise<number>;
  waitText(predicate: (text: string) => boolean): Promise<string>;
  waitBytes(n: number): Promise<Buffer>;
}

export const probe = (url: string): Probe => {
  const ws = new WebSocket(url, { perMessageDeflate: false });
  const texts: string[] = [];
  const binary: Buffer[] = [];
  const waiters: (() => void)[] = [];
  const poke = () => {
    for (const w of waiters.splice(0)) w();
  };
  let refusedStatus = 0;
  const opened = new Promise<boolean>((resolve) => {
    ws.once("open", () => resolve(true));
    ws.once("unexpected-response", (_req, res) => {
      refusedStatus = res.statusCode ?? 0;
      resolve(false);
      ws.terminate();
    });
    ws.once("error", () => resolve(false));
  });
  const ended = new Promise<number>((resolve) => {
    ws.once("close", (code) => resolve(refusedStatus !== 0 ? -refusedStatus : code));
  });
  ws.on("error", () => undefined);
  ws.on("message", (data, isBinary) => {
    if (isBinary) binary.push(Buffer.from(data as Buffer));
    else texts.push(data.toString());
    poke();
  });
  const waitFor = <T>(get: () => T | undefined): Promise<T> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out")), 3000);
      const check = () => {
        const v = get();
        if (v !== undefined) {
          clearTimeout(timer);
          resolve(v);
        } else waiters.push(check);
      };
      check();
    });
  return {
    ws,
    texts,
    binary,
    opened,
    ended,
    waitText: (predicate) => waitFor(() => texts.find(predicate)),
    waitBytes: (n) =>
      waitFor(() => {
        const all = Buffer.concat(binary);
        return all.byteLength >= n ? all : undefined;
      }),
  };
};

/** A refused socket: the upgrade was answered 401, or the room closed it as a stranger. */
const strangerCodes = [-401, RELAY_CLOSE.stranger];

export const relayConformance = (name: string, start: () => Promise<RelayUnderTest>) => {
  const room = (relay: RelayUnderTest, query: Record<string, string>, hostId = HOST) => probe(relayRoomUrl(relay.url, hostId, query));

  /** The Mac's control socket, then a device's, then the Mac's data socket: the paired pair. */
  const pair = async (relay: RelayUnderTest) => {
    const control = room(relay, { ticket: await relay.ticket(HOST, "host", "acct-ada") });
    expect(await control.opened).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    const client = room(relay, { ticket: await relay.ticket(HOST, "client", "acct-ada") });
    expect(await client.opened).toBe(true);
    const open = parseRelayMessage(await control.waitText((t) => t.includes('"open"')));
    if (open?.t !== "open") throw new Error("no open");
    const data = room(relay, { sid: open.sid, key: open.key });
    expect(await data.opened).toBe(true);
    await client.waitText((t) => t.includes('"ready"'));
    return { control, client, data, open };
  };

  describe(`relay conformance: ${name}`, () => {
    it("pairs a device with the Mac and forwards bytes both ways, untouched", async () => {
      const relay = await start();
      try {
        const { client, data } = await pair(relay);
        client.ws.send(Buffer.from([1, 2, 3, 4]));
        expect([...(await data.waitBytes(4))]).toEqual([1, 2, 3, 4]);
        const big = Buffer.alloc(60_000, 7);
        data.ws.send(big);
        expect((await client.waitBytes(60_000)).equals(big)).toBe(true);
        const counted = await relay.counters();
        expect(counted.messages).toBeGreaterThanOrEqual(2);
        expect(counted.bytes).toBeGreaterThanOrEqual(60_004);
      } finally {
        await relay.close();
      }
    });

    it("rejects a stranger: no ticket, a forged one, another Mac's, an expired one", async () => {
      const relay = await start();
      try {
        const control = room(relay, { ticket: await relay.ticket(HOST, "host", "acct-ada") });
        expect(await control.opened).toBe(true);
        expect(strangerCodes).toContain(await room(relay, {}).ended);
        expect(strangerCodes).toContain(await room(relay, { ticket: "not.a.ticket" }).ended);
        expect(strangerCodes).toContain(await room(relay, { ticket: await relay.forgedTicket(HOST, "client", "acct-eve") }).ended);
        expect(strangerCodes).toContain(await room(relay, { ticket: await relay.ticket(OTHER_HOST, "client", "acct-ada") }).ended);
        const stale = await relay.ticket(HOST, "client", "acct-ada");
        relay.advance(61);
        expect(strangerCodes).toContain(await room(relay, { ticket: stale }).ended);
        // None of them reached the Mac.
        expect(control.texts.filter((t) => t.includes('"open"'))).toEqual([]);
      } finally {
        await relay.close();
      }
    });

    it("a malformed room path or data socket is refused, and the relay stays up", async () => {
      const relay = await start();
      try {
        for (const path of ["/relay/%E0%A4%A", "/relay/%", "/relay/short", `/relay/${HOST}?sid=a&key=b`, `/relay/${HOST}?sid=${"s".repeat(20)}&key=${"%".repeat(3)}`]) {
          const bad = probe(`${relay.url}${path}`);
          expect(await bad.opened).toBe(false);
          await bad.ended;
        }
        // Still serving: a Mac and a device pair as usual.
        await pair(relay);
      } finally {
        await relay.close();
      }
    });

    it("a wrong data key is refused and leaves the device waiting", async () => {
      const relay = await start();
      try {
        const control = room(relay, { ticket: await relay.ticket(HOST, "host", "acct-ada") });
        await control.opened;
        const client = room(relay, { ticket: await relay.ticket(HOST, "client", "acct-ada") });
        await client.opened;
        const open = parseRelayMessage(await control.waitText((t) => t.includes('"open"')));
        if (open?.t !== "open") throw new Error("no open");
        expect(strangerCodes).toContain(await room(relay, { sid: open.sid, key: "x".repeat(open.key.length) }).ended);
        expect(strangerCodes).toContain(await room(relay, { sid: "unknown-session-id-000", key: open.key }).ended);
        const data = room(relay, { sid: open.sid, key: open.key });
        expect(await data.opened).toBe(true);
        await client.waitText((t) => t.includes('"ready"'));
      } finally {
        await relay.close();
      }
    });

    it("a device finds the Mac offline when its control socket is not connected", async () => {
      const relay = await start();
      try {
        const client = room(relay, { ticket: await relay.ticket(HOST, "client", "acct-ada") });
        expect(await client.ended).toBe(RELAY_CLOSE.hostOffline);
      } finally {
        await relay.close();
      }
    });

    it("binary before ready, or text on a data path, ends the socket", async () => {
      const relay = await start();
      try {
        const control = room(relay, { ticket: await relay.ticket(HOST, "host", "acct-ada") });
        await control.opened;
        const early = room(relay, { ticket: await relay.ticket(HOST, "client", "acct-ada") });
        await early.opened;
        early.ws.send(Buffer.from([1]));
        expect(await early.ended).toBe(RELAY_CLOSE.protocol);
        const { client, data } = await pair(relay);
        client.ws.send("hello");
        expect(await client.ended).toBe(RELAY_CLOSE.protocol);
        expect(await data.ended).toBe(RELAY_CLOSE.peerGone);
      } finally {
        await relay.close();
      }
    });

    it("AFT-551: ready offers signalling; a paired session's signal text crosses both ways, an oversized one ends it", async () => {
      const relay = await start();
      try {
        const { client, data } = await pair(relay);
        const before = { ...(await relay.counters()) };
        expect(parseRelayMessage(client.texts.find((t) => t.includes('"ready"')) ?? "")).toEqual({ t: "ready", signal: true });
        client.ws.send(JSON.stringify({ t: "signal", d: { token: "abc", candidates: [{ ip: "203.0.113.7", port: 40000 }] } }));
        expect(parseRelayMessage(await data.waitText((t) => t.includes('"t":"signal"')))).toEqual({ t: "signal", d: { token: "abc", candidates: [{ ip: "203.0.113.7", port: 40000 }] } });
        data.ws.send(JSON.stringify({ t: "signal", d: { candidates: [] } }));
        expect(parseRelayMessage(await client.waitText((t) => t.includes('"t":"signal"')))).toEqual({ t: "signal", d: { candidates: [] } });
        // Binary still flows after the exchange.
        client.ws.send(Buffer.from([9, 9]));
        expect([...(await data.waitBytes(2))]).toEqual([9, 9]);
        // Signals are metered like binary: two signals and one binary message.
        const after = await relay.counters();
        expect(after.messages - before.messages).toBeGreaterThanOrEqual(3);
        expect(after.bytes - before.bytes).toBeGreaterThan(60);
        data.ws.send(JSON.stringify({ t: "signal", d: "x".repeat(5000) }));
        expect(await data.ended).toBe(RELAY_CLOSE.protocol);
        expect(await client.ended).toBe(RELAY_CLOSE.peerGone);
      } finally {
        await relay.close();
      }
    });

    it("AFT-551: a socket sending more signals than the exchange needs ends the session", async () => {
      const relay = await start();
      try {
        const { client, data } = await pair(relay);
        for (let i = 0; i < 2; i++) client.ws.send(JSON.stringify({ t: "signal", d: { n: i } }));
        await data.waitText((t) => t.includes('"n":1'));
        client.ws.send(JSON.stringify({ t: "signal", d: { n: 2 } }));
        expect(await client.ended).toBe(RELAY_CLOSE.protocol);
        expect(await data.ended).toBe(RELAY_CLOSE.peerGone);
        expect(data.texts.some((t) => t.includes('"n":2'))).toBe(false);
      } finally {
        await relay.close();
      }
    });

    it("one end leaving closes the other; the Mac can refuse a device", async () => {
      const relay = await start();
      try {
        const { control, client, data } = await pair(relay);
        client.ws.close(1000);
        expect(await data.ended).toBe(RELAY_CLOSE.peerGone);
        const next = room(relay, { ticket: await relay.ticket(HOST, "client", "acct-ada") });
        await next.opened;
        const opens = () => control.texts.map((t) => parseRelayMessage(t)).filter((m) => m?.t === "open");
        await control.waitText(() => opens().length === 2);
        const last = opens().at(-1);
        if (last?.t !== "open") throw new Error("no open");
        control.ws.send(JSON.stringify({ t: "refuse", sid: last.sid }));
        expect(await next.ended).toBe(RELAY_CLOSE.refused);
      } finally {
        await relay.close();
      }
    });

    it("a newer control socket replaces the older one", async () => {
      const relay = await start();
      try {
        const first = room(relay, { ticket: await relay.ticket(HOST, "host", "acct-ada") });
        await first.opened;
        const second = room(relay, { ticket: await relay.ticket(HOST, "host", "acct-ada") });
        await second.opened;
        expect(await first.ended).toBe(RELAY_CLOSE.replaced);
        const client = room(relay, { ticket: await relay.ticket(HOST, "client", "acct-ada") });
        await client.opened;
        await second.waitText((t) => t.includes('"open"'));
      } finally {
        await relay.close();
      }
    });

    it("when the Mac's control socket drops, a waiting device is closed with hostOffline", async () => {
      const relay = await start();
      try {
        const control = room(relay, { ticket: await relay.ticket(HOST, "host", "acct-ada") });
        expect(await control.opened).toBe(true);
        const client = room(relay, { ticket: await relay.ticket(HOST, "client", "acct-ada") });
        expect(await client.opened).toBe(true);
        await control.waitText((t) => t.includes('"open"'));
        control.ws.close(1000);
        expect(await client.ended).toBe(RELAY_CLOSE.hostOffline);
      } finally {
        await relay.close();
      }
    });
  });
};
