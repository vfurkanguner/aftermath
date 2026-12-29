import { describe, expect, test } from "vite-plus/test";
import { limitNotice, makeControlClient, spendHooks } from "./control-client.js";
import { controlToken, takeControlToken } from "./control-token.js";

const START = Date.UTC(2026, 11, 12, 10, 0, 0);

/** A fake control plane: records each heartbeat body and answers what the test sets. */
const world = () => {
  let clock = START;
  const seen: Record<string, unknown>[] = [];
  let reply: () => Response | Promise<Response> = () => Response.json({ idleMinutes: 30, members: [{ accountId: "ada", role: "owner" }], limitsReached: [] });
  const activity = { active: false, nextWakeAt: null as number | null };
  const client = makeControlClient({
    authUrl: "https://auth.example.test",
    token: "control-token-0123456789abcdef",
    activity: () => activity,
    now: () => clock,
    fetch: async (url, init) => {
      expect(url).toBe("https://auth.example.test/cloud/host/heartbeat");
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer control-token-0123456789abcdef");
      seen.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return reply();
    },
  });
  return { client, seen, activity, setReply: (r: typeof reply) => (reply = r), advance: (ms: number) => (clock += ms) };
};

describe("a cloud host's pushes", () => {
  const PUSH = { hostId: "h1", token: "a1".repeat(32), priority: 10 as const, payload: "{}" };
  const client = (reply: () => Response) => {
    const calls: { url: string; auth: string | undefined; body: unknown }[] = [];
    const c = makeControlClient({
      authUrl: "https://auth.example.test",
      token: "control-token-0123456789abcdef",
      activity: () => ({ active: false, nextWakeAt: null }),
      fetch: async (url, init) => {
        calls.push({ url, auth: (init.headers as Record<string, string>).authorization, body: JSON.parse(init.body as string) });
        return reply();
      },
    });
    return { c, calls };
  };

  test("go to the control plane with the control token; Apple's answer comes back", async () => {
    const { c, calls } = client(() => Response.json({ status: 410, reason: "Unregistered" }));
    expect(await c.push(PUSH)).toEqual({ status: 410, reason: "Unregistered" });
    expect(calls).toEqual([{ url: "https://auth.example.test/push/send", auth: "Bearer control-token-0123456789abcdef", body: PUSH }]);
  });

  test("a refusal and no answer are told apart", async () => {
    expect(await client(() => new Response(null, { status: 403 })).c.push(PUSH)).toEqual({ status: 403, relayRefused: true });
    expect(
      await client(() => {
        throw new Error("offline");
      }).c.push(PUSH),
    ).toBeUndefined();
  });
});

