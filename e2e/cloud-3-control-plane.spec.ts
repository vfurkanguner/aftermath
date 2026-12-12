// Cloud 3: the control plane end to end over real HTTP. The auth Worker's own code (`handle`) serves
// a loopback server on an in-memory SQLite database with the real migrations (behind D1's API), with
// the real Hetzner Cloud adapter in front of a fake Hetzner API (`infra/auth-worker/test/fake-hetzner.ts`:
// no real resources, no network). Requests go over HTTP as the desktop app sends them; the host's
// heartbeats as a cloud host sends them, with the control token its first boot was given. The
// provider's work runs after each answer (`waitUntil`); the cut-off cases drop it, as Cloudflare does
// when the client goes, and the cron (`cloudTick`) must finish or undo what was left.
//
// How this can fail (written before the test):
// - create waits for the provider (the app's 10 s timeout cuts it) instead of answering at once;
// - asleep still has a server billed at Hetzner, or loses the volume (the host's data and identity);
// - a wake makes a second volume, or a server on another address (clients pinned the old one);
// - remove leaves a volume, an address or a snapshot behind;
// - a create cut off after Hetzner made the host leaves it running for ever (never adopted, never
//   asleep), or one cut off before leaves leftovers and a host that never says it failed;
// - a removal cut off is never finished;
// - asleep time is billed as running time, or not counted at all.
// The Worker's unit suites (cloud.test.ts, hetzner.test.ts, with "a run the client cuts off") run too.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { handle } from "../infra/auth-worker/src/app";
import { hetznerProvider } from "../infra/auth-worker/src/cloud/hetzner";
import { cloudTick } from "../infra/auth-worker/src/cloud/hosts";
import type { Env } from "../infra/auth-worker/src/env";
import { randomToken, signingKeys, signJwt } from "../infra/auth-worker/src/jose";
import { DIRECTORY_SCOPE, TYP } from "../infra/auth-worker/src/oidc";
import { fakeHetzner, TOKEN } from "../infra/auth-worker/test/fake-hetzner";
import { d1 } from "../infra/auth-worker/test/harness";

const ROOT = join(import.meta.dirname, "..");
const MIGRATIONS = ["0001_init.sql", "0002_cloud.sql"].map((m) => new URL(`../infra/auth-worker/migrations/${m}`, import.meta.url));
const IMAGE = "registry.example.test/aftermath-host:2026.12.1";
const START_MS = Date.UTC(2026, 11, 12, 9, 0, 0);

interface Host {
  hostId: string;
  state: string;
  stateDetail: string | null;
  endpoint: string | null;
}

const bodyOf = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });

/** The Worker over loopback HTTP, the Hetzner adapter in front of the fake API, and a clock. */
const startWorker = async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) sqlite.exec(readFileSync(m, "utf8"));
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const env: Env = { DB: d1(sqlite), SIGNING_KEY: JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", signing.privateKey)), kid: "k-e2e" }), CLOUD_IMAGE: IMAGE };
  const hetzner = fakeHetzner();
  const provider = hetznerProvider({ token: TOKEN, fetch: hetzner.fetch, sleep: async () => undefined, hostDomain: "sslip.io" });
  let nowMs = START_MS;
  /** Work after the answer: kept and awaited by `settle()`, or dropped while `cutOff` (a cancelled run). */
  const background = { cutOff: false, running: [] as Promise<unknown>[] };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await bodyOf(req);
      const request = new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method,
        headers: Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v] as [string, string]] : [])),
        ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
      });
      const response = await handle(request, env, {
        now: () => nowMs,
        cloud: provider,
        deferWork: (work) => {
          if (!background.cutOff) background.running.push(work());
        },
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    })();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // An account and its access token, as the Worker signs them at sign-in.
  const accountId = randomToken(16);
  sqlite.prepare("INSERT INTO accounts (id, email, email_verified, created_at) VALUES (?, ?, 1, ?)").run(accountId, "ada@example.com", Math.floor(nowMs / 1000));
  const keys = await signingKeys(env.SIGNING_KEY, undefined);
  const nowS = () => Math.floor(nowMs / 1000);
  const accessToken = () =>
    signJwt(keys, TYP.access, { iss: origin, aud: origin, sub: accountId, client_id: "aftermath-desktop", scope: DIRECTORY_SCOPE, iat: nowS(), exp: nowS() + 3600, jti: randomToken(16) });

  const api = async (path: string, method = "GET", body?: unknown): Promise<Response> =>
    fetch(`${origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const settle = async () => {
    while (background.running.length > 0) await Promise.all(background.running.splice(0));
  };
  const host = async (id: string): Promise<Host> => ((await (await api(`/cloud/hosts/${id}`)).json()) as { host: Host }).host;
  /** The control token a server's first boot was given (in its boot script, as Hetzner keeps it). */
  const controlTokenOf = (): string => {
    const first = [...hetzner.servers.values()].map((s) => /printf %s '([^']+)' > \$SECRETS\/control-token/.exec(s.user_data)?.[1]).find((t) => t !== undefined);
    if (first === undefined) throw new Error("no first-boot server");
    return first;
  };
  const beat = (token: string, active = true) =>
    fetch(`${origin}/cloud/host/heartbeat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ active }) });
  const tick = () => cloudTick(env, provider, nowS());

  return {
    origin,
    accountId,
    sqlite,
    hetzner,
    provider,
    background,
    api,
    settle,
    host,
    controlTokenOf,
    beat,
    tick,
    advance: (seconds: number) => (nowMs += seconds * 1000),
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
};

