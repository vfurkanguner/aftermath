import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vite-plus/test";
import { hetznerProvider } from "../src/cloud/hetzner.js";
import { cloudTick, WARM_GRACE_S } from "../src/cloud/hosts.js";
import { warmPool, warmWanted } from "../src/cloud/warm.js";
import type { Env } from "../src/env.js";
import { fakeHetzner, TOKEN } from "./fake-hetzner.js";
import { ISSUER, setup } from "./harness.js";

const IMAGE = "registry.example.test/aftermath-host:2026.12.1";

const world = async (warm = "hel1/standard:1") => {
  const w = await setup({ CLOUD_IMAGE: IMAGE, AUTH_URL: ISSUER, ...(warm === "" ? {} : { CLOUD_WARM: warm }) });
  const api = fakeHetzner();
  let clock = 0;
  const providerOn = (osImage: string) =>
    hetznerProvider({ token: TOKEN, fetch: api.fetch, sleep: async (ms) => void (clock += ms), now: () => clock, deployment: "test", osImage, warm: warmPool(w.env, w.nowS) });
  w.cloud.provider = providerOn("snap-1");
  const token = (await w.tokensFor()).access_token;
  const call = (path: string, method = "GET", body?: unknown) =>
    w.call(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const create = async () => ((await (await call("/cloud/hosts", "POST", { name: "x" })).json()) as { host: { hostId: string } }).host.hostId;
  const tick = () => cloudTick(w.env, w.cloud.provider, w.nowS());
  const rows = () => w.sqlite.prepare("SELECT * FROM cloud_warm ORDER BY made_at, id").all() as { id: string; server_id: string; host_id: string | null; secret_hash: string; retired_at: number | null }[];
  const host = (id: string) => w.sqlite.prepare("SELECT * FROM cloud_hosts WHERE id = ?").get(id) as Record<string, string | number | null>;
  const servers = () => [...api.servers.values()];
  /** The one-time secret in a ready server's own boot script. */
  const secretOf = (userData: string) => /Bearer ([\w-]+)/.exec(userData)![1]!;
  const boot = (secret: string) => w.call("/cloud/host/boot", { method: "POST", headers: { authorization: `Bearer ${secret}` } });
  const beat = (control: string) =>
    w.call("/cloud/host/heartbeat", { method: "POST", headers: { authorization: `Bearer ${control}`, "content-type": "application/json" }, body: JSON.stringify({ active: true }) });
  const controlIn = (script: string) => /printf %s '([\w-]+)' > \$SECRETS\/control-token/.exec(script)?.[1];
  /** Created on a ready server, booted and reporting. */
  const up = async () => {
    const id = await create();
    const script = await (await boot(secretOf(servers().find((s) => s.labels["aftermath-host"] === id)!.user_data))).text();
    expect((await beat(controlIn(script)!)).status).toBe(200);
    return id;
  };
  return { w, api, providerOn, call, create, tick, rows, host, servers, secretOf, boot, beat, controlIn, up };
};

describe("ready servers", () => {
  it("are off by default, and with a malformed, unknown or too large setting", async () => {
    const t = await world("");
    await t.tick();
    expect(t.api.requests.filter((r) => r.path !== "/servers" || r.method !== "GET")).toEqual([]);
    await t.create();
    await t.tick();
    expect(t.rows()).toEqual([]);
    expect(t.servers().map((s) => [s.labels["aftermath-warm"], s.booted])).toEqual([[undefined, true]]);
    expect(t.api.requests.some((r) => /assign|attach|poweron/.test(r.path))).toBe(false);

    for (const bad of ["", "hel1", "hel1/small:1", "hel1/standard:x", "hel1/standard:6", "hel1/standard:3,hel1/large:3", "hel1/standard:1,hel1/standard:1", "hel1/standard:1;"]) {
      expect(warmWanted({ CLOUD_WARM: bad } as Env).size, bad).toBe(0);
    }
    expect([...warmWanted({ CLOUD_WARM: "hel1/standard:1, hel1/large:2" } as Env)]).toEqual([["hel1/standard", 1], ["hel1/large", 2]]);
    const elsewhere = await world("mars1/standard:1");
    await elsewhere.tick();
    expect(elsewhere.api.servers.size).toBe(0);
  });

  it("are made off, with no host's data: only a secret stored hashed; the orphan sweep leaves them alone", async () => {
    const t = await world();
    for (let n = 0; n < 4; n++) {
      await t.tick();
      t.w.advance(300);
    }
    const [server] = t.servers();
    expect(t.servers()).toHaveLength(1);
    expect(server).toMatchObject({ status: "off", booted: false, location: "hel1", volumes: [], public_net: { ipv4: null }, labels: { "aftermath-warm": t.rows()[0]!.id, "aftermath-deployment": "test" } });
    expect(server!.firewalls).toHaveLength(1);
    expect(spawnSync("bash", ["-n"], { input: server!.user_data, encoding: "utf8" })).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.stringify(t.rows())).not.toContain(t.secretOf(server!.user_data));
  });

  it("a new host takes one: its address and disk, then on; its script and control token come only for the secret, and only just then", async () => {
    const t = await world();
    await t.tick();
    const [ready] = t.servers();
    const secret = t.secretOf(ready!.user_data);
    // Before it is anyone's, and for anyone else's guess.
    expect((await t.boot(secret)).status).toBe(401);
    expect((await t.boot("x".repeat(43))).status).toBe(401);
    expect((await t.w.call("/cloud/host/boot", { method: "POST" })).status).toBe(401);
    expect(t.rows()).toHaveLength(1);

    const id = await t.create();
    expect(t.servers()).toHaveLength(1);
    expect(ready).toMatchObject({ status: "running", booted: true, labels: { "aftermath-host": id }, volumes: [[...t.api.volumes.keys()][0]] });
    expect(ready!.labels["aftermath-warm"]).toBeUndefined();
    expect([...t.api.ips.values()][0]!.assignee_id).toBe(ready!.id);
    expect(t.host(id)).toMatchObject({ state: "waking", machine_id: String(ready!.id) });
    const before = t.host(id).control_hash;

    // Its first answer was lost on the way: asked again, it gets one with a token that counts.
    const lost = t.controlIn(await (await t.boot(secret)).text())!;
    const script = await (await t.boot(secret)).text();
    expect((await t.beat(lost)).status).toBe(401);
    expect(script).toContain(`scsi-0HC_Volume_${[...t.api.volumes.keys()][0]}`);
    expect(script).toContain(`-e AFTERMATH_HOST_ID='${id}'`);
    expect(t.host(id).control_hash).not.toBe(before);
    expect((await t.beat(t.controlIn(script)!)).status).toBe(200);
    expect(t.host(id).state).toBe("running");
    expect((await t.boot(secret)).status).toBe(401);
    t.w.advance(121);
    await t.tick();
    expect(t.rows().map((r) => r.host_id)).toEqual([null]);
  });

  it("the secret is worth nothing two minutes after its server used it, even while the host still starts", async () => {
    const t = await world();
    await t.tick();
    await t.create();
    const secret = t.secretOf(t.servers()[0]!.user_data);
    expect((await t.boot(secret)).status).toBe(200);
    t.w.advance(121);
    expect((await t.boot(secret)).status).toBe(401);
  });

  it("one that cannot be deleted keeps its row, and is deleted later, even once they are turned off", async () => {
    const t = await world();
    await t.tick();
    const ready = t.servers()[0]!.id;
    t.api.failNext.push({ method: "PUT", path: "/servers/", status: 422, code: "invalid_input" }, { method: "DELETE", path: `/servers/${ready}`, status: 422, code: "invalid_input" });
    const id = await t.create();
    expect(t.host(id).state).toBe("waking");
    expect(t.api.servers.has(ready)).toBe(true);
    delete t.w.env.CLOUD_WARM;
    await t.tick();
    expect(t.api.servers.has(ready)).toBe(false);
    expect(t.rows()).toEqual([]);
    expect(t.servers().map((s) => s.labels["aftermath-host"])).toEqual([id]);
  });

  it("the tick goes on without the table (a Worker deployed before its migration)", async () => {
    const t = await world("");
    const id = await t.create();
    t.w.sqlite.exec("DROP TABLE cloud_warm");
    expect((await t.beat(t.controlIn(t.servers()[0]!.user_data)!)).status).toBe(200);
    t.w.advance(600);
    await t.tick();
    expect(t.host(id).state).toBe("running");
  });

  it("a wake takes one too, without a control token; asleep it is deleted, never put back", async () => {
    const t = await world();
    await t.tick();
    const id = await t.up();
    const control = t.host(id).control_hash;
    await t.call(`/cloud/hosts/${id}/sleep`, "POST");
    expect(t.api.servers.size).toBe(0);
    await t.tick();
    await t.call(`/cloud/hosts/${id}/wake`, "POST");
    const [server] = t.servers();
    expect(server!.labels["aftermath-host"]).toBe(id);
    const script = await (await t.boot(t.secretOf(server!.user_data))).text();
    expect(script).toContain("docker run -d --name aftermath ");
    expect(t.controlIn(script)).toBeUndefined();
    expect(t.host(id).control_hash).toBe(control);
  });

  it("two hosts at once never get the same one: the second gets a new server", async () => {
    const t = await world();
    await t.tick();
    const provider = t.w.cloud.provider!;
    const ready = t.servers()[0]!.id;
    const spec = (hostId: string) => ({ hostId, region: "hel1", size: { name: "standard" as const, cpus: 4, memoryMb: 8192, diskGb: 40 }, image: IMAGE, env: {}, secret: { AFTERMATH_CONTROL_TOKEN: "t" } });
    const made = await Promise.all([provider.create(spec("caaaaaaa1")), provider.create(spec("caaaaaaa2"))]);
    expect(new Set(made.map((m) => m.machineId)).size).toBe(2);
    expect(made.filter((m) => m.machineId === String(ready))).toHaveLength(1);
    expect(t.servers().every((s) => s.volumes.length === 1 && s.booted)).toBe(true);
  });

  it("whatever step fails, the host gets a new server, the ready one is deleted and its secret is worth nothing", async () => {
    for (const [method, path] of [["PUT", "/servers/"], ["POST", "/primary_ips/"], ["POST", "/volumes/"]] as const) {
      const t = await world();
      await t.tick();
      const [ready] = t.servers();
      t.api.failNext.push({ method, path, status: 422, code: "invalid_input" });
      const id = await t.create();
      expect(t.servers(), path).toHaveLength(1);
      expect(t.servers()[0]!.id).not.toBe(ready!.id);
      const control = t.controlIn(t.servers()[0]!.user_data)!;
      expect((await t.boot(t.secretOf(ready!.user_data))).status).toBe(401);
      expect((await t.beat(control)).status).toBe(200);
      expect(t.host(id).state).toBe("running");
      expect(t.rows()).toEqual([]);
    }
  });

  it("one that never fetches its script is replaced while its owner waits, or by the tick; a first boot gets a new token", async () => {
    for (const again of ["poll", "tick"] as const) {
      const t = await world();
      await t.tick();
      const id = await t.create();
      const [silent] = t.servers();
      // Not too early.
      await t.call("/cloud/hosts");
      expect(t.api.servers.has(silent!.id)).toBe(true);
      t.w.advance(WARM_GRACE_S);
      if (again === "poll") await t.call("/cloud/hosts");
      else await t.tick();
      expect(t.api.servers.has(silent!.id)).toBe(false);
      expect((await t.boot(t.secretOf(silent!.user_data))).status).toBe(401);
      const own = t.servers().find((s) => s.labels["aftermath-host"] === id)!;
      expect((await t.beat(t.controlIn(own.user_data)!)).status).toBe(200);
      expect(t.api.volumes.size).toBe(1);
      expect(t.host(id)).toMatchObject({ state: "running", machine_id: String(own.id) });
    }
  });

  it("a wake whose ready server stays silent starts again on its own disk, and keeps its control token", async () => {
    const t = await world();
    await t.tick();
    const id = await t.up();
    await t.call(`/cloud/hosts/${id}/sleep`, "POST");
    await t.tick();
    const { control_hash: control, volume_id: volume } = t.host(id);
    await t.call(`/cloud/hosts/${id}/wake`, "POST");
    const silent = t.servers()[0]!.id;
    t.w.advance(WARM_GRACE_S);
    await t.call(`/cloud/hosts/${id}`);
    expect(t.servers().map((s) => s.id)).not.toContain(silent);
    expect(t.servers()[0]!.volumes).toEqual([Number(volume)]);
    expect(t.host(id)).toMatchObject({ state: "waking", control_hash: control, volume_id: volume });
  });

  it("a silent one that cannot be deleted at once is deleted by the next run, and then its host starts again", async () => {
    const t = await world();
    await t.tick();
    const id = await t.create();
    const silent = t.servers()[0]!;
    t.w.advance(WARM_GRACE_S);
    t.api.failNext.push({ method: "DELETE", path: `/servers/${silent.id}`, status: 422, code: "invalid_input" });
    await t.call("/cloud/hosts");
    expect(t.api.servers.has(silent.id)).toBe(true);
    expect((await t.boot(t.secretOf(silent.user_data))).status).toBe(401);
    await t.call("/cloud/hosts");
    expect(t.api.servers.has(silent.id)).toBe(false);
    const own = t.servers().find((s) => s.labels["aftermath-host"] === id)!;
    expect((await t.beat(t.controlIn(own.user_data)!)).status).toBe(200);
  });

  it("a host removed while its server starts gets nothing", async () => {
    const t = await world();
    await t.tick();
    const id = await t.create();
    const secret = t.secretOf(t.servers()[0]!.user_data);
    await t.call(`/cloud/hosts/${id}`, "DELETE");
    expect(t.host(id)).toBeUndefined();
    expect((await t.boot(secret)).status).toBe(401);
    t.w.advance(WARM_GRACE_S);
    await t.tick();
    expect(t.rows().map((r) => r.host_id)).toEqual([null]);
    expect(t.servers().map((s) => s.labels["aftermath-host"])).toEqual([undefined]);
  });

  it("the tick refills, replaces those on an old OS image or that were turned on, and deletes surplus and unknown ones", async () => {
    const t = await world("hel1/standard:2,hel1/large:1");
    await t.tick();
    expect(t.servers().map((s) => s.server_type).sort()).toEqual(["cx33", "cx33", "cx43"]);
    const before = new Set(t.api.servers.keys());

    t.w.cloud.provider = t.providerOn("snap-2");
    await t.tick();
    expect(t.servers()).toHaveLength(3);
    expect(t.servers().some((s) => before.has(s.id))).toBe(false);

    // Turned on by Hetzner; gone; one whose row is lost.
    const [on, gone, lost] = t.servers();
    on!.status = "running";
    t.api.servers.delete(gone!.id);
    t.w.sqlite.prepare("DELETE FROM cloud_warm WHERE server_id = ?").run(String(lost!.id));
    await t.tick();
    expect(t.servers()).toHaveLength(3);
    for (const s of [on!, gone!, lost!]) expect(t.api.servers.has(s.id)).toBe(false);

    t.w.env.CLOUD_WARM = "hel1/standard:1";
    await t.tick();
    expect(t.servers().map((s) => s.server_type)).toEqual(["cx33"]);
    delete t.w.env.CLOUD_WARM;
    await t.tick();
    expect([t.api.servers.size, t.rows().length]).toEqual([0, 0]);
  });

  it("never take the place of a host: at the account's limit they are deleted for it, even just turned off", async () => {
    for (const off of [false, true]) {
      // Ready ones of another size, so the host needs a new server.
      const t = await world("hel1/large:2");
      await t.tick();
      t.api.limits.servers = 2;
      if (off) delete t.w.env.CLOUD_WARM;
      const id = await t.create();
      expect(t.host(id).state).toBe("waking");
      expect(t.servers().map((s) => s.labels["aftermath-host"] === id).sort()).toEqual([false, true]);
      // A second host takes the other's place; a third has none to take.
      await t.create();
      expect(t.servers().every((s) => s.labels["aftermath-host"] !== undefined)).toBe(true);
      expect(t.host(await t.create())).toMatchObject({ state: "failed", state_detail: expect.stringContaining("server limit reached") as string });
      // Full: the tick leaves no half-made one behind.
      await t.tick();
      expect([t.api.servers.size, t.rows().length]).toEqual([2, 0]);
    }
  });
});
