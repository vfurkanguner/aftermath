import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIRECT_CONNECTS_PER_IP_PER_MINUTE, DIRECT_NOISE_PATH, DIRECT_SOCKETS_PER_IP, NotFound, SERVER_CLAIM_TTL_MS, serverPairLinkText } from "@aftermath/contracts";
import { Effect, Exit, Layer, ManagedRuntime, Scope, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import WebSocket from "ws";
import { dbLayer } from "../db/client.js";
import { makeAccountAdmission } from "../remote/account-admission.js";
import { healthOf, type HostLink } from "../remote/link-manager.js";
import { directoryRoutes } from "../remote/remote-service.js";
import { dialDirect, type DirectRoute } from "../remote/dialer.js";
import { DirectAcceptor, makeIpLimiter } from "../remote/direct-endpoint.js";
import { initiate, noiseDeviceOf, noisePrologue } from "../remote/noise-duplex.js";
import { secureAcceptor } from "../remote/noise-acceptor.js";
import { noiseStaticOf } from "../remote/noise-keys.js";
import { x25519Generate } from "../remote/noise.js";
import { AdmitFailed, admitToHost } from "./admit.js";
import { makeServerClaim } from "./server-claim.js";
import { makeMachinesService } from "./machines-service.js";
import { makeSealer } from "../auth/sealed.js";
import { makeCloudGate } from "./cloud-gate.js";

/*
 * Cloud 2: a local fake cloud host. The real direct endpoint (a WebSocket on loopback), the real
 * Noise responder in `noiseOnly` mode and the real account admission, whose ID tokens are checked
 * for real against a loopback stand-in for the auth Worker (discovery + JWKS). The client is the
 * real `admitToHost` and the real direct dial. Covers: a Mac admitted by its account token and then
 * reconnecting by its key; another account refused; an own server claimed by its one-time code
 * (once) and later devices admitted without it; a client that pinned another key gets nothing;
 * nothing but the handshake answers; per-IP limits.
 */

const OWNER = "acct-owner-0001";
const KID = "kid-1";
const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (claims: Record<string, unknown>, typ = "JWT"): string => {
  const head = `${b64({ alg: "ES256", kid: KID, typ })}.${b64(claims)}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key: keys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
};
const nowS = () => Math.floor(Date.now() / 1000);

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const startWorker = async () => {
  const server: HttpServer = createHttpServer((req, res) => {
    const issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/openid-configuration") res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }));
    else if (req.url === "/jwks") res.end(JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: KID, alg: "ES256", use: "sig" }] }));
    else res.writeHead(404).end("{}");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  closers.push(() => new Promise<void>((ok) => server.close(() => ok())));
  const issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { issuer, discoveryUrl: `${issuer}/.well-known/openid-configuration` };
};

const HOST_ID = "abcdefghijklmnop";
const HOST_PUB = Buffer.alloc(32, 9).toString("base64url");

/** The fake cloud host: its endpoint, its static, and what its database holds. */
const startHost = async (o: { owner: "signed-in" | "unclaimed"; minAppVersion?: string }) => {
  const worker = await startWorker();
  const dir = mkdtempSync(join(tmpdir(), "fake-cloud-host-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = ManagedRuntime.make(dbLayer(dir) as Layer.Layer<SqlClient.SqlClient>);
  closers.push(() => runtime.dispose());
  const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
  const claim = makeServerClaim(sql);
  const noise = x25519Generate();
  const admission = makeAccountAdmission({
    auth: {
      connectedAccount: Effect.succeed(o.owner === "signed-in" ? { sub: OWNER, userId: "u1", name: "Deniz", email: "deniz@example.com" } : undefined),
      accountVerification: Effect.succeed({ discoveryUrl: worker.discoveryUrl }),
    },
    sql,
    server: o.owner === "unclaimed" ? claim : undefined,
    hostFacts: () => Effect.succeed({ hostPub: HOST_PUB, hostName: "build-box", machineKind: o.owner === "unclaimed" ? ("server" as const) : ("cloud" as const) }),
    hostId: () => HOST_ID,
    log: () => undefined,
    minAppVersion: o.minAppVersion === undefined ? undefined : () => o.minAppVersion!,
  });
  const scope = await Effect.runPromise(Scope.make());
  closers.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const direct = await Effect.runPromise(DirectAcceptor({ host: "127.0.0.1", port: 0 }).pipe(Scope.provide(scope)));
  const acceptor = secureAcceptor(direct, {
    hostId: HOST_ID,
    noise,
    findDevice: async (pub) => {
      const rows = await runtime.runPromise(sql<{ id: string }>`SELECT id FROM paired_devices WHERE noise_pub = ${pub} AND revoked_at IS NULL`);
      return rows[0]?.id;
    },
    admit: (pub, payload) => Effect.runPromise(admission.admit(pub, payload)),
    timeoutMs: 3000,
    maxPending: 8,
    noiseOnly: true,
  });
  // Aftermath on the host: answers `/whoami` with the Noise session's device.
  const app = createHttpServer((req, res) => res.end(JSON.stringify({ device: noiseDeviceOf(req.socket) ?? null })));
  Effect.runFork(Stream.runForEach(acceptor.accept, (d) => Effect.sync(() => app.emit("connection", d))).pipe(Scope.provide(scope)));
  const devices = () => runtime.runPromise(sql<{ id: string; kind: string; keyAlg: string; sub: string | null }>`SELECT d.id, d.device_kind AS kind, d.key_alg AS keyAlg, a.google_sub AS sub FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id`);
  const route: DirectRoute = { kind: "direct", address: "127.0.0.1", port: direct.port };
  return { route, noisePub: noise.publicKey.toString("base64url"), issuer: worker.issuer, claim, devices };
};

/** What the Worker's `/host-token` mints: for one host and one client static (`nonce`), two minutes. */
const hostToken =
  (issuer: string, sub = OWNER, hostId = HOST_ID) =>
  async (nonce: string): Promise<string> =>
    jwt({ iss: issuer, aud: `aftermath-host:${hostId}`, sub, email: "deniz@example.com", nonce, iat: nowS(), exp: nowS() + 120 }, "aftermath-host+jwt");

/** One request over a fresh Noise session as the admitted device. */
const whoami = async (host: { route: DirectRoute; noisePub: string }, deviceKey: import("node:crypto").KeyObject): Promise<string | null> => {
  const socket = await dialDirect(host.route);
  const duplex = await initiate(socket, { prologue: noisePrologue(HOST_ID), s: noiseStaticOf(deviceKey), rs: Buffer.from(host.noisePub, "base64url"), timeoutMs: 3000 });
  return new Promise((resolve, reject) => {
    const req = httpRequest({ createConnection: (() => duplex) as never, host: "127.0.0.1", path: "/whoami", headers: { connection: "close" } }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c.toString()));
      res.on("end", () => resolve((JSON.parse(text) as { device: string | null }).device));
    });
    req.once("error", reject);
    req.end();
  });
};

describe("a fake cloud host over its direct endpoint", () => {
  test("admits a Mac by its account token, answers the host's facts, then knows it by its key", async () => {
    const host = await startHost({ owner: "signed-in" });
    const admitted = await admitToHost({ hostId: HOST_ID, hostNoisePub: host.noisePub, route: host.route, token: hostToken(host.issuer), deviceName: "Studio" });
    expect(admitted).toMatchObject({ hostPub: HOST_PUB, hostName: "build-box", machineKind: "cloud" });
    expect(await host.devices()).toEqual([{ id: admitted.deviceId, kind: "mac", keyAlg: "ed25519", sub: OWNER }]);
    expect(await whoami(host, admitted.deviceKey)).toBe(admitted.deviceId);
  });

  test("refuses another account's token; nothing is registered", async () => {
    const host = await startHost({ owner: "signed-in" });
    const attempt = admitToHost({ hostId: HOST_ID, hostNoisePub: host.noisePub, route: host.route, token: hostToken(host.issuer, "acct-stranger"), deviceName: "Stranger" });
    await expect(attempt).rejects.toMatchObject({ reason: "refused" });
    expect(await host.devices()).toEqual([]);
  });

  test("a token is good for its own host and key only: another host's, another key's, or a plain ID token is refused", async () => {
    const host = await startHost({ owner: "signed-in" });
    const admit = (token: (nonce: string) => Promise<string>) =>
      admitToHost({ hostId: HOST_ID, hostNoisePub: host.noisePub, route: host.route, token, deviceName: "Replayed" });
    // Minted for host A, presented to this host (B): what a malicious host that received it would try.
    await expect(admit(hostToken(host.issuer, OWNER, "anotherhostaaaa"))).rejects.toMatchObject({ reason: "refused" });
    // Minted for this host but for another client static (a token taken from another Mac's admission).
    await expect(admit(() => hostToken(host.issuer)("B".repeat(43)))).rejects.toMatchObject({ reason: "refused" });
    // A plain desktop ID token, or one for the phone audience.
    const plain = async () => jwt({ iss: host.issuer, aud: "aftermath-desktop", sub: OWNER, iat: nowS(), exp: nowS() + 600 });
    await expect(admit(plain)).rejects.toMatchObject({ reason: "refused" });
    const phone = async () => jwt({ iss: host.issuer, aud: "aftermath-ios", sub: OWNER, iat: nowS(), exp: nowS() + 600 });
    await expect(admit(phone)).rejects.toMatchObject({ reason: "refused" });
    // The right header type matters too: the same claims as an ID token are refused.
    await expect(admit(async (nonce) => jwt({ iss: host.issuer, aud: `aftermath-host:${HOST_ID}`, sub: OWNER, nonce, iat: nowS(), exp: nowS() + 120 }))).rejects.toMatchObject({ reason: "refused" });
    expect(await host.devices()).toEqual([]);
  });

  test("an own server nobody signed in to is claimed once by its code; later devices need none", async () => {
    const host = await startHost({ owner: "unclaimed" });
    const code = await Effect.runPromise(host.claim.currentCode);
    expect(code).toMatch(/^[A-Z2-7]{8}$/);
    // No code: refused (the server has no owner yet).
    await expect(admitToHost({ hostId: HOST_ID, hostNoisePub: host.noisePub, route: host.route, token: hostToken(host.issuer), deviceName: "Studio" })).rejects.toMatchObject({ reason: "refused" });
    // A wrong code: refused.
    await expect(
      admitToHost({ hostId: HOST_ID, hostNoisePub: host.noisePub, route: host.route, token: hostToken(host.issuer), deviceName: "Studio", claim: "AAAAAAAA" }),
    ).rejects.toMatchObject({ reason: "refused" });
    const first = await admitToHost({ hostId: HOST_ID, hostNoisePub: host.noisePub, route: host.route, token: hostToken(host.issuer), deviceName: "Studio", claim: `${code!.slice(0, 4)}-${code!.slice(4)}` });
    expect(first.machineKind).toBe("server");
    expect(await Effect.runPromise(host.claim.owner)).toMatchObject({ sub: OWNER });
    expect(await Effect.runPromise(host.claim.currentCode)).toBeUndefined();
    // The used code makes nobody else the owner.
    await expect(
      admitToHost({ hostId: HOST_ID, hostNoisePub: host.noisePub, route: host.route, token: hostToken(host.issuer, "acct-stranger"), deviceName: "Stranger", claim: code! }),
    ).rejects.toMatchObject({ reason: "refused" });
    // The owner's next Mac: by its account alone.
    const second = await admitToHost({ hostId: HOST_ID, hostNoisePub: host.noisePub, route: host.route, token: hostToken(host.issuer), deviceName: "Laptop" });
    expect((await host.devices()).map((d) => d.id).sort()).toEqual([first.deviceId, second.deviceId].sort());
  });

  test("a client that pinned another key learns nothing and registers nothing", async () => {
    const host = await startHost({ owner: "signed-in" });
    const wrong = x25519Generate().publicKey.toString("base64url");
    await expect(admitToHost({ hostId: HOST_ID, hostNoisePub: wrong, route: host.route, token: hostToken(host.issuer), deviceName: "Studio", timeoutMs: 1000 })).rejects.toBeInstanceOf(
      AdmitFailed,
    );
    expect(await host.devices()).toEqual([]);
  });

  test("nothing unauthenticated answers: plain HTTP, other paths and non-Noise bytes get no reply", async () => {
    const host = await startHost({ owner: "signed-in" });
    const silent = (payload: string) =>
      new Promise<string>((resolve) => {
        const s = connect(host.route.port, "127.0.0.1", () => s.write(payload));
        let got = "";
        s.on("data", (c) => (got += c.toString()));
        s.on("close", () => resolve(got));
        s.on("error", () => resolve(got));
        setTimeout(() => s.destroy(), 2000);
      });
    expect(await silent("GET / HTTP/1.1\r\nHost: x\r\n\r\n")).toBe("");
    expect(await silent("GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n")).toBe("");
    expect(await silent("GET /elsewhere HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n")).toBe("");
    // On the Noise path, plaintext (an HTTP request inside the socket) is dropped, not served.
    const closed = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${host.route.port}${DIRECT_NOISE_PATH}`);
      let answered = false;
      ws.on("open", () => ws.send(Buffer.from("GET /hello?c=x HTTP/1.1\r\nHost: x\r\n\r\n")));
      ws.on("message", () => (answered = true));
      ws.on("close", () => resolve(!answered));
      ws.on("error", () => resolve(!answered));
    });
    expect(closed).toBe(true);
  });
});

