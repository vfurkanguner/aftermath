import { describe, expect, it } from "vite-plus/test";
import { cloudTick } from "../src/cloud/hosts.js";
import { dayOf, periodOf } from "../src/cloud/periods.js";
import { SIZES } from "../src/cloud/provider.js";
import { fakeCloud } from "./fake-cloud.js";
import { claims, setup } from "./harness.js";

type World = Awaited<ReturnType<typeof setup>>;
type Host = {
  hostId: string;
  state: string;
  stateDetail: string | null;
  endpoint: string | null;
  image: string;
  updateAvailable: boolean;
  role: string;
  limitsReached?: { accountId: string | null; period: string; limitUsd: number; spentUsd: number; resetsAt: number }[];
};

const IMAGE = "registry.example.test/aftermath-host:2026.12.1";

const world = async (cloud: { billedUnitS?: number } = {}) => {
  const w = await setup({ CLOUD_IMAGE: IMAGE });
  const fake = fakeCloud(cloud);
  w.cloud.provider = fake.provider;
  /** A signed-in account; its access token is renewed when the test clock has moved past it. */
  const signIn = async (sub: string, email: string) => {
    const mint = async () => ({ token: (await w.tokensFor({ sub, email, email_verified: true })).access_token, at: w.nowS() });
    let held = await mint();
    return {
      id: claims(held.token).sub as string,
      token: async () => {
        if (w.nowS() - held.at > 3000) held = await mint();
        return held.token;
      },
    };
  };
  type User = Awaited<ReturnType<typeof signIn>>;
  const ada = await signIn("g-ada", "ada@example.com");
  const api = async (user: User, path: string, method = "GET", body?: unknown) =>
    w.call(path, { method, headers: { authorization: `Bearer ${await user.token()}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const create = async (user: User = ada, body: Record<string, unknown> = { name: "Ada's cloud" }) => {
    const res = await api(user, "/cloud/hosts", "POST", body);
    return { res, host: ((await res.json()) as { host: Host }).host };
  };
  const host = async (id: string, user: User = ada) => ((await (await api(user, `/cloud/hosts/${id}`)).json()) as { host: Host }).host;
  /** The control token the provider was given for the n-th created machine. */
  const controlToken = (n = 0) => fake.specs()[n]!.secret.AFTERMATH_CONTROL_TOKEN!;
  /** A heartbeat; one carrying spend gets the next `seq` unless the test gives one. */
  let seq = 0;
  const beat = (token: string, body: Record<string, unknown> = { active: false }) => {
    const sent = Array.isArray(body.spend) && body.spend.length > 0 && body.seq === undefined ? { ...body, seq: ++seq } : body;
    return w.call("/cloud/host/heartbeat", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(sent) });
  };
  const tick = () => cloudTick(w.env, fake.provider, w.nowS());
  return { w, fake, ada, signIn, api, create, host, controlToken, beat, tick };
};

const awake = async (t: Awaited<ReturnType<typeof world>>, n = 0) => expect((await t.beat(t.controlToken(n), { active: true })).status).toBe(200);

describe("cloud hosts: lifecycle", () => {
  it("without a provider or an image the cloud is not set up: list says so, create is 503", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    const listed = (await (await w.call("/cloud/hosts", { headers: { authorization: `Bearer ${t.access_token}` } })).json()) as { cloud: { setUp: boolean } };
    expect(listed.cloud.setUp).toBe(false);
    const res = await w.call("/cloud/hosts", { method: "POST", headers: { authorization: `Bearer ${t.access_token}` }, body: JSON.stringify({ name: "x" }) });
    expect(res.status).toBe(503);
    expect((await w.call("/cloud/hosts")).status).toBe(401);
    // So the apps offer none.
    const billing = await (await w.call("/cloud/billing", { headers: { authorization: `Bearer ${t.access_token}` } })).json();
    expect(billing).toMatchObject({ on: false, setUp: false });
  });

  it("creates a host in one call: the machine gets its id, kind and a control token as a secret; the token is not stored", async () => {
    const t = await world();
    const { res, host } = await t.create();
    // The answer comes at once (the provider's work goes on after it).
    expect(res.status).toBe(202);
    expect(host).toMatchObject({ state: "waking", endpoint: null, image: IMAGE, updateAvailable: false, role: "owner" });
    const machine = { spec: t.fake.specs()[0]! };
    expect(machine.spec.env).toEqual({ AFTERMATH_MACHINE_KIND: "cloud", AFTERMATH_HOST_ID: host.hostId, AFTERMATH_AUTH_URL: "https://auth.example.test" });
    expect(machine.spec.region).toBe("fra");
    expect(machine.spec.size).toEqual({ name: "standard", cpus: 4, memoryMb: 8192, diskGb: 40 });
    const token = t.controlToken();
    expect(token.length).toBeGreaterThanOrEqual(40);
    const stored = JSON.stringify(t.w.sqlite.prepare("SELECT * FROM cloud_hosts").all());
    expect(stored).not.toContain(token);

    await awake(t);
    expect(await t.host(host.hostId)).toMatchObject({ state: "running", endpoint: `wss://${host.hostId}.cloud.example.test/noise?kind=cloud` });
  });

  it("a failed creation shows why and can be removed", async () => {
    const t = await world();
    t.fake.failing.add("create");
    const { host } = await t.create();
    expect(host.state).toBe("waking");
    expect(await t.host(host.hostId)).toMatchObject({ state: "failed", stateDetail: "create refused by the provider." });
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "DELETE")).status).toBe(202);
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`)).status).toBe(404);
  });

  it("sleeps after its idle minutes, keeps its disk, and nothing but opening it wakes it", async () => {
    const t = await world();
    const { host } = await t.create();
    await awake(t);
    t.w.advance(29 * 60);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("running");
    t.w.advance(60);
    await t.tick();
    expect(await t.host(host.hostId)).toMatchObject({ state: "asleep", endpoint: null });
    expect(t.fake.calls.map((c) => c.op)).toEqual(["create", "stop"]);
    // Asleep: the server is gone, the volume (its disk) is kept.
    expect(t.fake.servers.size).toBe(0);
    expect(t.fake.volumes.size).toBe(1);

    // Listing it, reading it and more ticks never start it.
    await t.api(t.ada, "/cloud/hosts");
    await t.host(host.hostId);
    t.w.advance(3600);
    await t.tick();
    expect(t.fake.calls.map((c) => c.op)).toEqual(["create", "stop"]);

    const woken = (await (await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST")).json()) as { host: Host };
    expect(woken.host.state).toBe("waking");
    expect(t.fake.calls.at(-1)).toEqual({ op: "start", id: "m-2", image: IMAGE });
    await awake(t);
    expect((await t.host(host.hostId)).state).toBe("running");
  });

  it("two wakes at once make one server", async () => {
    const t = await world();
    const { host } = await t.create();
    await awake(t);
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");
    const answers = await Promise.all([1, 2, 3].map(() => t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST")));
    for (const a of answers) expect(((await a.json()) as { host: Host }).host.state).toBe("waking");
    expect(t.fake.calls.filter((c) => c.op === "start")).toHaveLength(1);
    await awake(t);
    expect((await t.host(host.hostId)).state).toBe("running");
  });

  it("a provider that bills every started hour in full: idle, it sleeps near the end of the hour already paid; asked to, at once", async () => {
    const t = await world({ billedUnitS: 3600 });
    const { host } = await t.create();
    await awake(t);
    const state = async () => (await t.host(host.hostId)).state;
    // Idle since minute 30: sleeping now would save nothing, and a person may be back.
    t.w.advance(45 * 60);
    await t.tick();
    expect(await state()).toBe("running");
    t.w.advance(5 * 60);
    await t.tick();
    expect(await state()).toBe("asleep");

    // The hours count from the wake: up at minute 0, in use until minute 40, idle from 70, asleep at 110.
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    t.w.advance(40 * 60);
    await awake(t);
    for (const [minutes, expected] of [[30, "running"], [35, "running"], [5, "asleep"]] as const) {
      t.w.advance(minutes * 60);
      await t.tick();
      expect(await state()).toBe(expected);
    }

    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    await awake(t);
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST")).status).toBe(202);
    expect(await state()).toBe("asleep");
  });

  it("activity reported by the host keeps it awake; an idle minutes setting changes when it sleeps", async () => {
    const t = await world();
    const { host } = await t.create();
    await awake(t);
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "PATCH", { idleMinutes: 2 })).status).toBe(400);
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "PATCH", { idleMinutes: 10, name: "Renamed" })).status).toBe(200);
    for (let i = 0; i < 3; i++) {
      t.w.advance(8 * 60);
      await t.beat(t.controlToken(), { active: true });
      await t.tick();
    }
    expect((await t.host(host.hostId)).state).toBe("running");
    t.w.advance(10 * 60);
    await t.beat(t.controlToken(), { active: false });
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("asleep");
  });

  it("a wake that fails says why, and trying again wakes it", async () => {
    const t = await world();
    const { host } = await t.create();
    await awake(t);
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");
    expect((await t.host(host.hostId)).state).toBe("asleep");
    t.fake.failing.add("start");
    const answered = ((await (await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST")).json()) as { host: Host }).host;
    // The answer says it is waking; the provider's refusal lands right after.
    expect(answered.state).toBe("waking");
    expect(await t.host(host.hostId)).toMatchObject({ state: "wake_failed", stateDetail: "start refused by the provider." });
    t.fake.failing.delete("start");
    expect(((await (await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST")).json()) as { host: Host }).host.state).toBe("waking");
  });

  it("a host that never reports in after waking is marked as a failed wake", async () => {
    const t = await world();
    const { host } = await t.create();
    // It ran once (its first boot wrote the control token), then slept; now it is woken and hangs.
    await t.beat(t.controlToken(), { active: false });
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    t.w.advance(9 * 60);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("waking");
    t.w.advance(60);
    await t.tick();
    expect(await t.host(host.hostId)).toMatchObject({ state: "wake_failed", stateDetail: "It did not start within 10 minutes." });
  });

  it("a sleep someone asked for that was cut off after its answer is finished by the next tick", async () => {
    const t = await world();
    const { host } = await t.create();
    await awake(t);
    t.w.deferred.cutOff = true;
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST")).status).toBe(202);
    t.w.deferred.cutOff = false;
    expect((await t.host(host.hostId)).state).toBe("running");
    // Not idle yet, and even reporting activity: the owner asked, so it goes to sleep.
    await t.beat(t.controlToken(), { active: true });
    await t.tick();
    expect(await t.host(host.hostId)).toMatchObject({ state: "asleep", endpoint: null });
    // Woken again, it is not put back to sleep by the old request.
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    await awake(t);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("running");
  });

  it("during an image update the old server's heartbeats do not mark the host running", async () => {
    const t = await world();
    const { host } = await t.create();
    await awake(t);
    t.w.env.CLOUD_IMAGE = "registry.example.test/aftermath-host:2026.12.2";
    // The update is cut off before the new server is made; the old one still beats.
    t.w.deferred.cutOff = true;
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/update`, "POST");
    t.w.deferred.cutOff = false;
    await t.beat(t.controlToken(), { active: false });
    expect(await t.host(host.hostId)).toMatchObject({ state: "waking", endpoint: null });
    // Nothing new ever reports in: the wake timeout catches it.
    t.w.advance(10 * 60);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("wake_failed");
  });

  it("a host with a schedule due stays awake for it, and a sleeping one wakes when it is due", async () => {
    const t = await world();
    const { host } = await t.create();
    await t.beat(t.controlToken(), { active: true });
    t.w.advance(30 * 60);
    await t.beat(t.controlToken(), { active: false, nextWakeAt: t.w.nowS() + 5 * 60 });
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("running");

    await t.beat(t.controlToken(), { active: false, nextWakeAt: t.w.nowS() + 3 * 3600 });
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("asleep");
    t.w.advance(2 * 3600);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("asleep");
    t.w.advance(3600);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("waking");
    expect(t.fake.calls.at(-1)?.op).toBe("start");
  });

  it("a new image: a sleeping host wakes on it, a running one is updated on request", async () => {
    const t = await world();
    const { host } = await t.create();
    await t.create(t.ada, { name: "Second", region: "iad" });
    await awake(t, 0);
    await awake(t, 1);
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");
    t.w.env.CLOUD_IMAGE = "registry.example.test/aftermath-host:2026.12.2";
    expect((await t.host(host.hostId)).updateAvailable).toBe(true);

    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    expect(t.fake.calls.at(-1)).toEqual({ op: "start", id: "m-3", image: "registry.example.test/aftermath-host:2026.12.2" });
    expect((await t.host(host.hostId)).updateAvailable).toBe(false);

    const hosts = ((await (await t.api(t.ada, "/cloud/hosts")).json()) as { hosts: Host[] }).hosts;
    const second = hosts.find((h) => h.hostId !== host.hostId)!;
    expect(second.updateAvailable).toBe(true);
    const updated = ((await (await t.api(t.ada, `/cloud/hosts/${second.hostId}/update`, "POST")).json()) as { host: Host }).host;
    expect(updated).toMatchObject({ state: "waking", updateAvailable: false });
    expect(t.fake.calls.at(-1)).toEqual({ op: "update", id: "m-4", image: "registry.example.test/aftermath-host:2026.12.2" });
  });

  it("a wake cut off by the runtime still says which image the host is on", async () => {
    const t = await world();
    const { host } = await t.create();
    await awake(t);
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");
    t.w.env.CLOUD_IMAGE = "registry.example.test/aftermath-host:2026.12.2";
    t.w.deferred.cutOff = true;
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    t.w.deferred.cutOff = false;
    await t.beat(t.controlToken(), { active: false });
    expect(await t.host(host.hostId)).toMatchObject({ state: "running", image: "registry.example.test/aftermath-host:2026.12.2", updateAvailable: false });
  });

  it("snapshots its disk and removes it with its volume; a removed host's control token stops working", async () => {
    const t = await world();
    const { host } = await t.create();
    const snap = (await (await t.api(t.ada, `/cloud/hosts/${host.hostId}/snapshot`, "POST")).json()) as { snapshots: unknown[] };
    expect(snap.snapshots).toHaveLength(1);
    expect(t.fake.calls.at(-1)).toEqual({ op: "snapshot", id: "v-1" });
    const token = t.controlToken();
    t.fake.failing.add("destroy");
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "DELETE")).status).toBe(202);
    expect(await t.host(host.hostId)).toMatchObject({ state: "removing", stateDetail: "Not removed yet: destroy refused by the provider. It is tried again in a few minutes." });
    expect((await t.beat(token)).status).toBe(410);
    // The cron tries again.
    t.fake.failing.delete("destroy");
    await t.tick();
    expect(t.fake.servers.size).toBe(0);
    expect(t.fake.volumes.size).toBe(0);
    expect((await t.beat(token)).status).toBe(401);
  });

  it("keeps the newest 3 snapshots per host: a fourth deletes the oldest at the provider", async () => {
    const t = await world();
    const { host } = await t.create();
    let listed: { snapshots: unknown[] } = { snapshots: [] };
    for (let i = 0; i < 4; i++) {
      t.w.advance(60);
      listed = (await (await t.api(t.ada, `/cloud/hosts/${host.hostId}/snapshot`, "POST")).json()) as { snapshots: unknown[] };
    }
    expect(listed.snapshots).toHaveLength(3);
    const deleted = t.fake.calls.filter((c) => c.op === "deleteSnapshot");
    expect(deleted).toHaveLength(1);
    // The first snapshot's id (the fake names it after the call count at the time).
    const first = t.fake.calls.findIndex((c) => c.op === "snapshot") + 1;
    expect(deleted[0]!.id).toBe(`snap-${first}`);
  });

  it("a host is standard unless asked otherwise; a size nobody offers is refused; a large one wakes large", async () => {
    const t = await world();
    for (const size of ["huge", "toString", 4]) expect((await t.create(t.ada, { name: "x", size })).res.status).toBe(400);
    const { res, host } = await t.create(t.ada, { name: "Big", size: "large" });
    expect(res.status).toBe(202);
    expect(host).toMatchObject({ size: "large" });
    expect(t.fake.specs()[0]!.size).toEqual(SIZES.large);
  });

  it("at most 3 hosts per owner; regions are the provider's", async () => {
    const t = await world();
    expect((await t.create(t.ada, { name: "x", region: "mars" })).res.status).toBe(400);
    for (let i = 0; i < 3; i++) expect((await t.create()).res.status).toBe(202);
    expect((await t.create()).res.status).toBe(409);
  });
});