type World = Awaited<ReturnType<typeof startWorker>>;
let world: World | null = null;
test.afterEach(async () => {
  await world?.close();
  world = null;
});

const counts = (w: World) => [w.hetzner.servers.size, w.hetzner.volumes.size, w.hetzner.ips.size, w.hetzner.images.size];

test("cloud3-hetzner-lifecycle-over-http", async () => {
  const w = (world = await startWorker());

  // One click: the answer comes at once, waking; Hetzner's work goes on after it.
  const created = await w.api("/cloud/hosts", "POST", { name: "Team box" });
  expect(created.status).toBe(202);
  const { host } = (await created.json()) as { host: Host };
  expect(host).toMatchObject({ state: "waking", endpoint: null });
  await w.settle();
  // A volume, a kept address and a server on them, all labelled with the host id.
  expect(counts(w)).toEqual([1, 1, 1, 0]);
  const volume = [...w.hetzner.volumes.values()][0]!;
  const ip = [...w.hetzner.ips.values()][0]!;
  expect(volume.labels["aftermath-host"]).toBe(host.hostId);
  expect(ip.auto_delete).toBe(false);

  // The host boots and reports with the token its first boot was given: running, dialable.
  const token = w.controlTokenOf();
  expect((await w.beat(token)).status).toBe(200);
  const publicName = `${ip.ip.replace(/\./g, "-")}.sslip.io`;
  expect(await w.host(host.hostId)).toMatchObject({ state: "running", endpoint: `wss://${publicName}/noise?kind=cloud` });

  // Sleep: no server at Hetzner (nothing billed per hour); the volume and the address stay.
  expect((await w.api(`/cloud/hosts/${host.hostId}/sleep`, "POST")).status).toBe(202);
  await w.settle();
  expect(await w.host(host.hostId)).toMatchObject({ state: "asleep", endpoint: null });
  expect(counts(w)).toEqual([0, 1, 1, 0]);
  expect(volume.server).toBeNull();
  expect(ip.assignee_id).toBeNull();

  // Asleep time counts as disk only (40 GB × hours), not as running hours.
  for (let i = 0; i < 12; i++) {
    w.advance(5 * 60);
    await w.tick();
  }
  const usage = (await (await w.api("/cloud/usage")).json()) as { total: { hours: number; asleepHours: number; storageGbHours: number } };
  expect(usage.total).toMatchObject({ hours: 0, asleepHours: 1, storageGbHours: 40 });

  // Wake: the answer at once; a new server on the same volume and address, without the token.
  const woken = await w.api(`/cloud/hosts/${host.hostId}/wake`, "POST");
  expect(woken.status).toBe(200);
  expect(((await woken.json()) as { host: Host }).host.state).toBe("waking");
  await w.settle();
  expect(counts(w)).toEqual([1, 1, 1, 0]);
  const server = [...w.hetzner.servers.values()][0]!;
  expect(server.volumes).toEqual([volume.id]);
  expect(server.public_net.ipv4?.id).toBe(ip.id);
  expect(server.user_data).not.toContain(token);
  // The same host to clients: the same token on its volume, the same address.
  expect((await w.beat(token)).status).toBe(200);
  expect(await w.host(host.hostId)).toMatchObject({ state: "running", endpoint: `wss://${publicName}/noise?kind=cloud` });

  // A snapshot, then remove: nothing is left at Hetzner, and the token stops working.
  expect((await w.api(`/cloud/hosts/${host.hostId}/snapshot`, "POST")).status).toBe(200);
  expect(counts(w)[3]).toBe(1);
  expect((await w.api(`/cloud/hosts/${host.hostId}`, "DELETE")).status).toBe(202);
  await w.settle();
  expect(counts(w)).toEqual([0, 0, 0, 0]);
  expect((await w.api(`/cloud/hosts/${host.hostId}`)).status).toBe(404);
  expect((await w.beat(token)).status).toBe(401);
});

