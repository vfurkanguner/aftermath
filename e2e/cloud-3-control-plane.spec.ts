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
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { closeBoardSettings, commitField, openBoardSettings } from "./helpers/board-settings";
import { handle } from "../infra/auth-worker/src/app";
import { hetznerProvider } from "../infra/auth-worker/src/cloud/hetzner";
import { cloudTick } from "../infra/auth-worker/src/cloud/hosts";
import { SIZES } from "../infra/auth-worker/src/cloud/provider";
import type { Env } from "../infra/auth-worker/src/env";
import { randomToken, signingKeys, signJwt } from "../infra/auth-worker/src/jose";
import { DIRECTORY_SCOPE, TYP } from "../infra/auth-worker/src/oidc";
import { fakeHetzner, TOKEN } from "../infra/auth-worker/test/fake-hetzner";
import { d1, MIGRATIONS } from "../infra/auth-worker/test/harness";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeP13, newP13Tracker, setupP13 } from "./helpers/phase13";
import { disposeInstances, type Instance, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";
import { openSettings, rpcValue } from "./helpers/phase9";

const ROOT = join(import.meta.dirname, "..");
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
  for (const m of MIGRATIONS) sqlite.exec(readFileSync(new URL(`../infra/auth-worker/migrations/${m}`, import.meta.url), "utf8"));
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
  await w.provider.create({ hostId: host.hostId, region: "fsn1", size: SIZES.standard, image: IMAGE, env: {}, secret: { AFTERMATH_CONTROL_TOKEN: "never-reaches-the-host-000000000000" } });
  expect(counts(w)).toEqual([1, 1, 1, 0]);
  expect(await w.host(host.hostId)).toMatchObject({ state: "waking" });

  // The cron adopts it after the grace (it finds it by label)...
  w.advance(5 * 60);
  await w.tick();
  const adopted = w.sqlite.prepare("SELECT volume_id, machine_id FROM cloud_hosts WHERE id = ?").get(host.hostId) as { volume_id: string | null; machine_id: string | null };
  expect(adopted.volume_id).toBe(String([...w.hetzner.volumes.values()][0]!.id));
  // ...so a host that runs and goes idle is put to sleep, near the end of the hour Hetzner bills
  // anyway: no server billed for ever.
  w.sqlite.prepare("UPDATE cloud_hosts SET state = 'running', last_active_at = 0 WHERE id = ?").run(host.hostId);
  await w.tick();
  expect((await w.host(host.hostId)).state).toBe("running");
  w.advance(45 * 60);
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
    // Agent account: the managed-host Claude sign-in switch, off by default.
    "usage and spend limits > the heartbeat answer carries the Claude sign-in switch: off unless CLOUD_SUBSCRIPTION_SIGNIN is on",
    // The orphan sweep: only this deployment's servers, on a second sighting; never a volume.
    "lists only its own deployment's servers for the sweep, never another deployment's, never volumes; none without a deployment id",
    "(ids, first boots, orphans) > resources the provider still has for a removed host (a wake still running at removal) are swept by the tick",
    "(ids, first boots, orphans) > the sweep never touches a volume: another deployment's (or a lost row's) disk survives every tick",
    "(ids, first boots, orphans) > a host whose first boot never reported in is not created (no later wake could give it its control token)",
    "(ids, first boots, orphans) > host ids are c- and 16 lowercase hex digits: valid label values and server names at the provider",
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

// ---------------------------------------------------------------- the app: Machines and Environment

/*
 * The desktop app signed in to an account whose control plane (the fake Worker,
 * `helpers/fake-oidc.ts`) lists cloud hosts. What the person sees: the lifecycle badges, Wake and
 * Try again, a spend-limit notice, the usage section, one-click Create and Remove; and that a
 * sleeping host is never dialed (the list, Diagnose and the background links leave it alone) and
 * never woken by anything but Wake. Then a project's Environment: setup script, variables, a
 * secret that is never shown, Run setup.
 */

const DB_FILE = "aftermath.db";
const SLEEPER = "c-sleepinghost01";

/** A loopback port that counts every connection made to it (a cloud host's endpoint). */
const countingPort = async (): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> => {
  let connections = 0;
  const server = createTcpServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { port: (server.address() as AddressInfo).port, connections: () => connections, close: () => new Promise<void>((ok) => server.close(() => ok())) };
};

/** A cloud host this Mac connected to before (as `ConnectMachine` stores it), at `port`. */
const seedPairedCloudHost = (dataDir: string, hostId: string, name: string, port: number): void => {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      `INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, last_addresses, paired_as, paired_at, host_noise_pub, machine_kind)
       VALUES (?, ?, ?, ?, ?, ?, 'owner', ?, ?, 'cloud')`,
    ).run(
      hostId,
      name,
      Buffer.alloc(32, 9).toString("base64url"),
      "device-e2e",
      "not-a-sealed-key",
      JSON.stringify([{ address: "127.0.0.1", port, kind: "direct" }]),
      new Date().toISOString(),
      Buffer.alloc(32, 7).toString("base64url"),
    );
  } finally {
    db.close();
  }
};