test("a socket that leaves a ping unanswered is closed; one that answers stays", async () => {
  const scope = await Effect.runPromise(Scope.make());
  closers.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const direct = await Effect.runPromise(DirectAcceptor({ host: "127.0.0.1", port: 0, pingMs: 50 }).pipe(Scope.provide(scope)));
  const open = (autoPong: boolean) =>
    new Promise<WebSocket>((ok, fail) => {
      const ws = new WebSocket(`ws://127.0.0.1:${direct.port}${DIRECT_NOISE_PATH}`, { autoPong });
      ws.once("open", () => ok(ws));
      ws.once("error", fail);
    });
  const awake = await open(true);
  const locked = await open(false);
  await new Promise((ok) => locked.once("close", ok));
  expect(awake.readyState).toBe(WebSocket.OPEN);
});

describe("per-IP limits", () => {
  test("connects per minute, then sockets held at once", () => {
    let now = 0;
    const limiter = makeIpLimiter(() => now);
    for (let i = 0; i < DIRECT_SOCKETS_PER_IP; i++) expect(limiter.take("1.2.3.4")).toBe(true);
    expect(limiter.take("1.2.3.4")).toBe(false);
    // Another address is not affected.
    expect(limiter.take("5.6.7.8")).toBe(true);
    for (let i = 0; i < DIRECT_SOCKETS_PER_IP; i++) limiter.release("1.2.3.4");
    let taken = DIRECT_SOCKETS_PER_IP;
    while (limiter.take("1.2.3.4")) {
      limiter.release("1.2.3.4");
      taken++;
    }
    expect(taken).toBe(DIRECT_CONNECTS_PER_IP_PER_MINUTE);
    now += 60_000;
    expect(limiter.take("1.2.3.4")).toBe(true);
  });

  test("a claim code expires", async () => {
    let now = 0;
    const dir = mkdtempSync(join(tmpdir(), "claim-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const runtime = ManagedRuntime.make(dbLayer(dir) as Layer.Layer<SqlClient.SqlClient>);
    closers.push(() => runtime.dispose());
    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    const claim = makeServerClaim(sql, () => now);
    const code = await Effect.runPromise(claim.currentCode);
    now += SERVER_CLAIM_TTL_MS;
    expect(await Effect.runPromise(claim.redeem(code!, { sub: "s", name: "n", email: "e" }))).toBe(false);
    expect(await Effect.runPromise(claim.currentCode)).not.toBe(code);
  });

  test("`aftermath pair --new` makes a new code at once; the old one no longer claims", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claim-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const runtime = ManagedRuntime.make(dbLayer(dir) as Layer.Layer<SqlClient.SqlClient>);
    closers.push(() => runtime.dispose());
    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    const claim = makeServerClaim(sql, () => 1_000);
    const first = await Effect.runPromise(claim.offer(false));
    expect(first).toEqual({ code: expect.stringMatching(/^[A-Z2-7]{8}$/), until: 1_000 + SERVER_CLAIM_TTL_MS });
    expect(await Effect.runPromise(claim.offer(false))).toEqual(first);
    const renewed = await Effect.runPromise(claim.offer(true));
    expect(renewed!.code).not.toBe(first!.code);
    expect(await Effect.runPromise(claim.redeem(first!.code, { sub: "s", name: "n", email: "e" }))).toBe(false);
    expect(await Effect.runPromise(claim.redeem(renewed!.code, { sub: "s", name: "n", email: "e" }))).toBe(true);
    expect(await Effect.runPromise(claim.offer(true))).toBeUndefined();
  });

  test("a claim code is used once, even by two presenters at the same time; a released claim gives it back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claim-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const runtime = ManagedRuntime.make(dbLayer(dir) as Layer.Layer<SqlClient.SqlClient>);
    closers.push(() => runtime.dispose());
    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    const claim = makeServerClaim(sql);
    const code = (await Effect.runPromise(claim.currentCode))!;
    const [a, b] = await Promise.all([
      Effect.runPromise(claim.redeem(code, { sub: "a", name: "A", email: "a@x" })),
      Effect.runPromise(claim.redeem(code, { sub: "b", name: "B", email: "b@x" })),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    const winner = a ? "a" : "b";
    expect((await Effect.runPromise(claim.owner))?.sub).toBe(winner);
    // Another account cannot release it; the claimant's failed admission does.
    await Effect.runPromise(claim.release(winner === "a" ? "b" : "a"));
    expect((await Effect.runPromise(claim.owner))?.sub).toBe(winner);
    await Effect.runPromise(claim.release(winner));
    expect(await Effect.runPromise(claim.owner)).toBeUndefined();
    expect(await Effect.runPromise(claim.currentCode)).toBe(code);
  });
});

/** This Mac's side: its own database, a sealer, and a token for the owner's account. */
const startClient = async (
  issuer: string,
  directory: readonly { hostId: string; name: string; noisePub: string; routes: string[] }[] = [],
  existing: (hostId: string) => HostLink | undefined = () => undefined,
  extra: Partial<Parameters<typeof makeMachinesService>[0]> = {},
) => {
  const dir = mkdtempSync(join(tmpdir(), "machines-client-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = ManagedRuntime.make(dbLayer(dir) as Layer.Layer<SqlClient.SqlClient>);
  closers.push(() => runtime.dispose());
  const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
  const service = makeMachinesService({
    sql,
    links: { existing, link: (id) => Effect.fail(new NotFound({ what: "paired-host", id })), watch: () => Stream.empty, forget: () => Effect.void },
    sealer: makeSealer(randomBytes(32)),
    dataDir: dir,
    self: Effect.succeed({ hostId: null, name: "Studio" }),
    workspace: () => Stream.empty,
    localNetwork: Stream.empty,
    forget: () => Effect.void,
    auth: { machineHostToken: (hostId, nonce) => Effect.promise(() => hostToken(issuer, OWNER, hostId)(nonce)), directoryMachines: Effect.succeed(directory), removeDirectoryMachine: () => Effect.succeed(undefined) },
    ...extra,
  });
  return { service, sql: runtime };
};

describe("the Machines service against the fake host", () => {

  test("Cloud 4d: a team's host refuses an app below the team's minimum; the signed policy says update", async () => {
    const host = await startHost({ owner: "signed-in", minAppVersion: "9.0.0" });
    const routes = [...directoryRoutes({ host: "0.0.0.0", port: 8443, machineKind: "cloud", publicAddress: "127.0.0.1", publicPort: host.route.port }, () => [])];
    const entry = { hostId: HOST_ID, name: "build-box", noisePub: host.noisePub, routes };
    const row = { hostId: HOST_ID, name: "build-box", state: "running" as const, detail: null, limitsReached: [], teamId: "t-lab00000" };
    const policy = { teamId: "t-lab00000", version: 1, locked: {}, allowedModels: null, minAppVersion: "9.0.0" };
    const cloud = (teamPolicy: () => typeof policy | null) => ({
      cloud: {
        gate: makeCloudGate({ read: async () => [row] }),
        wake: () => Effect.succeed(row),
        teamPolicy: () => Effect.sync(teamPolicy),
      },
      appVersion: "1.0.0",
    });
    const told = await startClient(host.issuer, [entry], undefined, cloud(() => policy));
    expect(await Effect.runPromise(Effect.flip(told.service.connect(HOST_ID)))).toMatchObject({ reason: "update-required" });
    // Without a policy it could check, the refusal stays a plain one.
    const unknown = await startClient(host.issuer, [entry], undefined, cloud(() => null));
    expect(await Effect.runPromise(Effect.flip(unknown.service.connect(HOST_ID)))).toMatchObject({ reason: "refused" });
  });

  test("a cloud host bought a moment ago has its name before the list is read again", async () => {
    const host = await startHost({ owner: "signed-in" });
    const row = { hostId: HOST_ID, name: "My cloud host", state: "waking" as const, detail: null, limitsReached: [], teamId: null };
    let bought = false;
    const client = await startClient(host.issuer, [], undefined, { cloud: { gate: makeCloudGate({ read: async () => (bought ? [row] : []) }), wake: () => Effect.succeed(row) } });
    expect(await Effect.runPromise(client.service.nameNow(HOST_ID))).toBeNull();
    bought = true;
    expect(await Effect.runPromise(client.service.nameNow(HOST_ID))).toBe("My cloud host");
  });

  test("a managed host goes by the name its owner gave it, not its container's id", async () => {
    const host = await startHost({ owner: "signed-in" });
    const routes = [...directoryRoutes({ host: "0.0.0.0", port: 8443, machineKind: "cloud", publicAddress: "127.0.0.1", publicPort: host.route.port }, () => [])];
    const row = { hostId: HOST_ID, name: "Trial", state: "running" as const, detail: null, limitsReached: [], teamId: null };
    const client = await startClient(host.issuer, [{ hostId: HOST_ID, name: "af04ac6177f6", noisePub: host.noisePub, routes }], undefined, {
      cloud: { gate: makeCloudGate({ read: async () => [row] }), wake: () => Effect.succeed(row) },
    });
    const shown = async () => (await Effect.runPromise(client.service.snapshot)).find((m) => m.id === HOST_ID)?.name;
    expect(await shown()).toBe("Trial");
    await Effect.runPromise(client.service.connect(HOST_ID));
    expect(await shown()).toBe("Trial");
    // Kept, so what reads the pairing (a thread's move) says it too.
    await expect.poll(async () => (await client.sql.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ name: string }>`SELECT name FROM paired_hosts WHERE host_id = ${HOST_ID}`)))[0]?.name).toBe("Trial");
  });

  test("a host whose first name does not answer is reached at its second; both are kept", async () => {
    const host = await startHost({ owner: "signed-in" });
    // Nothing listens on the first (port 1): as with a name of ours that has no certificate yet.
    const routes = [1, host.route.port].flatMap((publicPort) => [...directoryRoutes({ host: "0.0.0.0", port: 8443, machineKind: "cloud", publicAddress: "127.0.0.1", publicPort }, () => [])]);
    const client = await startClient(host.issuer, [{ hostId: HOST_ID, name: "build-box", noisePub: host.noisePub, routes }]);
    await Effect.runPromise(client.service.connect(HOST_ID));
    const [row] = await client.sql.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ at: string }>`SELECT last_addresses AS at FROM paired_hosts WHERE host_id = ${HOST_ID}`));
    expect(JSON.parse(row!.at)).toEqual([
      { address: "127.0.0.1", port: host.route.port, kind: "direct" },
      { address: "127.0.0.1", port: 1, kind: "direct", untrusted: true },
    ]);
  });

  test("AddServer claims an own server by its pair link; the list shows it, honestly unknown", async () => {
    const host = await startHost({ owner: "unclaimed" });
    const code = (await Effect.runPromise(host.claim.currentCode))!;
    const client = await startClient(host.issuer);
    const link = serverPairLinkText({ hostId: HOST_ID, noisePub: host.noisePub, address: "127.0.0.1", port: host.route.port, code });
    expect(await Effect.runPromise(client.service.addServer(link))).toEqual({ machineId: HOST_ID });
    const list = await Effect.runPromise(client.service.snapshot);
    expect(list.map((m) => [m.kind, m.name, m.state, m.connected, m.routes])).toEqual([
      ["this-mac", "Studio", "unknown", true, []],
      ["server", "build-box", "unknown", true, ["direct"]],
    ]);
    // A pasted line that is not a pair link.
    const bad = await Effect.runPromise(Effect.flip(client.service.addServer("hello")));
    expect(bad).toMatchObject({ reason: "invalid-link" });
  });

  test("ConnectMachine admits by account a host the directory lists; a changed key is refused with both fingerprints", async () => {
    const host = await startHost({ owner: "signed-in" });
    // The row as the host's remote service writes it: its direct endpoint, never its loopback LAN listener.
    const routes = [
      ...directoryRoutes({ host: "0.0.0.0", port: 8443, machineKind: "cloud", publicAddress: "127.0.0.1", publicPort: host.route.port }, () => ["127.0.0.1:52345"]),
    ];
    expect(routes).toEqual([`wss://127.0.0.1:${host.route.port}/noise?kind=cloud`]);
    const entry = { hostId: HOST_ID, name: "build-box", noisePub: host.noisePub, routes };
    const client = await startClient(host.issuer, [entry]);
    expect((await Effect.runPromise(client.service.snapshot)).find((m) => m.id === HOST_ID)).toMatchObject({ connected: false, kind: "cloud", state: "unknown", routes: ["direct"] });
    await Effect.runPromise(client.service.connect(HOST_ID));
    expect((await Effect.runPromise(client.service.snapshot)).find((m) => m.id === HOST_ID)).toMatchObject({ connected: true, kind: "cloud" });
    // Another Mac pins the real key; then its directory names another static than the one pinned.
    const changed = await startClient(host.issuer, [{ ...entry, noisePub: x25519Generate().publicKey.toString("base64url") }]);
    // Pin the real key first, then the directory changes under it.
    await Effect.runPromise(
      makeMachinesService({
        sql: await changed.sql.runPromise(Effect.service(SqlClient.SqlClient)),
        links: { existing: () => undefined, link: (id) => Effect.fail(new NotFound({ what: "paired-host", id })), watch: () => Stream.empty, forget: () => Effect.void },
        sealer: makeSealer(randomBytes(32)),
        dataDir: tmpdir(),
        self: Effect.succeed({ hostId: null, name: "Studio" }),
        workspace: () => Stream.empty,
        localNetwork: Stream.empty,
        forget: () => Effect.void,
        auth: { machineHostToken: (hostId, nonce) => Effect.promise(() => hostToken(host.issuer, OWNER, hostId)(nonce)), directoryMachines: Effect.succeed([entry]), removeDirectoryMachine: () => Effect.succeed(undefined) },
      }).connect(HOST_ID),
    );
    const refused = await Effect.runPromise(Effect.flip(changed.service.connect(HOST_ID)));
    expect(refused).toMatchObject({ reason: "identity-changed" });
    const diagnosis = await Effect.runPromise(changed.service.diagnose(HOST_ID));
    expect(diagnosis.identity?.saved).not.toBe(diagnosis.identity?.fresh);
    expect(diagnosis.stages.find((s) => s.stage === "host")).toMatchObject({ status: "failed" });
  });
});