test("cloud3-cut-off-create-is-adopted-and-sleeps", async () => {
  const w = (world = await startWorker());
  // The client goes and the runtime cancels the work after Hetzner made the host (it booted with
  // the token from the request), before its ids reached the control plane.
  w.background.cutOff = true;
  const { host } = (await (await w.api("/cloud/hosts", "POST", { name: "Cut box" })).json()) as { host: Host };
  w.background.cutOff = false;
  const row = w.sqlite.prepare("SELECT control_hash FROM cloud_hosts WHERE id = ?").get(host.hostId) as { control_hash: string };
  expect(row.control_hash).toBeTruthy();
  expect(counts(w)).toEqual([0, 0, 0, 0]);
  // What the cancelled run would have made at Hetzner.
  await w.provider.create({ hostId: host.hostId, region: "fsn1", size: { cpus: 4, memoryMb: 8192, diskGb: 40 }, image: IMAGE, env: {}, secret: { AFTERMATH_CONTROL_TOKEN: "never-reaches-the-host-000000000000" } });
  expect(counts(w)).toEqual([1, 1, 1, 0]);
  expect(await w.host(host.hostId)).toMatchObject({ state: "waking" });

  // The cron adopts it after the grace (it finds it by label)...
  w.advance(5 * 60);
  await w.tick();
  const adopted = w.sqlite.prepare("SELECT volume_id, machine_id FROM cloud_hosts WHERE id = ?").get(host.hostId) as { volume_id: string | null; machine_id: string | null };
  expect(adopted.volume_id).toBe(String([...w.hetzner.volumes.values()][0]!.id));
  // ...so a host that runs and goes idle is put to sleep: no server billed for ever.
  w.sqlite.prepare("UPDATE cloud_hosts SET state = 'running', last_active_at = 0 WHERE id = ?").run(host.hostId);
  await w.tick();
  expect((await w.host(host.hostId)).state).toBe("asleep");
  expect(counts(w)).toEqual([0, 1, 1, 0]);
});

test("cloud3-cut-off-create-and-removal-are-undone-or-finished", async () => {
  const w = (world = await startWorker());
  // Cut off before Hetzner made anything: after the grace it says it was not created.
  w.background.cutOff = true;
  const { host } = (await (await w.api("/cloud/hosts", "POST", { name: "Never made" })).json()) as { host: Host };
  w.background.cutOff = false;
  await w.tick();
  expect((await w.host(host.hostId)).state).toBe("waking");
  w.advance(5 * 60);
  await w.tick();
  expect(await w.host(host.hostId)).toMatchObject({ state: "failed", stateDetail: "It was not created (the request was cut off). Remove it and try again." });

  // A host made in full, then a removal cut off: the cron finishes it.
  const made = (await (await w.api("/cloud/hosts", "POST", { name: "Removed later" })).json()) as { host: Host };
  await w.settle();
  expect(counts(w)).toEqual([1, 1, 1, 0]);
  w.background.cutOff = true;
  expect((await w.api(`/cloud/hosts/${made.host.hostId}`, "DELETE")).status).toBe(202);
  w.background.cutOff = false;
  expect((await w.host(made.host.hostId)).state).toBe("removing");
  await w.tick();
  expect((await w.api(`/cloud/hosts/${made.host.hostId}`)).status).toBe(404);
  expect(counts(w)).toEqual([0, 0, 0, 0]);
});