let instances: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
let hostPort: Awaited<ReturnType<typeof countingPort>> | undefined;
const p13 = newP13Tracker();
test.afterEach(async () => {
  await disposeInstances(instances);
  instances = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  await hostPort?.close().catch(() => undefined);
  await disposeP13(p13);
  browser = undefined;
  issuer = undefined;
  hostPort = undefined;
});

test("cloud3-app-badges-wake-no-background-wake-create-remove", async () => {
  test.setTimeout(240_000);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  hostPort = await countingPort();
  const a = await launchInstance("A", { env: accountEnv(issuer) });
  instances.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  // This Mac is the only machine so far: a thread's row says nothing about where it runs.
  const rowOf = (id: string) => a.page.locator(`[data-testid="thread-row"][data-thread-id="${id}"]`);
  const thread = await rpcValue<{ id: string }>(a.page, "CreateThread", { agent: "claude", model: "default", permissionMode: "auto", title: "Runs here" });
  await expect(rowOf(thread.id)).toBeVisible({ timeout: UI_MS });
  await expect(rowOf(thread.id).getByTestId("thread-place")).toHaveCount(0);
  seedPairedCloudHost(a.dataDir, SLEEPER, "Team box", hostPort.port);
  issuer.setCloudHost("owner", {
    hostId: SLEEPER,
    name: "Team box",
    state: "asleep",
    stateDetail: null,
    limitsReached: [{ accountId: null, period: "daily", limitUsd: 10, spentUsd: 10.5, resetsAt: Date.UTC(2027, 0, 1, 12) / 1000 }],
  });

  const panel = await openSettings(a.page, "machines");
  const section = panel.getByTestId("settings-machines");
  const row = section.locator(`[data-testid="machine-row"][data-machine-id="${SLEEPER}"]`);

  // Asleep, from the control plane: the badge, the hint (about a minute), Wake and never Open.
  await expect(row).toHaveAttribute("data-cloud-state", "asleep", { timeout: 30_000 });
  await expect(row).toHaveAttribute("data-state", "asleep");
  await expect(row.getByTestId("machine-state")).toHaveText("Runs paused");
  await expect(row.getByTestId("machine-subtitle")).toHaveText("Cloud host · Opens in a few minutes");
  await expect(row.getByTestId("machine-wake")).toHaveText("Wake");
  await expect(row.getByTestId("machine-open")).toHaveCount(0);
  // Two places now: the thread's row says it runs on this Mac.
  await expect(rowOf(thread.id).getByTestId("thread-place")).toHaveAttribute("title", "This Mac");
  // The model spend limit reached: said once, across the top, with where to change it.
  await expect(section.getByTestId("cloud-limit-banner")).toContainText("Model spend limit reached: $10.50 of $10", { timeout: UI_MS });
  await expect(section.getByTestId("cloud-limit-banner")).toContainText("New runs on your cloud hosts wait until January 1.");
  // What models cost this month, and a limit for it.
  const spend = section.getByTestId("cloud-spend");
  await expect(spend).toContainText("Model spend this month: $2.50");
  await spend.getByTestId("cloud-limit-change").click();
  const limits = a.page.getByTestId("cloud-limit-dialog");
  const monthly = limits.locator('[data-testid="cloud-limit-input"][data-period="monthly"]');
  await monthly.fill("ten");
  await expect(limits.getByTestId("cloud-limit-save")).toBeDisabled();
  await monthly.fill("50");
  await a.page.screenshot({ path: test.info().outputPath("cloud-limit.png") });
  await limits.getByTestId("cloud-limit-save").click();
  await expect(spend).toContainText("Model spend this month: $2.50 of $50", { timeout: UI_MS });

  // Diagnose does not dial a sleeping host: it says so and how to wake it.
  await row.getByTestId("machine-more").click();
  await a.page.getByTestId("machine-diagnose").click();
  const diagnosis = a.page.getByTestId("machine-diagnosis");
  await expect(diagnosis).toBeVisible({ timeout: UI_MS });
  const network = diagnosis.locator('[data-testid="diagnosis-stage"][data-stage="network"]');
  await expect(network).toHaveAttribute("data-status", "failed", { timeout: 20_000 });
  await expect(network).toContainText("It is asleep to save cost; it was not dialed.");
  await expect(network.getByTestId("diagnosis-fix")).toHaveText("Press Wake to start it.");
  await diagnosis.getByTestId("diagnosis-close").click();

  // No background wake: the list keeps reading the control plane (never the host), and nothing
  // but a person's Wake asks to wake it; nothing connects to the host either.
  const reads = () => issuer!.requests().filter((p) => p === "/cloud/hosts").length;
  const before = reads();
  await expect.poll(reads, { timeout: 45_000 }).toBeGreaterThan(before + 1);
  expect(issuer.cloudWakes()).toEqual([]);
  expect(hostPort.connections()).toBe(0);
  await expect(row).toHaveAttribute("data-cloud-state", "asleep");

  // Wake: the control plane is asked once; the badge says it takes about a minute.
  await row.getByTestId("machine-wake").click();
  await expect.poll(() => issuer!.cloudWakes(), { timeout: UI_MS }).toEqual([SLEEPER]);
  await expect(row).toHaveAttribute("data-cloud-state", "waking", { timeout: UI_MS });
  await expect(row.getByTestId("machine-state")).toHaveText(/^(Waking|Starting)$/);
  await expect(row.getByTestId("machine-wake")).toHaveCount(0);

  // It did not wake: the reason, and Try again.
  issuer.setCloudHost("owner", { hostId: SLEEPER, name: "Team box", state: "wake_failed", stateDetail: "start refused by the provider.", limitsReached: [] });
  await expect(row).toHaveAttribute("data-cloud-state", "wake_failed", { timeout: 40_000 });
  await expect(row.getByTestId("machine-state")).toHaveText("Didn’t wake");
  await expect(row.getByTestId("machine-strip")).toContainText("start refused by the provider.");
  await expect(row.getByTestId("machine-wake")).toHaveText("Try again");
  await expect(section.getByTestId("cloud-limit-banner")).toHaveCount(0);
  expect(hostPort.connections()).toBe(0);

  // Add a device → Server or cloud → Aftermath Cloud's window. Nothing is sold on this account
  // server, so one press creates the host; the window follows it, and closes over it.
  await section.getByTestId("machines-add").click();
  const dialog = a.page.getByTestId("add-device-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("add-device-server").click();
  await dialog.getByTestId("add-device-use-cloud").click();
  const cloud = a.page.getByTestId("cloud-window");
  await expect(cloud.getByTestId("cloud-buy")).toHaveText("Create cloud host", { timeout: UI_MS });
  await cloud.getByTestId("cloud-buy").click();
  await expect(cloud).toHaveAttribute("data-step", "start", { timeout: UI_MS });
  await cloud.getByTestId("cloud-keep-working").click();
  await expect(cloud).toHaveCount(0, { timeout: UI_MS });
  const made = issuer.cloudHosts().find((h) => h.name === "Aftermath Cloud");
  expect(made?.state).toBe("waking");
  const newRow = section.locator(`[data-testid="machine-row"][data-machine-id="${made!.hostId}"]`);
  await expect(newRow).toHaveAttribute("data-cloud-state", "waking", { timeout: UI_MS });
  await expect(newRow.getByTestId("machine-name")).toHaveText("Aftermath Cloud");
  await expect(newRow.getByTestId("machine-state")).toHaveText("Starting");

  // Sleep is offered once it runs, asks first, and puts it to sleep; Wake is offered again.
  await newRow.getByTestId("machine-more").click();
  await expect(a.page.getByTestId("machine-remove-cloud")).toBeVisible();
  await expect(a.page.getByTestId("machine-sleep-cloud")).toHaveCount(0);
  await a.page.keyboard.press("Escape");
  issuer.setCloudHost("owner", { ...made!, state: "running" });
  await expect(newRow).toHaveAttribute("data-cloud-state", "running", { timeout: 40_000 });
  await newRow.getByTestId("machine-more").click();
  await a.page.getByTestId("machine-sleep-cloud").click();
  const sleep = a.page.getByTestId("machine-leave-dialog");
  await expect(sleep).toContainText("Put Aftermath Cloud to sleep?", { timeout: UI_MS });
  await a.page.screenshot({ path: test.info().outputPath("cloud-sleep.png") });
  await sleep.getByTestId("machine-leave-confirm").click();
  await expect(sleep).toHaveCount(0, { timeout: UI_MS });
  await expect(newRow).toHaveAttribute("data-cloud-state", "asleep", { timeout: UI_MS });
  await expect(newRow.getByTestId("machine-wake")).toHaveText("Wake");

  // Remove asks first (what is lost), then it leaves the list and the control plane.
  await newRow.getByTestId("machine-more").click();
  await a.page.getByTestId("machine-remove-cloud").click();
  const leave = a.page.getByTestId("machine-leave-dialog");
  await expect(leave).toContainText("Remove this cloud host?", { timeout: UI_MS });
  await expect(leave).toContainText("Work that isn't pushed yet is lost.");
  await leave.getByTestId("machine-leave-confirm").click();
  await expect(newRow).toHaveCount(0, { timeout: 30_000 });
  expect(issuer.cloudHosts().map((h) => h.hostId)).toEqual([SLEEPER]);
});

test("cloud3-app-package-buy-hours-change-cancel", async () => {
  test.setTimeout(240_000);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", { env: accountEnv(issuer) });
  instances.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  issuer.sellCloud();
  // The payment page would open in the person's own browser: only its address is kept.
  await a.app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as { openedUrls?: string[] }).openedUrls = opened;
    shell.openExternal = async (url: string) => void opened.push(url);
  });
  const opened = () => a.app.evaluate(() => (globalThis as { openedUrls?: string[] }).openedUrls ?? []);
  const shot = (name: string) => a.page.screenshot({ path: test.info().outputPath(`${name}.png`) });
  const look = () => a.page.evaluate(() => window.dispatchEvent(new Event("focus")));

  const panel = await openSettings(a.page, "machines");
  const section = panel.getByTestId("settings-machines");
  await expect(section.getByTestId("cloud-from")).toHaveText("From $20 a month", { timeout: UI_MS });
  await shot("machines-alone");

  // One window: the package, with its hours added by themselves unless switched off.
  await section.getByTestId("cloud-add").click();
  const cloud = a.page.getByTestId("cloud-window");
  await expect(cloud.getByTestId("cloud-package-standard")).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
  await expect(cloud.getByTestId("cloud-package-standard")).toContainText("4 agents at once");
  await expect(cloud.getByTestId("cloud-package-standard")).toContainText("150 hours a month");
  await expect(cloud.getByTestId("cloud-buy-auto")).toHaveAttribute("aria-checked", "true");
  await expect(cloud).toContainText("50 hours for $5. Never more than $55 a month in all");
  await expect(cloud.getByTestId("cloud-buy")).toHaveText("Start for $20 a month");
  await shot("window-standard");
  await cloud.getByTestId("cloud-package-large").click();
  await expect(cloud).toContainText("50 hours for $10. Never more than $105 a month in all");
  await expect(cloud.getByTestId("cloud-buy")).toHaveText("Start for $35 a month");
  await shot("window-large");
  await cloud.getByTestId("cloud-package-standard").click();
  await cloud.getByTestId("cloud-buy").click();

  // Paid in the browser; the window waits, and goes on by itself.
  await expect(cloud).toHaveAttribute("data-step", "pay", { timeout: UI_MS });
  await expect.poll(opened, { timeout: UI_MS }).toEqual(["https://checkout.stripe.test/pay/1"]);
  expect(issuer.cloudBillingCalls()).toEqual([{ path: "buy", body: { size: "standard", autoAdd: true, name: "Aftermath Cloud" } }]);
  await expect(cloud.getByTestId("cloud-pay-total")).toHaveText("$20");
  await shot("window-pay");
  const host = issuer.payCloud();
  await expect(cloud).toHaveAttribute("data-step", "start", { timeout: 20_000 });
  await expect(cloud).toContainText("Paid, $20");
  await shot("window-start");
  await cloud.getByTestId("cloud-keep-working").click();
  const row = section.locator(`[data-testid="machine-row"][data-machine-id="${host.hostId}"]`);
  await expect(row.getByTestId("machine-state")).toHaveText("Starting", { timeout: 40_000 });

  // The package: what is left, and adding to it.
  issuer.setCloudPackage(host.hostId, { hoursLeft: 112 });
  await look();
  const own = section.locator('[data-testid="cloud-package"]:not([data-team])');
  await expect(own.getByTestId("cloud-hours-left")).toHaveText("112 hours left", { timeout: UI_MS });
  await expect(own.getByTestId("cloud-package-line")).toHaveText("Standard package, $20 a month. Renews January 14.");
  await shot("package");
  await own.getByTestId("cloud-add-hours").click();
  const add = a.page.getByTestId("cloud-add-hours-dialog");
  await expect(add).toContainText("Card ending in 4242", { timeout: UI_MS });
  await shot("add-hours");
  await add.locator('[data-testid="cloud-hours-choice"][data-hours="100"]').click();
  await expect(add.getByTestId("cloud-add-hours-confirm")).toHaveText("Add 100 hours for $10");
  await add.getByTestId("cloud-add-hours-confirm").click();
  await expect(own.getByTestId("cloud-hours-left")).toHaveText("212 hours left", { timeout: UI_MS });

  // Refused by the bank: said where it was asked, then on the package, with another card.
  issuer.nextCloudCharge("declined");
  await own.getByTestId("cloud-add-hours").click();
  await add.getByTestId("cloud-add-hours-confirm").click();
  await expect(add.getByTestId("cloud-dialog-error")).toHaveText("Your card was declined.", { timeout: UI_MS });
  await a.page.keyboard.press("Escape");
  await expect(own.getByTestId("cloud-declined")).toContainText("We could not add 50 hours for $5.", { timeout: UI_MS });
  await shot("declined");
  await own.getByTestId("cloud-update-card").click();
  await expect.poll(opened, { timeout: UI_MS }).toContain("https://checkout.stripe.test/card");
  issuer.setCloudPackage(host.hostId, { cardRefused: false, hoursLeft: 112 });
  await look();
  await expect(own.getByTestId("cloud-declined")).toHaveCount(0, { timeout: UI_MS });

  // The bank asks for a confirmation: finished in the browser, and it says so until then.
  issuer.nextCloudCharge("action");
  await own.getByTestId("cloud-add-hours").click();
  await add.getByTestId("cloud-add-hours-confirm").click();
  await expect(own.getByTestId("cloud-paying")).toContainText("Finish paying $5 in your browser.", { timeout: UI_MS });
  await expect.poll(opened, { timeout: UI_MS }).toContain("https://checkout.stripe.test/bank");
  issuer.setCloudPackage(host.hostId, { paying: null, hoursLeft: 162 });
  await expect(own.getByTestId("cloud-hours-left")).toHaveText("162 hours left", { timeout: 20_000 });

  // A larger package: the hours stay, the difference is paid now.
  await own.getByTestId("cloud-change-package").click();
  const change = a.page.getByTestId("cloud-change-dialog");
  await expect(change).toContainText("Your 162 hours stay.", { timeout: UI_MS });
  await expect(change.getByTestId("cloud-change-price")).toContainText("$15");
  await expect(change.getByTestId("cloud-change-price")).toContainText("Then $35 a month from January 14");
  await shot("change-package");
  await change.getByTestId("cloud-change-confirm").click();
  await expect(own).toHaveAttribute("data-size", "large", { timeout: UI_MS });

  // Hours added by themselves: off at once.
  await own.getByTestId("cloud-auto-add").click();
  await expect(own).toContainText("Off. Your agents pause until you add hours.", { timeout: UI_MS });

  // Cancelled, then kept after all.
  await own.getByTestId("cloud-change-package").click();
  await change.getByTestId("cloud-cancel-package").click();
  const cancel = a.page.getByTestId("cloud-cancel-dialog");
  await expect(cancel).toContainText("You can use it until January 14.", { timeout: UI_MS });
  await expect(cancel).toContainText("February 13");
  await shot("cancel");
  await cancel.getByTestId("cloud-cancel-confirm").click();
  await expect(own.getByTestId("cloud-package-line")).toContainText("Ends January 14.", { timeout: UI_MS });
  await own.getByTestId("cloud-change-package").click();
  await change.getByTestId("cloud-cancel-package").click();
  await expect(own.getByTestId("cloud-package-line")).toContainText("Renews January 14.", { timeout: UI_MS });

  // No hours left: the host sleeps, nothing offers to wake it, and adding hours is the way on.
  issuer.setCloudPackage(host.hostId, { hoursLeft: 0 });
  issuer.setCloudHost("owner", { ...host, state: "asleep", held: "hours" });
  await look();
  await expect(row.getByTestId("machine-state")).toHaveText("No hours left", { timeout: 40_000 });
  await expect(row.getByTestId("machine-wake")).toHaveCount(0);
  await expect(own.getByTestId("cloud-empty")).toContainText("Your cloud host is asleep.");
  await shot("no-hours");
  await row.getByTestId("machine-add-hours").click();
  await add.getByTestId("cloud-add-hours-confirm").click();
  await expect(row.getByTestId("machine-state")).toHaveText("Asleep", { timeout: 40_000 });

  // The package ended: picking one again is for the same host.
  issuer.setCloudPackage(host.hostId, { active: false, hoursLeft: 0 });
  issuer.setCloudHost("owner", { ...host, state: "asleep", held: "package" });
  await look();
  await row.getByTestId("machine-buy").click({ timeout: 40_000 });
  await cloud.getByTestId("cloud-buy").click({ timeout: UI_MS });
  await expect(cloud).toHaveAttribute("data-step", "pay", { timeout: UI_MS });
  expect(issuer.cloudBillingCalls().at(-1)).toEqual({ path: "buy", body: { size: "standard", autoAdd: true, hostId: host.hostId } });
  await a.page.keyboard.press("Escape");

  // A team's package someone else pays for: shown, with who to ask.
  issuer.setCloudHost("owner", { hostId: "c-e2e0team001", name: "Lab box", state: "asleep", stateDetail: null, limitsReached: [], owner: { kind: "team", id: "team-lab" } });
  issuer.setCloudPackage("c-e2e0team001", { teamId: "team-lab", hoursLeft: 90 });
  const team = section.locator('[data-testid="cloud-package"][data-team="team-lab"]');
  await expect(team).toContainText("Lab on Aftermath Cloud", { timeout: 40_000 });
  await expect(team).toContainText("Ask an owner of your organization to add them.");
  await expect(team.getByTestId("cloud-add-hours")).toHaveCount(0);
  await shot("team");
});