describe("removing a machine", () => {
  const mac = { hostId: "old-mac-000000", name: "Old Mac", noisePub: "x", routes: ["10.0.0.9:52345"] };

  test("one this Mac never connected to leaves the account; this Mac and an unknown one are refused", async () => {
    const rows = [mac];
    const removed: string[] = [];
    const client = await startClient("", rows, undefined, {
      self: Effect.succeed({ hostId: "this-mac-000000", name: "Studio" }),
      auth: {
        machineHostToken: () => Effect.succeed(undefined),
        directoryMachines: Effect.sync(() => [...rows]),
        removeDirectoryMachine: (id) => Effect.sync(() => (removed.push(id), rows.splice(0), true)),
      },
    });
    for (const id of ["this-mac-000000", "nobody"]) expect(await Effect.runPromise(Effect.flip(client.service.remove(id)))).toMatchObject({ _tag: "NotFound" });
    expect(removed).toEqual([]);
    await Effect.runPromise(client.service.remove(mac.hostId));
    expect(removed).toEqual([mac.hostId]);
    expect((await Effect.runPromise(client.service.snapshot)).map((m) => m.kind)).toEqual(["this-mac"]);
  });

  test("a connected one is forgotten here too, but only once the account let it go", async () => {
    const host = await startHost({ owner: "unclaimed" });
    const code = (await Effect.runPromise(host.claim.currentCode))!;
    let answer: boolean | undefined = false;
    const forgotten: string[] = [];
    const client = await startClient(host.issuer, [], undefined, {
      forget: (id) => Effect.sync(() => void forgotten.push(id)),
      auth: { machineHostToken: (id, nonce) => Effect.promise(() => hostToken(host.issuer, OWNER, id)(nonce)), directoryMachines: Effect.succeed([]), removeDirectoryMachine: () => Effect.sync(() => answer) },
    });
    await Effect.runPromise(client.service.addServer(serverPairLinkText({ hostId: HOST_ID, noisePub: host.noisePub, address: "127.0.0.1", port: host.route.port, code })));
    expect(await Effect.runPromise(Effect.flip(client.service.remove(HOST_ID)))).toMatchObject({ reason: "unreachable" });
    expect(forgotten).toEqual([]);
    // No account on this Mac: there is only its own pairing to end.
    answer = undefined;
    await Effect.runPromise(client.service.remove(HOST_ID));
    expect(forgotten).toEqual([HOST_ID]);
  });
});