test("cloud3-worker-unit-suites", async () => {
  test.setTimeout(180_000);
  // The Worker's unit suites as the review asked: the lifecycle, the cut-off cases and the Hetzner
  // adapter against the fake API.
  const run = spawnSync(join(ROOT, "node_modules", ".bin", "vp"), ["test", "run", "infra/auth-worker/test/cloud.test.ts", "infra/auth-worker/test/hetzner.test.ts", "--reporter=verbose"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 170_000,
    // No colours: vitest colours the ` > ` between a suite and its test, which would split the names.
    env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  // eslint-disable-next-line no-control-regex
  const out = `${run.stdout}\n${run.stderr}`.replace(/\u001b\[[0-9;]*m/g, "");
  expect(run.status, out.slice(-4000)).toBe(0);
  for (const name of [
    "a run the client cuts off > a create cut off after the provider made the host",
    "a run the client cuts off > a create cut off before the provider made anything",
    "a run the client cuts off > a wake cut off after the provider made a server that never boots",
    "a run the client cuts off > a removal cut off is finished by the tick",
    "Hetzner Cloud: a host is a volume, an address and (while awake) a server",
    // Review round of 2026-12-12: interrupted creations and the heartbeat's spend of a departed member.
    "interrupted creations never leave a host that cannot report in > a create cut off after the volume but before the server is not adopted",
    "interrupted creations never leave a host that cannot report in > a removal while the creation may still be running is refused until the cron has settled it",
    "usage and spend limits > the heartbeat needs the control token; spend of an account that is not the host's counts for its owner",
  ]) {
    expect(out).toContain(name);
  }
  expect(out).not.toMatch(/\b\d+ failed\b/);
});

test("cloud3-interrupted-create-volume-only-removal-wait-and-departed-spend", async () => {
  const w = (world = await startWorker());

  // A create cut off after Hetzner made the volume but before any server: no server's first boot
  // ever got the control token, so the host could never report in. It must not be adopted.
  w.background.cutOff = true;
  const { host } = (await (await w.api("/cloud/hosts", "POST", { name: "Volume only" })).json()) as { host: Host };
  w.background.cutOff = false;
  const made = await w.hetzner.fetch("https://api.hetzner.cloud/v1/volumes", {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ name: `am-${host.hostId.toLowerCase()}`, size: 40, location: "fsn1", labels: { "aftermath-host": host.hostId }, automount: false }),
  });
  expect(made.status).toBe(201);
  expect(counts(w)).toEqual([0, 1, 0, 0]);

  // Meanwhile a removal is refused (the creation may still land a server), with words the app shows.
  const early = await w.api(`/cloud/hosts/${host.hostId}`, "DELETE");
  expect(early.status).toBe(409);
  expect(((await early.json()) as { error_description: string }).error_description).toBe("It is still being created. Remove it in a few minutes.");

  // After the grace the cron deletes the volume and says the host was not created; removal then goes through.
  w.advance(5 * 60);
  await w.tick();
  expect(await w.host(host.hostId)).toMatchObject({ state: "failed", stateDetail: "It was not created (the request was cut off). Remove it and try again." });
  expect(counts(w)).toEqual([0, 0, 0, 0]);
  expect((await w.api(`/cloud/hosts/${host.hostId}`, "DELETE")).status).toBe(202);
  await w.settle();
  expect((await w.api(`/cloud/hosts/${host.hostId}`)).status).toBe(404);

  // A host made in full reports spend of an account that is no longer one of its own: the report is
  // kept, and that spend counts for the host's owner.
  const full = (await (await w.api("/cloud/hosts", "POST", { name: "Spender" })).json()) as { host: Host };
  await w.settle();
  const token = w.controlTokenOf();
  const spent = await fetch(`${w.origin}/cloud/host/heartbeat`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ active: true, seq: 1, spend: [{ accountId: "a-departed-member", model: "claude-opus-5-5", usd: 2 }] }),
  });
  expect(spent.status).toBe(200);
  const usage = (await (await w.api("/cloud/usage")).json()) as { members: { accountId: string; usd: number }[] };
  expect(usage.members).toEqual([expect.objectContaining({ accountId: w.accountId, usd: 2 })]);
  expect(full.host.state).toBe("waking");
});