describe("Cloud 3: the host's control client", () => {
  test("reports activity and the next schedule; spend is summed per account and model", async () => {
    const t = world();
    t.activity.active = true;
    t.activity.nextWakeAt = 1_800_000_000;
    t.client.addSpend({ accountId: "ada", model: "claude-opus-5-5", usd: 1 });
    // Before the first answer nobody knows who owns the host: the spend waits.
    expect(await t.client.beat()).toBe(true);
    expect(t.seen[0]).toEqual({ active: true, nextWakeAt: 1_800_000_000 });
    t.client.addSpend({ accountId: "ada", model: "claude-opus-5-5", usd: 0.5 });
    t.client.addSpend({ accountId: "ada", model: "claude-opus-5-5", usd: -3 });
    t.advance(1);
    expect(await t.client.beat()).toBe(true);
    expect(t.seen[1]).toEqual({ active: true, nextWakeAt: 1_800_000_000, seq: START + 1, spend: [{ accountId: "ada", model: "claude-opus-5-5", usd: 1.5 }] });
    expect(await t.client.beat()).toBe(true);
    expect(t.seen[2]).toEqual({ active: true, nextWakeAt: 1_800_000_000 });
    expect(t.client.last()?.members).toEqual([{ accountId: "ada", role: "owner", permissions: [], projects: null }]);
  });

  test("spend counts for the member who started the turn, else for the host's owner", async () => {
    const t = world();
    t.setReply(() => Response.json({ idleMinutes: 30, members: [{ accountId: "ada", role: "owner" }, { accountId: "bob", role: "member" }], limitsReached: [] }));
    expect(t.client.accountFor("bob")).toBeUndefined();
    await t.client.beat();
    expect(t.client.accountFor("bob")).toBe("bob");
    expect(t.client.accountFor(null)).toBe("ada");
    expect(t.client.accountFor("a-stranger")).toBe("ada");
    t.client.addSpend({ accountId: "bob", model: "claude-sonnet-5-5", usd: 2 });
    t.client.addSpend({ accountId: null, model: "bad model!", usd: 1 });
    await t.client.beat();
    expect(t.seen[1]!.spend).toEqual([
      { accountId: "bob", model: "claude-sonnet-5-5", usd: 2 },
      { accountId: "ada", model: "unknown", usd: 1 },
    ]);
  });

  test("a report the control plane did not acknowledge is resent with the same seq; new spend waits for the next one", async () => {
    const t = world();
    await t.client.beat();
    t.client.addSpend({ accountId: "ada", model: "m", usd: 2 });
    t.setReply(() => Promise.reject(new Error("offline")));
    expect(await t.client.beat()).toBe(false);
    t.client.addSpend({ accountId: "ada", model: "m", usd: 1 });
    t.setReply(() => new Response("{}", { status: 502 }));
    expect(await t.client.beat()).toBe(false);
    t.setReply(() => Response.json({ idleMinutes: 30, members: [{ accountId: "ada", role: "owner" }], limitsReached: [] }));
    t.advance(1000);
    expect(await t.client.beat()).toBe(true);
    expect(await t.client.beat()).toBe(true);
    expect(t.seen.slice(1).map((b) => [b.seq, (b.spend as { usd: number }[] | undefined)?.map((s) => s.usd)])).toEqual([
      [START, [2]],
      [START, [2]],
      [START, [2]],
      [START + 1000, [1]],
    ]);
  });

  test("a reached limit holds back new runs for whom it covers until it resets, with a clear notice", async () => {
    const t = world();
    const resetsAt = Math.floor(START / 1000) + 3600;
    t.setReply(() =>
      Response.json({
        idleMinutes: 30,
        members: [],
        limitsReached: [{ accountId: "bob", period: "weekly", limitUsd: 2, spentUsd: 2.5, resetsAt }],
      }),
    );
    await t.client.beat();
    expect(t.client.blockedFor("bob")).toMatchObject({ period: "weekly" });
    expect(t.client.blockedFor("ada")).toBeUndefined();
    expect(limitNotice(t.client.blockedFor("bob")!)).toBe("Your spend limit for this week's runs is reached ($2.50 of $2.00). New runs start again at 2026-12-12 11:00 UTC.");
    t.advance(3600 * 1000);
    expect(t.client.blockedFor("bob")).toBeUndefined();

    t.setReply(() => Response.json({ idleMinutes: 30, members: [], limitsReached: [{ accountId: null, period: "daily", limitUsd: 10, spentUsd: 10, resetsAt: resetsAt + 7200 }] }));
    await t.client.beat();
    expect(t.client.blockedFor("ada")).toMatchObject({ accountId: null });
    expect(t.client.blockedFor(null)).toMatchObject({ accountId: null });
  });

  test("a removed host (410) stops reporting", async () => {
    const t = world();
    t.setReply(() => new Response("{}", { status: 410 }));
    expect(await t.client.beat()).toBe(false);
    expect(t.client.removed()).toBe(true);
    expect(await t.client.beat()).toBe(false);
    expect(t.seen).toHaveLength(1);
  });

  test("the control token leaves the environment before anything starts; none on a Mac", () => {
    const env: NodeJS.ProcessEnv = { AFTERMATH_CONTROL_TOKEN: " ctl-token ", PATH: "/bin" };
    takeControlToken(env);
    expect(controlToken()).toBe("ctl-token");
    expect(env).toEqual({ PATH: "/bin" });
    takeControlToken({});
    expect(controlToken()).toBeUndefined();
    // A managed host's first boot wrote it to the secrets folder: read from there.
    takeControlToken({}, () => " from-file ");
    expect(controlToken()).toBe("from-file");
    takeControlToken({ AFTERMATH_CONTROL_TOKEN: "env-wins" }, () => "from-file");
    expect(controlToken()).toBe("env-wins");
  });

  test("activity that cannot be read counts as active (never sleep a host by mistake)", async () => {
    const seen: Record<string, unknown>[] = [];
    const client = makeControlClient({
      authUrl: "https://auth.example.test",
      token: "t",
      activity: () => Promise.reject(new Error("db busy")),
      fetch: async (_u, init) => {
        seen.push(JSON.parse(init.body as string) as Record<string, unknown>);
        return Response.json({ idleMinutes: 30, members: [], limitsReached: [] });
      },
    });
    await client.beat();
    expect(seen[0]).toEqual({ active: true, nextWakeAt: null });
  });
});

