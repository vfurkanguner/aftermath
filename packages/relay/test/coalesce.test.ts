import { describe, expect, it } from "vite-plus/test";
import { makeCoalescer, RELAY_AUDIENCE_PREFIX, RELAY_COALESCE_MS, ticketClaims } from "../src/index.ts";

/** A clock the test moves by hand: timers fire only on `tick`. */
const fakeTimers = () => {
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  return {
    setTimer: (fn: () => void, ms: number) => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (id: unknown) => void timers.delete(id as number),
    tick: (ms: number) => {
      now += ms;
      for (const [id, t] of [...timers]) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
  };
};

describe("frame coalescing", () => {
  it("frames written within the window go out as one message, in order", () => {
    const clock = fakeTimers();
    const sent: number[][] = [];
    const c = makeCoalescer((b) => sent.push([...b]), clock);
    for (let i = 0; i < 100; i += 1) c.push(Uint8Array.of(i));
    clock.tick(RELAY_COALESCE_MS - 1);
    expect(sent).toEqual([]);
    clock.tick(1);
    expect(sent).toEqual([Array.from({ length: 100 }, (_, i) => i)]);
    // The next window starts with the next write.
    c.push(Uint8Array.of(200));
    clock.tick(RELAY_COALESCE_MS);
    expect(sent).toEqual([Array.from({ length: 100 }, (_, i) => i), [200]]);
  });

  it("a batch that reaches the size cap goes at once; a larger chunk is split", () => {
    const clock = fakeTimers();
    const sent: Uint8Array[] = [];
    const c = makeCoalescer((b) => sent.push(b), { ...clock, maxBytes: 10 });
    c.push(new Uint8Array(4).fill(1));
    c.push(new Uint8Array(25).fill(2));
    expect(sent.map((b) => b.byteLength)).toEqual([10, 10]);
    expect(c.pending).toBe(9);
    clock.tick(RELAY_COALESCE_MS);
    expect(sent.map((b) => b.byteLength)).toEqual([10, 10, 9]);
    expect(Buffer.concat(sent)).toEqual(Buffer.concat([Buffer.alloc(4, 1), Buffer.alloc(25, 2)]));
  });

  it("copies what it is given, flushes on demand, and sends nothing after stop", () => {
    const clock = fakeTimers();
    const sent: number[][] = [];
    const c = makeCoalescer((b) => sent.push([...b]), clock);
    const reused = Uint8Array.of(1, 2);
    c.push(reused);
    reused[0] = 9;
    c.flush();
    expect(sent).toEqual([[1, 2]]);
    c.push(Uint8Array.of(3));
    c.stop();
    clock.tick(RELAY_COALESCE_MS);
    c.push(Uint8Array.of(4));
    clock.tick(RELAY_COALESCE_MS);
    expect(sent).toEqual([[1, 2]]);
  });

  it("a token stream of 1000 small frames over one second costs about 25 messages, not 1000", () => {
    const clock = fakeTimers();
    let messages = 0;
    const c = makeCoalescer(() => (messages += 1), clock);
    for (let ms = 0; ms < 1000; ms += 1) {
      c.push(new Uint8Array(40));
      clock.tick(1);
    }
    clock.tick(RELAY_COALESCE_MS);
    expect(messages).toBeLessThanOrEqual(26);
  });
});

describe("ticket claims", () => {
  const host = "host-0001-abcdef";
  const good = { sub: "acct-ada", aud: `${RELAY_AUDIENCE_PREFIX}${host}`, role: "client", exp: 1060 };

  it("admits a ticket for this room, in time, with a known role", () => {
    expect(ticketClaims(good, host, 1000)).toEqual({ sub: "acct-ada", hostId: host, role: "client", exp: 1060 });
  });

  it("refuses an expired ticket, another room's, an unknown role, a missing subject", () => {
    expect(ticketClaims(good, host, 1060)).toBeNull();
    expect(ticketClaims(good, "host-0002-abcdef", 1000)).toBeNull();
    expect(ticketClaims({ ...good, role: "admin" }, host, 1000)).toBeNull();
    expect(ticketClaims({ ...good, sub: "" }, host, 1000)).toBeNull();
    expect(ticketClaims(null, host, 1000)).toBeNull();
  });
});
