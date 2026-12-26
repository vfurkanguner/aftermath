import { createECDH, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { revokeAccountRow } from "../db/remote-accounts.js";
import type { TeamMember } from "../cloud-host/team-roster.js";
import { makeAccountAdmission } from "./account-admission.js";
import { IkInitiator, x25519Generate } from "./noise.js";
import { noisePrologue, respond } from "./noise-duplex.js";

/*
 * Spec 2026-12-11: a phone signed in to this Mac's Aftermath account is admitted over Noise. The
 * phone's Worker ID token is checked for real (a loopback stand-in for the Worker serves discovery
 * and the JWKS): issuer, audience `aftermath-ios`, expiry, and `sub` = this Mac's account. Then the
 * phone is registered like a QR pairing (owner account, phone, its Noise static) and the owner is
 * notified; any other token writes nothing but a `deny` audit row.
 */

const SUB = "acct-owner-0001";
const KID = "kid-1";
const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (claims: Record<string, unknown>, key = keys.privateKey): string => {
  const head = `${b64({ alg: "ES256", kid: KID, typ: "JWT" })}.${b64(claims)}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
};
const nowS = () => Math.floor(Date.now() / 1000);
const p256Point = (): string => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return ecdh.getPublicKey().toString("base64url");
};

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** The Worker stand-in: discovery and JWKS on loopback; its issuer is its own URL. */
const startWorker = async (): Promise<{ issuer: string; discoveryUrl: string }> => {
  const server: HttpServer = createHttpServer((req, res) => {
    const issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/openid-configuration") res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }));
    else if (req.url === "/jwks") res.end(JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: KID, alg: "ES256", use: "sig" }] }));
    else res.writeHead(404).end("{}");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  closers.push(() => server.close());
  const issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { issuer, discoveryUrl: `${issuer}/.well-known/openid-configuration` };
};

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "account-admission-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

interface Rows {
  devices: readonly { kind: string; keyAlg: string; noisePub: string | null; accountKind: string; sub: string | null; name: string }[];
  audit: readonly { event: string; detail: string }[];
}

/** Runs one admission against a fresh database; what it answered, what was written, who was notified. */
const admitOnce = async (opts: {
  token: (issuer: string) => string;
  connected?: boolean;
  payload?: (token: string) => unknown;
  team?: TeamMember[];
  /** The roster as admission reads it, call by call (overrides `team`). */
  rosterCalls?: (TeamMember[] | undefined)[];
  /** The host has a team roster (it then decides for the host's own account too). */
  rosterOn?: boolean;
  /** Rows written before the admission (after the projects). */
  seed?: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, unknown>;
  /** Cloud 4d: the team policy's minimum app version. */
  minAppVersion?: string;
}) => {
  const worker = await startWorker();
  const notified: string[] = [];
  const noisePub = x25519Generate().publicKey.toString("base64url");
  const token = opts.token(worker.issuer);
  const payload = opts.payload?.(token) ?? { v: 1, idToken: token, deviceName: "Deniz's iPhone", devicePub: p256Point() };
  return Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const admission = makeAccountAdmission({
        auth: {
          connectedAccount: Effect.succeed(opts.connected === false ? undefined : { sub: SUB, userId: "u1", name: "Deniz", email: "deniz@example.com" }),
          accountVerification: Effect.succeed({ discoveryUrl: worker.discoveryUrl }),
        },
        sql,
        hostId: () => "host-0123456789",
        sealPushKey: (key) => Buffer.from(key).toString("base64"),
        notify: (deviceName, accountName) => Effect.sync(() => notified.push(`${deviceName} / ${accountName}`)),
        log: () => undefined,
        team:
          opts.rosterCalls !== undefined
            ? (accountId) => opts.rosterCalls!.shift()?.find((m) => m.accountId === accountId)
            : opts.team === undefined
              ? undefined
              : (accountId) => opts.team!.find((m) => m.accountId === accountId),
        rosterActive: opts.rosterOn === undefined ? undefined : () => opts.rosterOn!,
        minAppVersion: opts.minAppVersion === undefined ? undefined : () => opts.minAppVersion!,
      });
      for (const id of ["web", "api"]) yield* sql`INSERT INTO projects (id, name, path, created_at) VALUES (${id}, ${id}, ${`/tmp/${id}`}, '2026-01-01T00:00:00Z')`;
      if (opts.seed !== undefined) yield* opts.seed(sql).pipe(Effect.orDie);
      const admitted = yield* admission.admit(noisePub, Buffer.from(JSON.stringify(payload)));
      const rows: Rows = {
        devices: yield* sql<Rows["devices"][number]>`SELECT d.device_kind AS kind, d.key_alg AS keyAlg, d.noise_pub AS noisePub, a.kind AS accountKind,
          a.google_sub AS sub, d.name AS name FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id`,
        audit: yield* sql<Rows["audit"][number]>`SELECT event, detail FROM remote_audit ORDER BY rowid`,
      };
      const grants = yield* sql<{ projectId: string; permissions: string }>`SELECT project_id AS projectId, permissions FROM remote_grants ORDER BY project_id`;
      const accounts = yield* sql<{ id: string; kind: string; sub: string | null; team: number }>`SELECT id, kind, google_sub AS sub, team_member AS team FROM remote_accounts ORDER BY id`;
      return { admitted, rows, notified, noisePub, token, grants, accounts };
    }).pipe(Effect.provide(dbLayer(tempDir()))),
  );
};

const claims = (issuer: string, over: Record<string, unknown> = {}) => ({ iss: issuer, aud: "aftermath-ios", sub: SUB, email: "deniz@example.com", iat: nowS(), exp: nowS() + 600, ...over });

test("a valid token of this Mac's account admits the phone like a QR pairing, and notifies", async () => {
  const { admitted, rows, notified, noisePub } = await admitOnce({ token: (issuer) => jwt(claims(issuer)) });
  expect(admitted).toBeDefined();
  const reply = JSON.parse(admitted!.reply.toString("utf8")) as { v: number; deviceId: string; pairedAs: string };
  expect(reply).toEqual({ v: 1, deviceId: admitted!.deviceId, pairedAs: "owner" });
  expect(rows.devices).toEqual([{ kind: "phone", keyAlg: "p256", noisePub, accountKind: "owner", sub: SUB, name: "Deniz's iPhone" }]);
  expect(rows.audit.map((r) => r.event)).toEqual(["pair"]);
  expect(JSON.parse(rows.audit[0]!.detail)).toMatchObject({ kind: "owner", verification: "account", deviceKind: "phone" });
  expect(notified).toEqual(["Deniz's iPhone / Deniz"]);
});

test("a token of another account is refused: nothing registered, a deny row without the token", async () => {
  const { admitted, rows, notified, token } = await admitOnce({ token: (issuer) => jwt(claims(issuer, { sub: "acct-someone-else" })) });
  expect(admitted).toBeUndefined();
  expect(rows.devices).toEqual([]);
  expect(rows.audit.map((r) => JSON.parse(r.detail).reason)).toEqual(["account-other-account"]);
  expect(rows.audit.some((r) => r.detail.includes(token))).toBe(false);
  expect(notified).toEqual([]);
});

test("an expired token is refused", async () => {
  const { admitted, rows } = await admitOnce({ token: (issuer) => jwt(claims(issuer, { iat: nowS() - 3600, exp: nowS() - 1800 })) });
  expect(admitted).toBeUndefined();
  expect(rows.devices).toEqual([]);
  expect(rows.audit.map((r) => JSON.parse(r.detail).reason)).toEqual(["account-invalid-token"]);
});

test("a token for another audience (the desktop client's) is refused", async () => {
  const { admitted, rows } = await admitOnce({ token: (issuer) => jwt(claims(issuer, { aud: "aftermath-desktop" })) });
  expect(admitted).toBeUndefined();
  expect(rows.devices).toEqual([]);
});

test("another issuer, or a key the Worker never published, is refused", async () => {
  const forged = generateKeyPairSync("ec", { namedCurve: "P-256" });
  expect((await admitOnce({ token: () => jwt(claims("https://evil.example.test")) })).admitted).toBeUndefined();
  expect((await admitOnce({ token: (issuer) => jwt(claims(issuer), forged.privateKey) })).admitted).toBeUndefined();
});

test("a Mac not connected to its account admits nobody", async () => {
  const { admitted, rows } = await admitOnce({ token: (issuer) => jwt(claims(issuer)), connected: false });
  expect(admitted).toBeUndefined();
  expect(rows.devices).toEqual([]);
  expect(rows.audit.map((r) => JSON.parse(r.detail).reason)).toEqual(["account-not-connected"]);
});

test("an Aftermath Cloud host, signed in to no account, admits who its roster names and nobody else", async () => {
  const owner: TeamMember = { accountId: SUB, permissions: [], projects: null };
  const mine = await admitOnce({ token: (issuer) => jwt(claims(issuer)), connected: false, rosterOn: true, team: [owner] });
  expect(mine.admitted).toBeDefined();
  expect(mine.rows.devices).toMatchObject([{ accountKind: "owner", sub: SUB }]);
  const other = await admitOnce({ token: (issuer) => jwt(claims(issuer, { sub: "acct-someone-else" })), connected: false, rosterOn: true, team: [owner] });
  expect(other.admitted).toBeUndefined();
  expect(other.rows.audit.map((r) => JSON.parse(r.detail).reason)).toEqual(["account-other-account"]);
});

test("a malformed request is not an admission at all", async () => {
  const { admitted, rows } = await admitOnce({ token: (issuer) => jwt(claims(issuer)), payload: (token) => ({ v: 1, idToken: token, deviceName: "x", devicePub: "short" }) });
  expect(admitted).toBeUndefined();
  expect(rows.devices).toEqual([]);
  expect(rows.audit).toEqual([]);
});

test("over Noise: message 1 carries the request, message 2 answers the device id; an empty payload is refused", async () => {
  const host = x25519Generate();
  const phone = x25519Generate();
  const prologue = noisePrologue("host-0123456789");
  const seen: Buffer[] = [];
  const server: Server = createServer((socket) => {
    respond(socket, {
      prologue,
      s: host,
      timeoutMs: 2000,
      authorize: async (_rs, payload) => {
        seen.push(payload);
        return payload.length === 0 ? undefined : { deviceId: "dev-admitted", reply: Buffer.from('{"v":1,"deviceId":"dev-admitted"}') };
      },
    }).catch(() => undefined);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  closers.push(() => server.close());
  const port = (server.address() as { port: number }).port;
  const handshake = (payload: Buffer) =>
    new Promise<Buffer | undefined>((resolve) => {
      const socket: Socket = connect({ port, host: "127.0.0.1" }, () => {
        const hs = new IkInitiator({ prologue, s: phone, rs: host.publicKey });
        const m1 = hs.writeMessage1(payload);
        const head = Buffer.alloc(2);
        head.writeUInt16BE(m1.length, 0);
        socket.write(Buffer.concat([head, m1]));
        let buf = Buffer.alloc(0);
        socket.on("data", (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          if (buf.length < 2 || buf.length < 2 + buf.readUInt16BE(0)) return;
          resolve(hs.readMessage2(buf.subarray(2, 2 + buf.readUInt16BE(0))).payload);
          socket.destroy();
        });
        socket.once("close", () => resolve(undefined));
      });
    });
  const request = Buffer.from(JSON.stringify({ v: 1, idToken: "t", deviceName: "p", devicePub: randomBytes(65).toString("base64url") }));
  expect((await handshake(request))?.toString("utf8")).toBe('{"v":1,"deviceId":"dev-admitted"}');
  expect(seen[0]?.equals(request)).toBe(true);
  expect(await handshake(Buffer.alloc(0))).toBeUndefined();
});

test("a phone the owner removed is never admitted again by its account (same Noise static or same signing key)", async () => {
  const worker = await startWorker();
  const token = jwt(claims(worker.issuer));
  const noisePub = x25519Generate().publicKey.toString("base64url");
  const devicePub = p256Point();
  const request = (pub: string) => Buffer.from(JSON.stringify({ v: 1, idToken: token, deviceName: "Deniz's iPhone", devicePub: pub }));
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const admission = makeAccountAdmission({
        auth: {
          connectedAccount: Effect.succeed({ sub: SUB, userId: "u1", name: "Deniz", email: "deniz@example.com" }),
          accountVerification: Effect.succeed({ discoveryUrl: worker.discoveryUrl }),
        },
        sql,
        hostId: () => "host-0123456789",
        log: () => undefined,
      });
      const first = yield* admission.admit(noisePub, request(devicePub));
      // Remove (Settings → devices): the device row is revoked.
      yield* sql`UPDATE paired_devices SET revoked_at = ${new Date().toISOString()} WHERE id = ${first!.deviceId}`;
      const sameStatic = yield* admission.admit(noisePub, request(p256Point()));
      const sameKey = yield* admission.admit(x25519Generate().publicKey.toString("base64url"), request(devicePub));
      const live = yield* sql<{ n: number }>`SELECT count(*) AS n FROM paired_devices WHERE revoked_at IS NULL`;
      const reasons = yield* sql<{ detail: string }>`SELECT detail FROM remote_audit WHERE event = 'deny' ORDER BY rowid`;
      return { first, sameStatic, sameKey, live: live[0]!.n, reasons: reasons.map((r) => JSON.parse(r.detail).reason) };
    }).pipe(Effect.provide(dbLayer(tempDir()))),
  );
  expect(result.first).toBeDefined();
  expect(result.sameStatic).toBeUndefined();
  expect(result.sameKey).toBeUndefined();
  expect(result.live).toBe(0);
  expect(result.reasons).toEqual(["account-removed", "account-removed"]);
});

// Cloud 4: a team's cloud host admits the team's members by their own tokens.

test("a team member's token admits it as a person, granted only its projects with its permissions", async () => {
  const team: TeamMember[] = [
    { accountId: SUB, permissions: ["project.read", "project.write", "board.manage", "machines.manage", "members.manage", "billing"], projects: null },
    { accountId: "acct-bob", permissions: ["project.read"], projects: ["web", "gone"] },
  ];
  const { admitted, rows, grants, notified } = await admitOnce({ token: (issuer) => jwt(claims(issuer, { sub: "acct-bob", email: "bob@example.com", name: "Bob" })), team });
  expect(admitted).toBeDefined();
  expect(JSON.parse(admitted!.reply.toString("utf8"))).toMatchObject({ pairedAs: "person" });
  expect(rows.devices).toEqual([expect.objectContaining({ accountKind: "person", sub: "acct-bob" })]);
  expect(grants).toEqual([{ projectId: "web", permissions: "project.read" }]);
  expect(JSON.parse(rows.audit[0]!.detail)).toMatchObject({ kind: "person", verification: "team", grants: ["web", "gone"] });
  expect(notified).toEqual(["Deniz's iPhone / Bob"]);
});

test("a team member holding every permission is admitted as an owner; someone not in the team is still refused", async () => {
  const team: TeamMember[] = [{ accountId: "acct-ann", permissions: ["project.read", "project.write", "board.manage", "machines.manage", "members.manage", "billing"], projects: null }];
  const ann = await admitOnce({ token: (issuer) => jwt(claims(issuer, { sub: "acct-ann" })), team });
  expect(JSON.parse(ann.admitted!.reply.toString("utf8"))).toMatchObject({ pairedAs: "owner" });
  expect(ann.grants).toEqual([]);
  const eve = await admitOnce({ token: (issuer) => jwt(claims(issuer, { sub: "acct-eve" })), team });
  expect(eve.admitted).toBeUndefined();
  expect(eve.rows.audit.map((r) => JSON.parse(r.detail).reason)).toEqual(["account-other-account"]);
});

test("a member the roster dropped between reading the request and registering is not admitted", async () => {
  const bob: TeamMember = { accountId: "acct-bob", permissions: ["project.read"], projects: ["web"] };
  const { admitted, rows, grants } = await admitOnce({ token: (issuer) => jwt(claims(issuer, { sub: "acct-bob" })), rosterCalls: [[bob], []] });
  expect(admitted).toBeUndefined();
  expect(rows.devices).toEqual([]);
  expect(grants).toEqual([]);
});

test("a member removed from the team and invited back is admitted again from the same device; a device removed on its own is not", async () => {
  const worker = await startWorker();
  const bob: TeamMember = { accountId: "acct-bob", permissions: ["project.read"], projects: ["web"] };
  let roster: TeamMember[] = [bob];
  const token = jwt(claims(worker.issuer, { sub: "acct-bob", email: "bob@example.com", name: "Bob" }));
  const request = (pub: string) => Buffer.from(JSON.stringify({ v: 1, idToken: token, deviceName: "Bob's iPhone", devicePub: pub }));
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projects (id, name, path, created_at) VALUES ('web', 'web', '/tmp/web', '2026-01-01T00:00:00Z')`;
      const admission = makeAccountAdmission({
        auth: {
          connectedAccount: Effect.succeed({ sub: SUB, userId: "u1", name: "Deniz", email: "deniz@example.com" }),
          accountVerification: Effect.succeed({ discoveryUrl: worker.discoveryUrl }),
        },
        sql,
        hostId: () => "host-0123456789",
        log: () => undefined,
        team: (accountId) => roster.find((m) => m.accountId === accountId),
        rosterActive: () => true,
      });
      const phone = { noise: x25519Generate().publicKey.toString("base64url"), pub: p256Point() };
      const first = yield* admission.admit(phone.noise, request(phone.pub));
      const accountOf = (deviceId: string) => sql<{ accountId: string }>`SELECT account_id AS accountId FROM paired_devices WHERE id = ${deviceId}`;
      // Removed from the team: the roster sync revokes the account and its devices together.
      roster = [];
      yield* revokeAccountRow((yield* accountOf(first!.deviceId))[0]!.accountId);
      const whileOut = yield* admission.admit(phone.noise, request(phone.pub));
      // Invited back and accepted: the same phone, the same keys.
      roster = [bob];
      const back = yield* admission.admit(phone.noise, request(phone.pub));
      // A device removed on its own (Settings → devices) stays removed, member or not.
      yield* sql`UPDATE paired_devices SET revoked_at = '2000-01-01T00:00:00.000Z' WHERE id = ${back!.deviceId}`;
      const removedOnItsOwn = yield* admission.admit(phone.noise, request(phone.pub));
      const grants = yield* sql<{ projectId: string }>`SELECT g.project_id AS projectId FROM remote_grants g JOIN remote_accounts a ON a.id = g.account_id WHERE a.revoked_at IS NULL`;
      return { first, whileOut, back, removedOnItsOwn, grants };
    }).pipe(Effect.provide(dbLayer(tempDir()))),
  );
  expect(result.first).toBeDefined();
  expect(result.whileOut).toBeUndefined();
  expect(result.back).toBeDefined();
  expect(JSON.parse(result.back!.reply.toString("utf8"))).toMatchObject({ pairedAs: "person" });
  expect(result.grants).toEqual([{ projectId: "web" }]);
  expect(result.removedOnItsOwn).toBeUndefined();
});

