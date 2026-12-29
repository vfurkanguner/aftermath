import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotFound } from "@aftermath/contracts";
import { Effect, Layer, ManagedRuntime, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { cloudHostOf, type CloudHostRow } from "../auth/account-client.js";
import { makeSealer } from "../auth/sealed.js";
import { dbLayer } from "../db/client.js";
import { CLOUD_EVERY_MS, CLOUD_WAKING_EVERY_MS, makeCloudGate } from "./cloud-gate.js";
import { makeMachinesService } from "./machines-service.js";

/*
 * Cloud 3: a sleeping cloud host is never dialed. A loopback TCP server stands in for the host's
 * endpoint and counts every connection; the control plane is a fake whose states the test sets.
 * Listing, connecting and the staged check leave a sleeping host untouched; only `wake` (a person
 * opening it) asks the control plane, and connecting works once it reports the host running.
 */

const HOST_ID = "c-cloudhost0001";
const NOISE_PUB = Buffer.alloc(32, 7).toString("base64url");

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** A port that counts the connections it gets (and drops them). */
const countingPort = async () => {
  let connections = 0;
  const server: Server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  closers.push(() => new Promise<void>((ok) => server.close(() => ok())));
  return { port: (server.address() as { port: number }).port, connections: () => connections };
};

const row = (state: CloudHostRow["state"], detail: string | null = null): CloudHostRow => ({ hostId: HOST_ID, name: "Team box", state, detail, limitsReached: [] });

const setup = async () => {
  const host = await countingPort();
  const control = { state: row("asleep"), reads: 0, wakes: 0 };
  let clock = 0;
  const gate = makeCloudGate({
    read: async () => {
      control.reads += 1;
      return [control.state];
    },
    now: () => clock,
  });
  const dir = mkdtempSync(join(tmpdir(), "cloud-sleep-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = ManagedRuntime.make(dbLayer(dir) as Layer.Layer<SqlClient.SqlClient>);
  closers.push(() => runtime.dispose());
  const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
  const entry = { hostId: HOST_ID, name: "Team box", noisePub: NOISE_PUB, routes: [`wss://127.0.0.1:${host.port}/noise?kind=cloud`] };
  const service = makeMachinesService({
    sql,
    links: { existing: () => undefined, link: (id) => Effect.fail(new NotFound({ what: "paired-host", id })), watch: () => Stream.empty, forget: () => Effect.void },
    sealer: makeSealer(randomBytes(32)),
    dataDir: dir,
    self: Effect.succeed({ hostId: null, name: "Studio" }),
    workspace: () => Stream.empty,
    localNetwork: Stream.empty,
    forget: () => Effect.void,
    auth: { machineHostToken: () => Effect.succeed("an-account-token"), directoryMachines: Effect.succeed([entry]), removeDirectoryMachine: () => Effect.succeed(undefined) },
    cloud: {
      gate,
      wake: () =>
        Effect.sync(() => {
          control.wakes += 1;
          control.state = row("waking");
          return control.state;
        }),
    },
  });
  const machine = async () => (await Effect.runPromise(service.snapshot)).find((m) => m.id === HOST_ID)!;
  return { host, control, gate, service, sql, machine, advance: (ms: number) => (clock += ms) };
};

describe("Cloud 3: a sleeping cloud host is never dialed", () => {
  test("the list shows it asleep from the control plane, without a connection", async () => {
    const t = await setup();
    expect(await t.machine()).toMatchObject({ kind: "cloud", state: "asleep", connected: false, cloud: { state: "asleep", detail: null, limitsReached: [] } });
    expect(t.host.connections()).toBe(0);
  });

  test("Connect and Diagnose do not dial it; Diagnose says it is asleep and how to wake it", async () => {
    const t = await setup();
    const refused = await Effect.runPromise(Effect.flip(t.service.connect(HOST_ID)));
    expect(refused).toMatchObject({ reason: "asleep" });
    const check = await Effect.runPromise(t.service.diagnose(HOST_ID));
    expect(check.stages.find((s) => s.stage === "network")).toMatchObject({ status: "failed", text: "It is asleep to save cost; it was not dialed.", fix: "Press Wake to start it." });
    expect(t.host.connections()).toBe(0);
  });

  test("a failed wake shows its reason; Wake retries through the control plane only", async () => {
    const t = await setup();
    t.control.state = row("wake_failed", "start refused by the provider.");
    t.advance(CLOUD_EVERY_MS);
    expect((await t.machine()).cloud).toMatchObject({ state: "wake_failed", detail: "start refused by the provider." });
    const check = await Effect.runPromise(t.service.diagnose(HOST_ID));
    expect(check.stages.find((s) => s.stage === "network")).toMatchObject({ text: "It did not wake: start refused by the provider.", fix: "Press Try again to wake it." });

    await Effect.runPromise(t.service.wake(HOST_ID));
    expect(t.control.wakes).toBe(1);
    expect((await t.machine()).cloud?.state).toBe("waking");
    // Waking is not awake: still not dialed.
    expect(await Effect.runPromise(Effect.flip(t.service.connect(HOST_ID)))).toMatchObject({ reason: "asleep" });
    expect(t.host.connections()).toBe(0);
  });

  test("once the control plane reports it running, Connect dials it", async () => {
    const t = await setup();
    t.control.state = row("running");
    await Effect.runPromise(Effect.exit(t.service.connect(HOST_ID)));
    expect(t.host.connections()).toBeGreaterThan(0);
  });

  test("resting (woken without a try to reach it): only a paired cloud host that is not running", async () => {
    const t = await setup();
    const resting = (id: string) => Effect.runPromise(t.service.resting(id));
    // Not paired: a try to reach it says so at once, and it must not be woken for nothing.
    expect(await resting(HOST_ID)).toBe(false);
    for (const id of [HOST_ID, "some-mac-host"]) await Effect.runPromise(t.sql`INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, paired_as, paired_at) VALUES (${id}, 'Host', 'pub', 'd', 'k', 'owner', '2026-12-01T00:00:00.000Z')`);
    expect(await resting(HOST_ID)).toBe(true);
    expect(await resting("some-mac-host")).toBe(false);
    t.control.state = row("running");
    t.advance(CLOUD_EVERY_MS);
    expect(await resting(HOST_ID)).toBe(false);
  });

  test("the dial gate: no for a cloud host not running, yes for others; reads the control plane at most every 15 s", async () => {
    const t = await setup();
    expect(await t.gate.mayDial(HOST_ID)).toBe(false);
    expect(await t.gate.mayDial("some-mac-host")).toBe(true);
    const reads = t.control.reads;
    t.control.state = row("running");
    expect(await t.gate.mayDial(HOST_ID)).toBe(false);
    expect(t.control.reads).toBe(reads);
    t.advance(CLOUD_EVERY_MS);
    expect(await t.gate.mayDial(HOST_ID)).toBe(true);
  });

  test("while a host starts the control plane is read every 2 s, so it is dialed as soon as it is up; not for good", async () => {
    const t = await setup();
    await Effect.runPromise(t.service.wake(HOST_ID));
    expect(t.gate.waking(HOST_ID)).toBe(true);
    expect(t.gate.waking("some-mac-host")).toBe(false);
    t.advance(CLOUD_WAKING_EVERY_MS);
    expect(await t.gate.mayDial(HOST_ID)).toBe(false);
    t.control.state = row("running");
    t.advance(CLOUD_WAKING_EVERY_MS);
    expect(await t.gate.mayDial(HOST_ID)).toBe(true);
    expect(t.gate.waking(HOST_ID)).toBe(false);
    // Up: back to the slow pace.
    const reads = t.control.reads;
    t.advance(CLOUD_WAKING_EVERY_MS);
    await t.gate.mayDial(HOST_ID);
    expect(t.control.reads).toBe(reads);
    // One that never comes up is not asked about like that for ever.
    await Effect.runPromise(t.service.wake(HOST_ID));
    t.advance(10 * 60_000);
    expect(t.gate.waking(HOST_ID)).toBe(false);
  });

  test("a read begun before a wake does not undo it", async () => {
    let answer: (rows: CloudHostRow[]) => void = () => undefined;
    const gate = makeCloudGate({ read: () => new Promise((ok) => (answer = ok)), now: () => 0 });
    const reading = gate.hosts();
    gate.update(row("waking"));
    answer([row("asleep")]);
    await reading;
    expect(gate.known().get(HOST_ID)?.state).toBe("waking");
    expect(gate.waking(HOST_ID)).toBe(true);
  });

  test("an unreadable control plane keeps the last view (a sleeping host stays held back)", async () => {
    let fail = false;
    let clock = 0;
    const gate = makeCloudGate({ read: async () => (fail ? undefined : [row("asleep")]), now: () => clock });
    expect(await gate.mayDial(HOST_ID)).toBe(false);
    fail = true;
    clock += CLOUD_EVERY_MS;
    expect(await gate.mayDial(HOST_ID)).toBe(false);
  });

  test("the control plane's host rows are read strictly", () => {
    expect(cloudHostOf({ hostId: HOST_ID, name: "Team box", state: "asleep", stateDetail: null, limitsReached: [{ accountId: null, period: "daily", limitUsd: 5, spentUsd: 6, resetsAt: 1 }] })).toEqual({
      hostId: HOST_ID,
      name: "Team box",
      state: "asleep",
      detail: null,
      limitsReached: [{ accountId: null, period: "daily", limitUsd: 5, spentUsd: 6, resetsAt: 1 }],
      teamId: null,
    });
    // Cloud 4d: a team's host names its team (its policy is read when the host refuses this Mac).
    expect(cloudHostOf({ hostId: HOST_ID, state: "running", owner: { kind: "team", id: "t-lab00000" } })?.teamId).toBe("t-lab00000");
    expect(cloudHostOf({ hostId: HOST_ID, state: "hibernating" })).toBeUndefined();
    expect(cloudHostOf({ hostId: HOST_ID, state: "running", limitsReached: [{ period: "hourly" }] })?.limitsReached).toEqual([]);
  });
});

describe("Cloud 3: one click makes a cloud host; removing it asks the control plane", () => {
  const make = async () => {
    const control = new Map<string, CloudHostRow>();
    const asked: string[] = [];
    let refuse: { status: number; message: string } | undefined;
    const gate = makeCloudGate({ read: async () => [...control.values()] });
    const dir = mkdtempSync(join(tmpdir(), "cloud-create-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const runtime = ManagedRuntime.make(dbLayer(dir) as Layer.Layer<SqlClient.SqlClient>);
    closers.push(() => runtime.dispose());
    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    const service = makeMachinesService({
      sql,
      links: { existing: () => undefined, link: (id) => Effect.fail(new NotFound({ what: "paired-host", id })), watch: () => Stream.empty, forget: () => Effect.void },
      sealer: makeSealer(randomBytes(32)),
      dataDir: dir,
      self: Effect.succeed({ hostId: null, name: "Studio" }),
      workspace: () => Stream.empty,
      localNetwork: Stream.empty,
      forget: () => Effect.void,
      auth: { machineHostToken: () => Effect.succeed(undefined), directoryMachines: Effect.succeed([]), removeDirectoryMachine: () => Effect.succeed(undefined) },
      cloud: {
        gate,
        wake: () => Effect.succeed("no-hours" as const),
        billing: (teamId) =>
          Effect.succeed({
            on: true, canPay: true, teamName: teamId === undefined ? null : "Lab", hosts: 1, hostsMax: 3, autoAdd: true, packages: [],
            offers: { standard: { monthCents: 2000, hours: 150, agents: 4, addHours: 50, addCents: 500, maxCents: 5500 } },
          }),
        billingRequest: (method, path, body) =>
          Effect.sync(() => {
            asked.push(`${method} ${path} ${JSON.stringify(body)}`);
            if (refuse !== undefined) return { ok: false as const, ...refuse };
            if (path === "buy") return { ok: true as const, body: { url: "https://pay.example.test/1", purchase: "p-1" } };
            if (path === "card") return { ok: true as const, body: { url: "javascript:alert(1)" } };
            return { ok: true as const, body: path === "hours" ? { outcome: "action", package: { paying: { url: "https://pay.example.test/2" } } } : { package: {} } };
          }),
        create: (name, size) =>
          Effect.sync(() => {
            asked.push(`create ${name}${size === undefined ? "" : ` (${size})`}`);
            if (refuse !== undefined) return { ok: false as const, ...refuse };
            const host: CloudHostRow = { hostId: "c-new0000001", name, state: "waking", detail: null, limitsReached: [] };
            control.set(host.hostId, host);
            return { ok: true as const, host };
          }),
        sleep: (hostId) =>
          Effect.sync(() => {
            asked.push(`sleep ${hostId}`);
            return refuse === undefined ? { ok: true as const } : { ok: false as const, ...refuse };
          }),
        remove: (hostId) =>
          Effect.sync(() => {
            asked.push(`remove ${hostId}`);
            control.delete(hostId);
            return { ok: true as const };
          }),
      },
    });
    return { service, asked, setRefuse: (r: typeof refuse) => (refuse = r) };
  };

  test("Create makes it and the list shows it at once, waking, before it joined the directory", async () => {
    const t = await make();
    expect(await Effect.runPromise(t.service.createCloud("  Team box "))).toEqual({ machineId: "c-new0000001" });
    expect(t.asked).toEqual(["create Team box"]);
    const list = await Effect.runPromise(t.service.snapshot);
    expect(list.find((m) => m.id === "c-new0000001")).toMatchObject({ kind: "cloud", name: "Team box", state: "asleep", connected: false, cloud: { state: "waking" } });
  });

  test("a refusal comes back in the control plane's words; an empty name is not sent", async () => {
    const t = await make();
    expect(await Effect.runPromise(Effect.flip(t.service.createCloud(" ")))).toMatchObject({ reason: "refused" });
    t.setRefuse({ status: 409, message: "At most 3 cloud hosts." });
    expect(await Effect.runPromise(Effect.flip(t.service.createCloud("x")))).toMatchObject({ reason: "refused", message: "At most 3 cloud hosts." });
    t.setRefuse({ status: 503, message: "Cloud hosts are not set up on this server." });
    expect(await Effect.runPromise(Effect.flip(t.service.createCloud("x")))).toMatchObject({ reason: "not-set-up" });
    expect(t.asked).toEqual(["create x", "create x"]);
  });

  test("the size goes along; packages are read, bought and changed; a wake without hours says so", async () => {
    const t = await make();
    const { machineId } = await Effect.runPromise(t.service.createCloud("Big box", "large"));
    expect(t.asked.splice(0)).toEqual(["create Big box (large)"]);
    expect(await Effect.runPromise(t.service.cloudBilling("team-1"))).toMatchObject({ on: true, teamName: "Lab", offers: { standard: { agents: 4 } } });
    expect(await Effect.runPromise(t.service.buyCloudPackage({ size: "large", autoAdd: true, name: "Box" }))).toEqual({ url: "https://pay.example.test/1", purchase: "p-1" });
    expect(await Effect.runPromise(t.service.changeCloudPackage("sub_1", { kind: "hours", hours: 50 }))).toEqual({ outcome: "action", url: "https://pay.example.test/2" });
    expect(await Effect.runPromise(t.service.changeCloudPackage("sub_1", { kind: "size", size: "large" }))).toEqual({ outcome: "paid", url: null });
    expect(await Effect.runPromise(t.service.changeCloudPackage("sub_1", { kind: "auto", on: false }))).toEqual({ outcome: "paid", url: null });
    // Only a web address is ever opened.
    expect(await Effect.runPromise(t.service.changeCloudPackage("sub_1", { kind: "card" }))).toEqual({ outcome: "action", url: null });
    expect(t.asked.splice(0)).toEqual([
      'POST buy {"size":"large","autoAdd":true,"name":"Box"}',
      'POST hours {"packageId":"sub_1","hours":50}',
      'POST change {"packageId":"sub_1","size":"large"}',
      'PUT auto {"packageId":"sub_1","on":false}',
      'POST card {"packageId":"sub_1"}',
    ]);
    t.setRefuse({ status: 502, message: "The payment page did not open. You haven't paid anything. Try again in a minute." });
    expect(await Effect.runPromise(Effect.flip(t.service.buyCloudPackage({ size: "standard", autoAdd: true })))).toMatchObject({ reason: "provider", message: expect.stringContaining("You haven't paid anything") });
    expect(await Effect.runPromise(Effect.flip(t.service.wake(machineId)))).toMatchObject({ _tag: "MachineConnectFailed", reason: "no-hours" });
  });

  test("Sleep asks the control plane for a host it lists; a refusal says why, and the host stays in the list", async () => {
    const t = await make();
    await Effect.runPromise(t.service.createCloud("Team box"));
    expect(await Effect.runPromise(Effect.flip(t.service.sleepCloud("c-not-mine00")))).toMatchObject({ _tag: "NotFound" });
    await Effect.runPromise(t.service.sleepCloud("c-new0000001"));
    t.setRefuse({ status: 403, message: "You may not use this host." });
    expect(await Effect.runPromise(Effect.flip(t.service.sleepCloud("c-new0000001")))).toMatchObject({ _tag: "CloudHostFailed", message: "You may not use this host." });
    expect(t.asked).toEqual(["create Team box", "sleep c-new0000001", "sleep c-new0000001"]);
    expect((await Effect.runPromise(t.service.snapshot)).some((m) => m.id === "c-new0000001")).toBe(true);
  });

  test("Remove asks the control plane for a host it lists, and the host leaves the list", async () => {
    const t = await make();
    await Effect.runPromise(t.service.createCloud("Team box"));
    expect(await Effect.runPromise(Effect.flip(t.service.removeCloud("c-not-mine00")))).toMatchObject({ _tag: "NotFound" });
    await Effect.runPromise(t.service.removeCloud("c-new0000001"));
    expect(t.asked).toEqual(["create Team box", "remove c-new0000001"]);
    expect((await Effect.runPromise(t.service.snapshot)).some((m) => m.id === "c-new0000001")).toBe(false);
  });
});

describe("Cloud 3: usage and limits through the Mac", () => {
  const make = async (usage: unknown, setLimit?: (period: string, usd: number | null) => { ok: true } | { ok: false; status: number; message: string }) => {
    const dir = mkdtempSync(join(tmpdir(), "cloud-usage-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const runtime = ManagedRuntime.make(dbLayer(dir) as Layer.Layer<SqlClient.SqlClient>);
    closers.push(() => runtime.dispose());
    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    return makeMachinesService({
      sql,
      links: { existing: () => undefined, link: (id) => Effect.fail(new NotFound({ what: "paired-host", id })), watch: () => Stream.empty, forget: () => Effect.void },
      sealer: makeSealer(randomBytes(32)),
      dataDir: dir,
      self: Effect.succeed({ hostId: null, name: "Studio" }),
      workspace: () => Stream.empty,
      localNetwork: Stream.empty,
      forget: () => Effect.void,
      auth: { machineHostToken: () => Effect.succeed(undefined), directoryMachines: Effect.succeed([]), removeDirectoryMachine: () => Effect.succeed(undefined) },
      cloud: {
        gate: makeCloudGate({ read: async () => [] }),
        wake: () => Effect.succeed(undefined),
        usage: Effect.succeed(usage),
        ...(setLimit === undefined ? {} : { setLimit: (p, usd) => Effect.sync(() => setLimit(p, usd)) }),
      },
    });
  };
  const WORKER_ANSWER = {
    from: "2026-12-01",
    to: "2026-12-12",
    owner: { kind: "account", id: "ada" },
    total: { hours: 1.5, asleepHours: 20, storageGbHours: 800, usd: 2.5 },
    hosts: [{ hostId: "c-1", name: "Box", hours: 1.5, asleepHours: 20, storageGbHours: 800, usd: 2.5 }],
    members: [{ accountId: "ada", usd: 2.5, models: [{ model: "claude-opus-5-5", usd: 2.5 }] }],
    models: [{ model: "claude-opus-5-5", usd: 2.5 }],
    limits: [{ accountId: null, period: "daily", limitUsd: 10, spentUsd: 2.5, resetsAt: 1, reached: false }],
  };

  test("the Worker's usage answer is read as is; anything else is no usage", async () => {
    expect(await Effect.runPromise((await make(WORKER_ANSWER)).cloudUsage)).toMatchObject({ total: { hours: 1.5, storageGbHours: 800 }, limits: [{ period: "daily", reached: false }] });
    expect(await Effect.runPromise((await make({ total: "x" })).cloudUsage)).toBeNull();
    expect(await Effect.runPromise((await make(undefined)).cloudUsage)).toBeNull();
  });

  test("a limit is set through the control plane; a negative one is not sent; a refusal says why", async () => {
    const sent: unknown[] = [];
    const svc = await make(WORKER_ANSWER, (period, usd) => (sent.push([period, usd]), usd === 7 ? { ok: false, status: 400, message: "nope" } : { ok: true }));
    await Effect.runPromise(svc.setCloudLimit("daily", 10));
    await Effect.runPromise(svc.setCloudLimit("weekly", null));
    expect(await Effect.runPromise(Effect.flip(svc.setCloudLimit("daily", -1)))).toMatchObject({ reason: "refused" });
    expect(await Effect.runPromise(Effect.flip(svc.setCloudLimit("daily", 7)))).toMatchObject({ reason: "refused", message: "nope" });
    expect(sent).toEqual([["daily", 10], ["weekly", null], ["daily", 7]]);
  });
});