test("cloud3-app-project-environment", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(p13);
  // Board settings › Advanced › Environment (the board's `…` menu is gone, 2026-12-19).
  await openBoardSettings(e.page, "advanced", { more: "environment-more" });
  const env = e.page.getByTestId("board-environment");
  await expect(env).toBeVisible({ timeout: UI_MS });
  await expect(env.getByTestId("environment-setup-script")).toBeVisible({ timeout: UI_MS });
  await expect(env.getByTestId("environment-secrets-empty")).toBeVisible();
  await expect(env.getByTestId("environment-last-setup-none")).toBeVisible();

  // The API key is a secret, never a plain variable: refused here with the reason, nothing saved.
  await env.getByTestId("environment-vars-add").click();
  const vars = env.getByTestId("environment-vars-row");
  await vars.nth(0).getByTestId("environment-vars-name").fill("ANTHROPIC_API_KEY");
  await vars.nth(0).getByTestId("environment-vars-value").fill("sk-not-here");
  await expect(vars.nth(0).getByTestId("environment-vars-hint")).toHaveText("An API key is a secret: add it under Secrets.");

  // A variable and a setup script, each saved as the focus leaves it.
  await vars.nth(0).getByTestId("environment-vars-name").fill("LOG_LEVEL");
  await vars.nth(0).getByTestId("environment-vars-value").fill("debug");
  await env.getByTestId("environment-setup-script").fill('echo "env-ok $LOG_LEVEL"\necho "key=$ANTHROPIC_API_KEY"');
  await commitField(env.getByTestId("environment-setup-script"));
  await expect(env.getByTestId("environment-run-setup")).toBeEnabled({ timeout: UI_MS });

  // The BYOK key as a secret: set once, then only its name is shown, never its value.
  await env.getByTestId("environment-secret-new-name").fill("ANTHROPIC_API_KEY");
  await expect(env).toContainText("Your own Anthropic API key (billed to you).");
  await env.getByTestId("environment-secret-new-value").fill("sk-e2e-secret-value-0001");
  await env.getByTestId("environment-secret-new-set").click();
  const secret = env.getByTestId("environment-secret");
  await expect(secret).toHaveCount(1, { timeout: UI_MS });
  await expect(secret.getByTestId("environment-secret-name")).toHaveText("ANTHROPIC_API_KEY");
  await expect(env).toContainText("Sealed on this Mac.");
  await expect(env).not.toContainText("sk-e2e-secret-value-0001");

  // Run setup: it ran with the variable and the secret, whose value is masked in the output.
  await env.getByTestId("environment-run-setup").click();
  await expect(env.getByTestId("environment-last-setup-status")).toHaveText("Succeeded", { timeout: 60_000 });
  const output = env.getByTestId("environment-last-setup-output");
  await expect(output).toContainText("env-ok debug");
  await expect(output).toContainText("key=••••••");
  await expect(output).not.toContainText("sk-e2e-secret-value-0001");

  // Reopened: the same, the secret still only a name.
  await closeBoardSettings(e.page);
  await expect(env).toHaveCount(0, { timeout: UI_MS });
  await openBoardSettings(e.page, "advanced", { more: "environment-more" });
  await expect(env.getByTestId("environment-setup-script")).toHaveValue('echo "env-ok $LOG_LEVEL"\necho "key=$ANTHROPIC_API_KEY"', { timeout: UI_MS });
  await expect(env.getByTestId("environment-vars-row").nth(0).getByTestId("environment-vars-value")).toHaveValue("debug");
  await expect(env.getByTestId("environment-secret-name")).toHaveText("ANTHROPIC_API_KEY");
  await expect(env).not.toContainText("sk-e2e-secret-value-0001");
});
