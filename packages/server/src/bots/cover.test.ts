import { BOT_TOOLS, botTool } from "@aftermath/contracts";
import { Effect, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { describe, expect, it } from "vite-plus/test";
import { makeSealer } from "../auth/sealed.js";
import * as Events from "../db/events.js";
import { x25519Generate } from "../remote/noise.js";
import { type Cover, type CoverHost, makeCoverHost } from "./cover-host.js";
import { type CoverMac, makeCoverMac } from "./cover-mac.js";
import { openSealed, sealTo } from "./envelope.js";
import { row, run, type World, world } from "./test-world.js";

/* A Mac and its owner's cloud host, each with its own database, scheduler and bots; what lies between them is a stand-in for `infra/auth-worker/src/cloud/cover.ts`. */

const HOST = "cloud-host-1";
const NIGHT = { role: "Night checks", personality: "Calm.", at_time: "every day at 3:00" };
const sealer = makeSealer(Buffer.alloc(32, 7));

const between = (now: () => number) => {
  const at = { host: true, up: true, cover: null as null | { macId: string; pub: string; bundle: string | null; version: number; off: boolean; seenAt: number; taken: boolean }, results: [] as { id: number; key: string; body: string }[], woken: 0, n: 0 };
  const noise = x25519Generate();
  const hostPub = noise.publicKey.toString("base64url");
  const mac = (method: string, path: string, body?: any) =>
    Effect.sync(() => {
      if (method === "DELETE") {
        at.cover = null;
        at.results = [];
        return { status: 200, body: {} };
      }
      expect(path).toBe("");
      if (!at.host) return { status: 404, body: {} };
      const was = at.cover;
      at.results = at.results.filter((r) => !body.done.includes(r.id));
      const taken = was?.taken === true && at.up;
      at.cover = { macId: body.macId, pub: body.pub, off: body.off, seenAt: Math.floor(now() / 1000), taken, bundle: body.bundle ?? was?.bundle ?? null, version: (was?.version ?? 0) + (body.bundle === undefined ? 0 : 1) };
      return { status: 200, body: { hostId: HOST, hostPub, has: at.cover.bundle !== null, taken, results: at.results.slice(0, 4), more: at.results.length > 4 } };
    });
  const host = (method: string, path: string, body?: any) =>
    Effect.sync(() => {
      if (at.cover === null || path !== `/${at.cover.macId}`) return { status: 404, body: {} };
      if (method === "GET") return { status: 200, body: { version: at.cover.version, bundle: at.cover.bundle } };
      if (body.key !== undefined && !at.results.some((r) => r.key === body.key)) at.results.push({ id: ++at.n, key: body.key, body: body.body });
      if (body.release === true && !at.cover.off) at.cover.taken = false;
      return { status: 200, body: {} };
    });
  const beat = (): ReadonlyArray<Cover> => {
    const c = at.cover;
    if (c === null || c.bundle === null) return [];
    if (c.off) c.taken = true;
    return [{ macId: c.macId, pub: c.pub, version: c.version, off: c.off, seenAt: c.seenAt }];
  };
  return { at, noise, mac, host, beat };
};

interface Two {
  readonly mac: World;
  readonly host: World;
  readonly here: CoverMac;
  readonly there: CoverHost;
  readonly wire: ReturnType<typeof between>;
  /** One heartbeat of the host, until what it set off is done. */
  readonly beat: Effect.Effect<void>;
  readonly has: { project: boolean; agent: boolean };
  readonly brought: string[];
}
const two = (test: (t: Two) => Effect.Effect<void, unknown, Scope.Scope>) =>
  run((mac) =>
    Effect.gen(function* () {
      const host = yield* world;
      const wire = between(() => mac.clock.now);
      const has = { project: true, agent: true };
      const brought: string[] = [];
      const here = yield* makeCoverMac({
        db: mac.db,
        now: () => mac.clock.now,
        sealer,
        request: wire.mac,
        bots: mac.bots,
        addTurn: (threadId, turnId, events) => Effect.gen(function* () {
          if (mac.busy.has(threadId)) return false;
          for (const e of events) yield* Events.append(threadId, turnId, e.body, undefined, e.at).pipe(Effect.provideContext(mac.db));
          return true;
        }),
        tick: mac.scheduler.tick,
        repoOf: () => Effect.succeed({ rootCommits: ["a"], originUrl: "https://github.com/acme/web.git" }),
        accountName: () => Effect.succeed(null),
        wake: () => Effect.sync(() => void (wire.at.woken += 1)),
        bring: (_, threadId) => Effect.sync(() => void brought.push(threadId)).pipe(Effect.as("move-1")),
        log: (line) => Effect.sync(() => console.error(line)),
      });
      mac.bots.setCover({ held: here.held, done: () => Effect.void, late: () => Effect.void });
      const there = yield* makeCoverHost({
        db: host.db,
        now: () => host.clock.now,
        sealer,
        me: () => ({ hostId: HOST, noise: wire.noise }),
        hostId: HOST,
        request: wire.host,
        bots: host.bots,
        chat: { createThreadInternal: host.insert } as never,
        scheduler: host.scheduler,
        project: () => Effect.succeed(has.project ? { id: host.project.id, path: host.project.path } : null),
        account: () => Effect.succeed(has.agent ? "claude-default" : null),
        github: () => Effect.sync(() => host.github.connected),
        refresh: () => Effect.void,
        log: (line) => Effect.sync(() => console.error(line)),
      });
      host.bots.setCover({ held: () => Effect.succeed(false), done: there.done, late: there.late });
      const settle = Effect.gen(function* () {
        yield* Effect.sleep(30);
        for (let i = 0; i < 100 && there.busy(); i++) yield* Effect.sleep(5);
      });
      const beat = Effect.suspend(() => there.see(wire.beat())).pipe(Effect.andThen(settle));
      yield* test({ mac, host, here, there, wire, beat, has, brought });
    }) as Effect.Effect<void, unknown, Scope.Scope>,
  );
/** The Mac is gone for `ms`; the host's clock goes along. */
const off = (t: Two, ms: number) =>
  Effect.gen(function* () {
    yield* t.here.leave;
    yield* t.here.back;
    t.host.clock.now = t.mac.clock.now;
    yield* t.beat;
    t.mac.clock.now += ms;
    t.host.clock.now += ms;
    yield* t.host.scheduler.tick;
  });
const keep = (t: Two, botId: string) =>
  Effect.gen(function* () {
    t.host.clock.now = t.mac.clock.now;
    yield* t.mac.bots.update(botId, { worksWhenMacOff: true });
    yield* t.here.round;
    yield* t.beat;
    yield* t.here.round;
  });
const texts = (w: World, threadId: string) => Events.after(threadId, 0, 500).pipe(Effect.provideContext(w.db), Effect.map((all) => all.flatMap((e) => (e.body.type === "text-delta" || e.body.type === "user-message" ? [e.body.text] : []))));

describe("the envelope", () => {
  it("opens for the one it is for, from the one it is from, about what it is about", () => {
    const [a, b, c] = [x25519Generate(), x25519Generate(), x25519Generate()];
    const sealed = sealTo(a, b.publicKey, "one", "a secret");
    expect(sealed).not.toContain("secret");
    expect(openSealed(b, a.publicKey, "one", sealed)).toBe("a secret");
    expect(openSealed(c, a.publicKey, "one", sealed)).toBeNull();
    expect(openSealed(b, c.publicKey, "one", sealed)).toBeNull();
    expect(openSealed(b, a.publicKey, "two", sealed)).toBeNull();
    expect(openSealed(b, a.publicKey, "one", `${sealed.slice(0, -4)}AAAA`)).toBeNull();
  });
});

describe("while the Mac is off", () => {
  it("does its job at its time there, and the Mac has it once it is back, and does not do it again", () =>
    two((t) =>
      Effect.gen(function* () {
        const bot = yield* t.mac.ready("Luna", NIGHT);
        yield* t.mac.bots.addMemory(bot.id, "Payments are always high");
        expect(bot.macOff).toEqual({ works: false, needs: null });
        yield* keep(t, bot.id);
        expect((yield* t.mac.read(bot.id)).macOff).toEqual({ works: true, needs: null });
        expect(t.wire.at.woken).toBe(1);
        // Nothing readable lies between them, and the copy is not one of the host's own bots.
        expect(t.wire.at.cover!.bundle).not.toContain("Luna");
        expect(yield* t.host.read(bot.id)).toBeUndefined();
        expect(t.host.sent).toEqual([]);

        yield* off(t, 86_400_000);
        const there = t.host.sent.at(-1)!;
        expect(there).toMatchObject({ cause: { kind: "time" } });
        const { systemPromptAppend } = yield* t.host.bots.turnPrompt({ threadId: there.threadId, turnId: "t", projectId: t.host.project.id });
        expect(systemPromptAppend).toContain("You are Luna");
        expect(systemPromptAppend).toContain("Payments are always high");
        expect(systemPromptAppend).toContain("Your owner is away");
        yield* t.host.call(there.threadId, BOT_TOOLS.remember, { text: "The tests take an hour" });
        yield* t.host.end(there.threadId, "All green.");
        yield* t.beat;
        expect(t.wire.at.results.length).toBe(1);

        // Back: its missed time is held until the host let go.
        const before = t.mac.sent.length;
        yield* t.mac.scheduler.tick;
        expect(t.mac.sent.length).toBe(before);
        yield* t.here.round;
        yield* t.beat;
        yield* t.here.round;
        yield* t.mac.scheduler.tick;
        yield* Effect.sleep(30);
        expect(t.mac.sent.length).toBe(before);
        const now = yield* t.mac.read(bot.id);
        expect(now).toMatchObject({ last: "All green", memory: [{ text: "Payments are always high", proposed: false }, { text: "The tests take an hour", proposed: true, who: "Luna" }] });
        expect(now.starts[0]!.nextRunAt).toBeGreaterThan(t.mac.clock.now);
        expect((yield* texts(t.mac, bot.threadId)).slice(-2)).toEqual(["It was time", "All green."]);

        // The next one is the Mac's own again.
        t.mac.clock.now = now.starts[0]!.nextRunAt! + 1000;
        yield* t.here.round;
        yield* t.mac.scheduler.tick;
        expect(t.mac.sent.length).toBe(before + 1);
      }),
    ));

  it("takes what comes in on GitHub once, there or here", () =>
    two((t) =>
      Effect.gen(function* () {
        const bot = yield* t.mac.ready("Otto");
        t.mac.github.issues = [row(4)];
        yield* t.mac.look;
        t.mac.github.issues = [row(5), row(4)];
        yield* t.mac.look;
        yield* t.mac.end(bot.threadId, "Sorted 5.");
        yield* t.mac.until(bot.id, (b) => b.last === "Sorted 5");
        yield* keep(t, bot.id);
        t.host.github.issues = [row(5), row(4)];
        yield* off(t, 3_600_000);
        yield* t.host.look;
        expect(t.host.sent).toEqual([]);
        t.host.github.issues = [row(6), row(5), row(4)];
        yield* t.host.look;
        expect(t.host.sent.at(-1)).toMatchObject({ cause: { number: 6 } });
        // One more while it works, which it does not begin any more: the Mac is back.
        t.host.github.issues = [row(7), row(6), row(5), row(4)];
        yield* t.host.look;
        yield* t.here.round;
        yield* t.beat;
        yield* t.host.end(t.host.sent.at(-1)!.threadId, "Sorted 6.");
        yield* Effect.sleep(700);
        yield* t.beat;
        expect(t.host.sent.length).toBe(1);
        const before = t.mac.sent.length;
        yield* t.mac.scheduler.tick;
        yield* t.here.round;
        yield* t.mac.waitFor(() => t.mac.sent.length > before);
        expect(t.mac.sent.at(-1)).toMatchObject({ cause: { number: 7 } });
        yield* t.mac.end(bot.threadId, "Sorted 7.");
        t.mac.github.issues = [row(7), row(6), row(5), row(4)];
        t.mac.clock.now += 300_000;
        yield* t.here.round;
        yield* t.mac.look;
        expect(t.mac.sent.length).toBe(before + 1);
      }),
    ));

  it("puts off what needs the owner's yes, and does it here", () =>
    two((t) =>
      Effect.gen(function* () {
        const bot = yield* t.mac.ready("Luna", NIGHT);
        yield* keep(t, bot.id);
        yield* off(t, 86_400_000);
        const { threadId } = t.host.sent.at(-1)!;
        const rules = (yield* t.host.bots.rules(threadId, null))!;
        const [tool, input] = [botTool(BOT_TOOLS.comment), { number: 9, text: "Thanks" }];
        expect(rules.asks(tool, input)).toBe(true);
        expect(rules.away!(tool, input)).toContain("Put off");
        rules.away!(tool, input);
        expect((yield* t.mac.bots.rules(bot.threadId, null))!.away).toBeUndefined();
        yield* t.host.end(threadId, "One comment waits for you.");
        yield* t.beat;
        yield* t.here.round;
        yield* t.beat;
        yield* t.here.round;
        yield* t.mac.waitFor(() => t.mac.sent.at(-1)!.prompt.includes("were put off"));
        expect(t.mac.sent.at(-1)!.prompt.match(/"number":9/g)).toHaveLength(1);
      }),
    ));

  it("brings over the thread it had the work done in", () =>
    two((t) =>
      Effect.gen(function* () {
        const bot = yield* t.mac.ready("Luna", NIGHT);
        yield* keep(t, bot.id);
        yield* off(t, 86_400_000);
        const { threadId } = t.host.sent.at(-1)!;
        yield* t.host.call(threadId, BOT_TOOLS.work, { title: "Fix the cart", task: "The total is wrong." });
        const work = t.host.opened.at(-1)!.id;
        yield* t.host.end(threadId, "It is being fixed.");
        yield* Effect.sleep(20);
        // It ends after the Mac is back: the Mac's bot tells of it.
        yield* t.here.round;
        yield* t.beat;
        yield* t.host.end(work, "Fixed the total.");
        yield* Effect.sleep(50);
        yield* t.beat;
        yield* t.here.round;
        yield* t.mac.waitFor(() => t.mac.sent.at(-1)!.prompt.includes("Fixed the total."));
        expect(t.mac.sent.at(-1)!.cause).toMatchObject({ kind: "work", title: "Fix the cart" });
        expect(t.brought).toEqual([work]);
      }),
    ));

  it("goes on after the host starts anew, and says nothing twice", () =>
    two((t) =>
      Effect.gen(function* () {
        const bot = yield* t.mac.ready("Luna", NIGHT);
        yield* keep(t, bot.id);
        yield* off(t, 86_400_000);
        yield* t.host.end(t.host.sent.at(-1)!.threadId, "One.");
        yield* t.beat;
        yield* Effect.scoped(t.there.rest);
        t.host.clock.now += 86_400_000;
        yield* t.host.scheduler.tick;
        expect(t.host.sent.length).toBe(1);
        // Its answer to the next heartbeat: still off. (The same process here, so it is let go first.)
        t.wire.at.cover!.off = false;
        yield* t.beat;
        t.wire.at.cover!.off = true;
        yield* t.beat;
        yield* t.host.waitFor(() => t.host.sent.length === 2);
      }),
    ));
});

describe("what is missing", () => {
  it("says what the cloud lacks, and that it is there now", () =>
    two((t) =>
      Effect.gen(function* () {
        const bot = yield* t.mac.ready("Luna", NIGHT);
        const needs = Effect.map(t.mac.read(bot.id), (b) => b.macOff.needs);
        t.wire.at.host = false;
        yield* t.mac.bots.update(bot.id, { worksWhenMacOff: true });
        expect(yield* needs).toBe("start");
        yield* t.here.round;
        expect(yield* needs).toBe("cloud");
        t.wire.at.host = true;
        t.has.agent = false;
        yield* t.here.round;
        yield* t.beat;
        yield* t.here.round;
        expect(yield* needs).toBe("agent");
        t.has.agent = true;
        yield* t.beat;
        yield* t.here.round;
        expect(yield* needs).toBeNull();
        expect(yield* t.here.held(bot.id)).toBe(false);
      }),
    ));

  it("forgets the bot there once it is to wait again", () =>
    two((t) =>
      Effect.gen(function* () {
        const bot = yield* t.mac.ready("Luna", NIGHT);
        yield* t.mac.bots.addKey({ name: "Stripe", host: "api.stripe.com", secret: "sk_live_abcdef123456", botId: bot.id });
        yield* keep(t, bot.id);
        const keys = () => Effect.gen(function* () {
          const sql = yield* Effect.provideContext(Effect.service(SqlClient.SqlClient), t.host.db);
          return (yield* sql`SELECT id FROM vault_keys`).length + (yield* sql`SELECT id FROM bots`).length + (yield* sql`SELECT id FROM scheduled_tasks WHERE bot_id IS NOT NULL`).length;
        });
        expect(yield* keys()).toBe(3);
        yield* t.mac.bots.update(bot.id, { worksWhenMacOff: false });
        yield* t.here.round;
        yield* t.beat;
        expect(yield* keys()).toBe(0);
      }),
    ));

  it("holds nothing for a bot that waits, or when the answer does not come for long", () =>
    two((t) =>
      Effect.gen(function* () {
        const [luna, otto] = [yield* t.mac.ready("Luna", NIGHT), yield* t.mac.ready("Otto", NIGHT)];
        yield* keep(t, luna.id);
        yield* t.here.back;
        expect(yield* t.here.held(otto.id)).toBe(false);
        expect(yield* t.here.held(luna.id)).toBe(true);
        t.mac.clock.now += 16 * 60_000;
        expect(yield* t.here.held(luna.id)).toBe(false);
      }),
    ));

  it("holds a bot as long as the host is at work on it, also one that is to wait from now on", () =>
    two((t) =>
      Effect.gen(function* () {
        const bot = yield* t.mac.ready("Luna", NIGHT);
        yield* keep(t, bot.id);
        yield* off(t, 86_400_000);
        const { threadId } = t.host.sent.at(-1)!;
        yield* t.here.round;
        yield* t.mac.bots.update(bot.id, { worksWhenMacOff: false });
        for (let i = 0; i < 4; i++) {
          yield* t.here.round;
          expect(yield* t.here.held(bot.id)).toBe(true);
          t.mac.clock.now += 10 * 60_000;
        }
        yield* t.beat;
        yield* t.host.end(threadId, "All green.");
        yield* Effect.sleep(700);
        yield* t.beat;
        yield* t.here.round;
        // What it did is here, and only now the host forgets it.
        expect((yield* t.mac.read(bot.id)).last).toBe("All green");
        expect(yield* t.here.held(bot.id)).toBe(false);
        expect(t.wire.at.cover).toBeNull();
      }),
    ));

  it("a change just before the Mac goes to sleep holds there too", () =>
    two((t) =>
      Effect.gen(function* () {
        const [luna, otto] = [yield* t.mac.ready("Luna", NIGHT), yield* t.mac.ready("Otto", NIGHT)];
        yield* keep(t, luna.id);
        yield* keep(t, otto.id);
        yield* t.mac.bots.update(luna.id, { on: false });
        yield* off(t, 86_400_000);
        expect(t.host.sent.length).toBe(1);
        yield* t.host.end(t.host.sent[0]!.threadId, "Done.");
        yield* Effect.sleep(700);
        yield* t.here.round;
        yield* t.beat;
        yield* t.here.round;
        // The last one: nothing is left there at all.
        for (const b of [luna, otto]) yield* t.mac.bots.update(b.id, { worksWhenMacOff: false });
        yield* t.here.leave;
        expect(t.wire.at.cover).toBeNull();
      }),
    ));

  it("a host that starts anew forgets nothing before it heard whose bots it has", () =>
    two((t) =>
      Effect.gen(function* () {
        const bot = yield* t.mac.ready("Luna", NIGHT);
        yield* keep(t, bot.id);
        const fresh = yield* makeCoverHost({ db: t.host.db, now: () => t.host.clock.now, sealer, me: () => ({ hostId: HOST, noise: t.wire.noise }), hostId: HOST, request: t.wire.host, bots: t.host.bots, chat: {} as never, scheduler: t.host.scheduler, project: () => Effect.succeed(null), account: () => Effect.succeed(null), github: () => Effect.succeed(true), refresh: () => Effect.void, log: () => Effect.void });
        const sql = yield* Effect.provideContext(SqlClient.SqlClient, t.host.db);
        yield* fresh.late({} as never);
        yield* Effect.sleep(40);
        expect((yield* sql`SELECT id FROM bots`).length).toBe(1);
        yield* fresh.see([]);
        expect((yield* sql`SELECT id FROM bots`).length).toBe(0);
      }),
    ));

  it("a time the host could not take is the Mac's to do", () =>
    two((t) =>
      Effect.gen(function* () {
        const bot = yield* t.mac.ready("Luna", NIGHT);
        yield* keep(t, bot.id);
        const before = t.mac.sent.length;
        t.host.limit.on = true;
        yield* off(t, 86_400_000);
        expect(t.host.sent).toEqual([]);
        yield* t.here.round;
        yield* t.beat;
        yield* t.here.round;
        yield* t.mac.scheduler.tick;
        yield* t.mac.waitFor(() => t.mac.sent.length === before + 1);
        expect(t.mac.sent.at(-1)).toMatchObject({ threadId: bot.threadId, cause: { kind: "time" } });
      }),
    ));
});