test("an unanswered question keeps a host up for three hours, each from when it was asked", async () => {
  const { ASKING_MS, makeAsks } = await import("./activity.js");
  const asks = makeAsks();
  const view = (...open: [string, string][]) => ({ projects: [{ threads: [{ id: "busy", status: "running" }, ...open.map(([id, requestId]) => ({ id, status: "awaiting-approval", waiting: { requestId } }))] }, null] });
  expect(asks.waitedFor(1000)).toBe(false);
  asks.see(view(["a", "r1"]), 1000);
  // Seen again meanwhile: still counted from the start.
  asks.see(view(["a", "r1"]), 1000 + ASKING_MS / 2);
  expect(asks.waitedFor(999 + ASKING_MS)).toBe(true);
  expect(asks.waitedFor(1000 + ASKING_MS)).toBe(false);
  // Another question of the same thread counts from its own start; answered, none is waited for.
  asks.see(view(["a", "r2"]), 1000 + ASKING_MS);
  expect(asks.waitedFor(1000 + ASKING_MS)).toBe(true);
  asks.see(view(), 1000 + ASKING_MS);
  expect(asks.waitedFor(1000 + ASKING_MS)).toBe(false);
  asks.see(null, 1);
});

describe("Cloud 3: a host is in use while a person is connected", () => {
  test("running work, a live remote call, or a remote call in the last 5 minutes count; otherwise idle", async () => {
    const { hostActive, RECENT_USE_MS } = await import("./activity.js");
    const { remoteCallClosed, remoteCallOpened, remotePresence } = await import("../remote/remote-stats.js");
    const now = 10_000_000;
    expect(hostActive({ running: 1 }, { liveCalls: 0, lastCallAt: 0 }, now)).toBe(true);
    expect(hostActive({ running: 0 }, { liveCalls: 0, lastCallAt: 0 }, now)).toBe(false);
    expect(hostActive(undefined, { liveCalls: 2, lastCallAt: now - 3 * RECENT_USE_MS }, now)).toBe(true);
    expect(hostActive(undefined, { liveCalls: 0, lastCallAt: now - RECENT_USE_MS + 1 }, now)).toBe(true);
    expect(hostActive(undefined, { liveCalls: 0, lastCallAt: now - RECENT_USE_MS }, now)).toBe(false);

    // An open window's stream counts while it lives, and its end is the last use.
    remoteCallOpened(now);
    expect(remotePresence()).toEqual({ liveCalls: 1, lastCallAt: now });
    remoteCallClosed(now + 60_000);
    remoteCallClosed(now + 60_000);
    expect(remotePresence()).toEqual({ liveCalls: 0, lastCallAt: now + 60_000 });
  });
});

describe("Cloud 3: the chat service's spend hooks", () => {
  test("a team limit holds every new turn; a member limit holds only that member's; a host turn counts as the owner's", async () => {
    const t = world();
    const resetsAt = Math.floor(START / 1000) + 3600;
    const members = [{ accountId: "ada", role: "owner" }, { accountId: "bob", role: "member" }];
    t.setReply(() => Response.json({ idleMinutes: 30, members, limitsReached: [{ accountId: "bob", period: "daily", limitUsd: 1, spentUsd: 1, resetsAt }] }));
    await t.client.beat();
    const hooks = spendHooks(t.client);
    expect(hooks.gate({ projectId: "p", accountId: "bob" } as never)).toMatch(/^Your spend limit for today's runs is reached/);
    expect(hooks.gate({ projectId: "p", accountId: "ada" } as never)).toBeNull();
    expect(hooks.gate({ projectId: "p", accountId: undefined } as never)).toBeNull();

    t.setReply(() => Response.json({ idleMinutes: 30, members, limitsReached: [{ accountId: null, period: "monthly", limitUsd: 50, spentUsd: 50, resetsAt }] }));
    await t.client.beat();
    expect(hooks.gate({ projectId: "p", accountId: undefined } as never)).toMatch(/^The spend limit for this month's runs is reached/);
    expect(hooks.gate({ projectId: "p", accountId: "bob" } as never)).not.toBeNull();

    hooks.spent({ accountId: undefined, model: "claude-opus-5-5", usd: 0.75 });
    hooks.spent({ accountId: "bob", model: "claude-opus-5-5", usd: 0.25 });
    await t.client.beat();
    expect(t.seen.at(-1)!.spend).toEqual([
      { accountId: "ada", model: "claude-opus-5-5", usd: 0.75 },
      { accountId: "bob", model: "claude-opus-5-5", usd: 0.25 },
    ]);
  });
});