describe("remote health notices", () => {
  test("a host's own health answer, over its live link, becomes that machine's notices", async () => {
    const host = await startHost({ owner: "unclaimed" });
    const code = (await Effect.runPromise(host.claim.currentCode))!;
    const health = { memTotal: 8e9, memFree: 0.2e9, diskFree: 0.5 * 1024 ** 3, diskTotal: 100e9, load1: 2, cores: 4 };
    let online = false;
    const link = {
      current: () => (online ? "online" : "reconnecting"),
      via: () => (online ? "direct" : undefined),
      activity: () => (online ? { running: 1, waiting: 0 } : undefined),
      health: () => (online ? health : undefined),
      capabilities: () => undefined,
      dialFailed: () => false,
    } as unknown as HostLink;
    const client = await startClient(host.issuer, [], () => link);
    const link0 = serverPairLinkText({ hostId: HOST_ID, noisePub: host.noisePub, address: "127.0.0.1", port: host.route.port, code });
    await Effect.runPromise(client.service.addServer(link0));
    const server = async () => (await Effect.runPromise(client.service.snapshot)).find((m) => m.id === HOST_ID)!;
    expect((await server()).notices).toEqual([]);
    online = true;
    expect(await server()).toMatchObject({ state: "working", route: "direct" });
    expect((await server()).notices.map((n) => [n.kind, n.level])).toEqual([
      ["memory", "critical"],
      ["disk", "critical"],
    ]);
  });

  test("healthOf takes a well-formed answer only", () => {
    expect(healthOf({ memTotal: 1, memFree: 1, diskFree: null, diskTotal: null, load1: 0, cores: 2 })).toBeDefined();
    expect(healthOf({ memTotal: -1, memFree: 1, diskFree: null, diskTotal: null, load1: 0, cores: 2 })).toBeUndefined();
    expect(healthOf("nope")).toBeUndefined();
  });
});