// Review round 2: on a host with a team roster, the roster decides for the host's own account too.

test("with a roster, the host's own account demoted to Viewer is admitted as a person with its grant only", async () => {
  const team: TeamMember[] = [
    { accountId: "acct-ben", permissions: ["project.read", "project.write", "board.manage", "machines.manage", "members.manage", "billing"], projects: null },
    { accountId: SUB, permissions: ["project.read"], projects: ["web"] },
  ];
  const { admitted, rows, grants } = await admitOnce({ token: (issuer) => jwt(claims(issuer)), team, rosterOn: true });
  expect(JSON.parse(admitted!.reply.toString("utf8"))).toMatchObject({ pairedAs: "person" });
  expect(rows.devices).toEqual([expect.objectContaining({ accountKind: "person", sub: SUB })]);
  expect(grants).toEqual([{ projectId: "web", permissions: "project.read" }]);
});

test("with a roster, the host's own account removed from the team is refused", async () => {
  const team: TeamMember[] = [{ accountId: "acct-ben", permissions: ["project.read", "project.write", "board.manage", "machines.manage", "members.manage", "billing"], projects: null }];
  const { admitted, rows } = await admitOnce({ token: (issuer) => jwt(claims(issuer)), team, rosterOn: true });
  expect(admitted).toBeUndefined();
  expect(rows.devices).toEqual([]);
  expect(rows.audit.map((r) => JSON.parse(r.detail).reason)).toEqual(["account-other-account"]);
});