describe("cloud hosts: teams and roles", () => {
  it("admins manage, members open and sleep, viewers only see, strangers see nothing", async () => {
    const t = await world();
    const bob = await t.signIn("g-bob", "bob@example.com");
    const cy = await t.signIn("g-cy", "cy@example.com");
    const eve = await t.signIn("g-eve", "eve@example.com");
    const team = ((await (await t.api(t.ada, "/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team;
    expect((await t.api(t.ada, `/cloud/teams/${team.teamId}/members/${bob.id}`, "PUT", { role: "member" })).status).toBe(202);
    expect((await t.api(t.ada, `/cloud/teams/${team.teamId}/members/${cy.id}`, "PUT", { role: "viewer" })).status).toBe(202);
    expect((await t.api(bob, `/cloud/teams/${team.teamId}/join`, "POST")).status).toBe(200);
    expect((await t.api(cy, `/cloud/teams/${team.teamId}/join`, "POST")).status).toBe(200);
    expect((await t.api(eve, `/cloud/teams/${team.teamId}/join`, "POST")).status).toBe(404);
    expect((await t.api(bob, `/cloud/teams/${team.teamId}/members/${eve.id}`, "PUT", { role: "member" })).status).toBe(403);
    expect((await t.api(t.ada, `/cloud/teams/${team.teamId}/members/nobody-here`, "PUT", { role: "member" })).status).toBe(404);

    expect((await t.create(bob, { name: "Team box", teamId: team.teamId })).res.status).toBe(403);
    const { host } = await t.create(t.ada, { name: "Team box", teamId: team.teamId });
    await awake(t);
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");

    expect((await t.api(cy, `/cloud/hosts/${host.hostId}/wake`, "POST")).status).toBe(403);
    expect((await t.api(eve, `/cloud/hosts/${host.hostId}/wake`, "POST")).status).toBe(404);
    expect(((await (await t.api(eve, "/cloud/hosts")).json()) as { hosts: Host[] }).hosts).toEqual([]);
    expect(((await (await t.api(cy, "/cloud/hosts")).json()) as { hosts: Host[] }).hosts.map((h) => h.role)).toEqual(["viewer"]);
    expect((await t.api(bob, `/cloud/hosts/${host.hostId}/wake`, "POST")).status).toBe(200);
    expect((await t.api(bob, `/cloud/hosts/${host.hostId}`, "DELETE")).status).toBe(403);

    // The host admits the team's accounts.
    const beat = (await (await t.beat(t.controlToken(), { active: false })).json()) as { members: { accountId: string; role: string }[] };
    expect(beat.members.map((m) => m.role)).toEqual(["owner", "member", "viewer"]);

    // A team keeps an owner.
    expect((await t.api(t.ada, `/cloud/teams/${team.teamId}/members/${t.ada.id}`, "DELETE")).status).toBe(409);
  });
});

describe("cloud hosts: how the owner's devices find them", () => {
  const KEY = "k".repeat(43);
  const listed = async (t: Awaited<ReturnType<typeof world>>, user: Awaited<ReturnType<typeof t.signIn>> = t.ada) =>
    ((await (await t.api(user, "/directory/macs")).json()) as { macs: { hostId: string; name: string; noisePub: string; routes: string[] }[] }).macs;

  it("a host is in its owner's directory once it reported its key, with its address; no one else sees it", async () => {
    const t = await world();
    const { host } = await t.create();
    await awake(t);
    expect(await listed(t)).toEqual([]);
    expect((await t.beat(t.controlToken(), { active: true, noisePub: "not a key" })).status).toBe(400);
    expect((await t.beat(t.controlToken(), { active: true, noisePub: KEY })).status).toBe(200);
    const [row] = await listed(t);
    expect(row).toMatchObject({ hostId: host.hostId, name: "Ada's cloud", noisePub: KEY });
    expect(row!.routes).toEqual([(await t.host(host.hostId) as unknown as { endpoint: string }).endpoint]);
    expect(await listed(t, await t.signIn("g-eve", "eve@example.com"))).toEqual([]);
    // A report without the key (the endpoint is not up yet after a wake) keeps the known one.
    await awake(t);
    expect((await listed(t))[0]!.noisePub).toBe(KEY);
    await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "DELETE");
    expect(await listed(t)).toEqual([]);
  });

  it("a team's host is in every member's directory", async () => {
    const t = await world();
    const bob = await t.signIn("g-bob", "bob@example.com");
    const team = ((await (await t.api(t.ada, "/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team;
    await t.api(t.ada, `/cloud/teams/${team.teamId}/members/${bob.id}`, "PUT", { role: "member" });
    const { host } = await t.create(t.ada, { name: "Team box", teamId: team.teamId });
    await t.beat(t.controlToken(), { active: true, noisePub: KEY });
    expect(await listed(t, bob)).toEqual([]);
    await t.api(bob, `/cloud/teams/${team.teamId}/join`, "POST");
    expect((await listed(t, bob)).map((m) => m.hostId)).toEqual([host.hostId]);
    expect((await listed(t)).map((m) => m.hostId)).toEqual([host.hostId]);
  });
});

describe("cloud hosts: usage and spend limits", () => {
  it("the heartbeat needs the control token; spend of an account that is not the host's counts for its owner", async () => {
    const t = await world();
    await t.create();
    const stranger = await t.signIn("g-eve", "eve@example.com");
    expect((await t.beat("not-a-real-control-token-at-all")).status).toBe(401);
    expect((await t.beat(t.controlToken(), { active: true, spend: [{ accountId: stranger.id, model: "claude-opus-5-5", usd: 1 }] })).status).toBe(200);
    const usage = (await (await t.api(t.ada, "/cloud/usage")).json()) as { members: { accountId: string; usd: number }[] };
    expect(usage.members).toEqual([expect.objectContaining({ accountId: t.ada.id, usd: 1 })]);
    expect((await t.beat(t.controlToken(), { active: true, spend: [{ accountId: t.ada.id, model: "bad model!", usd: 1 }] })).status).toBe(400);
    expect((await t.beat(t.controlToken(), {})).status).toBe(400);
  });

  it("the heartbeat answer carries the Claude sign-in switch: off unless CLOUD_SUBSCRIPTION_SIGNIN is on", async () => {
    const t = await world();
    await t.create();
    const off = (await (await t.beat(t.controlToken(), { active: false })).json()) as { subscriptionSignIn: boolean };
    expect(off.subscriptionSignIn).toBe(false);
    t.w.env.CLOUD_SUBSCRIPTION_SIGNIN = "yes";
    expect(((await (await t.beat(t.controlToken(), { active: false })).json()) as { subscriptionSignIn: boolean }).subscriptionSignIn).toBe(false);
    t.w.env.CLOUD_SUBSCRIPTION_SIGNIN = "on";
    expect(((await (await t.beat(t.controlToken(), { active: false })).json()) as { subscriptionSignIn: boolean }).subscriptionSignIn).toBe(true);
  });

  it("counts host hours and model spend per host, member and model", async () => {
    const t = await world();
    const { host } = await t.create();
    await t.beat(t.controlToken(), { active: true });
    for (let i = 0; i < 60; i++) {
      t.w.advance(60);
      await t.beat(t.controlToken(), { active: true, spend: i < 2 ? [{ accountId: t.ada.id, model: i === 0 ? "claude-opus-5-5" : "claude-sonnet-5-5", usd: 1.25 }] : [] });
    }
    // A long silence (the host was down) counts at most 5 minutes.
    t.w.advance(3600);
    await t.beat(t.controlToken(), { active: true });
    const usage = (await (await t.api(t.ada, "/cloud/usage")).json()) as Record<string, unknown>;
    expect(usage).toMatchObject({
      total: { hours: 1.08, usd: 2.5 },
      hosts: [{ hostId: host.hostId, name: "Ada's cloud", hours: 1.08, usd: 2.5 }],
      members: [{ accountId: t.ada.id, usd: 2.5 }],
    });
    expect(usage.models).toEqual(expect.arrayContaining([{ model: "claude-opus-5-5", usd: 1.25 }, { model: "claude-sonnet-5-5", usd: 1.25 }]));
  });

  it("a reached limit pauses new runs until its period resets; a member limit covers only that member", async () => {
    const t = await world();
    const bob = await t.signIn("g-bob", "bob@example.com");
    const team = ((await (await t.api(t.ada, "/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team;
    await t.api(t.ada, `/cloud/teams/${team.teamId}/members/${bob.id}`, "PUT", { role: "member" });
    await t.api(bob, `/cloud/teams/${team.teamId}/join`, "POST");
    const { host } = await t.create(t.ada, { name: "Team box", teamId: team.teamId });

    expect((await t.api(bob, "/cloud/limits", "PUT", { teamId: team.teamId, period: "daily", usd: 1 })).status).toBe(403);
    expect((await t.api(t.ada, "/cloud/limits", "PUT", { teamId: team.teamId, period: "hourly", usd: 1 })).status).toBe(400);
    expect((await t.api(t.ada, "/cloud/limits", "PUT", { teamId: team.teamId, period: "daily", usd: 10 })).status).toBe(200);
    expect((await t.api(t.ada, "/cloud/limits", "PUT", { teamId: team.teamId, accountId: bob.id, period: "weekly", usd: 2 })).status).toBe(200);

    type Beat = { limitsReached: { accountId: string | null; period: string; spentUsd: number; limitUsd: number; resetsAt: number }[] };
    let beat = (await (await t.beat(t.controlToken(), { active: true, spend: [{ accountId: bob.id, model: "claude-opus-5-5", usd: 2 }] })).json()) as Beat;
    expect(beat.limitsReached).toEqual([{ accountId: bob.id, period: "weekly", limitUsd: 2, spentUsd: 2, resetsAt: periodOf("weekly", t.w.nowS()).resetsAt }]);

    beat = (await (await t.beat(t.controlToken(), { active: true, spend: [{ accountId: t.ada.id, model: "claude-opus-5-5", usd: 8 }] })).json()) as Beat;
    expect(beat.limitsReached.map((l) => [l.accountId, l.period])).toEqual([
      [null, "daily"],
      [bob.id, "weekly"],
    ]);
    const listed = ((await (await t.api(bob, "/cloud/hosts")).json()) as { hosts: Host[] }).hosts;
    expect(listed[0]!.limitsReached!.map((l) => l.period)).toEqual(["daily", "weekly"]);

    // The next UTC day: the daily limit is no longer reached; Bob's weekly one is (same week).
    const midnight = periodOf("daily", t.w.nowS()).resetsAt;
    t.w.advance(midnight - t.w.nowS() + 1);
    beat = (await (await t.beat(t.controlToken(), { active: true })).json()) as Beat;
    const sameWeek = periodOf("weekly", t.w.nowS()).from === periodOf("weekly", midnight - 10).from;
    expect(beat.limitsReached.map((l) => l.period)).toEqual(sameWeek ? ["weekly"] : []);

    // Usage shows each limit with what was spent in its period.
    const usage = (await (await t.api(bob, `/cloud/usage?teamId=${team.teamId}&from=${dayOf(t.w.nowS() - 86400)}`)).json()) as { limits: unknown[]; total: { usd: number } };
    expect(usage.total.usd).toBe(10);
    expect(usage.limits).toHaveLength(2);
    expect((await t.api(t.ada, "/cloud/limits", "PUT", { teamId: team.teamId, period: "daily", usd: null })).status).toBe(200);
    void host;
  });

  it("periods are UTC days, ISO weeks and calendar months", () => {
    const wed = Date.UTC(2026, 11, 9, 15, 30) / 1000; // Wednesday 2026-12-09
    expect(periodOf("daily", wed)).toEqual({ from: "2026-12-09", resetsAt: Date.UTC(2026, 11, 10) / 1000 });
    expect(periodOf("weekly", wed)).toEqual({ from: "2026-12-07", resetsAt: Date.UTC(2026, 11, 14) / 1000 });
    expect(periodOf("monthly", wed)).toEqual({ from: "2026-12-01", resetsAt: Date.UTC(2027, 0, 1) / 1000 });
    const sunday = Date.UTC(2026, 11, 13, 23, 59) / 1000;
    expect(periodOf("weekly", sunday).from).toBe("2026-12-07");
  });

  it("a resent heartbeat does not count its spend twice", async () => {
    const t = await world();
    await t.create();
    const report = { active: true, seq: 1_700_000_000_000, spend: [{ accountId: t.ada.id, model: "claude-opus-5-5", usd: 3 }] };
    expect((await t.beat(t.controlToken(), report)).status).toBe(200);
    expect((await t.beat(t.controlToken(), report)).status).toBe(200);
    expect((await t.beat(t.controlToken(), { ...report, seq: report.seq - 1 })).status).toBe(200);
    expect((await t.beat(t.controlToken(), { active: true, seq: null, spend: report.spend })).status).toBe(400);
    expect(((await (await t.api(t.ada, "/cloud/usage")).json()) as { total: { usd: number } }).total.usd).toBe(3);
    expect((await t.beat(t.controlToken(), { ...report, seq: report.seq + 1 })).status).toBe(200);
    expect(((await (await t.api(t.ada, "/cloud/usage")).json()) as { total: { usd: number } }).total.usd).toBe(6);
  });
});

describe("cloud hosts: schedules never keep a host up for ever", () => {
  it("a host whose reported schedule has passed and that went silent is put to sleep", async () => {
    const t = await world();
    const { host } = await t.create();
    await t.beat(t.controlToken(), { active: true, nextWakeAt: t.w.nowS() + 5 * 60 });
    // The host hangs: no more heartbeats. Its schedule time passes; it still goes to sleep.
    t.w.advance(31 * 60);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("asleep");
    // And the schedule that was already due when it went to sleep does not wake it.
    t.w.advance(5 * 60);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("asleep");
  });

  it("a host that keeps reporting an overdue schedule (it cannot run it) still sleeps", async () => {
    const t = await world();
    const { host } = await t.create();
    const due = t.w.nowS() + 60;
    await t.beat(t.controlToken(), { active: true, nextWakeAt: due });
    for (let i = 0; i < 7; i++) {
      t.w.advance(5 * 60);
      await t.beat(t.controlToken(), { active: false, nextWakeAt: due });
      await t.tick();
    }
    expect((await t.host(host.hostId)).state).toBe("asleep");
  });

  it("putting a host to sleep by hand sticks even with a schedule due; a later schedule still wakes it", async () => {
    const t = await world();
    const { host } = await t.create();
    await t.beat(t.controlToken(), { active: true, nextWakeAt: t.w.nowS() + 60 });
    t.w.advance(120);
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");
    for (let i = 0; i < 3; i++) {
      t.w.advance(5 * 60);
      await t.tick();
    }
    expect((await t.host(host.hostId)).state).toBe("asleep");
    expect(t.fake.calls.filter((c) => c.op === "start")).toEqual([]);

    // A schedule reported for later (the host told us before it slept) wakes it when due.
    await t.w.sqlite.prepare("UPDATE cloud_hosts SET wake_at = ? WHERE id = ?").run(t.w.nowS() + 3600, host.hostId);
    t.w.advance(3600);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("waking");
  });
});

describe("cloud teams: consent", () => {
  it("adding an account only invites it: not admitted, no email shown, until it joins", async () => {
    const t = await world();
    const bob = await t.signIn("g-bob", "bob@example.com");
    const team = ((await (await t.api(t.ada, "/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team;
    await t.create(t.ada, { name: "Team box", teamId: team.teamId });
    expect((await t.api(t.ada, `/cloud/teams/${team.teamId}/members/${bob.id}`, "PUT", { role: "member" })).status).toBe(202);

    type Teams = {
      teams: { members: { accountId: string; email: string | null }[]; invites: { accountId: string | null; email: string | null; role: string; status: string }[] }[];
      invites: { teamId: string; name: string; role: string }[];
    };
    let mine = (await (await t.api(t.ada, "/cloud/teams")).json()) as Teams;
    expect(mine.teams[0]!.members.map((m) => m.email)).toEqual(["ada@example.com"]);
    expect(mine.teams[0]!.invites).toEqual([expect.objectContaining({ accountId: bob.id, email: null, role: "member", status: "pending" })]);
    expect(JSON.stringify(mine)).not.toContain("bob@example.com");
    const beat = (await (await t.beat(t.controlToken(), { active: false })).json()) as { members: { accountId: string }[] };
    expect(beat.members.map((m) => m.accountId)).toEqual([t.ada.id]);
    expect((await t.api(bob, "/cloud/hosts")).status).toBe(200);
    expect(((await (await t.api(bob, "/cloud/hosts")).json()) as { hosts: unknown[] }).hosts).toEqual([]);

    const theirs = (await (await t.api(bob, "/cloud/teams")).json()) as Teams;
    expect(theirs.invites).toEqual([expect.objectContaining({ teamId: team.teamId, name: "Lab", role: "member", permissions: ["project.read", "project.write"] })]);
    expect((await t.api(bob, `/cloud/teams/${team.teamId}/join`, "POST")).status).toBe(200);
    mine = (await (await t.api(t.ada, "/cloud/teams")).json()) as Teams;
    expect(mine.teams[0]!.members.map((m) => m.email)).toEqual(["ada@example.com", "bob@example.com"]);
    expect(mine.teams[0]!.invites.map((i) => i.status)).toEqual(["accepted"]);
  });

  it("an invite can be withdrawn before it is accepted", async () => {
    const t = await world();
    const bob = await t.signIn("g-bob", "bob@example.com");
    const team = ((await (await t.api(t.ada, "/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team;
    await t.api(t.ada, `/cloud/teams/${team.teamId}/members/${bob.id}`, "PUT", { role: "admin" });
    expect((await t.api(t.ada, `/cloud/teams/${team.teamId}/members/${bob.id}`, "DELETE")).status).toBe(204);
    expect((await t.api(bob, `/cloud/teams/${team.teamId}/join`, "POST")).status).toBe(404);
  });
});

describe("cloud hosts: what a sleeping host costs", () => {
  it("usage counts running hours and, while asleep, storage only (volume GB-hours)", async () => {
    const t = await world();
    const { host } = await t.create();
    await t.beat(t.controlToken(), { active: true });
    for (let i = 0; i < 30; i++) {
      t.w.advance(60);
      await t.beat(t.controlToken(), { active: true });
    }
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");
    for (let i = 0; i < 24; i++) {
      t.w.advance(5 * 60);
      await t.tick();
    }
    type Usage = { total: { hours: number; asleepHours: number; storageGbHours: number }; hosts: { asleepHours: number; storageGbHours: number }[] };
    const usage = (await (await t.api(t.ada, `/cloud/usage?from=${dayOf(t.w.nowS() - 86400)}`)).json()) as Usage;
    expect(usage.total.hours).toBe(0.5);
    expect(usage.total.asleepHours).toBe(2);
    expect(usage.total.storageGbHours).toBe(80);
    // Waking ends the storage-only time.
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    t.w.advance(5 * 60);
    await t.tick();
    expect(((await (await t.api(t.ada, `/cloud/usage?from=${dayOf(t.w.nowS() - 86400)}`)).json()) as Usage).total.asleepHours).toBe(2);
  });

  const hoursOf = (t: Awaited<ReturnType<typeof world>>) => Number((t.w.sqlite.prepare("SELECT COUNT(*) AS n FROM cloud_hours").get() as { n: number }).n);

  it("counts started hours from the host's first report; none asleep, or waking in vain; a removed host's hours stay", async () => {
    const t = await world();
    const { host } = await t.create();
    await t.tick();
    expect(hoursOf(t)).toBe(0);
    await awake(t);
    await t.tick();
    expect(hoursOf(t)).toBe(1);
    // An hour to the second is one hour; a second more starts the next. Counting again adds nothing.
    t.w.advance(3600);
    await awake(t);
    await t.tick();
    expect(hoursOf(t)).toBe(1);
    t.w.advance(1);
    await t.tick();
    await t.tick();
    expect(hoursOf(t)).toBe(2);

    // Asleep for a day: nothing. A wake the provider refuses: nothing.
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");
    t.w.advance(86400);
    await t.tick();
    t.fake.failing.add("start");
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    await t.tick();
    expect(hoursOf(t)).toBe(2);
    t.fake.failing.clear();

    // Up again without any tick in between, then removed: that hour is counted, and kept.
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    await awake(t);
    t.w.advance(60);
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "DELETE")).status).toBe(202);
    expect(t.fake.volumes.size).toBe(0);
    expect(hoursOf(t)).toBe(3);
  });

  it("an image update goes on counting the same hours; one whose server never comes up stops them when it began", async () => {
    const t = await world();
    const { host } = await t.create();
    await awake(t);
    t.w.advance(10 * 60);
    t.w.env.CLOUD_IMAGE = `${IMAGE}-next`;
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/update`, "POST");
    await awake(t);
    t.w.advance(40 * 60);
    await awake(t);
    await t.tick();
    expect(hoursOf(t)).toBe(1);

    t.w.env.CLOUD_IMAGE = `${IMAGE}-broken`;
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/update`, "POST");
    t.w.advance(3 * 3600);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("wake_failed");
    expect(hoursOf(t)).toBe(1);
  });

  it("an update cut off by the runtime is not lost: the new server's report counts, or the cron does it again", async () => {
    const t = await world();
    const { host } = await t.create();
    await awake(t);
    // Cut off while the new server boots: the old one is gone, so what reports in is the new one.
    const update = t.fake.provider.update;
    t.fake.provider.update = (ref, img, stopped) =>
      update(ref, img, async () => {
        await stopped();
        await awake(t);
        expect((await t.host(host.hostId)).state).toBe("running");
      });
    t.w.env.CLOUD_IMAGE = `${IMAGE}-next`;
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/update`, "POST");
    t.fake.provider.update = update;
    // Cut off before anything was done: the old server's reports don't count, the cron updates it.
    t.w.env.CLOUD_IMAGE = `${IMAGE}-later`;
    t.w.deferred.cutOff = true;
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/update`, "POST");
    t.w.deferred.cutOff = false;
    await awake(t);
    expect((await t.host(host.hostId)).state).toBe("waking");
    t.w.advance(3 * 60);
    await t.tick();
    expect(t.fake.calls.filter((c) => c.op === "update").map((c) => c.image)).toEqual([`${IMAGE}-next`, `${IMAGE}-later`]);
    await awake(t);
    expect((await t.host(host.hostId)).state).toBe("running");
  });

  it("malformed packages never keep a server up; the hours are counted once they are mended", async () => {
    const t = await world();
    await t.create();
    await awake(t);
    t.w.env.STRIPE_SECRET_KEY = "sk_test_x";
    t.w.env.CLOUD_PACKAGES = "standard=0.20";
    t.w.advance(90 * 60);
    await t.tick().catch(() => undefined);
    expect(t.fake.servers.size).toBe(0);
    t.w.advance(86400);
    delete t.w.env.CLOUD_PACKAGES;
    await t.tick();
    expect(hoursOf(t)).toBe(2);
  });

  it("a wake that never reports in has its server removed (no billing for a host that cannot boot)", async () => {
    const t = await world();
    const { host } = await t.create();
    await t.beat(t.controlToken(), { active: false });
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    expect(t.fake.servers.size).toBe(1);
    t.w.advance(11 * 60);
    await t.tick();
    expect(await t.host(host.hostId)).toMatchObject({ state: "wake_failed", stateDetail: "It did not start within 10 minutes." });
    expect(t.fake.servers.size).toBe(0);
    expect(t.fake.volumes.size).toBe(1);
    // Try again: a new server on the same volume.
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    expect(t.fake.servers.size).toBe(1);
  });
});

describe("cloud hosts: a run the client cuts off", () => {
  it("a create cut off before it stored the address: the host's first report completes it, without waiting for the tick", async () => {
    const t = await world();
    const { host } = await t.create();
    t.w.sqlite.prepare("UPDATE cloud_hosts SET volume_id = NULL, machine_id = NULL, public_host = NULL WHERE id = ?").run(host.hostId);
    expect((await t.beat(t.controlToken())).status).toBe(200);
    const after = await t.host(host.hostId);
    expect(after.state).toBe("running");
    expect(after.endpoint).toMatch(/^wss:\/\//);
  });

  it("a create cut off after the provider made the host: the host reports in and the tick adopts it, so it sleeps", async () => {
    const t = await world();
    t.w.deferred.cutOff = true;
    const { res, host } = await t.create();
    expect(res.status).toBe(202);
    // The runtime cancelled the rest: the provider made it, the control plane never stored its ids.
    t.w.deferred.cutOff = false;
    await t.fake.provider.create({ hostId: host.hostId, region: "fra", size: SIZES.standard, image: IMAGE, env: {}, secret: { AFTERMATH_CONTROL_TOKEN: "lost-with-the-request-0000000000000" } });
    expect(await t.host(host.hostId)).toMatchObject({ state: "waking" });
    // Its heartbeat would come with the token it booted with; after the grace the tick adopts it
    // regardless (a host already running is adopted at the next tick).
    t.w.advance(5 * 60);
    await t.tick();
    const row = t.w.sqlite.prepare("SELECT volume_id, machine_id FROM cloud_hosts WHERE id = ?").get(host.hostId) as { volume_id: string | null; machine_id: string | null };
    expect(row.volume_id).not.toBeNull();
    expect(row.machine_id).not.toBeNull();
    // Now it can sleep: no server billed after its idle minutes.
    t.w.sqlite.prepare("UPDATE cloud_hosts SET state = 'running', last_active_at = 0 WHERE id = ?").run(host.hostId);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("asleep");
    expect(t.fake.servers.size).toBe(0);
  });

  it("a create cut off before the provider made anything: after the grace it is marked not created, and leftovers are deleted", async () => {
    const t = await world();
    t.w.deferred.cutOff = true;
    const { host } = await t.create();
    t.w.deferred.cutOff = false;
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("waking");
    t.w.advance(5 * 60);
    await t.tick();
    expect(await t.host(host.hostId)).toMatchObject({ state: "failed", stateDetail: "It was not created (the request was cut off). Remove it and try again." });
    expect(t.fake.calls.at(-1)).toMatchObject({ op: "destroy", id: host.hostId });
  });

  it("a wake cut off after the provider made a server that never boots: the wake timeout removes that server", async () => {
    const t = await world();
    const { host } = await t.create();
    await t.beat(t.controlToken(), { active: true });
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/sleep`, "POST");
    expect(t.fake.servers.size).toBe(0);
    t.w.deferred.cutOff = true;
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    t.w.deferred.cutOff = false;
    // The provider made the server; its id never reached the control plane.
    const row = t.w.sqlite.prepare("SELECT * FROM cloud_hosts WHERE id = ?").get(host.hostId) as Record<string, unknown>;
    await t.fake.provider.start({ hostId: host.hostId, region: "fra", size: SIZES.standard, machineId: null, volumeId: String(row.volume_id), env: {} }, IMAGE);
    expect(row.machine_id).toBeNull();
    expect(t.fake.servers.size).toBe(1);
    t.w.advance(11 * 60);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("wake_failed");
    expect(t.fake.servers.size).toBe(0);
  });

  it("a removal cut off is finished by the tick", async () => {
    const t = await world();
    const { host } = await t.create();
    t.w.deferred.cutOff = true;
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "DELETE")).status).toBe(202);
    t.w.deferred.cutOff = false;
    expect((await t.host(host.hostId)).state).toBe("removing");
    await t.tick();
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`)).status).toBe(404);
    expect(t.fake.volumes.size).toBe(0);
  });
});

describe("cloud hosts: interrupted creations never leave a host that cannot report in", () => {
  it("a create cut off after the volume but before the server is not adopted: its leftovers are deleted and it is marked not created", async () => {
    const t = await world();
    t.w.deferred.cutOff = true;
    const { host } = await t.create();
    t.w.deferred.cutOff = false;
    // What the cancelled run made at the provider: a volume, then nothing (no server: the control
    // token, given only to a server's first boot, never left the cancelled run).
    await t.fake.provider.create({ hostId: host.hostId, region: "fra", size: SIZES.standard, image: IMAGE, env: {}, secret: {} });
    for (const id of [...t.fake.servers.keys()]) t.fake.servers.delete(id);
    expect([t.fake.servers.size, t.fake.volumes.size]).toEqual([0, 1]);
    t.w.advance(5 * 60);
    await t.tick();
    expect(await t.host(host.hostId)).toMatchObject({ state: "failed", stateDetail: "It was not created (the request was cut off). Remove it and try again." });
    expect(t.fake.volumes.size).toBe(0);
    // Nothing can wake it: it is removed, not retried.
    expect(t.fake.calls.filter((c) => c.op === "start")).toEqual([]);
  });

  it("a removal while the creation may still be running is refused until the cron has settled it", async () => {
    const t = await world();
    t.w.deferred.cutOff = true;
    const { host } = await t.create();
    t.w.deferred.cutOff = false;
    const refused = await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "DELETE");
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error_description: string }).error_description).toBe("It is still being created. Remove it in a few minutes.");
    expect((await t.host(host.hostId)).state).toBe("waking");
    // After the grace the cron settles it (nothing made: not created), and removal goes through.
    t.w.advance(5 * 60);
    await t.tick();
    expect((await t.host(host.hostId)).state).toBe("failed");
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "DELETE")).status).toBe(202);
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`)).status).toBe(404);
  });
});

describe("cloud hosts: review of 2026-12-12 (ids, first boots, orphans)", () => {
  it("host ids are c- and 16 lowercase hex digits: valid label values and server names at the provider", async () => {
    const t = await world();
    for (let i = 0; i < 3; i++) {
      const { host } = await t.create();
      expect(host.hostId).toMatch(/^c[a-z2-7]{25}$/);
      await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "DELETE");
      t.w.advance(6 * 60);
      await t.tick();
    }
  });

  it("a host whose first boot never reported in is not created (no later wake could give it its control token)", async () => {
    const t = await world();
    const { host } = await t.create();
    expect(t.fake.servers.size).toBe(1);
    t.w.advance(11 * 60);
    await t.tick();
    expect(await t.host(host.hostId)).toMatchObject({ state: "failed", stateDetail: "Its first start did not finish. Remove it and create it again." });
    expect(t.fake.servers.size).toBe(0);
    // No Try again: waking a host that is not created does nothing.
    await t.api(t.ada, `/cloud/hosts/${host.hostId}/wake`, "POST");
    expect(t.fake.servers.size).toBe(0);
  });

  it("resources the provider still has for a removed host (a wake still running at removal) are swept by the tick", async () => {
    const t = await world();
    const { host } = await t.create();
    await t.beat(t.controlToken(), { active: false });
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`, "DELETE")).status).toBe(202);
    expect((await t.api(t.ada, `/cloud/hosts/${host.hostId}`)).status).toBe(404);
    // The in-flight wake lands its server after the removal deleted everything it found.
    t.fake.servers.set("m-late", { hostId: host.hostId, image: IMAGE });
    expect(t.fake.servers.size).toBe(1);
    // Seen once: kept (a second tick must see the same orphan).
    await t.tick();
    expect(t.fake.servers.size).toBe(1);
    t.w.advance(5 * 60);
    await t.tick();
    expect(t.fake.servers.size).toBe(0);
    expect(t.fake.calls.at(-1)).toMatchObject({ op: "stop" });
  });

  it("the sweep never touches a volume: another deployment's (or a lost row's) disk survives every tick", async () => {
    const t = await world();
    // A volume labelled with a host id this deployment does not know (asleep: no server).
    await t.fake.provider.create({ hostId: "c-otherdeploy0001", region: "fra", size: SIZES.standard, image: IMAGE, env: {}, secret: {} });
    for (const id of [...t.fake.servers.keys()]) t.fake.servers.delete(id);
    for (let i = 0; i < 3; i++) {
      await t.tick();
      t.w.advance(5 * 60);
    }
    expect(t.fake.volumes.size).toBe(1);
    expect(t.fake.calls.filter((c) => c.op === "destroy")).toEqual([]);
  });
});
