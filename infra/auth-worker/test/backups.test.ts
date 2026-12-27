import { describe, expect, it } from "vite-plus/test";
import { cloudTick, RESTORE_TIMEOUT_S, WAKE_TIMEOUT_S } from "../src/cloud/hosts.js";
import type { Env } from "../src/env.js";
import { fakeCloud } from "./fake-cloud.js";
import { setup } from "./harness.js";

const bucket = () => {
  const keys = new Set<string>();
  let refuse = false;
  return {
    keys,
    setRefuse: (v: boolean) => (refuse = v),
    list: async ({ prefix, limit = 1000 }: { prefix: string; limit?: number }) => ({ objects: [...keys].filter((k) => k.startsWith(prefix)).slice(0, limit).map((key) => ({ key })) }),
    delete: async (gone: string[]) => {
      if (refuse) throw new Error("no");
      for (const k of gone) keys.delete(k);
    },
  };
};

const ON = { BACKUP_BUCKET: "backups", BACKUP_ACCOUNT_ID: "acc1", BACKUP_PARENT_KEY_ID: "parent", BACKUP_API_TOKEN: "cf-token", BACKUP_PASSWORD_KEY: "password-key" };

const world = async (env: Partial<Env> = ON) => {
  const store = bucket();
  const w = await setup({ CLOUD_IMAGE: "registry.example.test/host:1", BACKUPS: store, ...env });
  const fake = fakeCloud();
  w.cloud.provider = fake.provider;
  const asked: { url: string; auth: string; body: Record<string, unknown> }[] = [];
  let answer: () => Response = () => Response.json({ success: true, result: { accessKeyId: "tmp-id", secretAccessKey: "tmp-secret", sessionToken: "tmp-token" } });
  w.fakes.cloudflare = async (url, init) => {
    asked.push({ url, auth: (init.headers as Record<string, string>).authorization!, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return answer();
  };
  const api = async (path: string, method = "GET", body?: unknown) => {
    const { access_token } = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    return w.call(path, { method, headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };
  const host = (token: string, path: string, body?: unknown) =>
    w.call(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const create = async () => {
    const { host: h } = (await (await api("/cloud/hosts", "POST", { name: "Box" })).json()) as { host: { hostId: string } };
    const token = fake.specs().find((s) => s.hostId === h.hostId)!.secret.AFTERMATH_CONTROL_TOKEN!;
    await host(token, "/cloud/host/heartbeat", { active: false });
    return { id: h.hostId, token };
  };
  const view = async (id: string) => ((await (await api(`/cloud/hosts/${id}`)).json()) as { host: { state: string; stateDetail: string | null; backupAt: number | null } }).host;
  return { w, fake, store, asked, api, host, create, view, setAnswer: (a: typeof answer) => (answer = a) };
};

const varsOf = async (r: Response) => Object.fromEntries((await r.text()).trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

describe("a host's backup keys", () => {
  it("are short-lived and only for its own folder; its password is its own and the same every time", async () => {
    const t = await world();
    const [a, b] = [await t.create(), await t.create()];
    const res = await t.host(a.token, "/cloud/host/backup");
    expect([res.status, res.headers.get("cache-control")]).toEqual([200, "no-store"]);
    const vars = await varsOf(res);
    expect(vars).toMatchObject({ AWS_ACCESS_KEY_ID: "tmp-id", AWS_SECRET_ACCESS_KEY: "tmp-secret", AWS_SESSION_TOKEN: "tmp-token", RESTIC_REPOSITORY: `s3:https://acc1.r2.cloudflarestorage.com/backups/hosts/${a.id}` });
    expect(t.asked[0]).toEqual({
      url: "https://api.cloudflare.com/client/v4/accounts/acc1/r2/temp-access-credentials",
      auth: "Bearer cf-token",
      body: { bucket: "backups", parentAccessKeyId: "parent", permission: "object-read-write", ttlSeconds: 21_600, prefixes: [`hosts/${a.id}/`] },
    });
    expect((await varsOf(await t.host(a.token, "/cloud/host/backup"))).RESTIC_PASSWORD).toBe(vars.RESTIC_PASSWORD);
    expect((await varsOf(await t.host(b.token, "/cloud/host/backup"))).RESTIC_PASSWORD).not.toBe(vars.RESTIC_PASSWORD);
    // Nothing that opens the whole bucket, or every host's backups, reaches a host.
    expect(JSON.stringify(vars)).not.toMatch(/cf-token|password-key|parent/);
  });

  it("go to nobody else: not a stranger, not a signed-in person, not a host being removed", async () => {
    const t = await world();
    const a = await t.create();
    expect((await t.host("x".repeat(43), "/cloud/host/backup")).status).toBe(401);
    expect((await t.api("/cloud/host/backup", "POST")).status).toBe(401);
    t.fake.failing.add("destroy");
    await t.api(`/cloud/hosts/${a.id}`, "DELETE");
    expect((await t.host(a.token, "/cloud/host/backup")).status).toBe(401);
    expect(t.asked).toEqual([]);
  });

  it("are 503 until everything is set up, and 502 when Cloudflare refuses or answers something else", async () => {
    const off = await world({ ...ON, BACKUP_PASSWORD_KEY: "" });
    expect((await off.host((await off.create()).token, "/cloud/host/backup")).status).toBe(503);
    const t = await world();
    const a = await t.create();
    for (const bad of [new Response("no", { status: 403 }), Response.json({ result: {} }), Response.json({ result: { accessKeyId: "a\nB=c", secretAccessKey: "s", sessionToken: "t" } }), new Response("<html>")]) {
      t.setAnswer(() => bad);
      expect((await t.host(a.token, "/cloud/host/backup")).status).toBe(502);
    }
  });
});

describe("a host whose disk is gone", () => {
  const lost = async (backedUp: boolean, env: Partial<Env> = ON) => {
    const t = await world(env);
    const a = await t.create();
    if (backedUp) await t.host(a.token, "/cloud/host/backup/done");
    await t.api(`/cloud/hosts/${a.id}/sleep`, "POST");
    t.fake.volumes.clear();
    await t.api(`/cloud/hosts/${a.id}/wake`, "POST");
    return { ...t, a };
  };

  it("wakes on a new disk from its backup, with a new control token", async () => {
    const t = await lost(true);
    expect(await t.view(t.a.id)).toMatchObject({ state: "waking", backupAt: t.w.nowS() });
    const token = t.fake.restored[0]!.AFTERMATH_CONTROL_TOKEN!;
    expect((await t.host(t.a.token, "/cloud/host/heartbeat", { active: false })).status).toBe(401);
    expect((await t.host(token, "/cloud/host/heartbeat", { active: false })).status).toBe(200);
    expect(await t.view(t.a.id)).toMatchObject({ state: "running" });
    // The next wake is an ordinary one, on the new disk.
    await t.api(`/cloud/hosts/${t.a.id}/sleep`, "POST");
    await t.api(`/cloud/hosts/${t.a.id}/wake`, "POST");
    expect(t.fake.restored).toHaveLength(1);
  });

  it("gets two hours for it instead of ten minutes; a try that never reported in is started over", async () => {
    const t = await lost(true);
    t.w.advance(WAKE_TIMEOUT_S + 60);
    await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
    expect(await t.view(t.a.id)).toMatchObject({ state: "waking" });
    t.w.advance(RESTORE_TIMEOUT_S);
    await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
    expect(await t.view(t.a.id)).toMatchObject({ state: "wake_failed", stateDetail: "Bringing it back from its backup did not finish. Try again." });
    expect(t.fake.servers.size).toBe(0);
    await t.api(`/cloud/hosts/${t.a.id}/wake`, "POST");
    expect(t.fake.restored).toHaveLength(2);
    expect((await t.host(t.fake.restored[1]!.AFTERMATH_CONTROL_TOKEN!, "/cloud/host/heartbeat", { active: false })).status).toBe(200);
  });

  it("whose backup can't be read fails at the next cron run, not hours later, and can be tried again; no other host can say that", async () => {
    const t = await lost(true);
    const token = t.fake.restored[0]!.AFTERMATH_CONTROL_TOKEN!;
    expect((await t.host(token, "/cloud/host/backup/failed")).status).toBe(200);
    expect(await t.view(t.a.id)).toMatchObject({ state: "waking" });
    await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
    expect(await t.view(t.a.id)).toMatchObject({ state: "wake_failed", stateDetail: "Bringing it back from its backup did not finish. Try again." });
    expect(t.fake.servers.size).toBe(0);
    await t.api(`/cloud/hosts/${t.a.id}/wake`, "POST");
    expect(t.fake.restored).toHaveLength(2);
    const b = await t.create();
    expect((await t.host(b.token, "/cloud/host/backup/failed")).status).toBe(409);
    expect(await t.view(b.id)).toMatchObject({ state: "running" });
  });

  it("without a backup is never given an empty disk: it says the disk is gone", async () => {
    for (const t of [await lost(false), await lost(true, {})]) {
      expect(await t.view(t.a.id)).toMatchObject({ state: "wake_failed", stateDetail: "This host's disk is gone." });
      expect([t.fake.restored.length, t.fake.volumes.size]).toEqual([0, 0]);
    }
  });
});

describe("removing a host", () => {
  it("deletes its backups with it, and nobody else's; a refused deletion is tried again", async () => {
    const t = await world();
    const a = await t.create();
    const mine = Array.from({ length: 1500 }, (_, i) => `hosts/${a.id}/data/${i}`);
    for (const k of [...mine, `hosts/${a.id}0/config`]) t.store.keys.add(k);
    t.store.setRefuse(true);
    await t.api(`/cloud/hosts/${a.id}`, "DELETE");
    expect(await t.view(a.id)).toMatchObject({ state: "removing" });
    t.store.setRefuse(false);
    await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
    expect((await t.api(`/cloud/hosts/${a.id}`)).status).toBe(404);
    expect([...t.store.keys]).toEqual([`hosts/${a.id}0/config`]);
  });
});