// Review round 3: before the first roster after a start or a wake, the host's own account is what the
// last roster left in the access table; never a fresh owner.

test("before the roster loads, the host's own account that a roster demoted stays a person with its grants", async () => {
  const { admitted, grants, accounts } = await admitOnce({
    token: (issuer) => jwt(claims(issuer)),
    team: [],
    rosterOn: false,
    seed: (sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO remote_accounts (id, kind, name, google_sub, verified, created_at, team_member) VALUES ('r-ada', 'person', 'Ada', ${SUB}, 1, 'x', 1)`;
        yield* sql`INSERT INTO remote_grants (account_id, project_id, granted_at, permissions) VALUES ('r-ada', 'web', 'x', 'project.read')`;
      }),
  });
  expect(JSON.parse(admitted!.reply.toString("utf8"))).toMatchObject({ pairedAs: "person" });
  expect(accounts).toEqual([{ id: "r-ada", kind: "person", sub: SUB, team: 1 }]);
  expect(grants).toEqual([{ projectId: "web", permissions: "project.read" }]);
});

test("before the roster loads, the host's own account that a roster removed is refused (no fresh owner row)", async () => {
  const { admitted, accounts } = await admitOnce({
    token: (issuer) => jwt(claims(issuer)),
    team: [],
    rosterOn: false,
    seed: (sql) => sql`INSERT INTO remote_accounts (id, kind, name, google_sub, verified, created_at, revoked_at, team_member) VALUES ('r-ada', 'person', 'Ada', ${SUB}, 1, 'x', 'y', 1)`,
  });
  expect(admitted).toBeUndefined();
  expect(accounts).toEqual([{ id: "r-ada", kind: "person", sub: SUB, team: 1 }]);
});

const reasons = (rows: Rows) => rows.audit.map((r) => JSON.parse(r.detail).reason as string);
const macPub = () => Buffer.alloc(32, 7).toString("base64url");

test("Cloud 4d: a Mac below the team's minimum version, or one that does not say its version, is refused", async () => {
  const mac = (appVersion?: string) => (token: string) => ({ v: 1, keyAlg: "ed25519", idToken: token, deviceName: "Deniz's Mac", devicePub: macPub(), ...(appVersion === undefined ? {} : { appVersion }) });
  const old = await admitOnce({ token: (issuer) => jwt(claims(issuer)), minAppVersion: "1.4.0", payload: mac("1.3.9") });
  expect(old.admitted).toBeUndefined();
  expect(old.rows.devices).toEqual([]);
  expect(reasons(old.rows)).toEqual(["account-update-required"]);
  const silent = await admitOnce({ token: (issuer) => jwt(claims(issuer)), minAppVersion: "1.4.0", payload: mac() });
  expect(reasons(silent.rows)).toEqual(["account-update-required"]);
  // A Mac at the minimum passes the version check (this test host takes no Macs: refused for that).
  const current = await admitOnce({ token: (issuer) => jwt(claims(issuer)), minAppVersion: "1.4.0", payload: mac("1.4.2") });
  expect(reasons(current.rows)).toEqual(["account-mac-not-accepted"]);
});

test("Cloud 4d: phones, which send no version yet, are not held to the minimum", async () => {
  const phone = await admitOnce({ token: (issuer) => jwt(claims(issuer)), minAppVersion: "99.0.0" });
  expect(phone.admitted).toBeDefined();
  expect(phone.rows.audit.map((r) => r.event)).toEqual(["pair"]);
});
