import { describe, expect, it } from "vite-plus/test";
import { cleanup } from "../src/app.js";
import { COVER_ENDS_S, COVER_LOOK_S, COVER_OFF_S, coversFor, forgetSignedOut } from "../src/cloud/cover.js";
import { cloudTick } from "../src/cloud/hosts.js";
import { fakeCloud } from "./fake-cloud.js";
import { claims, setup } from "./harness.js";

const MAC = "mac-ada-0001";
const PUB = "A".repeat(43);
const HOST_PUB = "B".repeat(43);
const HOOKS = "https://hooks.example.test";

/** Ada, her cloud host (up, its key known) and her Mac. */
const world = async () => {
  const w = await setup({ CLOUD_IMAGE: "registry.example.test/host:1", HOOK_URL: HOOKS });
  const fake = fakeCloud();
  w.cloud.provider = fake.provider;
  const signIn = async (sub: string) => (await w.tokensFor({ sub, email: `${sub}@example.com`, email_verified: true })).access_token;
  let token = await signIn("g-ada");
  let at = w.nowS();
  const api = async (method: string, path: string, body?: unknown, as?: string) => {
    if (as === undefined && w.nowS() - at > 3000) [token, at] = [await signIn("g-ada"), w.nowS()];
    const r = await w.call(path, { method, headers: { authorization: `Bearer ${as ?? token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: (await r.json()) as any };
  };
  const hostId = (await api("POST", "/cloud/hosts", { name: "Cloud" })).body.host.hostId as string;
  const control = fake.specs()[0]!.secret.AFTERMATH_CONTROL_TOKEN!;
  const beat = async (active = false) => (await api("POST", "/cloud/host/heartbeat", { active, noisePub: HOST_PUB }, control)).body;
  const put = async (more: Record<string, unknown> = {}) => api("PUT", "/cloud/cover", { macId: MAC, pub: PUB, off: false, dueAt: null, watches: false, hooks: [], done: [], ...more });
  const state = async () => (await api("GET", `/cloud/hosts/${hostId}`)).body.host.state as string;
  const tick = () => cloudTick(w.env, fake.provider, w.nowS());
  const sleep = async () => {
    await api("POST", `/cloud/hosts/${hostId}/sleep`);
    await tick();
    expect(await state()).toBe("asleep");
  };
  await beat(true);
  return { w, signIn, api, hostId, control, beat, put, state, tick, sleep };
};
const BUNDLE = { bundle: "sealed1", bundleFor: HOST_PUB };

describe("bots of a Mac that is off", () => {
  it("the host has them once the Mac is quiet, and lets them go when it is back", async () => {
    const t = await world();
    expect((await t.put()).body).toMatchObject({ hostId: t.hostId, hostPub: HOST_PUB, has: false, taken: false });
    // One sealed for another key would never open there.
    expect((await t.put({ bundle: "sealed0", bundleFor: PUB })).body.has).toBe(false);
    expect((await t.put(BUNDLE)).body.has).toBe(true);
    expect((await t.beat()).covers).toEqual([{ macId: MAC, pub: PUB, version: 1, off: false, seenAt: t.w.nowS() }]);
    expect((await t.api("GET", `/cloud/host/cover/${MAC}`, undefined, t.control)).body).toEqual({ version: 1, bundle: "sealed1" });
    t.w.advance(COVER_OFF_S + 1);
    expect((await t.beat()).covers[0].off).toBe(true);

    const back = await t.put();
    expect(back.body.taken).toBe(true);
    expect((await t.beat()).covers[0].off).toBe(false);
    await t.api("POST", `/cloud/host/cover/${MAC}`, { key: "r1", body: "did1" }, t.control);
    await t.api("POST", `/cloud/host/cover/${MAC}`, { key: "r1", body: "did1", release: true }, t.control);
    const after = (await t.put()).body;
    expect(after).toMatchObject({ taken: false, more: false });
    expect(after.results).toEqual([{ id: expect.any(Number), body: "did1" }]);
    expect((await t.put({ done: [after.results[0].id] })).body.results).toEqual([]);
  });

  it("a release that crosses the Mac going off again changes nothing", async () => {
    const t = await world();
    await t.put({ ...BUNDLE, off: true });
    await t.beat();
    await t.api("POST", `/cloud/host/cover/${MAC}`, { release: true }, t.control);
    await t.put({ off: true });
    expect((await t.put()).body.taken).toBe(true);
  });

  it("wakes the host when a bot is due, not before and not twice", async () => {
    const t = await world();
    const due = t.w.nowS() + 3600;
    await t.put({ ...BUNDLE, dueAt: due });
    await t.sleep();
    t.w.advance(3000);
    await t.tick();
    expect(await t.state()).toBe("asleep");
    t.w.advance(700);
    await t.tick();
    expect(await t.state()).toBe("waking");
    expect((await t.beat(true)).covers[0].off).toBe(true);
    t.w.advance(60);
    await t.sleep();
    t.w.advance(600);
    await t.tick();
    expect(await t.state()).toBe("asleep");
  });

  it("does not wake it while the Mac is there", async () => {
    const t = await world();
    await t.put({ ...BUNDLE, dueAt: t.w.nowS() + 60, watches: true });
    await t.sleep();
    t.w.advance(COVER_LOOK_S);
    await t.put({ dueAt: t.w.nowS() - 60, watches: true });
    await t.tick();
    expect(await t.state()).toBe("asleep");
  });

  it("wakes it now and then to look at GitHub, until the Mac is gone for good", async () => {
    const t = await world();
    await t.put({ ...BUNDLE, off: true, watches: true });
    await t.sleep();
    t.w.advance(COVER_LOOK_S - 60);
    await t.tick();
    expect(await t.state()).toBe("asleep");
    t.w.advance(120);
    await t.tick();
    expect(await t.state()).toBe("waking");
    await t.beat(true);
    await t.sleep();
    t.w.advance(COVER_ENDS_S);
    await t.tick();
    expect(await t.state()).toBe("asleep");
    await cleanup(t.w.env, (t.w.nowS() + COVER_ENDS_S) * 1000);
    expect(t.w.sqlite.prepare("SELECT COUNT(*) AS n FROM bot_covers").get()).toEqual({ n: 0 });
  });

  it("a call wakes it, and the host has only those calls, only while the Mac is off", async () => {
    const t = await world();
    const mine = (await t.api("POST", "/hooks", { kind: "webhook" })).body;
    const other = (await t.api("POST", "/hooks", { kind: "webhook" })).body;
    const call = (h: { url: string; secret: string }) => t.w.call(h.url, { method: "POST", body: "{}", headers: { authorization: `Bearer ${h.secret}` } });
    const pull = () => t.api("POST", "/cloud/host/hooks/pull", { hooks: [mine.id, other.id], done: [] }, t.control);
    await t.put({ ...BUNDLE, hooks: [mine.id] });
    await call(mine);
    await call(other);
    await t.beat();
    expect((await pull()).status).toBe(409);
    await t.sleep();
    t.w.advance(COVER_OFF_S + 1);
    await t.tick();
    expect(await t.state()).toBe("waking");
    await t.beat(true);
    expect((await pull()).body.calls).toMatchObject([{ hook: mine.id }]);
    expect((await t.api("POST", `/cloud/host/hooks/${other.id}/reply`, { thread: "1.2", text: "hi" }, t.control)).status).toBe(404);
  });

  it("is its own account's and its own host's only", async () => {
    const t = await world();
    await t.put(BUNDLE);
    const bob = await t.signIn("g-bob");
    expect(claims(bob).sub).toBeDefined();
    expect((await t.api("PUT", "/cloud/cover", { macId: MAC, pub: PUB, off: false, dueAt: null, watches: false, hooks: [], done: [] }, bob)).status).toBe(404);
    expect((await t.api("DELETE", `/cloud/cover/${MAC}`, undefined, bob)).status).toBe(200);
    expect((await t.put()).body.has).toBe(true);
    for (const token of [bob, "x".repeat(40)]) expect((await t.api("GET", `/cloud/host/cover/${MAC}`, undefined, token)).status).toBe(401);
    expect((await t.api("PUT", "/cloud/cover", {}, t.control)).status).toBe(401);
    await t.api("DELETE", `/cloud/cover/${MAC}`);
    expect((await t.beat()).covers).toEqual([]);
  });

  it("keeps the account's own calls only, however many", async () => {
    const t = await world();
    const mine = (await t.api("POST", "/hooks", { kind: "webhook" })).body;
    const other = (await t.api("POST", "/hooks", { kind: "webhook" }, await t.signIn("g-bob"))).body;
    const made = Array.from({ length: 98 }, (_, i) => `${String(i).padStart(3, "0")}${"x".repeat(19)}`);
    await t.put({ ...BUNDLE, off: true, hooks: [mine.id, other.id, ...made] });
    expect(JSON.parse((await t.w.env.DB.prepare("SELECT hooks FROM bot_covers").first<{ hooks: string }>())!.hooks)).toEqual([mine.id]);
  });

  it("tells the host and the Mac the same when they cross", async () => {
    const t = await world();
    await t.put(BUNDLE);
    t.w.advance(COVER_OFF_S + 1);
    // The Mac is back between the host's two looks.
    const db = t.w.env.DB;
    const real = db.prepare.bind(db);
    let crossed = false;
    const at = { ...db, prepare: (sql: string) => {
      if (!crossed && sql.startsWith("UPDATE bot_covers SET taken_at = ?")) {
        crossed = true;
        real("UPDATE bot_covers SET seen_at = ?").bind(t.w.nowS()).run();
      }
      return real(sql);
    } } as typeof db;
    expect((await coversFor(at, t.hostId, t.w.nowS()))[0]!.off).toBe(false);
    expect(crossed).toBe(true);
    expect((await t.put()).body.taken).toBe(false);
  });

  it("forgets them once the account's last Mac signed out", async () => {
    const t = await world();
    await t.put(BUNDLE);
    const left = async () => (await t.w.env.DB.prepare("SELECT COUNT(*) AS n FROM bot_covers").first<{ n: number }>())!.n;
    const { sub } = await t.w.env.DB.prepare("SELECT account_id AS sub FROM bot_covers").first<{ sub: string }>().then((r) => r!);
    await forgetSignedOut(t.w.env.DB, sub, t.w.nowS());
    expect(await left()).toBe(1);
    await t.w.env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE account_id = ?").bind(t.w.nowS(), sub).run();
    await forgetSignedOut(t.w.env.DB, sub, t.w.nowS());
    expect(await left()).toBe(0);
  });
});
